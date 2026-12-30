import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import postgres from "npm:postgres@3.4.5";

// Embeds open_brain rows that have no embedding. Writers that insert straight into the
// table (SQL/REST) skip embedding; pg_cron calls this via open_brain_embed_missing().
//
// - Takes no input and returns only ids and counts, so an unexpected caller can do no more
//   than run pending work early.
// - Connects with SUPABASE_DB_URL, so it does not depend on an API key.
// - pipeline_trigger / task_trigger rows are audit logs and are left unembedded on purpose.

const MODEL = "text-embedding-3-small"; // must match the MCP server and hyper-worker
const DIMENSIONS = 1536;
const BATCH = 20;

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1, idle_timeout: 20 });

async function embed(input: string, apiKey: string): Promise<number[]> {
  const res = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: MODEL, input, dimensions: DIMENSIONS }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}`); // body can echo key fragments
  const vector = (await res.json()).data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every(Number.isFinite)) {
    throw new Error("OpenAI returned an invalid vector");
  }
  return vector;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) return Response.json({ error: "missing_openai_key" }, { status: 500 });

  try {
    const result = await sql.begin(async (tx) => {
      // One run at a time, so overlapping calls never pay for the same embedding twice.
      // Released at commit/rollback; the embed timeout caps how long it is held.
      const [{ locked }] = await tx`select pg_try_advisory_xact_lock(hashtext('embed-missing')) as locked`;
      if (!locked) return { busy: true, embedded: [], skipped: [], failed: [] };

      // Random order, so rows that can never be embedded cannot starve the rest.
      const rows = await tx<{ id: string; content: string }[]>`
        select id, content from public.open_brain
        where embedding is null
          and coalesce(source, '') not in ('pipeline_trigger', 'task_trigger')
          and valid_to is null and superseded_by is null
          and btrim(content) <> ''
        order by random()
        limit ${BATCH}`;

      const vectors = await Promise.allSettled(rows.map((r) => embed(r.content, apiKey)));

      const embedded: string[] = [];
      const skipped: string[] = [];
      const failed: { id: string; error: string }[] = [];
      for (const [i, row] of rows.entries()) {
        const v = vectors[i];
        if (v.status === "rejected") {
          failed.push({ id: row.id, error: String(v.reason?.message ?? v.reason) });
          continue;
        }
        // Write only if the row still qualifies and its content is what we embedded.
        const done = await tx`
          update public.open_brain set embedding = ${JSON.stringify(v.value)}::text::vector
          where id = ${row.id} and embedding is null and content = ${row.content}
            and coalesce(source, '') not in ('pipeline_trigger', 'task_trigger')
            and valid_to is null and superseded_by is null`;
        (done.count === 1 ? embedded : skipped).push(row.id);
      }
      return { embedded, skipped, failed };
    });

    if (result.failed.length) console.error("embed-missing failures:", JSON.stringify(result.failed));
    return Response.json(result, { status: result.failed.length ? 500 : 200 });
  } catch (err) {
    console.error("embed-missing error:", err);
    return Response.json({ error: "database_error" }, { status: 500 });
  }
});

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
    // Newest first, so a row that can never be embedded cannot block new memories.
    const rows = await sql<{ id: string; content: string }[]>`
      select id, content from public.open_brain
      where embedding is null
        and coalesce(source, '') not in ('pipeline_trigger', 'task_trigger')
        and valid_to is null and superseded_by is null
        and btrim(content) <> ''
      order by id desc
      limit ${BATCH}`;

    const embedded: string[] = [];
    const skipped: string[] = [];
    const failed: { id: string; error: string }[] = [];
    const queue = [...rows];
    const worker = async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        try {
          const vector = JSON.stringify(await embed(row.content, apiKey));
          // Write only if the row is still unembedded and its content is what we embedded.
          const done = await sql`
            update public.open_brain set embedding = ${vector}::text::vector
            where id = ${row.id} and embedding is null and content = ${row.content}`;
          (done.count === 1 ? embedded : skipped).push(row.id);
        } catch (err) {
          failed.push({ id: row.id, error: (err as Error).message });
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);

    if (failed.length) console.error("embed-missing failures:", JSON.stringify(failed));
    return Response.json({ embedded, skipped, failed }, { status: failed.length ? 500 : 200 });
  } catch (err) {
    console.error("embed-missing error:", err);
    return Response.json({ error: "database_error" }, { status: 500 });
  }
});

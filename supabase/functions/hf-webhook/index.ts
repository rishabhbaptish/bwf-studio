// Higgsfield calls this when a job finishes. We don't trust the payload itself:
// the secret token in the URL gates access, and the real status is re-fetched
// from Higgsfield with our own key.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { background } from "../_shared/http.ts";
import { refreshGeneration } from "../_shared/hf.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

Deno.serve(async (req) => {
  const token = new URL(req.url).searchParams.get("t");
  const expected = Deno.env.get("WEBHOOK_TOKEN");
  if (!expected || token !== expected) return new Response("forbidden", { status: 401 });

  const payload = await req.json().catch(() => null);
  const requestId = payload?.request_id;
  if (!requestId) return new Response("ignored");

  const { data: gen } = await admin.from("generations").select("*").eq("hf_request_id", requestId).maybeSingle();
  if (!gen) return new Response("unknown request"); // 2xx so Higgsfield stops retrying; polling covers races

  // Higgsfield wants a reply within 10s; status + video copy run after we respond.
  background(
    refreshGeneration(admin, gen).then(({ copy }) => copy),
  );
  return new Response("ok");
});

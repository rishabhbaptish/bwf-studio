// Main relay. The browser sends { action, ... } with the user's login token.
// The Higgsfield key only ever lives here, as a Supabase secret.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { background, cors, HttpError, json } from "../_shared/http.ts";
import {
  fallbackEstimate,
  type Media,
  publicModels,
  publishedPrice,
  validate,
  type Validated,
  withMedia,
} from "../_shared/models.ts";
import { AUTO_KEEP, hf, KEEP_CAP_BYTES, keepVideo, keptBytesTotal, refreshGeneration, TERMINAL } from "../_shared/hf.ts";
import { r2Delete, r2Put, r2SignedUrl } from "../_shared/r2.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const MAX_ACTIVE = Number(Deno.env.get("MAX_ACTIVE_JOBS") ?? 4);
const PLACEHOLDER = "https://example.com/reference";

type Profile = { id: string; role: string; active: boolean; monthly_budget_usd: number };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
    if (!token) throw new HttpError(401, "Not signed in");
    const { data: auth, error } = await admin.auth.getUser(token);
    if (error || !auth.user) throw new HttpError(401, "Session expired, please sign in again");
    const user = auth.user;

    const { data: profile } = await admin.from("profiles").select("*").eq("id", user.id).single<Profile>();
    if (!profile) throw new HttpError(403, "No profile for this account");
    if (!profile.active) throw new HttpError(403, "Your account is disabled. Ask the admin.");

    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case "me":
        background(cleanOldRefs(user.id));
        return json({
          profile, spent: await monthSpend(user.id), ...publicModels(),
          storage: { used: await keptBytesTotal(admin), cap: KEEP_CAP_BYTES, autoKeep: AUTO_KEEP },
        });
      case "keep":
        return json({ generation: await keepVideo(admin, await ownedGeneration(user.id, profile, body.id)) });
      case "unkeep":
        if (profile.role !== "admin") throw new HttpError(403, "Only the admin can remove saved videos");
        return json(await unkeep(user.id, profile, body.id));
      case "urls":
        return json(await keptUrls(user.id, profile, body.ids, body.download === true));
      case "health":
        if (profile.role !== "admin") throw new HttpError(403, "Admins only");
        return json(await health());
      case "balance":
        if (profile.role !== "admin") throw new HttpError(403, "Admins only");
        return json(await balance());
      case "set_balance": {
        if (profile.role !== "admin") throw new HttpError(403, "Admins only");
        const usd = Number(body.usd);
        if (!Number.isFinite(usd) || usd < 0 || usd > 1e6) throw new HttpError(400, "Enter the balance in dollars, e.g. 15 or 42.50");
        await admin.from("app_settings").upsert({ id: 1, hf_balance_usd: usd, hf_balance_set_at: new Date().toISOString(), updated_at: new Date().toISOString() });
        return json(await balance());
      }
      case "estimate":
        return json(await estimate(body));
      case "generate":
        return json(await generate(user.id, profile, body));
      case "refresh":
        return json(await refresh(user.id, profile, body.ids));
      case "cancel":
        return json(await cancel(user.id, profile, body.id));
      default:
        throw new HttpError(400, "Unknown action");
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status >= 500) console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});

// ---------- cost ----------
const estimateCache = new Map<string, { usd: number; exact: boolean }>();

async function priceFor(v: Validated, body: Record<string, unknown>) {
  const published = publishedPrice(v.model, v.resolution, v.duration, v.videoSeconds);
  if (published !== null) return { usd: published, exact: true };
  const endpoint = v.endpoint;
  const fallback = fallbackEstimate(v.model, v.resolution, v.duration);
  const key = endpoint + JSON.stringify(body);
  const hit = estimateCache.get(key);
  if (hit) return hit;
  try {
    const r = await hf(`estimate/${endpoint}`, { body });
    const usd = Number(r.usd);
    if (!Number.isFinite(usd)) throw new Error("no usd in estimate");
    const out = { usd, exact: true };
    estimateCache.set(key, out);
    return out;
  } catch (e) {
    console.warn("estimate failed, using fallback rate:", e instanceof Error ? e.message : e);
    return { usd: fallback, exact: false };
  }
}

async function estimate(raw: Record<string, unknown>) {
  // Estimates don't need real files, just the right number of placeholder URLs.
  const m = { ...((raw.media ?? {}) as Media) };
  if (raw.mode === "ref" && !m.images?.length && !m.videos?.length) m.images = ["x"];
  if (raw.mode === "i2v") m.start_image = "x";
  const v = validate({ ...raw, media: m, prompt: "estimate" });
  const body = withMedia(v.mode, v.params, {
    start_image: `${PLACEHOLDER}.jpg`,
    end_image: v.media.end_image ? `${PLACEHOLDER}-end.jpg` : undefined,
    images: (v.media.images ?? []).map((_, i) => `${PLACEHOLDER}-${i}.jpg`),
    videos: (v.media.videos ?? []).map((_, i) => `${PLACEHOLDER}-${i}.mp4`),
    audios: (v.media.audios ?? []).map((_, i) => `${PLACEHOLDER}-${i}.wav`),
  });
  return priceFor(v, body);
}

async function monthSpend(userId: string): Promise<number> {
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  const { data } = await admin
    .from("generations")
    .select("est_cost_usd")
    .eq("user_id", userId)
    .gte("created_at", start.toISOString())
    .not("status", "in", "(failed,nsfw,canceled)");
  return Math.round((data ?? []).reduce((s, r) => s + Number(r.est_cost_usd), 0) * 100) / 100;
}

// ---------- generate ----------
async function signRefs(userId: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  for (const p of paths) {
    if (!p.startsWith(`${userId}/`)) throw new HttpError(403, "You can only use your own uploads");
  }
  // 7 days: long enough for the job to sit in Higgsfield's queue.
  const { data, error } = await admin.storage.from("refs").createSignedUrls(paths, 60 * 60 * 24 * 7);
  if (error) throw error;
  return data.map((d) => {
    if (!d.signedUrl) throw new HttpError(400, `A reference file is missing (${d.path}). Remove it and re-add.`);
    return d.signedUrl;
  });
}

async function generate(userId: string, profile: Profile, raw: Record<string, unknown>) {
  const v = validate(raw);

  const { count } = await admin
    .from("generations")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .in("status", ["submitting", "queued", "in_progress"]);
  if ((count ?? 0) >= MAX_ACTIVE) {
    throw new HttpError(429, `You already have ${count} videos generating. Wait for one to finish.`);
  }

  const [start] = await signRefs(userId, v.media.start_image ? [v.media.start_image] : []);
  const [end] = await signRefs(userId, v.media.end_image ? [v.media.end_image] : []);
  const body = withMedia(v.mode, v.params, {
    start_image: start,
    end_image: end,
    images: await signRefs(userId, v.media.images ?? []),
    videos: await signRefs(userId, v.media.videos ?? []),
    audios: await signRefs(userId, v.media.audios ?? []),
  });

  const price = await priceFor(v, body);
  if (profile.role !== "admin") {
    const spent = await monthSpend(userId);
    const budget = Number(profile.monthly_budget_usd);
    if (spent + price.usd > budget) {
      throw new HttpError(
        402,
        `Monthly budget reached: $${spent.toFixed(2)} of $${budget.toFixed(2)} used, this video needs ~$${price.usd.toFixed(2)}. Ask the admin to raise it.`,
      );
    }
  }

  const { data: row, error } = await admin
    .from("generations")
    .insert({
      user_id: userId,
      model: v.model,
      mode: v.mode,
      endpoint: v.endpoint,
      prompt: v.prompt || null,
      params: v.params,
      media: { ...v.media, video_seconds: v.videoSeconds },
      est_cost_usd: price.usd,
    })
    .select()
    .single();
  if (error) throw error;

  const hook = `${SUPABASE_URL}/functions/v1/hf-webhook?t=${encodeURIComponent(Deno.env.get("WEBHOOK_TOKEN") ?? "")}`;
  try {
    const res = await hf(`${v.endpoint}?hf_webhook=${encodeURIComponent(hook)}`, {
      body,
      headers: { "Idempotency-Key": row.id },
    });
    const { data: updated } = await admin
      .from("generations")
      .update({ hf_request_id: res.request_id, status: res.status ?? "queued", updated_at: new Date().toISOString() })
      .eq("id", row.id)
      .select()
      .single();
    return { generation: updated };
  } catch (e) {
    await admin
      .from("generations")
      .update({
        status: "failed",
        error: e instanceof Error ? e.message : String(e),
        est_cost_usd: 0,
        completed_at: new Date().toISOString(),
      })
      .eq("id", row.id);
    throw e;
  }
}

// ---------- refresh (polling fallback if a webhook is missed) ----------
async function refresh(userId: string, profile: Profile, ids: unknown) {
  if (!Array.isArray(ids) || !ids.length) return { generations: [] };
  let q = admin.from("generations").select("*").in("id", ids.slice(0, 30).map(String));
  if (profile.role !== "admin") q = q.eq("user_id", userId);
  const { data: rows, error } = await q;
  if (error) throw error;

  const now = Date.now();
  const out = await Promise.all(
    (rows ?? []).map(async (g) => {
      const age = now - new Date(g.updated_at).getTime();
      if (g.status === "submitting" && !g.hf_request_id) {
        if (now - new Date(g.created_at).getTime() < 5 * 60_000) return g;
        const { data } = await admin.from("generations")
          .update({ status: "failed", error: "Submission did not complete", est_cost_usd: 0 })
          .eq("id", g.id).select().single();
        return data;
      }
      // Auto-keep didn't happen (e.g. a save failed): retry while Higgsfield's link is still valid.
      const retryKeep = AUTO_KEEP && g.status === "completed" && !g.kept && age > 2 * 60_000 &&
        (!g.hf_expires_at || new Date(g.hf_expires_at).getTime() > now);
      if (retryKeep) {
        await admin.from("generations").update({ updated_at: new Date().toISOString() }).eq("id", g.id); // throttle retries
        background(keepVideo(admin, g, { auto: true }));
        return g;
      }
      if (!TERMINAL.includes(g.status) && age > 8_000) {
        try {
          const { row, copy } = await refreshGeneration(admin, g);
          if (copy) background(copy);
          return row;
        } catch (e) {
          console.error("refresh failed", g.id, e);
        }
      }
      return g;
    }),
  );
  return { generations: out };
}

async function cancel(userId: string, profile: Profile, id: unknown) {
  const { data: g } = await admin.from("generations").select("*").eq("id", String(id)).single();
  if (!g || (g.user_id !== userId && profile.role !== "admin")) throw new HttpError(404, "Not found");
  if (g.status !== "queued") throw new HttpError(400, "Only videos still waiting in the queue can be cancelled");
  try {
    await hf(`requests/${g.hf_request_id}/cancel`, { method: "POST" });
  } catch (e) {
    if (e instanceof HttpError && e.status === 400) {
      throw new HttpError(400, "It already started rendering, so it can't be cancelled");
    }
    throw e;
  }
  const { data } = await admin.from("generations")
    .update({
      status: "canceled",
      est_cost_usd: 0,
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", g.id).select().single();
  return { generation: data };
}

// ---------- Higgsfield balance tracker (Admin tab) ----------
// The API has no balance endpoint. GET /models/usage reports real spend (USD) for completed
// generations, max 31 days per query, so: remaining = balance the admin entered − usage since then.
async function hfSpend(from: Date, to: Date): Promise<number> {
  let total = 0;
  const DAY = 864e5;
  for (let start = from.getTime(); start < to.getTime(); start += 30 * DAY) {
    const end = Math.min(start + 30 * DAY, to.getTime());
    for (let page = 1; page <= 20; page++) {
      const q = new URLSearchParams({
        start: new Date(start).toISOString(), end: new Date(end).toISOString(),
        timeframe: "day", bound_to_timeframe: "false", page: String(page), limit: "100",
      });
      const r = await hf(`models/usage?${q}`);
      for (const b of r.time_series ?? []) for (const x of b.results ?? []) total += Number(x.cost) || 0;
      if (!r.total || page * 100 >= Number(r.total)) break;
    }
  }
  return Math.round(total * 100) / 100;
}

async function balance() {
  const { data: s } = await admin.from("app_settings").select("*").eq("id", 1).maybeSingle();
  const now = new Date();
  const last30 = await hfSpend(new Date(now.getTime() - 30 * 864e5), now).catch(() => null);
  if (s?.hf_balance_usd == null || !s.hf_balance_set_at) return { set: false, spent30d: last30 };
  const since = new Date(s.hf_balance_set_at);
  const used = await hfSpend(since, now);
  return {
    set: true,
    entered: Number(s.hf_balance_usd),
    enteredAt: s.hf_balance_set_at,
    usedSince: used,
    remaining: Math.round((Number(s.hf_balance_usd) - used) * 100) / 100,
    spent30d: last30,
  };
}

// ---------- setup check (Admin tab) ----------
// Higgsfield: a free price estimate proves the key works. R2: write + delete a tiny file.
async function health() {
  const out: Record<string, { ok: boolean; detail: string }> = {};
  try {
    const r = await hf("estimate/bytedance/seedance-2.0/text-to-video", { body: { prompt: "setup check", duration: 5, resolution: "480p" } });
    out.higgsfield = { ok: true, detail: `API key works${r?.usd ? ` (5s 480p test price: $${r.usd})` : ""}` };
  } catch (e) {
    out.higgsfield = { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
  try {
    const key = `_healthcheck/${crypto.randomUUID()}.txt`;
    await r2Put(key, new TextEncoder().encode("ok"), "text/plain");
    await r2Delete(key);
    out.storage = { ok: true, detail: `Cloudflare R2 bucket "${Deno.env.get("R2_BUCKET")}" can save and delete files` };
  } catch (e) {
    out.storage = { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
  const token = Deno.env.get("WEBHOOK_TOKEN") ?? "";
  out.webhook = token.length >= 16
    ? { ok: true, detail: "WEBHOOK_TOKEN is set" }
    : { ok: false, detail: token ? "WEBHOOK_TOKEN is too short (use 16+ random characters)" : "WEBHOOK_TOKEN is missing; finished videos will still show up, just ~15s slower" };
  return out;
}

// ---------- kept videos (Cloudflare R2) ----------
async function ownedGeneration(userId: string, profile: Profile, id: unknown) {
  const { data: g } = await admin.from("generations").select("*").eq("id", String(id)).maybeSingle();
  if (!g || (g.user_id !== userId && profile.role !== "admin")) throw new HttpError(404, "Video not found");
  return g;
}

async function unkeep(userId: string, profile: Profile, id: unknown) {
  const g = await ownedGeneration(userId, profile, id);
  if (!g.kept) return { generation: g };
  if (g.kept_key) await r2Delete(g.kept_key);
  const { data } = await admin.from("generations")
    .update({ kept: false, kept_key: null, kept_bytes: null, kept_at: null, updated_at: new Date().toISOString() })
    .eq("id", g.id).select().single();
  return { generation: data };
}

/** Private, time-limited links to play (or download) kept videos. Shared gallery:
 *  any signed-in, active member can play anyone's saved video. */
async function keptUrls(_userId: string, _profile: Profile, ids: unknown, download: boolean) {
  if (!Array.isArray(ids) || !ids.length) return { urls: {} };
  const { data } = await admin.from("generations").select("id,user_id,kept,kept_key").in("id", ids.slice(0, 60).map(String)).eq("kept", true);
  const urls: Record<string, string> = {};
  for (const g of data ?? []) {
    if (g.kept_key) urls[g.id] = await r2SignedUrl(g.kept_key, 3600, download ? `video-${String(g.id).slice(0, 8)}.mp4` : undefined);
  }
  return { urls };
}

/** Reference uploads are only needed for a while (Reuse). Clear this user's older than 14 days. */
async function cleanOldRefs(userId: string) {
  const { data: files } = await admin.storage.from("refs").list(userId, { limit: 1000 });
  const cutoff = Date.now() - 14 * 864e5;
  const old = (files ?? []).filter((f) => f.created_at && new Date(f.created_at).getTime() < cutoff).map((f) => `${userId}/${f.name}`);
  if (old.length) await admin.storage.from("refs").remove(old);
}

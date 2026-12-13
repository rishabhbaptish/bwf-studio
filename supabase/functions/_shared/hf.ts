import type { SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";
import { HttpError } from "./http.ts";
import { r2Put } from "./r2.ts";

const BASE = "https://api.higgsfield.ai";
export const TERMINAL = ["completed", "failed", "nsfw", "canceled"];

// Saving finished videos to R2 automatically ("auto-keep"), up to a storage cap.
export const AUTO_KEEP = (Deno.env.get("AUTO_KEEP") ?? "true").toLowerCase() !== "false";
export const KEEP_CAP_BYTES = Number(Deno.env.get("KEEP_CAP_GB") ?? 9) * 1024 ** 3; // R2 free tier is 10 GB

function authHeader(): string {
  const id = Deno.env.get("HF_KEY_ID");
  const secret = Deno.env.get("HF_KEY_SECRET");
  if (!id || !secret) throw new HttpError(500, "Server is missing HF_KEY_ID / HF_KEY_SECRET secrets");
  return `Key ${id}:${secret}`;
}

function detailText(data: unknown): string {
  const d = (data as { detail?: unknown })?.detail ?? data;
  if (typeof d === "string") return d;
  if (Array.isArray(d)) return d.map((x) => x?.msg ?? JSON.stringify(x)).join("; ");
  if (d && typeof d === "object") return (d as { message?: string }).message ?? JSON.stringify(d);
  return "Unknown error";
}

function friendly(status: number, data: unknown): HttpError {
  const detail = detailText(data);
  switch (status) {
    case 401:
      return new HttpError(500, "Higgsfield rejected the API key (check HF_KEY_ID / HF_KEY_SECRET)");
    case 403:
      return new HttpError(402, `Higgsfield refused: ${detail} (API balance may be empty)`);
    case 423:
    case 503:
      return new HttpError(503, `Model is temporarily unavailable: ${detail}`);
    case 429: {
      const s = (data as { detail?: { retry_after_seconds?: number } })?.detail?.retry_after_seconds;
      return new HttpError(429, `Higgsfield queue is full, try again${s ? ` in ${s}s` : " shortly"}`);
    }
    default:
      return new HttpError(status >= 500 ? 502 : 400, `Higgsfield: ${detail}`);
  }
}

export async function hf(path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(path.startsWith("http") ? path : `${BASE}/${path.replace(/^\//, "")}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: { Authorization: authHeader(), "Content-Type": "application/json", ...opts.headers },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { detail: text.slice(0, 300) };
  }
  if (!res.ok) {
    console.error("Higgsfield error", res.status, res.headers.get("x-correlation-id"), text.slice(0, 500));
    throw friendly(res.status, data);
  }
  return data as Record<string, any>;
}

type Gen = Record<string, any>;

/** Ask Higgsfield for the latest status and update the row. Returns the updated row and,
 *  if the video just finished and auto-keep is on, a promise that saves it to R2. */
export async function refreshGeneration(admin: SupabaseClient, gen: Gen): Promise<{ row: Gen; copy?: Promise<void> }> {
  if (!gen.hf_request_id || TERMINAL.includes(gen.status)) return { row: gen };

  const data = await hf(`requests/${gen.hf_request_id}/status`);
  const status = String(data.status ?? gen.status);
  const now = new Date().toISOString();
  const patch: Gen = { status, updated_at: now };

  if (status === "completed") {
    patch.hf_video_url = data.video?.url ?? data.videos?.[0]?.url ?? data.payload?.video?.url ?? null;
    patch.completed_at = now;
    // Higgsfield keeps outputs ~7 days unless the account says otherwise.
    patch.hf_expires_at = data.expires_at ?? new Date(Date.now() + 7 * 864e5).toISOString();
    if (!patch.hf_video_url) {
      patch.status = "failed";
      patch.error = "Finished but no video URL was returned";
    }
  } else if (status === "failed") {
    patch.error = data.error ?? "Generation failed";
    patch.completed_at = now;
  } else if (status === "nsfw") {
    patch.error = "Blocked by the content filter (not charged)";
    patch.completed_at = now;
  } else if (status === "canceled") {
    patch.completed_at = now;
  }

  // Only update if still not terminal, so a webhook and a poll racing don't both "finish" it.
  const { data: row, error } = await admin.from("generations").update(patch).eq("id", gen.id)
    .not("status", "in", `(${TERMINAL.join(",")})`).select().maybeSingle();
  if (error) throw error;
  if (!row) {
    const { data: current } = await admin.from("generations").select("*").eq("id", gen.id).single();
    return { row: current };
  }
  const autoKeep = AUTO_KEEP && row.status === "completed" && !row.kept;
  return { row, copy: autoKeep ? keepVideo(admin, row, { auto: true }).then(() => {}) : undefined };
}

export async function keptBytesTotal(admin: SupabaseClient): Promise<number> {
  const { data } = await admin.from("generations").select("kept_bytes").eq("kept", true);
  return (data ?? []).reduce((s, r) => s + Number(r.kept_bytes ?? 0), 0);
}

/** Save a finished video to R2 so it outlives Higgsfield's ~7-day link. */
export async function keepVideo(admin: SupabaseClient, gen: Gen, opts: { auto?: boolean } = {}): Promise<Gen> {
  if (gen.kept) return gen;
  if (gen.status !== "completed" || !gen.hf_video_url) throw new HttpError(400, "Only finished videos can be kept");
  if (gen.hf_expires_at && new Date(gen.hf_expires_at).getTime() < Date.now()) {
    throw new HttpError(410, "This video's Higgsfield link has expired, so it can't be saved any more");
  }
  const used = await keptBytesTotal(admin);
  if (used >= KEEP_CAP_BYTES) {
    if (opts.auto) { console.warn("auto-keep skipped: storage cap reached"); return gen; }
    throw new HttpError(507, "Saved-video storage is full. Remove some saved videos first (or ask the admin).");
  }

  const res = await fetch(gen.hf_video_url);
  if (!res.ok) throw new HttpError(502, `Couldn't download the video from Higgsfield (${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const key = `${gen.user_id}/${gen.id}.mp4`;
  await r2Put(key, bytes, res.headers.get("content-type") || "video/mp4");

  const { data: row, error } = await admin.from("generations").update({
    kept: true, kept_at: new Date().toISOString(), kept_key: key, kept_bytes: bytes.byteLength, updated_at: new Date().toISOString(),
  }).eq("id", gen.id).select().single();
  if (error) throw error;
  return row;
}

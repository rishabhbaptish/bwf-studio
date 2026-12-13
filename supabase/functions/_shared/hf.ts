import type { SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";
import { HttpError } from "./http.ts";

const BASE = "https://api.higgsfield.ai";
export const TERMINAL = ["completed", "failed", "nsfw", "canceled"];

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

/** Ask Higgsfield for the latest status and update the row. Returns the updated row and
 *  (if a video just finished) a promise that copies it into Supabase Storage. */
export async function refreshGeneration(admin: SupabaseClient, gen: Gen): Promise<{ row: Gen; copy?: Promise<void> }> {
  if (!gen.hf_request_id) return { row: gen };

  // Finished earlier but the copy into Storage didn't happen: retry it.
  if (gen.status === "completed") {
    if (!gen.storage_path && gen.hf_video_url) return { row: gen, copy: copyToStorage(admin, gen) };
    return { row: gen };
  }
  if (TERMINAL.includes(gen.status)) return { row: gen };

  const data = await hf(`requests/${gen.hf_request_id}/status`);
  const status = String(data.status ?? gen.status);
  const patch: Gen = { status, updated_at: new Date().toISOString() };

  if (status === "completed") {
    patch.hf_video_url = data.video?.url ?? data.videos?.[0]?.url ?? data.payload?.video?.url ?? null;
    patch.completed_at = new Date().toISOString();
    if (!patch.hf_video_url) {
      patch.status = "failed";
      patch.error = "Finished but no video URL was returned";
    }
  } else if (status === "failed") {
    patch.error = data.error ?? "Generation failed";
    patch.completed_at = new Date().toISOString();
  } else if (status === "nsfw") {
    patch.error = "Blocked by the content filter (not charged)";
    patch.completed_at = new Date().toISOString();
  } else if (status === "canceled") {
    patch.completed_at = new Date().toISOString();
  }

  const { data: row, error } = await admin.from("generations").update(patch).eq("id", gen.id).select().single();
  if (error) throw error;
  return { row, copy: row.status === "completed" && !row.storage_path ? copyToStorage(admin, row) : undefined };
}

/** Higgsfield deletes outputs after ~7 days, so keep our own copy. */
export async function copyToStorage(admin: SupabaseClient, gen: Gen): Promise<void> {
  const res = await fetch(gen.hf_video_url);
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const path = `${gen.user_id}/${gen.id}.mp4`;
  const up = await admin.storage.from("outputs").upload(path, bytes, { contentType: "video/mp4", upsert: true });
  if (up.error) throw up.error;
  await admin.from("generations").update({ storage_path: path, updated_at: new Date().toISOString() }).eq("id", gen.id);
}

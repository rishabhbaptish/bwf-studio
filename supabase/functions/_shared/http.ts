export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

// Run work after the response is sent (Supabase Edge Runtime), or inline elsewhere.
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;
export function background(p: Promise<unknown>): Promise<unknown> | void {
  const safe = p.catch((e) => console.error("background task failed:", e));
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(safe);
  else return safe;
}

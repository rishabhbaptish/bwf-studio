// Cloudflare R2 (S3-compatible) for videos people choose to keep.
// Secrets: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
import { AwsClient } from "npm:aws4fetch@1.0.20";
import { HttpError } from "./http.ts";

function cfg() {
  const account = Deno.env.get("R2_ACCOUNT_ID");
  const key = Deno.env.get("R2_ACCESS_KEY_ID");
  const secret = Deno.env.get("R2_SECRET_ACCESS_KEY");
  const bucket = Deno.env.get("R2_BUCKET");
  if (!account || !key || !secret || !bucket) {
    throw new HttpError(503, "Keeping videos isn't set up yet (R2 secrets missing). Ask the admin.");
  }
  return {
    client: new AwsClient({ accessKeyId: key, secretAccessKey: secret, service: "s3", region: "auto" }),
    base: `https://${account}.r2.cloudflarestorage.com/${bucket}`,
  };
}

const objectUrl = (base: string, key: string) => `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;

export async function r2Put(key: string, body: Uint8Array, contentType: string): Promise<void> {
  const { client, base } = cfg();
  const res = await client.fetch(objectUrl(base, key), {
    method: "PUT",
    body,
    headers: { "Content-Type": contentType, "Content-Length": String(body.byteLength) },
  });
  if (!res.ok) throw new HttpError(502, `Saving to storage failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
}

export async function r2Delete(key: string): Promise<void> {
  const { client, base } = cfg();
  const res = await client.fetch(objectUrl(base, key), { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw new HttpError(502, `Removing from storage failed (${res.status})`);
}

/** Time-limited private link for playing or downloading a kept video. */
export async function r2SignedUrl(key: string, seconds = 3600, downloadName?: string): Promise<string> {
  const { client, base } = cfg();
  const url = new URL(objectUrl(base, key));
  url.searchParams.set("X-Amz-Expires", String(seconds));
  if (downloadName) url.searchParams.set("response-content-disposition", `attachment; filename="${downloadName}"`);
  const signed = await client.sign(url.toString(), { method: "GET", aws: { signQuery: true } });
  return signed.url;
}

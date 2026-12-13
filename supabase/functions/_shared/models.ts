import { HttpError } from "./http.ts";

// ---------------------------------------------------------------------------
// Model registry. The frontend builds its menus from this list (action "models"),
// so adding or fixing a model only needs a change here.
//
// Seedance: from docs.higgsfield.ai (strict schemas — only send listed fields).
// Happy Wan: from open.higgsfield.ai/models/alibaba/happy-wan/reference-to-video/api-reference
//   prompt required (≤25,000 chars); at least one of image/video/audio refs;
//   reference videos ≤45 s total; price = (input video s + output s) × rate.
// ---------------------------------------------------------------------------

export type Mode = "t2v" | "i2v" | "ref";

export interface ModelSpec {
  label: string;
  tagline: string;
  endpoints: Partial<Record<Mode, string>>; // endpoint id per mode
  duration: { min: number; max: number; default: number };
  resolutions: string[];
  defaultResolution: string;
  aspects: string[]; // "auto" = don't send aspect_ratio, let the model decide
  bitrate: boolean;
  limits: { images: number; videos: number; audios: number; videoSeconds?: number };
  promptRequired: boolean;
  promptMax: number;
  /** true: audio alone is not enough, needs an image or video reference */
  refNeedsVisual: boolean;
  /** Published price: USD per second; input video seconds billed too if set. */
  pricing?: { perSecond: Record<string, number>; billsInputVideo: boolean };
  /** Rough USD per output second, only used if Higgsfield's /estimate fails. */
  fallbackRate: Record<string, number>;
}

export const MODELS: Record<string, ModelSpec> = {
  "happy-wan": {
    label: "Happy Wan",
    tagline: "Multi-reference video, native audio, up to 45s",
    endpoints: { ref: "alibaba/happy-wan/reference-to-video" },
    duration: { min: 2, max: 45, default: 5 },
    resolutions: ["480p", "720p", "1080p"],
    defaultResolution: "480p",
    aspects: ["auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    bitrate: false,
    limits: { images: 50, videos: 10, audios: 10, videoSeconds: 45 },
    promptRequired: true,
    promptMax: 25000,
    refNeedsVisual: false,
    pricing: { perSecond: { "480p": 0.05, "720p": 0.1, "1080p": 0.2 }, billsInputVideo: true },
    fallbackRate: { "480p": 0.05, "720p": 0.1, "1080p": 0.2 },
  },
  "seedance-2.5": {
    label: "Seedance 2.5",
    tagline: "Best all-round, up to 30s",
    endpoints: {
      t2v: "bytedance/seedance-2.5/text-to-video",
      i2v: "bytedance/seedance-2.5/image-to-video",
      ref: "bytedance/seedance-2.5/reference-to-video",
    },
    duration: { min: 4, max: 30, default: 5 },
    resolutions: ["480p", "720p", "1080p"],
    defaultResolution: "480p",
    aspects: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    bitrate: true,
    limits: { images: 30, videos: 10, audios: 10, videoSeconds: 30 },
    promptRequired: false,
    promptMax: 5000,
    refNeedsVisual: false,
    fallbackRate: { "480p": 0.12, "720p": 0.25, "1080p": 0.6 },
  },
  "seedance-2.0": {
    label: "Seedance 2.0",
    tagline: "Reference video, up to 15s, 4K",
    endpoints: {
      t2v: "bytedance/seedance-2.0/text-to-video",
      i2v: "bytedance/seedance-2.0/image-to-video",
      ref: "bytedance/seedance-2.0/reference-to-video",
    },
    duration: { min: 4, max: 15, default: 5 },
    resolutions: ["480p", "720p", "1080p", "4k"],
    defaultResolution: "480p",
    aspects: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    bitrate: false,
    limits: { images: 9, videos: 3, audios: 3, videoSeconds: 45 },
    promptRequired: false,
    promptMax: 5000,
    refNeedsVisual: true,
    fallbackRate: { "480p": 0.08, "720p": 0.15, "1080p": 0.3, "4k": 0.8 },
  },
};

export const DEFAULT_MODEL = "happy-wan";

export interface Media {
  start_image?: string;
  end_image?: string;
  images?: string[];
  videos?: string[];
  audios?: string[];
}

export interface Validated {
  model: string;
  mode: Mode;
  prompt: string;
  endpoint: string;
  params: Record<string, unknown>; // request body without media URLs
  media: Media;
  duration: number;
  resolution: string;
  videoSeconds: number; // total length of reference videos (measured in the browser)
}

function bad(msg: string): never {
  throw new HttpError(400, msg);
}

const asList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length > 0) : [];

export function validate(raw: Record<string, unknown>): Validated {
  const model = String(raw.model);
  const spec = MODELS[model];
  if (!spec) bad("Unknown model");
  const mode = raw.mode as Mode;
  const endpoint = spec.endpoints[mode];
  if (!endpoint) bad(`${spec.label} doesn't support this mode`);

  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (prompt.length > spec.promptMax) bad(`Prompt is too long (max ${spec.promptMax} characters)`);
  if (spec.promptRequired && !prompt) bad(`${spec.label} needs a prompt`);

  const duration = Number(raw.duration);
  if (!Number.isInteger(duration) || duration < spec.duration.min || duration > spec.duration.max) {
    bad(`Duration must be ${spec.duration.min}–${spec.duration.max} seconds for ${spec.label}`);
  }
  const resolution = String(raw.resolution);
  if (!spec.resolutions.includes(resolution)) bad(`${spec.label} doesn't support ${resolution}`);

  const m = (raw.media ?? {}) as Record<string, unknown>;
  const media: Media = {
    start_image: typeof m.start_image === "string" ? m.start_image : undefined,
    end_image: typeof m.end_image === "string" ? m.end_image : undefined,
    images: asList(m.images),
    videos: asList(m.videos),
    audios: asList(m.audios),
  };

  const params: Record<string, unknown> = { duration, resolution, generate_audio: raw.generate_audio !== false };
  if (prompt) params.prompt = prompt;

  if (mode !== "i2v") {
    const aspect = String(raw.aspect_ratio ?? spec.aspects[0]);
    if (!spec.aspects.includes(aspect)) bad("Unsupported aspect ratio for this model");
    if (aspect !== "auto") params.aspect_ratio = aspect;
  }
  if (spec.bitrate) params.bitrate_mode = raw.bitrate_mode === "high" ? "high" : "standard";

  if (mode === "t2v") {
    if (!prompt) bad("Write a prompt first");
    media.start_image = media.end_image = undefined;
    media.images = media.videos = media.audios = [];
  } else if (mode === "i2v") {
    if (!media.start_image) bad("Add a start frame image");
    media.images = media.videos = media.audios = [];
  } else {
    media.start_image = media.end_image = undefined;
    const { images = [], videos = [], audios = [] } = media;
    if (spec.refNeedsVisual && !images.length && !videos.length) bad("Add at least one reference image or video");
    if (!images.length && !videos.length && !audios.length) bad("Add at least one reference (image, video or audio)");
    const vs = Number(raw.video_seconds ?? 0);
    if (spec.limits.videoSeconds && vs > spec.limits.videoSeconds + 0.5) {
      bad(`Reference videos total ${Math.round(vs)}s; max is ${spec.limits.videoSeconds}s`);
    }
    if (images.length > spec.limits.images) bad(`Max ${spec.limits.images} reference images`);
    if (videos.length > spec.limits.videos) bad(`Max ${spec.limits.videos} reference videos`);
    if (audios.length > spec.limits.audios) bad(`Max ${spec.limits.audios} reference audio clips`);
  }

  const videoSeconds = mode === "ref" && media.videos?.length ? Math.max(0, Number(raw.video_seconds) || 0) : 0;
  return { model, mode, prompt, endpoint, params, media, duration, resolution, videoSeconds };
}

/** Add media URLs (signed or placeholder) to the request body. */
export function withMedia(
  mode: Mode,
  params: Record<string, unknown>,
  urls: { start_image?: string; end_image?: string; images: string[]; videos: string[]; audios: string[] },
): Record<string, unknown> {
  const body = { ...params };
  if (mode === "i2v") {
    body.image_url = urls.start_image;
    if (urls.end_image) body.end_image_url = urls.end_image;
  } else if (mode === "ref") {
    if (urls.images.length) body.image_urls = urls.images;
    if (urls.videos.length) body.video_urls = urls.videos;
    if (urls.audios.length) body.audio_urls = urls.audios;
  }
  return body;
}

export function fallbackEstimate(model: string, resolution: string, duration: number): number {
  const rate = MODELS[model]?.fallbackRate[resolution] ?? 0.3;
  return Math.round(rate * duration * 100) / 100;
}

/** Exact cost from the published price list, or null if the model has none. */
export function publishedPrice(model: string, resolution: string, duration: number, inputVideoSeconds: number) {
  const p = MODELS[model]?.pricing;
  const rate = p?.perSecond[resolution];
  if (!p || rate === undefined) return null;
  const seconds = duration + (p.billsInputVideo ? Math.max(0, inputVideoSeconds) : 0);
  return Math.round(seconds * rate * 100) / 100;
}

/** What the browser needs to build its menus (no secrets). */
export function publicModels() {
  return {
    default: DEFAULT_MODEL,
    models: Object.entries(MODELS).map(([id, s]) => ({
      id,
      label: s.label,
      tagline: s.tagline,
      modes: Object.keys(s.endpoints),
      duration: s.duration,
      resolutions: s.resolutions,
      defaultResolution: s.defaultResolution,
      aspects: s.aspects,
      bitrate: s.bitrate,
      limits: s.limits,
      promptRequired: s.promptRequired,
      promptMax: s.promptMax,
      refNeedsVisual: s.refNeedsVisual,
      pricing: s.pricing ?? null,
    })),
  };
}

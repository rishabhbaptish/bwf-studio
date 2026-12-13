# Black & White Films — Studio

A private, Higgsfield-style video generation studio for a small team. People sign in, add
reference images, videos or audio, write a prompt and generate videos through the
[Higgsfield API](https://docs.higgsfield.ai). Each person has a monthly budget, every
generation is logged with its cost, and an admin view shows who spent what.

The Higgsfield API key never reaches the browser. It lives only as a Supabase secret and is used by
an Edge Function relay.

---

## Features

**Creating**
- Models: **Happy Wan** (reference-to-video, up to 45 s), **Seedance 2.5** and **Seedance 2.0**
  (text, start/end frames, or references). Add or change models in one file (`models.ts`).
- References: up to 50 images, 10 videos and 10 audio clips (Happy Wan). Add them with **+**,
  **drag & drop anywhere** on the page, or **Ctrl+V**. They're labelled *Image 1*, *Video 1*… so
  the prompt can refer to them.
- Duration slider, quality (480p draft by default), aspect ratio, audio and bitrate. All of these sit in
  one bar; on small screens, extra options fold into a **Settings** button.
- Live price on the Generate button, computed from Higgsfield's published per-second prices,
  including billed reference-video seconds.
- Gallery with live status (queued → generating → done), hover preview, full-screen viewer,
  download, **Reuse** (load a past video's settings and references), and cancel while queued.

**Running it as a team**
- Email + password login; accounts are created by the admin only. Sessions persist in the browser.
- Per-person **monthly budget** (default $25); generation is blocked once it's reached.
- **Admin tab:** spend per person, budgets, on/off access switch, and all activity this month.
- Finished videos are saved to **Cloudflare R2** (10 GB free, no bandwidth fees), because Higgsfield
  deletes its copies after about 7 days. Auto-saving stops at a 9 GB cap. Anyone can **Unsave** to free
  space, and unsaved videos show an *Expires in Nd* badge.
- Uploaded references are cleared after 14 days (Reuse works until then). Uploads are limited to 50 MB each.
- Failed, blocked or cancelled jobs cost nothing and don't count against budgets.

## How it works

```
Browser (web/index.html)
   │  sign-in ───────────────►  Supabase Auth
   │  uploads references ────►  Supabase Storage (refs/)
   │  { action } + login token
   ▼
Edge Function "api" ── Higgsfield key ──►  api.higgsfield.ai
   │  checks login, access, budget          │
   │  logs every job in "generations"       │  webhook when a job finishes
   ▼                                        ▼
Postgres (profiles, generations)  ◄──  Edge Function "hf-webhook"
                                         re-checks status with Higgsfield and
                                         saves the video to Cloudflare R2
```

Row-level security means each person reads only their own jobs and files; admins read everything.
All writes go through the Edge Functions.

## Project layout

| Path | What it is |
|---|---|
| `web/index.html` | The whole frontend: one file, no build step |
| `web/config.js` | Supabase URL + publishable key (safe to be public) and the app name |
| `supabase/functions/api/` | Relay: `me`, `estimate`, `generate`, `refresh`, `cancel` |
| `supabase/functions/hf-webhook/` | Receives Higgsfield's completion callback |
| `supabase/functions/_shared/models.ts` | Model list, limits, prices, request validation |
| `supabase/functions/_shared/hf.ts` | Higgsfield API client and status/copy logic |
| `supabase/migrations/` | Tables, access rules, storage buckets, triggers |

## Setup

You need a [Supabase](https://supabase.com) project, a Higgsfield API key (Key ID + Secret) with
API balance, and Node.js (for `npx supabase`).

### 1. Database and functions
```powershell
npx supabase login
npx supabase link --project-ref <your-project-ref>
npx supabase db push --remote
npx supabase functions deploy api --no-verify-jwt --remote
npx supabase functions deploy hf-webhook --no-verify-jwt --remote
```
`--no-verify-jwt` is intentional: `api` verifies the login itself, and `hf-webhook` is protected by a token.

### 2. Secrets
In Supabase → **Edge Functions → Secrets**, add:

| Name | Value |
|---|---|
| `HF_KEY_ID` | Higgsfield Key ID |
| `HF_KEY_SECRET` | Higgsfield Key Secret |
| `WEBHOOK_TOKEN` | Any long random string |
| `MAX_ACTIVE_JOBS` | *(optional)* jobs one person can run at once, default 4 |
| `R2_ACCOUNT_ID` | Cloudflare account ID (for saving videos) |
| `R2_ACCESS_KEY_ID` | R2 API token, Access Key ID |
| `R2_SECRET_ACCESS_KEY` | R2 API token, Secret Access Key |
| `R2_BUCKET` | R2 bucket name, e.g. `bwf-videos` |
| `AUTO_KEEP` | *(optional)* `false` = only save videos people mark Save. Default `true` |
| `KEEP_CAP_GB` | *(optional)* stop auto-saving at this size. Default `9` |

**R2 bucket:** Cloudflare → R2 Object Storage → Create bucket (keep it private). Then
*Manage R2 API Tokens* → Create API token → **Object Read & Write**, limited to that bucket.

### 3. Auth
- **Authentication → Sign In / Providers → Email:** turn **off** "Allow new users to sign up".
- **Authentication → Users → Add user:** create each person with a password, and tick *Auto Confirm User*.
- Set display names and make yourself admin in the **SQL Editor**:
  ```sql
  update auth.users
  set raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || '{"display_name": "Your Name"}'
  where email = 'you@example.com';

  update public.profiles set role = 'admin' where email = 'you@example.com';
  ```

### 4. Frontend config
Put your project URL and **publishable/anon** key in `web/config.js`. Never use the `service_role` key there.

### 5. Hosting
The `web/` folder is a static site. **Cloudflare Pages** (works with private repos, free):
Workers & Pages → Create → Pages → Connect to Git → this repo → Framework *None*,
build command *(empty)*, output directory **`web`**. Every push to `main` redeploys.
You can also just open `web/index.html` locally.

To preview the design without signing in, open the page with `#preview` at the end of the URL.
It shows sample data and sends nothing.

## Costs

| Model | 480p | 720p | 1080p |
|---|---|---|---|
| Happy Wan | $0.05/s | $0.10/s | $0.20/s |

Happy Wan charges for output seconds **plus** the length of any reference videos. Image and audio
references are free. Seedance prices come from Higgsfield's `/estimate` endpoint. Tip: draft at 480p, then
use **Reuse** to re-run the best take at a higher quality.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Higgsfield rejected the API key" | Re-check `HF_KEY_ID` / `HF_KEY_SECRET` secrets |
| "API balance may be empty" | Top up the Higgsfield **API** balance (separate from website credits) |
| Login works but bounces back | Run `npx supabase db push --remote` (the grants migration) |
| Nothing loads after a quiet week | Free Supabase projects pause after ~7 days idle: **Restore project** in the dashboard |
| Stuck "In queue" | Higgsfield is busy; the page re-checks every 15 s even if a webhook is missed |

Function logs: Supabase → Edge Functions → `api` / `hf-webhook` → Logs.

## Adding a model

Add an entry to `MODELS` in `supabase/functions/_shared/models.ts` (endpoint per mode, duration
range, resolutions, aspect ratios, reference limits, price), then redeploy `api`. The UI builds its
menus from that list automatically.

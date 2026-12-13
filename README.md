# Studio — private Higgsfield video generator

A Higgsfield-style page for your group, backed by Supabase. The Higgsfield API key
lives only on Supabase as a secret. Each person logs in with their own account, and every
generation is logged with its cost, with a monthly budget per person.

```
web/index.html  ──login──►  Supabase Auth
     │
     └─ action ─►  Edge Function "api"  ── HF key ──►  api.higgsfield.ai
                     │  checks login, budget,              │
                     │  logs to "generations"              │ webhook when done
                     ▼                                     ▼
               Postgres + Storage  ◄── copies video ── Edge Function "hf-webhook"
```

Models: **Happy Wan** (reference-to-video, default), **Seedance 2.5**, **Seedance 2.0**.
Add or change models in `supabase/functions/_shared/models.ts`; the page builds its menus from that file.

---

## One-time setup (≈15 minutes)

### 1. Higgsfield
1. Create an API key in the Higgsfield developer console. You get a **Key ID** and a **Key Secret**.
2. Add funds to the **API balance**. This is separate from website credits.

### 2. Supabase dashboard
1. **Authentication → Sign In / Providers → Email**: keep Email enabled, and turn **off**
   "Allow new users to sign up". Only accounts you create can log in.
2. **Project Settings → API** (or **API Keys**): copy the **Project URL** and the **anon / publishable** key.
   Put both into `web/config.js`. These two are safe to share. Never put the `service_role` key there.

### 3. Deploy (PowerShell, inside this folder)
```powershell
cd "$HOME\seedance-studio"
npx supabase login                                  # opens the browser once
npx supabase link --project-ref YOUR_PROJECT_REF    # the ref is in the project URL
npx supabase db push                                # creates tables, rules, storage buckets

# Secrets: type these yourself, don't paste them into chats.
$token = [guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")
npx supabase secrets set HF_KEY_ID=your_key_id HF_KEY_SECRET=your_key_secret WEBHOOK_TOKEN=$token

npx supabase functions deploy api --no-verify-jwt
npx supabase functions deploy hf-webhook --no-verify-jwt
```
(`--no-verify-jwt` is intended: `api` checks the login itself, and `hf-webhook` is protected by `WEBHOOK_TOKEN`.)

Optional secret: `MAX_ACTIVE_JOBS` (default 4), the number of videos one person can have generating at once.

### 4. Add people
**Authentication → Users → Add user → Create new user**: enter email + password and tick **Auto Confirm User**.
Send each person their email/password. They can change the password from the avatar menu.

### 5. Make yourself admin
**SQL Editor**:
```sql
update public.profiles set role = 'admin' where email = 'you@example.com';
```
Admins get an **Admin** tab with spend per person, budgets (default $25/month each), an on/off
switch per person, and all activity this month. Admins have no budget limit.

### 6. Use it
Double-click `web/index.html`. To give it to friends, send them the `web` folder (`index.html` + `config.js`).
It has no secrets in it. They sign in once and stay signed in on that computer.
Later you can drag the `web` folder onto Netlify Drop or any static host to get a link instead.

### 7. First test (costs about $0.10)
Happy Wan, **Reference** tab, add one image, prompt "slow camera push-in", **2s**, **480p** → Generate.
It should go *In queue → Generating → video*. If Higgsfield rejects something, its exact error shows in a red toast
and in the Admin activity table.

---

## Costs
- Happy Wan (published price): **$0.05/s at 480p, $0.10/s at 720p, $0.20/s at 1080p**, charged on
  output seconds **plus the length of any reference videos**. Image and audio references are free.
  The page shows this price before you click Generate.
- Seedance: priced via Higgsfield's `/estimate` endpoint. If that's unavailable, a rough built-in rate is used, marked "~".
- Failed, blocked (NSFW) and cancelled jobs are not charged and don't count toward budgets.
- Tip: draft at 480p, then use **Reuse** on the best result and re-run it at 720p/1080p.

## Where things are
| Path | What |
|---|---|
| `web/index.html` | The whole frontend (no build step) |
| `web/config.js` | Supabase URL + anon key |
| `supabase/migrations/…_init.sql` | Tables, access rules, storage buckets |
| `supabase/functions/api` | Relay: estimate, generate, refresh, cancel |
| `supabase/functions/hf-webhook` | Receives Higgsfield's "done" callback, saves the video |
| `supabase/functions/_shared/models.ts` | Model list, limits, prices |

## Troubleshooting
- **"Higgsfield rejected the API key"**: re-run `secrets set` with the right Key ID/Secret.
- **"API balance may be empty"**: top up the Higgsfield API balance.
- **Video stuck "In queue" for a long time**: Higgsfield's queue is busy. The page re-checks every 15s, even if the webhook is missed.
- **Function logs**: Supabase dashboard → Edge Functions → `api` / `hf-webhook` → Logs.
- Finished videos are copied into the `outputs` storage bucket, because Higgsfield deletes its copies after about 7 days.

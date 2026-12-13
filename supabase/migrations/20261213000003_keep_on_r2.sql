-- Videos are no longer copied automatically. They play from Higgsfield's link until it
-- expires (~7 days). Only videos someone marks "Keep" are stored, in Cloudflare R2.

alter table public.generations
  add column if not exists hf_expires_at timestamptz,
  add column if not exists kept          boolean not null default false,
  add column if not exists kept_at       timestamptz,
  add column if not exists kept_key      text,     -- object key in the R2 bucket
  add column if not exists kept_bytes    bigint;

-- Best guess for jobs created before this change: Higgsfield's default 7-day retention.
update public.generations
set hf_expires_at = coalesce(completed_at, created_at) + interval '7 days'
where hf_expires_at is null and status = 'completed';

create index if not exists generations_kept on public.generations (kept) where kept;

-- Supabase free plan caps uploads at 50 MB; match it so users get a clear message.
update storage.buckets set file_size_limit = 52428800 where id = 'refs';

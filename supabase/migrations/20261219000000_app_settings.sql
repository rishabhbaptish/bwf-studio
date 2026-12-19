-- App-wide settings (one row). Used for the admin's Higgsfield balance tracker:
-- the API has no balance endpoint, so the admin records the balance at a point in time
-- and the app subtracts Higgsfield's reported usage since then.
create table if not exists public.app_settings (
  id                 int primary key default 1 check (id = 1),
  hf_balance_usd     numeric(12,4),
  hf_balance_set_at  timestamptz,
  updated_at         timestamptz not null default now()
);
insert into public.app_settings (id) values (1) on conflict (id) do nothing;

alter table public.app_settings enable row level security;
-- No policies for browser roles: only the Edge Functions (service role) read or write it.
grant select, insert, update on public.app_settings to service_role;
revoke all on public.app_settings from anon, authenticated;

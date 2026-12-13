-- Seedance Studio: profiles, generation log, storage buckets, access rules.

-- ---------- Profiles (one per login) ----------
create table public.profiles (
  id                 uuid primary key references auth.users on delete cascade,
  email              text,
  display_name       text,
  role               text not null default 'user' check (role in ('user', 'admin')),
  active             boolean not null default true,
  monthly_budget_usd numeric(10,2) not null default 25,
  created_at         timestamptz not null default now()
);

create or replace function public.is_admin()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, display_name)
  values (new.id, new.email, split_part(new.email, '@', 1))
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

alter table public.profiles enable row level security;

create policy "read own profile or admin reads all" on public.profiles
  for select using (id = auth.uid() or public.is_admin());

create policy "admin updates profiles" on public.profiles
  for update using (public.is_admin()) with check (public.is_admin());

-- ---------- Generations (every API job is logged here) ----------
create table public.generations (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users on delete cascade,
  model          text not null,              -- seedance-2.5 | seedance-2.0
  mode           text not null,              -- t2v | i2v | ref
  endpoint       text not null,              -- e.g. bytedance/seedance-2.5/reference-to-video
  prompt         text,
  params         jsonb not null default '{}',-- duration, resolution, aspect_ratio, ...
  media          jsonb not null default '{}',-- storage paths of reference files
  status         text not null default 'submitting',
                 -- submitting | queued | in_progress | completed | failed | nsfw | canceled
  hf_request_id  text unique,
  est_cost_usd   numeric(10,4) not null default 0,
  hf_video_url   text,
  storage_path   text,
  error          text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  completed_at   timestamptz
);

create index generations_user_created on public.generations (user_id, created_at desc);
create index generations_created on public.generations (created_at desc);

alter table public.generations enable row level security;

-- Users read their own jobs, admins read everyone's. All writes go through
-- the edge functions (service role), so there are no insert/update policies.
create policy "read own generations or admin reads all" on public.generations
  for select using (user_id = auth.uid() or public.is_admin());

alter publication supabase_realtime add table public.generations;

-- ---------- Storage ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('refs', 'refs', false, 104857600),       -- reference uploads, 100 MB max
       ('outputs', 'outputs', false, null)        -- finished videos
on conflict (id) do nothing;

create policy "upload own refs" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'refs' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "read own refs" on storage.objects
  for select to authenticated
  using (bucket_id = 'refs' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));

create policy "read own outputs" on storage.objects
  for select to authenticated
  using (bucket_id = 'outputs' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin()));

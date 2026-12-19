-- Shared gallery: every signed-in person can see everyone's videos.
-- Writes still only happen through the Edge Functions (owner/admin checks there).
drop policy if exists "read own generations or admin reads all" on public.generations;
create policy "signed-in users read all generations" on public.generations
  for select to authenticated using (true);

-- Creator names for the gallery without exposing emails, roles or budgets:
-- profiles stay private (own row / admin), this returns only id + display name.
create or replace function public.display_names()
returns table (id uuid, display_name text)
language sql stable security definer set search_path = public
as $$
  select p.id, coalesce(nullif(p.display_name, ''), 'Member') from public.profiles p;
$$;
revoke all on function public.display_names() from public, anon;
grant execute on function public.display_names() to authenticated;

-- Newer Supabase projects don't expose new tables to the API roles automatically.
-- Grant only what the app needs; row-level security still decides which rows.

-- Edge functions (server side, bypasses RLS)
grant usage on schema public to service_role;
grant select, insert, update, delete on public.profiles, public.generations to service_role;

-- Logged-in browser users
grant usage on schema public to authenticated;
grant select on public.profiles, public.generations to authenticated;
-- Admin tab edits only these two columns (RLS: admins only)
grant update (monthly_budget_usd, active) on public.profiles to authenticated;

grant execute on function public.is_admin() to authenticated, service_role;

-- Not-logged-in visitors get nothing.
revoke all on public.profiles, public.generations from anon;

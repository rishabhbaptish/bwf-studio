-- Use the Supabase Auth "Display name" (user metadata) as the source of truth
-- for profiles.display_name. Falls back to the part of the email before "@".
-- Role is NOT taken from metadata: users can edit their own metadata.

create or replace function public.auth_display_name(meta jsonb, email text)
returns text
language sql immutable
as $$
  select coalesce(
    nullif(trim(meta ->> 'display_name'), ''),
    nullif(trim(meta ->> 'full_name'), ''),
    nullif(trim(meta ->> 'name'), ''),
    split_part(email, '@', 1)
  );
$$;

create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, display_name)
  values (new.id, new.email, public.auth_display_name(new.raw_user_meta_data, new.email))
  on conflict (id) do nothing;
  return new;
end;
$$;

create or replace function public.handle_user_updated()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  update public.profiles
  set email = new.email,
      display_name = public.auth_display_name(new.raw_user_meta_data, new.email)
  where id = new.id;
  return new;
end;
$$;

drop trigger if exists on_auth_user_updated on auth.users;
create trigger on_auth_user_updated
  after update of raw_user_meta_data, email on auth.users
  for each row execute function public.handle_user_updated();

-- Sync anyone created before this migration.
update public.profiles p
set display_name = public.auth_display_name(u.raw_user_meta_data, u.email),
    email = u.email
from auth.users u
where u.id = p.id;

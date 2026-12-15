-- Kontakty trenérů i pro server (15. 12. 2026, doplněk k 20261215110000).
--
-- Admin web a API volají teamvys_get_coach_auth_meta se service rolí. Ta nemá auth.uid(),
-- takže funkce serveru vracela vždycky prázdno (a po zpřísnění kontroly chybu) a jméno nebo
-- telefon z registrace se trenérovi, kterému v profilu chybí, nikdy nedoplnily.

create or replace function public.teamvys_get_coach_auth_meta(p_coach_ids text[])
returns table(id text, full_name text, phone text, email text)
language plpgsql
security definer
set search_path to 'public', 'auth'
as $function$
declare
  -- Bez JWT sem dosáhne jen server a SQL (anon nemá EXECUTE).
  v_server boolean := auth.uid() is null;
begin
  if not v_server and public.teamvys_app_role() <> 'admin' then
    raise exception 'Only admin can read auth metadata.' using errcode = '42501';
  end if;

  return query
  select
    u.id::text,
    coalesce(
      nullif(trim(u.raw_user_meta_data->>'name'), ''),
      nullif(trim(u.raw_user_meta_data->>'full_name'), ''),
      u.email::text
    ) as full_name,
    coalesce(
      nullif(trim(u.raw_user_meta_data->>'phone'), ''),
      nullif(trim(u.phone::text), '')
    ) as phone,
    u.email::text
  from auth.users u
  where u.id = any(p_coach_ids::uuid[])
    and exists (
      select 1 from public.coach_profiles cp
      where cp.id = u.id::text
        and (v_server or public.teamvys_actor_in_org(cp.org_id))
    );
end;
$function$;

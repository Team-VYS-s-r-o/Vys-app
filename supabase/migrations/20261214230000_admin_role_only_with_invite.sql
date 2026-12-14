-- Roli admin jde získat jen s pozvánkou v admin_account_invites.
--
-- Díra (ověřeno 14. 12. 2026): trigger na auth.users bral roli z metadat
-- registrace (`data.role`), které si klient vyplní sám. Ochranný trigger na
-- app_profiles kontroloval pozvánku jen když auth.uid() nebylo null — při
-- registraci (GoTrue, bez JWT) je null, takže `role: 'admin'` prošlo a účet
-- byl admin Team VYS nebo klubu z `data.org_id`. Potvrzení e-mailu je vypnuté,
-- přihlášený byl hned.
--
-- Oprava:
--  1. Pozvánka je jednorázová: jakmile ji někdo použil (used_at), nejde ji
--     získat znovu ani po smazání účtu (cizí klíč used_by → null).
--  2. Registrace s `role: 'admin'` bez pozvánky = parent.
--  3. Ochranný trigger hlídá vložení admina i bez auth.uid(), pozvánku páruje
--     na e-mail účtu z auth.users (ne na e-mail, který klient napíše do
--     profilu) a admina dá vždy do organizace z pozvánky.
--  4. Použití pozvánky zapisuje AFTER trigger (při BEFORE INSERT profil ještě
--     neexistuje a used_by na něj má cizí klíč).
-- Důvěryhodné cesty zůstávají: UPDATE bez auth.uid() (server se service rolí,
-- SQL editor) — tak povyšuje admina klubu `provisionOrganization`.

create or replace function public.teamvys_is_admin_email_allowed(p_email text, p_user_id text default null::text)
returns boolean
language sql
security definer
set search_path to 'public'
as $function$
  select exists (
    select 1
    from public.admin_account_invites invite
    where invite.email = lower(trim(coalesce(p_email, '')))
      and invite.active = true
      and (
        invite.used_by = p_user_id
        or (invite.used_by is null and invite.used_at is null)
      )
  );
$function$;

-- Zvenku ji nikdo nevolá; anon by přes ni zjišťoval, čí e-mail je pozvaný.
revoke execute on function public.teamvys_is_admin_email_allowed(text, text) from public, anon, authenticated;

create or replace function public.teamvys_sync_auth_user_profile()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  vys_org uuid := '00000000-0000-4000-8000-000000000001';
  profile_role text := new.raw_user_meta_data ->> 'role';
  profile_name text := coalesce(nullif(trim(new.raw_user_meta_data ->> 'name'), ''), new.email, 'TeamVYS');
  profile_phone text := nullif(trim(coalesce(new.raw_user_meta_data ->> 'phone', '')), '');
  birth_date text := nullif(trim(coalesce(new.raw_user_meta_data ->> 'birthDate', '')), '');
  coach_message text := nullif(trim(coalesce(new.raw_user_meta_data ->> 'coachMessage', '')), '');
  terms_version text := nullif(trim(coalesce(new.raw_user_meta_data ->> 'termsVersion', '')), '');
  meta_org_raw text := nullif(trim(coalesce(new.raw_user_meta_data ->> 'org_id', '')), '');
  meta_org uuid;
  profile_org uuid;
  first_name text;
  last_name text;
begin
  -- OAuth signup without an explicit role: let the app create the profile with
  -- the role the user actually chose. Creating a default here caused parents
  -- registered through Google to end up as participants.
  if profile_role is null or profile_role not in ('participant', 'parent', 'coach', 'admin', 'coordinator') then
    return new;
  end if;

  -- Metadata registrace píše klient. Admin jen s pozvánkou na tenhle e-mail,
  -- jinak běžný rodičovský účet. (Trenér čeká na schválení v coach_profiles,
  -- koordinátor bez řádku v coordinator_profiles nic nesmí.)
  if profile_role = 'admin' and not public.teamvys_is_admin_email_allowed(new.email, new.id::text) then
    profile_role := 'parent';
  end if;

  begin
    meta_org := meta_org_raw::uuid;
  exception when others then
    meta_org := null;
  end;

  if meta_org is not null and exists (select 1 from public.organizations o where o.id = meta_org) then
    profile_org := meta_org;
  else
    profile_org := vys_org;
  end if;

  insert into public.app_profiles (id, role, name, email, phone, bio, org_id, terms_accepted_at, terms_version)
  values (
    new.id::text, profile_role, profile_name, new.email, profile_phone,
    case when profile_role = 'coach' then coach_message else null end,
    profile_org,
    case when terms_version is not null then now() else null end,
    terms_version
  )
  on conflict (id) do update set
    role = excluded.role,
    name = excluded.name,
    email = excluded.email,
    phone = excluded.phone,
    bio = coalesce(excluded.bio, public.app_profiles.bio),
    org_id = coalesce(excluded.org_id, public.app_profiles.org_id),
    terms_accepted_at = coalesce(excluded.terms_accepted_at, public.app_profiles.terms_accepted_at),
    terms_version = coalesce(excluded.terms_version, public.app_profiles.terms_version);

  if profile_role = 'coach' then
    insert into public.coach_profiles (id, org_id, level, xp, next_level_xp, qr_tricks_approved, attendance_logged, bonus_total, assigned_courses)
    values (new.id::text, profile_org, 1, 0, 500, 0, 0, 0, '{}')
    on conflict (id) do nothing;
  elsif profile_role = 'participant' then
    first_name := split_part(profile_name, ' ', 1);
    last_name := nullif(trim(substr(profile_name, length(first_name) + 1)), '');

    insert into public.participants (id, org_id, first_name, last_name, date_of_birth, parent_phone, without_phone, paid_status, active_purchases, level, xp, next_bracelet_xp, bracelet, bracelet_color)
    values (new.id::text, profile_org, coalesce(nullif(first_name, ''), 'Účastník'), coalesce(last_name, 'TeamVYS'), birth_date, profile_phone, profile_phone is null, 'due', '[]'::jsonb, 1, 0, 600, 'Béžová', '#D8C2A3')
    on conflict (id) do nothing;
  end if;

  if terms_version is not null then
    insert into public.legal_consents (subject_type, subject_id, consent_type, version)
    values ('profile', new.id::text, 'terms', terms_version);
  end if;

  return new;
end;
$function$;

-- E-mail, na který se páruje pozvánka: ten z přihlašovacího účtu. E-mail
-- v řádku profilu si klient vyplní sám, bere se jen když profil účet nemá.
create or replace function public.teamvys_admin_invite_email(p_profile_id text, p_profile_email text)
returns text
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  auth_email text;
begin
  if p_profile_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select lower(trim(coalesce(u.email, ''))) into auth_email
    from auth.users u
    where u.id = p_profile_id::uuid;
    if found then
      return auth_email;
    end if;
  end if;
  return lower(trim(coalesce(p_profile_email, '')));
end;
$function$;

revoke execute on function public.teamvys_admin_invite_email(text, text) from public, anon, authenticated;

create or replace function public.teamvys_protect_app_profile_role()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  actor_id text := auth.uid()::text;
  actor_is_admin boolean := false;
  becomes_admin boolean := false;
  invite_email text;
  invite_org uuid;
  invite_ok boolean := false;
begin
  if new.role = 'admin' then
    if tg_op = 'INSERT' then
      becomes_admin := true;
    else
      becomes_admin := old.role is distinct from 'admin';
    end if;
  end if;

  if becomes_admin then
    invite_email := public.teamvys_admin_invite_email(new.id, new.email);
    select invite.org_id into invite_org
    from public.admin_account_invites invite
    where invite.email = invite_email
      and public.teamvys_is_admin_email_allowed(invite_email, new.id);
    invite_ok := found;
  end if;

  if actor_id is null then
    -- Bez JWT: trigger registrace, server se service rolí, SQL editor.
    -- Vložení admina hlídáme i tady (role může pocházet z metadat registrace).
    -- UPDATE je důvěryhodný, tak povyšuje admina klubu provisionOrganization.
    if tg_op = 'INSERT' and becomes_admin then
      if invite_ok then
        new.org_id := invite_org;
      else
        new.role := 'parent';
      end if;
    end if;
    return new;
  end if;

  actor_is_admin := public.teamvys_app_role() = 'admin';

  if new.id <> actor_id and not actor_is_admin then
    raise exception 'Cannot edit another app profile.' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    if becomes_admin then
      if invite_ok then
        new.org_id := invite_org;
      else
        new.role := 'parent';
      end if;
    end if;
    return new;
  end if;

  if not actor_is_admin then
    new.role := old.role;
    return new;
  end if;

  if becomes_admin then
    if not invite_ok then
      raise exception 'Admin account must be invited before promotion.' using errcode = '42501';
    end if;
    new.org_id := invite_org;
  end if;

  return new;
end;
$function$;

-- Zápis „pozvánka použita" až po uložení profilu (used_by → app_profiles.id).
create or replace function public.teamvys_bind_admin_invite()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  invite_email text;
begin
  if new.role is distinct from 'admin' then
    return null;
  end if;
  if tg_op = 'UPDATE' then
    if old.role = 'admin' then
      return null;
    end if;
  end if;

  invite_email := public.teamvys_admin_invite_email(new.id, new.email);

  update public.admin_account_invites invite
  set used_by = new.id,
      used_at = coalesce(invite.used_at, now())
  where invite.email = invite_email
    and invite.active = true
    and (invite.used_by = new.id or (invite.used_by is null and invite.used_at is null));

  return null;
end;
$function$;

revoke execute on function public.teamvys_bind_admin_invite() from public, anon, authenticated;

drop trigger if exists trg_teamvys_bind_admin_invite on public.app_profiles;
create trigger trg_teamvys_bind_admin_invite
after insert or update of role on public.app_profiles
for each row execute function public.teamvys_bind_admin_invite();

-- Trenérské funkce jen pro schváleného trenéra, i když je někdo volá přímo (David 15. 12. 2026).
--
-- Funkce SECURITY DEFINER obcházejí RLS, oprávnění si tedy musí hlídat samy. Čtyři to
-- nedělaly a mohl je volat i nepřihlášený člověk s veřejným klíčem appky:
--   teamvys_scan_digital_pass, teamvys_record_manual_attendance: odepsat dítěti vstup,
--     zapsat docházku a přečíst stav permanentky jen podle jména a místa,
--   teamvys_recalculate_coach_payout: hodiny a sazba trenéra,
--   teamvys_klubicka_leaderboard: jména všech dětí (počet řádků si určoval volající).

-- 1) Kořen: kdo nemá profil, měl roli NULL a kontrola typu `role <> 'admin'` nebo
--    `not teamvys_is_staff()` se pro něj přeskočila (NULL není pravda). Minulo to i
--    teamvys_invite_admin, kde pozvání admina zastavila jen náhodná chyba v jiném řádku.
create or replace function public.teamvys_app_role()
returns text
language sql
security definer
set search_path to 'public'
as $function$
  -- Nikdy NULL, viz pravidla v docs/app-architecture.md (bod 35).
  select coalesce((select role from public.app_profiles where id = auth.uid()::text), '');
$function$;

-- 2) Zápis docházky: těla funkcí beze změny, přibyla jen kontrola na začátku.
CREATE OR REPLACE FUNCTION public.teamvys_scan_digital_pass(p_chip_id text, p_location text, p_holder_name text DEFAULT NULL::text, p_session_id text DEFAULT NULL::text, p_method text DEFAULT 'NFC'::text, p_dry_run boolean DEFAULT false)
 RETURNS TABLE(status text, pass_id text, participant_id text, holder_name text, title text, location text, nfc_chip_id text, total_entries integer, used_entries integer, last_scan_at text, last_scan_place text, remaining_entries integer, bonus_entry_awarded boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  normalized_chip text := public.teamvys_normalize_chip(p_chip_id);
  pass_record public.digital_passes%rowtype;
  scan_text text := to_char(now() at time zone 'Europe/Prague', 'FMDay DD. FMMonth YYYY HH24:MI');
  today_text text := to_char(now() at time zone 'Europe/Prague', 'DD. MM. YYYY');
  today_key text := to_char(now() at time zone 'Europe/Prague', 'YYYY-MM-DD');
  attendance_id text;
  attendee jsonb;
  current_attendees jsonb;
  v_flags jsonb;
  v_membership boolean;
begin
  -- Jen schválený trenér nebo admin. Bez JWT sem dosáhne jen server a SQL (anon nemá EXECUTE).
  if auth.uid() is not null and not public.teamvys_is_staff() then
    raise exception 'Docházku zapisuje jen schválený trenér nebo admin.' using errcode = '42501';
  end if;

  bonus_entry_awarded := false;
  if normalized_chip = '' then
    status := 'unknown-chip';
    return next;
    return;
  end if;

  -- Aktivní = členství v platnosti NEBO permanentka s nevyčerpanými vstupy.
  select * into pass_record
  from public.digital_passes pass
  where (
      (coalesce(pass.pass_kind, 'course') = 'membership' and coalesce(pass.expires_at, '') >= today_key)
      or (coalesce(pass.pass_kind, 'course') <> 'membership' and pass.used_entries < pass.total_entries)
    )
    and (
      pass.location = p_location
      or exists (
        select 1 from public.participants pt
        where pt.id = pass.participant_id
          and p_location = any(coalesce(pt.extra_courses, '{}'::text[]))
      )
    )
    and (
      public.teamvys_normalize_chip(pass.nfc_chip_id) = normalized_chip
      or (p_holder_name is not null and pass.holder_name = p_holder_name)
    )
  order by
    (case when public.teamvys_normalize_chip(pass.nfc_chip_id) = normalized_chip then 0 else 1 end),
    (case when pass.location = p_location then 0 else 1 end),
    pass.created_at asc
  limit 1
  for update;

  if pass_record.id is null then
    if exists (
      select 1 from public.digital_passes pass
      where (
          (coalesce(pass.pass_kind, 'course') = 'membership' and coalesce(pass.expires_at, '') >= today_key)
          or (coalesce(pass.pass_kind, 'course') <> 'membership' and pass.used_entries < pass.total_entries)
        )
        and pass.location <> p_location
        and not exists (
          select 1 from public.participants pt
          where pt.id = pass.participant_id
            and p_location = any(coalesce(pt.extra_courses, '{}'::text[]))
        )
        and (
          public.teamvys_normalize_chip(pass.nfc_chip_id) = normalized_chip
          or (p_holder_name is not null and pass.holder_name = p_holder_name)
        )
    ) then
      status := 'wrong-location';
    elsif exists (
      select 1 from public.digital_passes pass
      where coalesce(pass.pass_kind, 'course') = 'membership'
        and (
          pass.location = p_location
          or exists (
            select 1 from public.participants pt
            where pt.id = pass.participant_id
              and p_location = any(coalesce(pt.extra_courses, '{}'::text[]))
          )
        )
        and (
          public.teamvys_normalize_chip(pass.nfc_chip_id) = normalized_chip
          or (p_holder_name is not null and pass.holder_name = p_holder_name)
        )
    ) then
      status := 'membership-expired';
    elsif exists (
      select 1 from public.digital_passes pass
      where (
          pass.location = p_location
          or exists (
            select 1 from public.participants pt
            where pt.id = pass.participant_id
              and p_location = any(coalesce(pt.extra_courses, '{}'::text[]))
          )
        )
        and (
          public.teamvys_normalize_chip(pass.nfc_chip_id) = normalized_chip
          or (p_holder_name is not null and pass.holder_name = p_holder_name)
        )
    ) then
      status := 'all-passes-used';
    else
      status := 'no-active-pass';
    end if;
    return next;
    return;
  end if;

  v_membership := coalesce(pass_record.pass_kind, 'course') = 'membership';

  if exists (
    select 1
    from public.child_attendance_records record,
         jsonb_array_elements(record.attendees) item
    where record.date_text = today_text
      and record.location = p_location
      and item ->> 'name' = pass_record.holder_name
  ) then
    status := 'already-registered';
    pass_id := pass_record.id;
    participant_id := pass_record.participant_id;
    holder_name := pass_record.holder_name;
    title := pass_record.title;
    location := pass_record.location;
    nfc_chip_id := pass_record.nfc_chip_id;
    total_entries := pass_record.total_entries;
    used_entries := pass_record.used_entries;
    last_scan_at := pass_record.last_scan_at;
    last_scan_place := pass_record.last_scan_place;
    remaining_entries := case when v_membership then -1 else pass_record.total_entries - pass_record.used_entries end;
    return next;
    return;
  end if;

  if p_dry_run then
    status := 'preview';
    pass_id := pass_record.id;
    participant_id := pass_record.participant_id;
    holder_name := pass_record.holder_name;
    title := pass_record.title;
    location := pass_record.location;
    nfc_chip_id := pass_record.nfc_chip_id;
    total_entries := pass_record.total_entries;
    used_entries := pass_record.used_entries;
    last_scan_at := pass_record.last_scan_at;
    last_scan_place := pass_record.last_scan_place;
    remaining_entries := case when v_membership then -1 else pass_record.total_entries - pass_record.used_entries end;
    return next;
    return;
  end if;

  attendance_id := 'children-' || coalesce(p_session_id, 'nfc') || '-' || today_key;

  -- Členství: used_entries jen počítá návštěvy (statistika), nic se nevyčerpává.
  update public.digital_passes
  set used_entries = case when v_membership then pass_record.used_entries + 1 else least(pass_record.used_entries + 1, pass_record.total_entries) end,
      last_scan_at = scan_text,
      last_scan_place = p_location,
      nfc_chip_id = normalized_chip
  where id = pass_record.id
  returning * into pass_record;

  -- Bonusový vstup: jen permanentka na vstupy, právě dočerpaná, vše přes NFC.
  if not v_membership
     and pass_record.used_entries >= pass_record.total_entries
     and pass_record.manual_entries = 0
     and not pass_record.bonus_entry_granted then
    select o.feature_flags into v_flags from public.organizations o where o.id = pass_record.org_id;
    if coalesce((v_flags->>'attendance_nfc_bonus_entry')::boolean, false) then
      update public.digital_passes
      set total_entries = pass_record.total_entries + 1,
          bonus_entry_granted = true
      where id = pass_record.id
      returning * into pass_record;
      bonus_entry_awarded := true;
    end if;
  end if;

  update public.participants
  set attendance_done = attendance_done + 1,
      attendance_total = case when v_membership then attendance_total else greatest(attendance_total, pass_record.total_entries) end,
      active_course = coalesce(active_course, pass_record.location)
  where id = pass_record.participant_id;

  attendee := jsonb_build_object('name', pass_record.holder_name, 'time', to_char(now() at time zone 'Europe/Prague', 'HH24:MI'), 'method', p_method);

  select coalesce(jsonb_agg(item), '[]'::jsonb)
  into current_attendees
  from public.child_attendance_records record,
       jsonb_array_elements(record.attendees) item
  where record.id = attendance_id
    and item ->> 'name' <> pass_record.holder_name;

  insert into public.child_attendance_records (id, session_id, date_text, location, attendees, org_id)
  values (attendance_id, p_session_id, today_text, p_location, jsonb_build_array(attendee), pass_record.org_id)
  on conflict (id) do update set
    session_id = excluded.session_id,
    date_text = excluded.date_text,
    location = excluded.location,
    attendees = coalesce(current_attendees, '[]'::jsonb) || attendee,
    org_id = coalesce(public.child_attendance_records.org_id, excluded.org_id);

  if not v_membership then
    update public.coach_wards
    set entries_left = greatest(pass_record.total_entries - pass_record.used_entries, 0),
        last_attendance = today_text
    where name = pass_record.holder_name
      and p_location = any(locations);
  else
    update public.coach_wards
    set last_attendance = today_text
    where name = pass_record.holder_name
      and p_location = any(locations);
  end if;

  status := 'updated';
  pass_id := pass_record.id;
  participant_id := pass_record.participant_id;
  holder_name := pass_record.holder_name;
  title := pass_record.title;
  location := pass_record.location;
  nfc_chip_id := pass_record.nfc_chip_id;
  total_entries := pass_record.total_entries;
  used_entries := pass_record.used_entries;
  last_scan_at := pass_record.last_scan_at;
  last_scan_place := pass_record.last_scan_place;
  remaining_entries := case when v_membership then -1 else pass_record.total_entries - pass_record.used_entries end;
  return next;
end;
$function$;

CREATE OR REPLACE FUNCTION public.teamvys_record_manual_attendance(p_participant_name text, p_location text, p_session_id text DEFAULT NULL::text)
 RETURNS TABLE(status text, participant_id text, attendance_done integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  participant_record public.participants%rowtype;
  pass_record public.digital_passes%rowtype;
  today_text text := to_char(now() at time zone 'Europe/Prague', 'DD. MM. YYYY');
  today_key text := to_char(now() at time zone 'Europe/Prague', 'YYYY-MM-DD');
  scan_text text := to_char(now() at time zone 'Europe/Prague', 'FMDay DD. FMMonth YYYY HH24:MI');
  normalized_name text := lower(btrim(regexp_replace(coalesce(p_participant_name, ''), '\s+', ' ', 'g')));
  location_slug text;
  attendance_id text;
  attendee jsonb;
  current_attendees jsonb;
  v_flags jsonb;
  v_org_type text;
  v_coins_nfc_only boolean;
  v_membership boolean;
begin
  -- Jen schválený trenér nebo admin. Bez JWT sem dosáhne jen server a SQL (anon nemá EXECUTE).
  if auth.uid() is not null and not public.teamvys_is_staff() then
    raise exception 'Docházku zapisuje jen schválený trenér nebo admin.' using errcode = '42501';
  end if;

  if normalized_name = '' then
    status := 'unknown';
    return next;
    return;
  end if;

  select * into participant_record
  from public.participants p
  where lower(btrim(regexp_replace(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, ''), '\s+', ' ', 'g'))) = normalized_name
    and (
      auth.uid() is null
      or not exists (
        select 1 from public.organization_members m
        where m.profile_id = auth.uid()::text
      )
      or exists (
        select 1 from public.organization_members m
        where m.profile_id = auth.uid()::text
          and m.org_id = p.org_id
      )
    )
  order by (case when p.active_course = p_location then 0 else 1 end), p.created_at asc
  limit 1
  for update;

  if not found then
    status := 'unknown';
    return next;
    return;
  end if;

  select o.feature_flags, o.org_type into v_flags, v_org_type from public.organizations o where o.id = participant_record.org_id;
  -- Klubíčka jen přes NFC platí jen s modulem NFC kartičky. Klub bez modulu
  -- zapisuje docházku jen ručně, takže ruční zápis klubíčka dává.
  -- Chybějící module_nfc = Team VYS zapnuto, cizí klub vypnuto.
  v_coins_nfc_only := coalesce((v_flags->>'attendance_coins_nfc_only')::boolean, false)
    and coalesce((v_flags->>'module_nfc')::boolean, coalesce(v_org_type, 'vys') <> 'external');

  location_slug := lower(regexp_replace(coalesce(p_location, 'bez-lokality'), '[^a-zA-Z0-9]+', '-', 'g'));
  location_slug := btrim(location_slug, '-');
  if location_slug = '' then location_slug := 'bez-lokality'; end if;
  attendance_id := 'children-' || coalesce(nullif(btrim(coalesce(p_session_id, '')), ''), 'manual-' || location_slug) || '-' || today_key;

  if exists (
    select 1
    from public.child_attendance_records record,
         jsonb_array_elements(record.attendees) item
    where record.date_text = today_text
      and record.location = p_location
      and item ->> 'name' = p_participant_name
  ) then
    status := 'already-registered';
    participant_id := participant_record.id;
    attendance_done := participant_record.attendance_done;
    return next;
    return;
  end if;

  if v_coins_nfc_only then
    update public.participants
    set active_course = coalesce(public.participants.active_course, p_location)
    where id = participant_record.id;
    attendance_done := participant_record.attendance_done;
  else
    update public.participants
    set attendance_done = public.participants.attendance_done + 1,
        active_course = coalesce(public.participants.active_course, p_location)
    where id = participant_record.id
    returning public.participants.attendance_done into attendance_done;
  end if;

  attendee := jsonb_build_object(
    'name', p_participant_name,
    'time', to_char(now() at time zone 'Europe/Prague', 'HH24:MI'),
    'method', 'Ručně'
  );

  select coalesce(jsonb_agg(item), '[]'::jsonb)
  into current_attendees
  from public.child_attendance_records record,
       jsonb_array_elements(record.attendees) item
  where record.id = attendance_id
    and item ->> 'name' <> p_participant_name;

  insert into public.child_attendance_records (id, session_id, date_text, location, attendees, org_id)
  values (attendance_id, nullif(btrim(coalesce(p_session_id, '')), ''), today_text, p_location, jsonb_build_array(attendee), participant_record.org_id)
  on conflict (id) do update set
    session_id = excluded.session_id,
    date_text = excluded.date_text,
    location = excluded.location,
    attendees = coalesce(current_attendees, '[]'::jsonb) || attendee,
    org_id = coalesce(public.child_attendance_records.org_id, excluded.org_id);

  -- Aktivní pass: členství v platnosti nebo permanentka s volnými vstupy.
  select * into pass_record
  from public.digital_passes pass
  where (
      (coalesce(pass.pass_kind, 'course') = 'membership' and coalesce(pass.expires_at, '') >= today_key)
      or (coalesce(pass.pass_kind, 'course') <> 'membership' and pass.used_entries < pass.total_entries)
    )
    and pass.participant_id = participant_record.id
    and (
      pass.location = p_location
      or p_location = any(coalesce(participant_record.extra_courses, '{}'::text[]))
    )
  order by (case when pass.location = p_location then 0 else 1 end), pass.created_at asc
  limit 1
  for update;

  if pass_record.id is not null then
    v_membership := coalesce(pass_record.pass_kind, 'course') = 'membership';

    update public.digital_passes
    set used_entries = case when v_membership then pass_record.used_entries + 1 else least(pass_record.used_entries + 1, pass_record.total_entries) end,
        manual_entries = pass_record.manual_entries + 1,
        last_scan_at = scan_text,
        last_scan_place = p_location
    where id = pass_record.id
    returning * into pass_record;

    if not v_membership then
      update public.participants
      set attendance_total = greatest(attendance_total, pass_record.total_entries)
      where id = participant_record.id;

      update public.coach_wards
      set entries_left = greatest(pass_record.total_entries - pass_record.used_entries, 0),
          last_attendance = today_text
      where name = pass_record.holder_name
        and p_location = any(locations);
    else
      update public.coach_wards
      set last_attendance = today_text
      where name = pass_record.holder_name
        and p_location = any(locations);
    end if;
  end if;

  status := 'registered';
  participant_id := participant_record.id;
  return next;
end;
$function$;

-- 3) Žebříček klubíček: jen přihlášený, jen děti z jeho klubu a nejvýš 50 řádků
--    (appka si říká o 20).
create or replace function public.teamvys_klubicka_leaderboard(p_limit integer default 20)
returns table(id text, first_name text, last_name text, attendance_done integer, equipped_mascot_id text)
language sql
stable security definer
set search_path to 'public'
as $function$
  select
    p.id,
    p.first_name,
    p.last_name,
    coalesce(p.attendance_done, 0) as attendance_done,
    coalesce(p.equipped_mascot_id, 'beige-sit') as equipped_mascot_id
  from public.participants p
  where coalesce(p.first_name, '') <> ''
    and p.first_name not like '%@%'
    and exists (
      select 1 from public.organization_members m
      where m.profile_id = auth.uid()::text
        and m.org_id = p.org_id
    )
  order by coalesce(p.attendance_done, 0) desc, p.first_name asc
  limit greatest(1, least(coalesce(p_limit, 20), 50));
$function$;

-- 4) Kdo smí co spustit. Výpočet výplaty volají jen triggery (běží pod vlastníkem).
revoke execute on function public.teamvys_recalculate_coach_payout(text) from public, anon, authenticated;
revoke execute on function public.teamvys_resolve_coach_attendance_rate(text, text, integer) from public, anon, authenticated;

do $$
declare
  fn regprocedure;
begin
  -- Nepřihlášený nemá co dělat v žádné z nich. teamvys_claim_qr_trick a
  -- teamvys_claim_workshop_xp zůstávají: nepřihlášenému samy vrátí 'not-authenticated'
  -- a appka podle toho nabídne přihlášení.
  for fn in
    select p.oid::regprocedure
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in (
        'teamvys_scan_digital_pass', 'teamvys_record_manual_attendance', 'teamvys_klubicka_leaderboard',
        'teamvys_coach_leaderboard', 'teamvys_set_nfc_card_status', 'teamvys_submit_coach_invoice',
        'teamvys_update_coach_payout_details', 'teamvys_approve_coach', 'teamvys_reject_coach',
        'teamvys_delete_coach', 'teamvys_get_coach_auth_meta', 'teamvys_invite_admin',
        'teamvys_update_nfc_settings', 'teamvys_update_org_name'
      )
  loop
    execute format('revoke execute on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated, service_role', fn);
  end loop;
end;
$$;

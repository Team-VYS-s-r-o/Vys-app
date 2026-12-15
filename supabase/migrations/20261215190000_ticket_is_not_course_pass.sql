-- Lístek na workshop nebo tábor není permanentka na kroužek.
--
-- Lístky i permanentky leží v jedné tabulce (digital_passes, druh v pass_kind: course, membership, workshop,
-- camp). Docházka kroužku rozlišovala jen členství, takže lístek brala jako permanentku s volným vstupem:
-- když se workshop konal ve stejné hale jako kroužek, odečetl se lístek a permanentka zůstala plná. Dítě,
-- které mělo lístek jinam, dostalo u čtečky „Permanentka patří na jinou lokalitu".
--
-- Nově docházka kroužku (čtečka, ruční zápis i jeho smazání) zná jen permanentku a členství. Lístek se u vstupu
-- na akci jen ukazuje (POST /api/staff/ticket/scan) a nic se z něj neodečítá.
--
-- Stejná záměna byla při platbě: zaplacený lístek na workshop dítě označil jako platící a místo akce mu zapsal
-- jako kroužek, takže mu zmizela první lekce zdarma. Server to má správně od 12. 12. 2026, tenhle spouštěč ne.

begin;
set local lock_timeout = '4s';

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

  -- Aktivní = členství v platnosti NEBO permanentka s nevyčerpanými vstupy. Lístek na workshop a tábor ne.
  select * into pass_record
  from public.digital_passes pass
  where (
      (coalesce(pass.pass_kind, 'course') = 'membership' and coalesce(pass.expires_at, '') >= today_key)
      or (coalesce(pass.pass_kind, 'course') = 'course' and pass.used_entries < pass.total_entries)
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
          or (coalesce(pass.pass_kind, 'course') = 'course' and pass.used_entries < pass.total_entries)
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
      where coalesce(pass.pass_kind, 'course') in ('course', 'membership')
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

  -- Aktivní pass: členství v platnosti nebo permanentka s volnými vstupy. Lístek na workshop a tábor ne.
  select * into pass_record
  from public.digital_passes pass
  where (
      (coalesce(pass.pass_kind, 'course') = 'membership' and coalesce(pass.expires_at, '') >= today_key)
      or (coalesce(pass.pass_kind, 'course') = 'course' and pass.used_entries < pass.total_entries)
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

CREATE OR REPLACE FUNCTION public.teamvys_remove_child_attendance(p_record_id text, p_child_name text, p_org_id uuid, p_actor_id text DEFAULT NULL::text, p_actor_label text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_record public.child_attendance_records%rowtype;
  v_item jsonb;
  v_rest jsonb;
  v_name text := lower(btrim(regexp_replace(coalesce(p_child_name, ''), '\s+', ' ', 'g')));
  v_method text;
  v_day date;
  v_scan_text text;
  v_children text[];
  v_pass public.digital_passes%rowtype;
  v_participant_id text;
  v_is_last_scan boolean := false;
  v_records integer;
  v_charged integer;
  v_previous_at text;
  v_previous_place text;
  v_flags jsonb;
  v_org_type text;
begin
  select * into v_record
  from public.child_attendance_records r
  where r.id = p_record_id and r.org_id = p_org_id
  for update;

  select item into v_item
  from jsonb_array_elements(coalesce(v_record.attendees, '[]'::jsonb)) item
  where item ->> 'name' = p_child_name
  limit 1;

  if v_item is null then
    return jsonb_build_object('status', 'not-found');
  end if;

  v_method := coalesce(v_item ->> 'method', '');
  if v_record.date_text ~ '^\d{1,2}\.\s*\d{1,2}\.\s*\d{4}$' then
    v_day := to_date(regexp_replace(v_record.date_text, '\s', '', 'g'), 'DD.MM.YYYY');
  end if;
  -- Stejný text, jaký na permanentce nechává sken (a jiný zpětný zápis na serveru).
  v_scan_text := case
    when v_method like 'Zpětně%' then v_record.date_text || ' (zpětný zápis)'
    else to_char(v_day, 'FMDay DD. FMMonth YYYY') || ' ' || (v_item ->> 'time')
  end;

  -- Záznamy drží jen jména. Dvě děti stejného jména v klubu rozliší až permanentka na místě.
  select array_agg(p.id) into v_children
  from public.participants p
  where p.org_id = v_record.org_id
    and lower(btrim(regexp_replace(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, ''), '\s+', ' ', 'g'))) = v_name;

  select pass.* into v_pass
  from public.digital_passes pass
  join public.participants child on child.id = pass.participant_id
  where pass.participant_id = any(v_children)
    and coalesce(pass.pass_kind, 'course') in ('course', 'membership') -- lístek docházka neodečítá, není co vracet
    and pass.used_entries > 0
    and (
      pass.location = v_record.location
      or pass.last_scan_place = v_record.location
      or v_record.location = any(coalesce(child.extra_courses, '{}'::text[]))
      -- Dítě mezitím přešlo na jiný kroužek a permanentka s ním.
      or pass.location = child.active_course
    )
  order by
    (case when pass.last_scan_at = v_scan_text and pass.last_scan_place = v_record.location then 0 else 1 end),
    (case when v_method = 'NFC' and pass.used_entries > pass.manual_entries then 0
          when v_method <> 'NFC' and pass.manual_entries > 0 then 0
          else 1 end),
    (case when pass.location = v_record.location then 0 else 1 end),
    (case when (pass.created_at at time zone 'Europe/Prague')::date <= v_day then 0 else 1 end),
    pass.created_at desc
  limit 1
  for update of pass;

  v_participant_id := coalesce(v_pass.participant_id, (
    select p.id from public.participants p
    where p.id = any(v_children)
    order by (case when p.active_course = v_record.location then 0 else 1 end), p.created_at
    limit 1
  ));

  if v_pass.id is not null then
    v_is_last_scan := coalesce(v_pass.last_scan_at = v_scan_text and v_pass.last_scan_place = v_record.location, false);
    if not v_is_last_scan and v_method <> 'NFC' then
      select count(*) into v_records
      from public.child_attendance_records r
      cross join lateral jsonb_array_elements(r.attendees) item
      where r.org_id = v_record.org_id
        and lower(btrim(regexp_replace(item ->> 'name', '\s+', ' ', 'g'))) = v_name;
      select coalesce(sum(pass.used_entries), 0) into v_charged
      from public.digital_passes pass
      where pass.participant_id = any(v_children)
        and coalesce(pass.pass_kind, 'course') in ('course', 'membership');
      if v_charged < v_records then
        v_pass := null;
      end if;
    end if;
  end if;

  select coalesce(jsonb_agg(entry.item order by entry.ord), '[]'::jsonb) into v_rest
  from jsonb_array_elements(v_record.attendees) with ordinality as entry(item, ord)
  where entry.item ->> 'name' <> p_child_name;

  if v_rest = '[]'::jsonb then
    delete from public.child_attendance_records r where r.id = v_record.id;
  else
    update public.child_attendance_records r set attendees = v_rest where r.id = v_record.id;
  end if;

  if v_pass.id is not null then
    -- „Naposledy načteno" na permanentce se vrátí k předchozí návštěvě.
    if v_is_last_scan then
      select
        case
          when visit.item ->> 'method' like 'Zpětně%' then r.date_text || ' (zpětný zápis)'
          else to_char(visit.day, 'FMDay DD. FMMonth YYYY') || ' ' || (visit.item ->> 'time')
        end,
        r.location
      into v_previous_at, v_previous_place
      from public.child_attendance_records r
      cross join lateral (
        select item, case when r.date_text ~ '^\d{1,2}\.\s*\d{1,2}\.\s*\d{4}$'
          then to_date(regexp_replace(r.date_text, '\s', '', 'g'), 'DD.MM.YYYY') end as day
        from jsonb_array_elements(r.attendees) item
      ) visit
      where r.org_id = v_record.org_id
        and lower(btrim(regexp_replace(visit.item ->> 'name', '\s+', ' ', 'g'))) = v_name
        and visit.day is not null
        and (
          r.location = v_pass.location
          or exists (
            select 1 from public.participants child
            where child.id = v_pass.participant_id
              and r.location = any(coalesce(child.extra_courses, '{}'::text[]))
          )
        )
      order by visit.day desc, visit.item ->> 'time' desc
      limit 1;
    end if;

    update public.digital_passes pass
    set used_entries = pass.used_entries - 1,
        manual_entries = case
          when v_method = 'NFC' then least(pass.manual_entries, pass.used_entries - 1)
          else greatest(pass.manual_entries - 1, 0)
        end,
        last_scan_at = case when v_is_last_scan then v_previous_at else pass.last_scan_at end,
        last_scan_place = case when v_is_last_scan then coalesce(v_previous_place, pass.location) else pass.last_scan_place end
    where pass.id = v_pass.id
    returning * into v_pass;
  end if;

  -- Ruční a zpětný zápis docházku nepřičítá, když klub dává klubíčka jen za kartičku
  -- (klub bez modulu kartiček je u ručního zápisu dává vždycky). Stejně jako při zápisu.
  select o.feature_flags, o.org_type into v_flags, v_org_type
  from public.organizations o where o.id = v_record.org_id;
  if v_method = 'NFC'
     or not coalesce((v_flags ->> 'attendance_coins_nfc_only')::boolean, false)
     or (v_method = 'Ručně' and not coalesce((v_flags ->> 'module_nfc')::boolean, coalesce(v_org_type, 'vys') <> 'external'))
  then
    update public.participants p
    set attendance_done = greatest(p.attendance_done - 1, 0)
    where p.id = v_participant_id;
  end if;

  -- Zpětný zápis rodiči nic neposílá, jeho smazání tedy nesmí vzít oznámení o jiné hodině.
  if v_method in ('NFC', 'Ručně') then
    delete from public.parent_notifications n
    where n.org_id = v_record.org_id
      and n.location = v_record.location
      and n.method = v_method
      and n.text like 'Dítě % dorazilo v pořádku na trénink %'
      and lower(btrim(regexp_replace(n.participant_name, '\s+', ' ', 'g'))) = v_name
      and (n.created_at at time zone 'Europe/Prague')::date = v_day;
  end if;

  insert into public.nfc_scan_log (org_id, coach_id, location, holder_name, status, detail)
  values (
    v_record.org_id, p_actor_id, v_record.location, p_child_name, 'removed',
    concat_ws(' · ', 'Smazal ' || coalesce(p_actor_label, 'server'), v_record.date_text, nullif(v_method, ''), nullif(v_item ->> 'time', '—'),
      case when v_pass.id is not null then 'vstup vrácen' else 'vstup se nevracel' end)
  );

  return jsonb_build_object(
    'status', 'removed',
    'participantId', v_participant_id,
    'dateText', v_record.date_text,
    'location', v_record.location,
    'entryReturned', v_pass.id is not null,
    -- Členství nemá vstupy, jen počítá návštěvy.
    'entriesLeft', case
      when v_pass.id is null or v_pass.pass_kind = 'membership' then null
      else greatest(v_pass.total_entries - v_pass.used_entries, 0)
    end
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.teamvys_sync_paid_purchase_side_effects()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  product_record public.products%rowtype;
  purchase_summary jsonb;
  paid_count integer;
  total_entries integer;
  pass_prefix text;
begin
  if new.status <> 'Zaplaceno' then
    return new;
  end if;

  select * into product_record
  from public.products
  where id = new.product_id;

  if not found then
    return new;
  end if;

  select count(*)::integer into paid_count
  from public.parent_purchases
  where product_id = new.product_id
    and status = 'Zaplaceno';

  update public.products
  set capacity_current = paid_count
  where id = new.product_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'purchaseId', purchase.id,
    'productId', purchase.product_id,
    'type', purchase.type,
    'title', purchase.title,
    'status', case when purchase.status = 'Zaplaceno' then 'Aktivní' else purchase.status end,
    'place', purchase.place,
    'paidAt', purchase.paid_at
  ) order by purchase.created_at desc), '[]'::jsonb)
  into purchase_summary
  from public.parent_purchases purchase
  where purchase.participant_id = new.participant_id
    and purchase.status = 'Zaplaceno';

  -- Z lístku na workshop nebo tábor se místo akce nestane kroužkem dítěte a lístek na workshop z něj nedělá
  -- platící dítě kroužku: zmizela by mu první lekce zdarma. Stejně to dělá server (syncParticipantPaidPurchases).
  update public.participants
  set active_course = case when product_record.type = 'Kroužek' then product_record.place else active_course end,
      next_training = coalesce(product_record.event_date, product_record.expires_at, next_training),
      paid_status = case when product_record.type = 'Workshop' then paid_status else 'paid' end,
      active_purchases = purchase_summary
  where id = new.participant_id;

  total_entries := greatest(coalesce(product_record.entries_total, case when product_record.type = 'Kroužek' then 10 else 1 end), 1);
  pass_prefix := case when product_record.type = 'Kroužek' then 'NFC' else 'QR' end;

  insert into public.digital_passes (
    id,
    participant_id,
    holder_name,
    title,
    location,
    nfc_chip_id,
    total_entries,
    used_entries,
    last_scan_at,
    last_scan_place,
    product_id,
    purchase_id,
    pass_kind,
    expires_at
  ) values (
    'pass-' || new.id,
    new.participant_id,
    new.participant_name,
    case when product_record.type = 'Kroužek' then 'Permanentka ' || total_entries || ' vstupů' else product_record.title || ' · ticket' end,
    product_record.place,
    pass_prefix || '-' || upper(substr(regexp_replace(new.participant_id, '[^a-zA-Z0-9]', '', 'g'), 1, 8)) || '-' || upper(substr(regexp_replace(new.product_id, '[^a-zA-Z0-9]', '', 'g'), 1, 8)),
    total_entries,
    0,
    null,
    product_record.place,
    product_record.id,
    new.id,
    case when product_record.type = 'Kroužek' then 'course' when product_record.type = 'Tábor' then 'camp' else 'workshop' end,
    product_record.expires_at
  )
  on conflict (id) do update set
    participant_id = excluded.participant_id,
    holder_name = excluded.holder_name,
    title = excluded.title,
    location = excluded.location,
    total_entries = excluded.total_entries,
    last_scan_place = excluded.last_scan_place,
    product_id = excluded.product_id,
    purchase_id = excluded.purchase_id,
    pass_kind = excluded.pass_kind,
    expires_at = excluded.expires_at;

  insert into public.parent_payments (id, participant_id, participant_name, title, amount, due_date, status, stripe_ready)
  values ('payment-' || new.id, new.participant_id, new.participant_name, new.title, new.amount, new.paid_at, 'paid', true)
  on conflict (id) do update set
    participant_id = excluded.participant_id,
    participant_name = excluded.participant_name,
    title = excluded.title,
    amount = excluded.amount,
    due_date = excluded.due_date,
    status = excluded.status,
    stripe_ready = excluded.stripe_ready;

  return new;
end;
$function$;

commit;

-- Moduly klubu (12. 12. 2026): vypnutý modul NFC kartičky = docházka jen ručně.
-- Přepínač „klubíčka jen přes NFC" (attendance_coins_nfc_only) proto platí,
-- jen když má klub modul NFC zapnutý. Jinak by děti klubu bez NFC nikdy
-- nedostaly klubíčka. Team VYS beze změny (module_nfc chybí → zapnuto).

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

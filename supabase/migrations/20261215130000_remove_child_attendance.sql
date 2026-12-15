-- Smazání špatného zápisu docházky dítěte (15. 12. 2026).
--
-- Volá jen server: POST /api/staff/child-attendance/remove (admin ve svém klubu kdekoli,
-- koordinátor na místech svého kraje). Vrací zpátky všechno, co udělal sken, ruční i zpětný
-- zápis. V jednom kroku a pod zámkem, aby druhé klepnutí nevrátilo vstup dvakrát:
--   1. dítě zmizí ze záznamu lekce (prázdný záznam se smaže),
--   2. vstup se vrátí na permanentku, ze které se odečetl,
--   3. odečte se docházka, ze které se počítají klubíčka,
--   4. rodiči zmizí „dorazilo v pořádku" — docházka v jeho appce se skládá z těchhle oznámení,
--   5. do nfc_scan_log se zapíše, kdo a co smazal.
--
-- Na kterou permanentku vstup vrátit: záznam lekce si ji nepamatuje. Když poslední načtení na
-- permanentce sedí na minutu s mazaným zápisem, je to ona. Kartička bez platné permanentky zápis
-- neudělá, takže po ní se vrací vždycky. Ruční a zpětný zápis ano (bez permanentky nebo na
-- vyčerpanou se jen zapíše), proto se po nich vrací, jen když má dítě odečteno aspoň tolik
-- vstupů, kolik má zápisů.
--
-- Bonusový vstup za docházku s kartičkou zůstává (dostal by ho znovu po příštím načtení).

create or replace function public.teamvys_remove_child_attendance(
  p_record_id text,
  p_child_name text,
  p_org_id uuid,
  p_actor_id text default null,
  p_actor_label text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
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
      where pass.participant_id = any(v_children);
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

revoke all on function public.teamvys_remove_child_attendance(text, text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.teamvys_remove_child_attendance(text, text, uuid, text, text) to service_role;

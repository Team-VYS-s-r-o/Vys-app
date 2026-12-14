-- Stav NFC kartičky smí měnit jen koordinátor, kterému admin přiřadil kraj.
--
-- Roli coordinator si jde zvolit při registraci (appka to nabízí). Server takového
-- člověka pustí dál až s řádkem v coordinator_profiles, ale tahle RPC se ptala jen
-- na roli — samozvaný koordinátor tak mohl dětem v organizaci měnit stav kartičky
-- (a „ztraceno" posílá rodiči upozornění na poplatek).

create or replace function public.teamvys_is_assigned_coordinator()
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select public.teamvys_app_role() = 'coordinator'
    and exists (
      select 1 from public.coordinator_profiles c
      where c.id = auth.uid()::text
    );
$function$;

CREATE OR REPLACE FUNCTION public.teamvys_set_nfc_card_status(p_participant_id text, p_status text)
 RETURNS TABLE(participant_id text, nfc_card_status text, nfc_card_issued_at timestamp with time zone, nfc_card_returned_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_org uuid;
  v_participant public.participants%rowtype;
  v_fee numeric;
  v_deposit_enabled boolean;
begin
  if not (public.teamvys_is_staff() or public.teamvys_is_assigned_coordinator()) then
    raise exception 'Jen trenér, koordinátor nebo admin může měnit stav NFC kartičky.';
  end if;

  if p_status not in ('none','issued','returned','lost') then
    raise exception 'Neplatný stav NFC kartičky: %', p_status;
  end if;

  select * into v_participant from public.participants p where p.id = p_participant_id;
  if not found then
    raise exception 'Účastník % nenalezen.', p_participant_id;
  end if;
  v_org := v_participant.org_id;
  if not public.teamvys_actor_in_org(v_org) then
    raise exception 'Účastník patří jiné organizaci.';
  end if;

  update public.participants
  set nfc_card_status = p_status,
      nfc_card_issued_at = case
        when p_status = 'issued' then now()
        when p_status = 'none' then null
        else public.participants.nfc_card_issued_at
      end,
      nfc_card_returned_at = case
        when p_status = 'returned' then now()
        when p_status in ('none','issued') then null
        else public.participants.nfc_card_returned_at
      end,
      nfc_fee_paid_at = case when p_status in ('none','issued') then null else public.participants.nfc_fee_paid_at end,
      nfc_fee_payment_intent_id = case when p_status in ('none','issued') then null else public.participants.nfc_fee_payment_intent_id end
  where id = p_participant_id;

  if p_status = 'lost' then
    select coalesce(o.nfc_deposit_fee, 100), coalesce(o.nfc_deposit_enabled, false)
    into v_fee, v_deposit_enabled
    from public.organizations o
    where o.id = v_org;

    if v_deposit_enabled and v_fee > 0 then
      insert into public.parent_notifications (id, participant_name, location, method, text, created_at_text, participant_id, parent_profile_id, org_id)
      values (
        'nfc-lost-' || p_participant_id || '-' || to_char(now() at time zone 'Europe/Prague', 'YYYY-MM-DD'),
        btrim(coalesce(v_participant.first_name, '') || ' ' || coalesce(v_participant.last_name, '')),
        coalesce(v_participant.active_course, ''),
        'NFC kartička',
        'Kartička byla označena jako ztracená. Novou kartičku získáš po zaplacení poplatku ' || trim(to_char(v_fee, 'FM999999')) || ' Kč v sekci Děti.',
        to_char(now() at time zone 'Europe/Prague', 'DD. MM. YYYY HH24:MI'),
        p_participant_id,
        v_participant.parent_profile_id,
        v_org
      )
      on conflict (id) do nothing;
    end if;
  end if;

  return query
  select p.id, p.nfc_card_status, p.nfc_card_issued_at, p.nfc_card_returned_at
  from public.participants p
  where p.id = p_participant_id;
end;
$function$;

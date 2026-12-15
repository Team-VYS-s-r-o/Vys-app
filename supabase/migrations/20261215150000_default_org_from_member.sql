-- Zápisy bez klubu patří klubu přihlášeného, ne vždy Team VYS.
--
-- 43 tabulek mělo u org_id pevnou výchozí hodnotu Team VYS (20260612121000). Appka klub
-- u většiny zápisů neposílá, databáze tak doplnila Team VYS a pravidlo teamvys_org_match
-- zápis členovi jiného klubu odmítlo: trenér se nezapsal na kroužek a jeho docházka
-- (podklad výplaty) zůstala jen v telefonu.
--
-- Bez přihlášení (server, webhooky, registrace) platí dál Team VYS. Nikdo nezískává nová
-- práva: výchozí hodnota jen doplní to, co by appka směla poslat sama.

begin;
set local lock_timeout = '4s';

create or replace function public.teamvys_default_org_id()
returns uuid
language sql
stable
security definer
set search_path to 'public'
as $$
  select coalesce(
    (select org_id from public.app_profiles where id = auth.uid()::text),
    '00000000-0000-4000-8000-000000000001'::uuid
  );
$$;
-- Výchozí hodnotu počítá ten, kdo zapisuje, proto ji musí smět spustit každá role.
grant execute on function public.teamvys_default_org_id() to anon, authenticated, service_role;

do $$
declare
  t text;
begin
  for t in
    select c.table_name
    from information_schema.columns c
    where c.table_schema = 'public'
      and c.column_name = 'org_id'
      and c.column_default like '%00000000-0000-4000-8000-000000000001%'
    order by c.table_name
  loop
    execute format('alter table public.%I alter column org_id set default public.teamvys_default_org_id()', t);
  end loop;
end $$;

-- Sazba trenéra: appka posílá při zápisu na kroužek pevných 500 Kč/h. U jiného klubu
-- platí sazba z jeho nastavení. Pro Team VYS vrací null = nic se nemění.
create or replace function public.teamvys_club_coach_rate(p_org_id uuid)
returns integer
language sql
stable
security definer
set search_path to 'public'
as $$
  select default_coach_hourly_rate
  from public.organizations
  where id = p_org_id
    and id <> '00000000-0000-4000-8000-000000000001'::uuid;
$$;
revoke all on function public.teamvys_club_coach_rate(uuid) from public, anon, authenticated;

create or replace function public.teamvys_coach_session_stamp_org()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if new.org_id is null then
    new.org_id := (select org_id from public.coach_profiles where id = new.coach_id);
  end if;
  if new.org_id is null then
    new.org_id := (select org_id from public.app_profiles where id = new.coach_id);
  end if;
  if new.org_id is null then
    new.org_id := '00000000-0000-4000-8000-000000000001';
  end if;
  -- Trenér klubu si sazbu neurčuje sám.
  if auth.uid()::text = new.coach_id then
    new.hourly_rate := coalesce(public.teamvys_club_coach_rate(new.org_id), new.hourly_rate);
  end if;
  return new;
end;
$$;

create or replace function public.teamvys_apply_coach_attendance_rate()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  new.duration_hours := coalesce(nullif(new.duration_hours, 0), 1);
  new.hourly_rate := public.teamvys_resolve_coach_attendance_rate(new.session_id, new.coach_id, coalesce(new.hourly_rate, 500));
  -- Vlastní docházka trenéra klubu: platí dnešní sazba klubu, i když se zapsal za starší.
  if auth.uid()::text = new.coach_id then
    new.hourly_rate := coalesce(public.teamvys_club_coach_rate(new.org_id), new.hourly_rate);
  end if;
  new.amount := round(new.duration_hours * new.hourly_rate)::integer;
  return new;
end;
$$;

-- Řádek výplaty patří klubu trenéra, i když přepočet spustí server nebo admin.
create or replace function public.teamvys_recalculate_coach_payout(p_coach_id text)
returns public.coach_payouts
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  payout public.coach_payouts%rowtype;
  logged_hours numeric := 0;
  base_amount integer := 0;
  default_rate integer := 500;
  coach_org uuid;
begin
  select coalesce(sum(duration_hours), 0), coalesce(sum(amount), 0)::integer
  into logged_hours, base_amount
  from (
    select duration_hours, amount
    from public.coach_attendance_records
    where coach_id = p_coach_id
    union all
    select duration_hours, amount
    from public.admin_attendance_adjustments
    where coach_id = p_coach_id
  ) payout_source;

  select coalesce(hourly_rate, default_rate), approved_bonuses, pending_bonuses, next_payout, status
  into default_rate, payout.approved_bonuses, payout.pending_bonuses, payout.next_payout, payout.status
  from public.coach_payouts
  where coach_id = p_coach_id
  limit 1;

  select org_id into coach_org from public.coach_profiles where id = p_coach_id;

  payout.id := 'payout-' || p_coach_id || '-current';
  payout.coach_id := p_coach_id;
  payout.org_id := coalesce(coach_org, '00000000-0000-4000-8000-000000000001');
  payout.hourly_rate := coalesce(public.teamvys_club_coach_rate(payout.org_id), default_rate, 500);
  payout.logged_hours := logged_hours;
  payout.base_amount := base_amount;
  payout.approved_bonuses := coalesce(payout.approved_bonuses, 0);
  payout.pending_bonuses := coalesce(payout.pending_bonuses, 0);
  payout.next_payout := coalesce(payout.next_payout, 'Další výplatní termín');
  payout.status := coalesce(payout.status, 'Připraveno k výplatě');
  payout.updated_at := now();

  insert into public.coach_payouts as target (id, coach_id, org_id, hourly_rate, logged_hours, base_amount, approved_bonuses, pending_bonuses, next_payout, status, updated_at)
  values (payout.id, payout.coach_id, payout.org_id, payout.hourly_rate, payout.logged_hours, payout.base_amount, payout.approved_bonuses, payout.pending_bonuses, payout.next_payout, payout.status, payout.updated_at)
  on conflict (id) do update set
    hourly_rate = excluded.hourly_rate,
    logged_hours = excluded.logged_hours,
    base_amount = excluded.base_amount,
    approved_bonuses = excluded.approved_bonuses,
    pending_bonuses = excluded.pending_bonuses,
    next_payout = excluded.next_payout,
    status = excluded.status,
    updated_at = excluded.updated_at
  returning * into payout;

  return payout;
end;
$$;

commit;

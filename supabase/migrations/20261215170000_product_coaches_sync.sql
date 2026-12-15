-- Trenér přiřazený v adminu a trenér zapsaný v aplikaci o sobě vědí.
--
-- Kdo trénuje, stálo na dvou místech: products.coach_ids (přiřazení od admina a koordinátora)
-- a coach_sessions (zápis trenéra v aplikaci). Řádek v coach_sessions přiřazenému trenérovi
-- zakládal jen admin u kroužků, takže koho přiřadil koordinátor nebo kdo dostal workshop, ten
-- v aplikaci nic neviděl. Kdo z kroužku v aplikaci odešel, zůstal v adminu i u rodičů.
--
-- Nově to drží databáze sama, ať píše kdokoli (admin, koordinátor, starší aplikace v telefonu):
--   přiřazení → trénink trenérovi, zrušení → trénink pryč, jiný čas kroužku → jiný čas tréninku,
--   odchod trenéra v aplikaci → pryč i z přiřazení.
--
-- Kdo se zapsal sám, se do products.coach_ids NEPÍŠE: ten sloupec ukazují rodičům appka i web.
-- Admin a koordinátor ho vidí přes teamvys_signed_coaches().

begin;
set local lock_timeout = '4s';

-- Porovnání názvů bez diakritiky, velikosti písmen a interpunkce.
create or replace function public.teamvys_plain_text(p_text text)
returns text
language sql
immutable
set search_path to 'public'
as $$
  select btrim(regexp_replace(
    translate(lower(coalesce(p_text, '')), 'áäčďéěëíľĺňóôöřŕšťúůüýž', 'aacdeeeillnooorrstuuuyz'),
    '[^a-z0-9]+', ' ', 'g'));
$$;

-- „Úterý / Čtvrtek 17:00 - 18:30" → dny {Úterý,Čtvrtek}, začátek 17:00, čas „17:00 - 18:30", 1.5 h.
create or replace function public.teamvys_course_schedule(p_text text, out days text[], out starts text, out time_label text, out hours numeric)
language plpgsql
immutable
set search_path to 'public'
as $$
declare
  v_plain text := public.teamvys_plain_text(p_text);
  v_time text[] := regexp_match(coalesce(p_text, ''), '(\d{1,2}):(\d{2})(?:\s*[-–]\s*(\d{1,2}):(\d{2}))?');
begin
  select coalesce(array_agg(name order by ord), '{}') into days
  from unnest(array['Pondělí', 'Úterý', 'Středa', 'Čtvrtek', 'Pátek', 'Sobota', 'Neděle']) with ordinality as d(name, ord)
  where position(public.teamvys_plain_text(name) in v_plain) > 0;

  hours := 1;
  if v_time is null then return; end if;
  starts := lpad(v_time[1], 2, '0') || ':' || v_time[2];
  time_label := v_time[1] || ':' || v_time[2];
  if v_time[3] is not null then
    time_label := time_label || ' - ' || v_time[3] || ':' || v_time[4];
    hours := greatest(1, trim_scale(round((v_time[3]::int * 60 + v_time[4]::int - v_time[1]::int * 60 - v_time[2]::int) / 60.0, 2)));
  end if;
end;
$$;

-- První den workshopu: „12. 12. 2026", „14. – 15. 2. 2027", „31. 12. – 1. 1. 2027", 2027-02-14.
create or replace function public.teamvys_workshop_first_day(p_text text)
returns date
language plpgsql
immutable
set search_path to 'public'
as $$
declare
  v_iso text := substring(p_text from '\d{4}-\d{2}-\d{2}');
  v_full text[] := regexp_match(p_text, '(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})');
  v_from text[] := regexp_match(p_text, '(\d{1,2})\.\s*(?:(\d{1,2})\.\s*)?(?:[-–—]|až|a)\s*\d{1,2}\.\s*\d{1,2}\.\s*\d{4}');
  v_first date;
  v_day date;
begin
  if v_iso is not null then return v_iso::date; end if;
  if v_full is null then return null; end if;
  v_first := make_date(v_full[3]::int, v_full[2]::int, v_full[1]::int);
  if v_from is null then return v_first; end if;
  v_day := make_date(v_full[3]::int, coalesce(v_from[2], v_full[2])::int, v_from[1]::int);
  return case when v_day > v_first then (v_day - interval '1 year')::date else v_day end;
exception when others then
  return null; -- „32. 13. 2026" není důvod nepustit uložení workshopu
end;
$$;

-- Workshop v kalendáři trenéra: den v týdnu, čas a délka. Bez času platí 10–17 jako v aplikaci.
create or replace function public.teamvys_workshop_plan(p_text text, out day text, out "time" text, out hours numeric)
language plpgsql
immutable
set search_path to 'public'
as $$
declare
  v_plan record;
  v_first date := public.teamvys_workshop_first_day(p_text);
begin
  select * into v_plan from public.teamvys_course_schedule(p_text);
  if v_plan.time_label is null then
    select * into v_plan from public.teamvys_course_schedule('10:00 - 17:00');
  end if;
  day := coalesce((array['Pondělí', 'Úterý', 'Středa', 'Čtvrtek', 'Pátek', 'Sobota', 'Neděle'])[extract(isodow from v_first)::int], 'Sobota');
  "time" := v_plan.time_label;
  hours := v_plan.hours;
end;
$$;

-- Varianta na 15 vstupů („…-15") je tentýž kroužek. Id může na -15 končit i samo (kroužek v 15:00),
-- proto se za variantu bere, jen když základ existuje.
create or replace function public.teamvys_course_base_id(p_product_id text)
returns text
language sql
stable
security definer
set search_path to 'public'
as $$
  select case
    when p_product_id like '%-15' and exists (select 1 from public.products where id = left(p_product_id, -3)) then left(p_product_id, -3)
    else p_product_id
  end;
$$;

-- Patří trénink trenéra (coach_sessions) k tomuhle kroužku nebo workshopu?
create or replace function public.teamvys_coach_row_fits(s public.coach_sessions, p public.products)
returns boolean
language plpgsql
stable
security definer
set search_path to 'public'
as $$
declare
  v_prefix text := 'coach-session-' || s.coach_id || '-';
  v_base text;
  v_row record;
  v_course record;
begin
  if s.org_id is distinct from p.org_id then return false; end if;
  if p.type = 'Workshop' then return s.id = 'coach-workshop-' || s.coach_id || '-' || p.id; end if;
  if p.type is distinct from 'Kroužek' or s.id like 'coach-workshop-%' then return false; end if;

  v_base := public.teamvys_course_base_id(p.id);
  if s.id in (v_prefix || v_base, v_prefix || v_base || '-15') then return true; end if;
  -- Trénink založený přiřazením nese id svého kroužku a k jinému nepatří.
  if exists (select 1 from public.products o where o.id = substr(s.id, length(v_prefix) + 1) and starts_with(s.id, v_prefix) and o.type = 'Kroužek') then return false; end if;

  -- Vlastní zápis v aplikaci zná jen místo, den a čas. Město bývá z products.city i z products.place.
  if public.teamvys_plain_text(s.venue) <> public.teamvys_plain_text(coalesce(nullif(p.venue, ''), p.place)) then return false; end if;
  if public.teamvys_plain_text(s.city) not in (public.teamvys_plain_text(p.city), public.teamvys_plain_text(split_part(p.place, ' · ', 1))) then return false; end if;
  select * into v_row from public.teamvys_course_schedule(s.day || ' ' || s.time);
  select * into v_course from public.teamvys_course_schedule(p.primary_meta);
  return coalesce(v_row.starts = v_course.starts and v_row.days && v_course.days, false);
end;
$$;

-- Přiřazený trenér má kroužek nebo workshop i ve své aplikaci.
create or replace function public.teamvys_ensure_coach_row(p public.products, p_coach_id text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_plan record;
  v_rate integer := coalesce(public.teamvys_club_coach_rate(p.org_id), 500); -- Team VYS nemá sazbu klubu, platí 500
begin
  if not exists (
    select 1 from public.coach_profiles
    where id = p_coach_id and org_id = p.org_id and approval_status not in ('rejected', 'suspended')
  ) then return; end if;

  if not exists (select 1 from public.coach_sessions s where s.coach_id = p_coach_id and public.teamvys_coach_row_fits(s, p)) then
    select * into v_plan from public.teamvys_course_schedule(p.primary_meta);

    if p.type = 'Workshop' then
      insert into public.coach_sessions (id, coach_id, org_id, city, venue, day, time, group_name, duration_hours, hourly_rate)
      select 'coach-workshop-' || p_coach_id || '-' || p.id, p_coach_id, p.org_id, p.city, coalesce(nullif(p.venue, ''), p.place),
        w.day, w.time, 'Workshop:' || p.id, w.hours,
        -- 750 Kč/h za workshop platí jen Team VYS, stejně jako při zápisu v aplikaci.
        case when p.org_id = '00000000-0000-4000-8000-000000000001' then 750 else v_rate end
      from public.teamvys_workshop_plan(p.primary_meta) w
      on conflict (id) do nothing;
      return;
    end if;

    -- Kroužek bez dne nebo času nemá v kalendáři trenéra kam přijít; doplní se s časem.
    if cardinality(v_plan.days) = 0 or v_plan.starts is null then return; end if;
    insert into public.coach_sessions (id, coach_id, org_id, city, venue, day, time, group_name, enrolled, duration_hours, hourly_rate, latitude, longitude)
    values ('coach-session-' || p_coach_id || '-' || public.teamvys_course_base_id(p.id), p_coach_id, p.org_id, p.city, coalesce(nullif(p.venue, ''), p.place),
      v_plan.days[1], v_plan.time_label, coalesce(nullif(p.title, ''), p.place), p.capacity_current, v_plan.hours, v_rate, p.latitude, p.longitude)
    on conflict (id) do nothing;
  end if;

  if p.type = 'Kroužek' then
    update public.coach_profiles
    set assigned_courses = array_append(assigned_courses, p.place)
    where id = p_coach_id and not (p.place = any (assigned_courses));
  end if;
end;
$$;

-- Trenér tu už netrénuje: pryč i z jeho aplikace, ať se zapsal sám, nebo ho někdo přiřadil.
create or replace function public.teamvys_drop_coach_rows(p public.products, p_coach_id text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  delete from public.coach_sessions s
  where s.coach_id = p_coach_id
    and public.teamvys_coach_row_fits(s, p)
    -- Ve stejný čas na stejném místě může být přiřazený i k jinému kroužku.
    and not exists (
      select 1 from public.products o
      where o.type = 'Kroužek' and o.org_id = p.org_id and p_coach_id = any (o.coach_ids)
        and public.teamvys_course_base_id(o.id) <> public.teamvys_course_base_id(p.id)
        and public.teamvys_coach_row_fits(s, o)
    );

  if p.type = 'Kroužek' then
    update public.coach_profiles c
    set assigned_courses = array_remove(c.assigned_courses, p.place)
    where c.id = p_coach_id
      and p.place = any (c.assigned_courses)
      -- Může tu mít ještě jinou hodinu.
      and not exists (
        select 1 from public.coach_sessions s
        where s.coach_id = p_coach_id and s.id not like 'coach-workshop-%' and s.city || ' · ' || s.venue = p.place
      );
  end if;
end;
$$;

create or replace function public.teamvys_sync_product_coaches()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_coach text;
  v_before record;
  v_after record;
begin
  if tg_op = 'DELETE' then
    -- Se zrušeným kroužkem nebo workshopem zmizí i trénink založený přiřazením. Druhá varianta
    -- (10/15 vstupů) nebo nový kroužek na stejném místě a čase ho udrží.
    delete from public.coach_sessions s
    where s.org_id = old.org_id
      and s.id in ('coach-workshop-' || s.coach_id || '-' || old.id, 'coach-session-' || s.coach_id || '-' || old.id,
        'coach-session-' || s.coach_id || '-' || regexp_replace(old.id, '-15$', ''))
      and not exists (select 1 from public.products o where o.org_id = old.org_id and public.teamvys_coach_row_fits(s, o));
    return null;
  end if;

  if new.type = 'Tábor' then return null; end if;

  if tg_op = 'UPDATE' then
    if new.type = 'Workshop' then
      update public.coach_sessions s
      set city = new.city, venue = coalesce(nullif(new.venue, ''), new.place), day = w.day, time = w.time, duration_hours = w.hours
      from public.teamvys_workshop_plan(new.primary_meta) w
      where s.id = 'coach-workshop-' || s.coach_id || '-' || new.id
        and (new.city, new.venue, new.primary_meta) is distinct from (old.city, old.venue, old.primary_meta);
    elsif new.primary_meta is distinct from old.primary_meta then
      select * into v_before from public.teamvys_course_schedule(old.primary_meta);
      select * into v_after from public.teamvys_course_schedule(new.primary_meta);
      if v_after.starts is not null and cardinality(v_after.days) > 0
        and (v_after.days, v_after.time_label) is distinct from (v_before.days, v_before.time_label) then
        update public.coach_sessions s
        set day = case when (public.teamvys_course_schedule(s.day)).days && v_after.days then s.day else v_after.days[1] end,
          time = v_after.time_label,
          duration_hours = v_after.hours
        where s.org_id = new.org_id
          and public.teamvys_coach_row_fits(s, old)
          and not exists (
            select 1 from public.products o
            where o.type = 'Kroužek' and o.org_id = new.org_id
              and public.teamvys_course_base_id(o.id) <> public.teamvys_course_base_id(new.id)
              and public.teamvys_coach_row_fits(s, o)
          );
      end if;
    end if;

    for v_coach in select c from unnest(old.coach_ids) c where not (c = any (new.coach_ids)) loop
      perform public.teamvys_drop_coach_rows(new, v_coach);
    end loop;
  end if;

  foreach v_coach in array new.coach_ids loop
    perform public.teamvys_ensure_coach_row(new, v_coach);
  end loop;
  return null;
end;
$$;

drop trigger if exists teamvys_product_coaches_sync on public.products;
create trigger teamvys_product_coaches_sync
  after insert or delete or update of coach_ids, primary_meta, city, venue on public.products
  for each row execute function public.teamvys_sync_product_coaches();

-- Trenér z kroužku nebo workshopu odešel sám v aplikaci → pryč i z přiřazení. Řádky smazané
-- adminem nebo serverem sem nepatří, ty řeší změna přiřazení.
create or replace function public.teamvys_coach_left_session()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if auth.uid()::text is distinct from old.coach_id then return null; end if;
  update public.products p
  set coach_ids = array_remove(p.coach_ids, old.coach_id)
  where p.org_id = old.org_id
    and old.coach_id = any (p.coach_ids)
    and public.teamvys_coach_row_fits(old, p)
    and not exists (select 1 from public.coach_sessions s where s.coach_id = old.coach_id and public.teamvys_coach_row_fits(s, p));
  return null;
end;
$$;

drop trigger if exists teamvys_coach_session_left on public.coach_sessions;
create trigger teamvys_coach_session_left
  after delete on public.coach_sessions
  for each row execute function public.teamvys_coach_left_session();

-- Kdo u kterého kroužku a workshopu klubu trénuje z vlastního zápisu a nikdo ho nepřiřadil.
create or replace function public.teamvys_signed_coaches(p_org_id uuid)
returns table (product_id text, coach_id text)
language sql
stable
security definer
set search_path to 'public'
as $$
  with courses as materialized (
    select p, regexp_replace(p.id, '-15$', '') as base, public.teamvys_plain_text(coalesce(nullif(p.venue, ''), p.place)) as venue
    from public.products p
    where p.org_id = p_org_id and p.type <> 'Tábor'
  ), trainings as materialized (
    select s, public.teamvys_plain_text(s.venue) as venue
    from public.coach_sessions s
    join public.coach_profiles c on c.id = s.coach_id and c.approval_status = 'approved'
    where s.org_id = p_org_id
  )
  select distinct (c.p).id, (t.s).coach_id
  from courses c
  -- Přesné porovnání je drahé, proto nejdřív stejná hala nebo id kroužku v id tréninku.
  join trainings t on (t.venue = c.venue or strpos((t.s).id, c.base) > 0)
  where not ((t.s).coach_id = any ((c.p).coach_ids))
    and public.teamvys_coach_row_fits(t.s, c.p);
$$;

-- Změna trenérů ze serveru (admin i koordinátor). Ukládá se jen rozdíl, ne celý seznam: kdo se
-- mezitím zapsal nebo koho přiřadil někdo jiný, zůstane. Obě varianty kroužku (10/15 vstupů) naráz.
create or replace function public.teamvys_change_product_coaches(p_product_id text, p_add text[], p_remove text[])
returns text[]
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_product public.products%rowtype;
  v_ids text[];
  v_coach text;
begin
  select * into v_product from public.products where id = p_product_id;
  if not found then raise exception 'Produkt nenalezen.' using errcode = 'P0002'; end if;
  v_ids := array[v_product.id];
  if v_product.type = 'Kroužek' then
    v_ids := array[public.teamvys_course_base_id(v_product.id), public.teamvys_course_base_id(v_product.id) || '-15'];
  end if;
  perform 1 from public.products where id = any (v_ids) order by id for update;

  update public.products p
  set coach_ids = (
    select coalesce(array_agg(c order by ord), '{}')
    from (
      select c, min(ord) as ord
      from unnest(p.coach_ids || coalesce(p_add, '{}')) with ordinality as u(c, ord)
      where not (c = any (coalesce(p_remove, '{}')))
      group by c
    ) kept
  )
  where p.id = any (v_ids) and p.org_id = v_product.org_id
    and (p.coach_ids && coalesce(p_remove, '{}') or not (p.coach_ids @> coalesce(p_add, '{}')));

  -- Kdo se zapsal sám, v coach_ids nebyl a spouštěč o něm neví.
  foreach v_coach in array coalesce(p_remove, '{}') loop
    perform public.teamvys_drop_coach_rows(v_product, v_coach);
  end loop;

  return (select coach_ids from public.products where id = v_product.id);
end;
$$;

revoke all on function
  public.teamvys_plain_text(text),
  public.teamvys_course_schedule(text),
  public.teamvys_workshop_first_day(text),
  public.teamvys_workshop_plan(text),
  public.teamvys_course_base_id(text),
  public.teamvys_coach_row_fits(public.coach_sessions, public.products),
  public.teamvys_ensure_coach_row(public.products, text),
  public.teamvys_drop_coach_rows(public.products, text),
  public.teamvys_sync_product_coaches(),
  public.teamvys_coach_left_session(),
  public.teamvys_signed_coaches(uuid),
  public.teamvys_change_product_coaches(text, text[], text[])
from public, anon, authenticated;
grant execute on function
  public.teamvys_signed_coaches(uuid),
  public.teamvys_change_product_coaches(text, text[], text[])
to service_role;

-- Svěřenci z workshopu: trenér čte nákupy workshopu, i když se na něj zapsal sám v aplikaci.
alter policy "parent_purchases assigned coach read" on public.parent_purchases
using (
  teamvys_is_approved_coach((auth.uid())::text)
  and teamvys_org_match(org_id)
  and (
    exists (
      select 1 from products p
      where p.id = parent_purchases.product_id and (auth.uid())::text = any (p.coach_ids)
    )
    or exists (
      select 1 from products p
      join coach_sessions s on s.id = 'coach-workshop-' || (auth.uid())::text || '-' || p.id and s.coach_id = (auth.uid())::text
      where p.id = parent_purchases.product_id and p.type = 'Workshop'
    )
  )
);

-- Dorovnání: koho dřív přiřadil koordinátor, ten kroužek v aplikaci nemá.
select public.teamvys_ensure_coach_row(p, c)
from public.products p, unnest(p.coach_ids) c
where p.type = 'Kroužek';

commit;

-- Ceník 22. 12. 2026: verze zdarma + plná verze s balíčky podle počtu aktivních dětí.
-- plan: 'free' | 'full_100' | 'full_300' | 'full_600' | 'full_custom' (dohoda, nastavuje Team VYS).
alter table public.organizations
  add column if not exists plan text not null default 'free',
  add column if not exists plan_interval text,
  add column if not exists plan_child_limit integer,
  add column if not exists stripe_subscription_id text,
  add column if not exists plan_cancel_at timestamptz,
  add column if not exists plan_payment_failed_at timestamptz,
  add column if not exists plan_limit_notified_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'organizations_plan_check') then
    alter table public.organizations
      add constraint organizations_plan_check check (plan in ('free', 'full_100', 'full_300', 'full_600', 'full_custom'));
  end if;
end $$;

-- Team VYS je vlastník platformy: plná verze bez limitu.
update public.organizations set plan = 'full_custom' where subscription_status = 'exempt' and plan = 'free';

-- Aktivní dítě = dítě se zaplaceným nákupem v klubu za posledních 180 dní.
-- Vrací počet aktivních dětí klubu a jestli je mezi nimi dané dítě (to smí platit dál i u plného klubu).
create or replace function public.teamvys_org_child_usage(p_org uuid, p_participant text default null)
returns table(active_children integer, participant_active boolean)
language sql
stable
security definer
set search_path = public
as $$
  with active as (
    select distinct participant_id
    from public.parent_purchases
    where org_id = p_org
      and status = 'Zaplaceno'
      and participant_id is not null
      and created_at > now() - interval '180 days'
  )
  select (select count(*)::integer from active),
         (p_participant is not null and exists (select 1 from active where participant_id = p_participant));
$$;

revoke all on function public.teamvys_org_child_usage(uuid, text) from public, anon, authenticated;
grant execute on function public.teamvys_org_child_usage(uuid, text) to service_role;

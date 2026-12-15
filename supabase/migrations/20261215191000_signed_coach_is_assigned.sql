-- Trenér, který se zapsal v aplikaci, je u kroužku vidět i rodičům a na webu.
--
-- Dosud se vlastní zápis (coach_sessions) do products.coach_ids schválně nepsal, protože odtud jména berou
-- appka rodičů i web. David to 15. 12. 2026 rozhodl opačně: kdo tam trénuje, toho mají rodiče vidět.
-- U deseti kroužků z šestnácti totiž neviděli nikoho.
--
-- Zápis schváleného trenéra ho teď rovnou přiřadí, odchod v aplikaci ho zase odebere (to už uměl
-- teamvys_coach_left_session). teamvys_signed_coaches() zůstává pro výjimku: zapsal se dřív, než kroužek
-- na tom místě a čase vznikl, nebo ještě nebyl schválený.

begin;
set local lock_timeout = '4s';

create or replace function public.teamvys_coach_signed_session()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not exists (
    select 1 from public.coach_profiles where id = new.coach_id and approval_status = 'approved'
  ) then return null; end if;

  -- Stejné pořadí zamykání jako teamvys_change_product_coaches, ať se zápis nepotká se změnou v adminu.
  perform 1 from public.products p
  where p.org_id = new.org_id and p.type in ('Kroužek', 'Workshop')
    and not (new.coach_id = any (p.coach_ids))
    and public.teamvys_coach_row_fits(new, p)
  order by p.id
  for update;

  -- Obě varianty kroužku (10/15 vstupů) naráz, trénink sedí na obě.
  update public.products p
  set coach_ids = array_append(p.coach_ids, new.coach_id)
  where p.org_id = new.org_id and p.type in ('Kroužek', 'Workshop')
    and not (new.coach_id = any (p.coach_ids))
    and public.teamvys_coach_row_fits(new, p);
  return null;
end;
$$;

revoke all on function public.teamvys_coach_signed_session() from public, anon, authenticated;

drop trigger if exists teamvys_coach_session_signed on public.coach_sessions;
create trigger teamvys_coach_session_signed
  after insert on public.coach_sessions
  for each row execute function public.teamvys_coach_signed_session();

-- Dorovnání: kdo už zapsaný je, toho rodiče uvidí hned. Přiřazení zůstávají první, zapsaní podle jména za nimi.
select public.teamvys_change_product_coaches(signed.product_id, signed.coaches, '{}')
from (
  select s.product_id, array_agg(s.coach_id order by a.name, s.coach_id) as coaches
  from public.organizations o
  cross join lateral public.teamvys_signed_coaches(o.id) s
  join public.app_profiles a on a.id = s.coach_id
  group by s.product_id
) signed;

commit;

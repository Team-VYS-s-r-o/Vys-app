-- SMS kredit klubů (13. 12. 2026): SMS cizích organizací odcházejí přes naši bránu
-- (BulkGate, účet Team VYS) a klub za ně platí předplaceným kreditem.
--
--  - 1 kredit = 1 SMS do 160 znaků bez diakritiky; delší zpráva (do 306 znaků) = 2 kredity.
--  - Zůstatek = součet `delta`. Nákup a dar přičítají, odeslání odečítá, nedoručené
--    (brána odmítla) se vrací řádkem `refund`.
--  - Zapisuje jen server (service role). Admin klubu svůj kredit jen čte.
--  - Team VYS kredit nemá — bránu platí přímo, v knize se neobjevuje.

create table if not exists public.org_sms_ledger (
  id text primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  delta integer not null check (delta <> 0),
  kind text not null check (kind in ('purchase', 'grant', 'send', 'refund')),
  note text,
  amount_czk numeric(10,2),
  created_by uuid,
  created_at timestamptz not null default now()
);

create index if not exists org_sms_ledger_org_idx on public.org_sms_ledger (org_id, created_at desc);

alter table public.org_sms_ledger enable row level security;

revoke all on public.org_sms_ledger from anon, authenticated;
grant select on public.org_sms_ledger to authenticated;
grant all on public.org_sms_ledger to service_role;

drop policy if exists "admin read own sms ledger" on public.org_sms_ledger;
create policy "admin read own sms ledger" on public.org_sms_ledger
  for select to authenticated
  using (public.teamvys_app_role() = 'admin' and public.teamvys_org_match(org_id));

-- Odečtení kreditu před odesláním. Zámek na organizaci, aby dvě souběžná odeslání
-- neutratila tentýž kredit. Vrací nový zůstatek, nebo -1, když kredit nestačí.
create or replace function public.teamvys_sms_spend(p_org uuid, p_credits integer, p_id text, p_note text, p_by uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_balance integer;
begin
  if p_credits is null or p_credits <= 0 then
    raise exception 'p_credits must be positive';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('org_sms:' || p_org::text, 0));
  select coalesce(sum(delta), 0) into v_balance from public.org_sms_ledger where org_id = p_org;
  if v_balance < p_credits then
    return -1;
  end if;
  insert into public.org_sms_ledger (id, org_id, delta, kind, note, created_by)
  values (p_id, p_org, -p_credits, 'send', p_note, p_by);
  return v_balance - p_credits;
end;
$$;

revoke all on function public.teamvys_sms_spend(uuid, integer, text, text, uuid) from public, anon, authenticated;
grant execute on function public.teamvys_sms_spend(uuid, integer, text, text, uuid) to service_role;

-- Zůstatek jedním dotazem (PostgREST vrací nejvýš 1000 řádků, součet v klientu by časem lhal).
create or replace function public.teamvys_sms_balance(p_org uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(delta), 0)::integer from public.org_sms_ledger where org_id = p_org;
$$;

revoke all on function public.teamvys_sms_balance(uuid) from public, anon, authenticated;
grant execute on function public.teamvys_sms_balance(uuid) to service_role;

-- Předplatná organizace (13. 12. 2026): pravidelné platby klubu (nástroje, telefon,
-- domény…), které se samy počítají do výdajů ve Financích adminu.
--
-- Jak se počítají (logika je v adminu, src/lib/org-subscriptions.ts):
--  - měsíční = každý měsíc od started_month, roční = jednou ročně ve stejném měsíci;
--  - nejdéle do ended_month a jen do posledního potvrzeného měsíce (confirmed_through)
--    plus jedna další platba „na dobrou víru" — admin se každý měsíc zeptá, jestli
--    předplatné pořád běží, aby se zrušená služba nepočítala donekonečna;
--  - nahraná faktura stejného dodavatele (supplier_match) nahradí za svůj měsíc odhad.

create table if not exists public.org_subscriptions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (btrim(name) <> ''),
  supplier_match text,
  amount numeric(12,2) not null check (amount > 0),
  period text not null default 'monthly' check (period in ('monthly', 'yearly')),
  billing_day smallint check (billing_day between 1 and 31),
  started_month text not null check (started_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  ended_month text check (ended_month is null or ended_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  confirmed_through text not null check (confirmed_through ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists org_subscriptions_org_idx on public.org_subscriptions (org_id);

alter table public.org_subscriptions enable row level security;

revoke all on public.org_subscriptions from anon;
grant select, insert, update, delete on public.org_subscriptions to authenticated;
grant all on public.org_subscriptions to service_role;

drop policy if exists "admin manage org subscriptions" on public.org_subscriptions;
create policy "admin manage org subscriptions" on public.org_subscriptions
  for all to authenticated
  using (public.teamvys_app_role() = 'admin' and public.teamvys_org_match(org_id))
  with check (public.teamvys_app_role() = 'admin' and public.teamvys_org_match(org_id));

-- Výchozí oprávnění schématu přidávají i TRUNCATE/REFERENCES/TRIGGER — admin je nepotřebuje.
revoke truncate, references, trigger on public.org_subscriptions from authenticated;

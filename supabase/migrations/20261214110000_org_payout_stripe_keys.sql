-- Výplaty trenérům ze Stripu klubu (14. 12. 2026).
--
-- Team VYS platí trenéry ze svého Stripu: jeho účet je sám „platforma“ a trenéři jsou
-- jeho podúčty. Klub to má mít stejně a přes Team VYS ty peníze jít nemají. Stripe ale
-- nedovolí platformě sáhnout na zůstatek připojeného účtu klubu, takže server musí
-- u výplat vystupovat přímo jako klub — jeho vlastním klíčem. Klíč vkládá správce klubu
-- v adminu (Nastavení → Výplaty trenérům).
--
-- Tabulka je zvlášť a bez policy: klíč nesmí být v `organizations`, kterou čtou členové klubu.

create table if not exists public.org_payout_stripe_keys (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  secret_key text not null,
  key_hint text not null,
  stripe_account_id text,
  updated_by uuid,
  updated_at timestamptz not null default now()
);

alter table public.org_payout_stripe_keys enable row level security;
revoke all on public.org_payout_stripe_keys from anon, authenticated;
grant all on public.org_payout_stripe_keys to service_role;
-- Bez policy: čte a zapisuje jen server (service role).

-- Platby klubů přes Stripe Connect, e-maily klubu a pozvánky zdarma (14. 12. 2026).
--
--  - Klub si Stripe propojí tlačítkem v adminu (připojený účet s plným dashboardem,
--    přímé platby). Server pro to potřebuje jedno tajemství webhooku pro připojené
--    účty — založí si ho sám a uloží do `platform_secrets`, kam klient nevidí.
--  - `organizations.email_settings`: jméno odesílatele, adresa pro odpovědi a podpis
--    e-mailů, které rodičům chodí za klub. Nastavuje správce klubu v adminu.
--  - `org_invites`: pozvánky, na které se klub zaregistruje zdarma a bez karty.

create table if not exists public.platform_secrets (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.platform_secrets enable row level security;
revoke all on public.platform_secrets from anon, authenticated;
grant all on public.platform_secrets to service_role;
-- Bez policy: čte a zapisuje jen server (service role).

create table if not exists public.org_invites (
  code text primary key check (code ~ '^[A-Z0-9]{6,24}$'),
  note text,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  used_at timestamptz,
  used_org_id uuid references public.organizations(id) on delete set null
);

alter table public.org_invites enable row level security;
revoke all on public.org_invites from anon, authenticated;
grant all on public.org_invites to service_role;
-- Bez policy: pozvánky spravuje jen server pro super admina.

alter table public.organizations
  add column if not exists email_settings jsonb not null default '{}'::jsonb;

-- AI asistent v adminu: záznam dotazů (kdo, co se ptal, které nástroje a návrhy z toho vznikly, spotřeba).
-- Slouží k dennímu limitu na klub a k dohledání, proč asistent odpověděl špatně.
-- Čte a zapisuje jen server (service role); bez politik se k němu z aplikace nikdo nedostane.
create table if not exists public.admin_assistant_log (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  profile_id text,
  question text not null,
  reply text,
  tools text[] not null default '{}',
  actions text[] not null default '{}',
  model text,
  input_tokens integer,
  output_tokens integer,
  duration_ms integer,
  error text,
  created_at timestamptz not null default now()
);

create index if not exists admin_assistant_log_org_created_idx on public.admin_assistant_log (org_id, created_at desc);

alter table public.admin_assistant_log enable row level security;
revoke all on public.admin_assistant_log from anon, authenticated;

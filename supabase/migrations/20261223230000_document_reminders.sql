-- Upomínky na dokumenty, které rodič doplňuje až po zaplacení (tábor: zdravotní dotazník,
-- prohlášení k odchodu). Jeden řádek = jedna odeslaná upomínka; id `<nákup>:<fáze>` hlídá,
-- aby stejná fáze neodešla dvakrát. Zapisuje a čte jen server (service role).
create table if not exists public.document_reminders (
  id text primary key,
  purchase_id text not null,
  participant_id text,
  parent_profile_id text,
  org_id uuid not null,
  stage text not null,
  missing text[] not null default '{}',
  sent_to text,
  sent_at timestamptz not null default now()
);

create index if not exists document_reminders_purchase_idx on public.document_reminders (purchase_id, sent_at desc);

alter table public.document_reminders enable row level security;
revoke all on public.document_reminders from anon, authenticated;

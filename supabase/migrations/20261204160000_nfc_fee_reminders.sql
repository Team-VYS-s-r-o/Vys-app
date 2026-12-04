-- Upomínky za nevrácenou NFC kartičku (4. 12. 2026).
-- Admin v sekci NFC kartičky → „Mají zaplatit" pošle rodiči upomínku do aplikace
-- (zvoneček = parent_broadcasts + parent_broadcast_recipients, push) a volitelně SMS.
-- Každé odeslání se zapíše sem, aby admin u dítěte viděl, kdy a čím šla poslední.
-- Automatické zprávy serveru (začátek odpočtu / vypršení lhůty) mají deterministické
-- id 'auto-<druh>-<dítě>-<den startu odpočtu>' → každá odejde jen jednou za cyklus.
-- Dřív je server zapisoval do parent_notifications s method 'NFC kartička', což
-- check constraint (jen 'NFC' / 'Ručně') odmítal → rodičům nikdy nic nepřišlo.

create table if not exists public.nfc_fee_reminders (
  id text primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  participant_id text references public.participants(id) on delete set null,
  parent_profile_id text references public.app_profiles(id) on delete set null,
  kind text not null check (kind in ('manual', 'auto-countdown', 'auto-overdue')),
  broadcast_id uuid references public.parent_broadcasts(id) on delete set null,
  pushed integer not null default 0,
  sms_sent boolean not null default false,
  sent_by text references public.app_profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists nfc_fee_reminders_participant_idx
  on public.nfc_fee_reminders (participant_id, created_at desc);

alter table public.nfc_fee_reminders enable row level security;

-- Číst smí jen admin své organizace; zapisuje výhradně server (service role).
drop policy if exists "nfc_fee_reminders admin read" on public.nfc_fee_reminders;
create policy "nfc_fee_reminders admin read" on public.nfc_fee_reminders
  for select to authenticated
  using (public.teamvys_app_role() = 'admin' and public.teamvys_org_match(org_id));

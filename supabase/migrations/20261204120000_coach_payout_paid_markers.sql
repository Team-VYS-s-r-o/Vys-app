-- Výplaty trenérů: každý zaplacený záznam docházky si pamatuje měsíc výplaty (4. 12. 2026).
-- Dřív server bral záznamy podle created_at v měsíci výplaty a celý součet schválených
-- bonusů (coach_payouts.approved_bonuses) přičítal ke KAŽDÉ výplatě znovu → zpětné
-- zápisy a bonusy by se platily dvakrát. Server teď počítá měsíc tréninku a nevyplacené
-- záznamy (paid_period_key is null); vyplacený bonus drží admin_coach_payout_transfers.bonus_amount.

alter table public.coach_attendance_records add column if not exists paid_period_key text;
alter table public.admin_attendance_adjustments add column if not exists paid_period_key text;
alter table public.admin_coach_payout_transfers add column if not exists bonus_amount integer not null default 0;

create index if not exists coach_attendance_records_unpaid_idx
  on public.coach_attendance_records (coach_id) where paid_period_key is null;

-- Značku výplaty smí měnit jen server (service role) — trenér si upsertem z appky
-- nesmí záznam „odznačit" a nechat si ho zaplatit znovu.
create or replace function public.teamvys_guard_paid_period_key()
returns trigger
language plpgsql
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and current_user not in ('postgres', 'supabase_admin') then
    if tg_op = 'INSERT' then
      new.paid_period_key := null;
    elsif new.paid_period_key is distinct from old.paid_period_key then
      new.paid_period_key := old.paid_period_key;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists coach_attendance_records_guard_paid_period on public.coach_attendance_records;
create trigger coach_attendance_records_guard_paid_period
  before insert or update on public.coach_attendance_records
  for each row execute function public.teamvys_guard_paid_period_key();

drop trigger if exists admin_attendance_adjustments_guard_paid_period on public.admin_attendance_adjustments;
create trigger admin_attendance_adjustments_guard_paid_period
  before insert or update on public.admin_attendance_adjustments
  for each row execute function public.teamvys_guard_paid_period_key();

-- Doplnění podle toho, co skutečně odešlo: výplaty do 4. 12. 2026 počítal server
-- ze záznamů s created_at v měsíci výplaty.
update public.coach_attendance_records car
set paid_period_key = t.period_key
from public.admin_coach_payout_transfers t
where t.coach_id = car.coach_id
  and t.status in ('paid', 'pending')
  and car.paid_period_key is null
  and car.created_at >= (t.period_start::text || 'T00:00:00Z')::timestamptz
  and car.created_at <= (t.period_end::text || 'T23:59:59.999Z')::timestamptz;

-- Karolína Ryšková: výplata za říjen 2026 (500 Kč) vzala částku z adminu, protože její
-- jediný říjnový trénink (17. 10.) byl zapsaný až 9. 11. → ten záznam je zaplacený v říjnu.
update public.coach_attendance_records
set paid_period_key = '2026-10'
where id = 'coord-att-eda3adb0-1794261579099' and paid_period_key is null;

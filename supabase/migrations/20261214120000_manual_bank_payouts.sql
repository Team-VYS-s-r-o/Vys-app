-- Výplata trenérovi zaplacená ručně převodem z banky (14. 12. 2026, zadal David).
-- Hlavní cesta zůstává Stripe. Když David výjimečně pošle peníze z banky sám, admin
-- měsíc jen odškrtne: řádek s mode = 'bank_transfer', bez Stripe údajů.
--
--  - `paid_record_ids`: které záznamy docházky výplata zaplatila. Vrácení odškrtnutí
--    uvolní přesně je a nic jiného — v měsíci můžou být i záznamy označené dřív jinak
--    (říjen 2026 u trenérů na fakturu).

alter table public.admin_coach_payout_transfers
  drop constraint if exists admin_coach_payout_transfers_mode_check;
alter table public.admin_coach_payout_transfers
  add constraint admin_coach_payout_transfers_mode_check check (mode in ('connect_transfer', 'bank_transfer'));

alter table public.admin_coach_payout_transfers alter column stripe_account_id drop not null;
alter table public.admin_coach_payout_transfers
  drop constraint if exists admin_coach_payout_transfers_stripe_account_check;
alter table public.admin_coach_payout_transfers
  add constraint admin_coach_payout_transfers_stripe_account_check check (mode <> 'connect_transfer' or stripe_account_id is not null);

alter table public.admin_coach_payout_transfers add column if not exists paid_record_ids text[];

-- Vrácení odškrtnutí v jedné transakci: řádek výplaty zmizí a docházka se vrátí mezi
-- nevyplacenou. Výplaty odeslané přes Stripe se nedotkne (vrací false).
create or replace function public.teamvys_undo_bank_payout(p_coach_id text, p_period_key text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_record_ids text[];
begin
  delete from public.admin_coach_payout_transfers
  where coach_id = p_coach_id and period_key = p_period_key and mode = 'bank_transfer'
  returning coalesce(paid_record_ids, '{}') into v_record_ids;
  if not found then
    return false;
  end if;

  update public.coach_attendance_records
  set paid_period_key = null
  where coach_id = p_coach_id and paid_period_key = p_period_key and id = any(v_record_ids);

  update public.admin_attendance_adjustments
  set paid_period_key = null
  where coach_id = p_coach_id and paid_period_key = p_period_key and id = any(v_record_ids);

  return true;
end;
$$;

revoke all on function public.teamvys_undo_bank_payout(text, text) from public, anon, authenticated;
grant execute on function public.teamvys_undo_bank_payout(text, text) to service_role;

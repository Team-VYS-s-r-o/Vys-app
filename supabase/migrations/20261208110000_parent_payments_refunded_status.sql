-- Server při stornu (aplikace i webhook charge.refunded) zapisuje parent_payments.status = 'refunded',
-- ale check constraint znal jen paid/due/overdue → zápis tiše selhal a vrácená platba zůstala „paid".
alter table public.parent_payments drop constraint if exists parent_payments_status_check;
alter table public.parent_payments
  add constraint parent_payments_status_check
  check (status = any (array['paid'::text, 'due'::text, 'overdue'::text, 'refunded'::text]));

-- Dorovnání plateb, jejichž nákup už je stornovaný.
update public.parent_payments pay
set status = 'refunded'
from public.parent_purchases pp
where pay.id = 'payment-' || pp.id
  and pp.status = 'Stornováno'
  and pay.status = 'paid';

-- Konec vlastních Stripe klíčů klubů (14. 12. 2026).
--
-- Tajný klíč klubu ležel v `organizations` a přes RLS „organizations member read“
-- ho mohl přečíst každý člen klubu (rodič, trenér). Nikdy v něm nic nebylo —
-- jediná organizace je Team VYS a ta jede přes klíč z prostředí serveru.
-- Kluby se nově propojují přes Stripe Connect (`stripe_connect_account_id`),
-- takže sloupce mizí úplně.

do $$
begin
  if exists (
    select 1 from public.organizations
    where stripe_secret_key is not null or stripe_publishable_key is not null or stripe_webhook_secret is not null
  ) then
    raise exception 'Některá organizace má uložené Stripe klíče — nejdřív je převést na Stripe Connect.';
  end if;
end $$;

alter table public.organizations
  drop column if exists stripe_secret_key,
  drop column if exists stripe_publishable_key,
  drop column if exists stripe_webhook_secret;

-- Telefon cinká tomu, kdo je v něm přihlášený.
--
-- Když se na stejném telefonu přihlásil jiný účet (rodič → správce klubu, sourozenci, půjčený
-- telefon), appka zkusila přepsat řádek s tokenem, ale pravidlo „každý jen své řádky“ jí to
-- potichu odmítlo: oznámení dál chodila starému účtu a novému žádná. Token patří telefonu, ne
-- člověku, takže při registraci nového účtu starý řádek se stejným tokenem mizí.
--
-- Oprava je v databázi, aby platila i pro appky, které už v telefonech jsou.

create or replace function public.teamvys_push_token_takeover()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Token si každý zapisuje jen na sebe (hlídá pravidlo tabulky), tak se i cizí řádek maže jen tehdy.
  if new.profile_id = auth.uid()::text then
    delete from public.push_tokens
     where token = new.token
       and profile_id is distinct from new.profile_id;
  end if;
  return new;
end;
$$;

revoke all on function public.teamvys_push_token_takeover() from public, anon, authenticated;

drop trigger if exists push_tokens_takeover on public.push_tokens;
create trigger push_tokens_takeover
  before insert on public.push_tokens
  for each row execute function public.teamvys_push_token_takeover();

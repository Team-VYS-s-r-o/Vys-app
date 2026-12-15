-- Po odhlášení telefon přestane cinkat (David 15. 12. 2026).
--
-- Adresa telefonu pro oznámení (push_tokens) po odhlášení zůstávala, takže telefon dál
-- ukazoval oznámení účtu, který v něm byl, včetně textu zpráv z chatu. Řádek se proto váže
-- na přihlášení (auth.sessions): odhlášení relaci smaže a token zmizí s ní. Totéž platí pro
-- smazaný účet a odhlášení ze všech zařízení po změně hesla.
--
-- Hlídá to databáze, aby to platilo i pro appky, které už v telefonech jsou: token se znovu
-- zapisuje při každém otevření appky a číslo relace je v přihlašovacím JWT.

alter table public.push_tokens
  add column if not exists session_id uuid references auth.sessions (id) on delete cascade;

create index if not exists push_tokens_session_id_idx on public.push_tokens (session_id);

comment on column public.push_tokens.session_id is
  'Přihlášení, ze kterého telefon token zapsal (doplňuje trigger z JWT). Odhlášením řádek zmizí. Prázdné = zapsáno před 15. 12. 2026 a nespárováno.';

create or replace function public.teamvys_push_token_session()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Zápis z appky. Bez JWT (SQL, server) se vazba nemění.
  if auth.uid() is not null then
    new.session_id := nullif(auth.jwt() ->> 'session_id', '')::uuid;
  end if;
  return new;
end;
$$;

revoke all on function public.teamvys_push_token_session() from public, anon, authenticated;

drop trigger if exists push_tokens_session on public.push_tokens;
create trigger push_tokens_session
  before insert or update on public.push_tokens
  for each row execute function public.teamvys_push_token_session();

-- Telefony zapsané dřív: spárovat s přihlášením, ze kterého token přišel. Relace z appky
-- (ne z prohlížeče), která v době zápisu existovala a naposledy si token obnovila nejvýš
-- hodinu před ním. Jen když taková je právě jedna; zbytek se spáruje při otevření appky.
with candidates as (
  select t.token, s.id as session_id, count(*) over (partition by t.token) as matches
  from public.push_tokens t
  join auth.sessions s on s.user_id::text = t.profile_id
  where t.session_id is null
    and coalesce(s.user_agent, '') !~* 'mozilla'
    and s.created_at <= t.updated_at + interval '1 minute'
    and coalesce(s.refreshed_at at time zone 'UTC', s.created_at) >= t.updated_at - interval '65 minutes'
)
update public.push_tokens t
set session_id = c.session_id
from candidates c
where c.token = t.token and c.matches = 1;

-- Účet, který není přihlášený vůbec nikde: token je pozůstatek po odhlášení.
delete from public.push_tokens t
where t.session_id is null
  and not exists (select 1 from auth.sessions s where s.user_id::text = t.profile_id);

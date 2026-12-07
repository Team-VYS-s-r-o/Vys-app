-- Příchod dítěte na trénink: volí rodič v aplikaci u dítěte (dlaždice Doprovod).
--   parent      = přivede rodič / dospělý
--   alone       = přijde samo
--   afterschool = trenér si dítě před tréninkem vyzvedne ve školní družině
-- NULL = rodič zatím nevybral (appka ho k výběru vyzve, trenér vidí „neuvedeno").
-- Odchod zůstává v `departure_mode` (parent / alone / authorized).
alter table public.participants add column if not exists arrival_mode text;

do $$
begin
  alter table public.participants drop constraint if exists participants_arrival_mode_check;
  alter table public.participants add constraint participants_arrival_mode_check
    check (arrival_mode is null or arrival_mode in ('parent', 'alone', 'afterschool'));
end $$;

comment on column public.participants.arrival_mode is 'Jak dítě přichází na trénink: parent | alone | afterschool (vyzvednout v družině); NULL = neuvedeno.';

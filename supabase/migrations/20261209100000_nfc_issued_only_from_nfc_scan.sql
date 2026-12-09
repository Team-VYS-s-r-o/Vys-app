-- Kartičku jako vydanou označí jen zápis PŘES KARTIČKU (method = 'NFC').
-- Dřív to dělal každý zápis docházky včetně ručního a zpětného: dítě, které kartičku nikdy
-- nedostalo, pak bylo vedené jako „má kartičku" a po skončení permanentky by mu běžela lhůta
-- na vrácení a záloha 100 Kč (Ondřej Černý, Blansko 8. 12. 2026).
create or replace function teamvys_mark_nfc_issued_from_attendance()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  update participants p
     set nfc_card_status = 'issued',
         nfc_card_issued_at = coalesce(p.nfc_card_issued_at, now())
   from (
     select distinct lower(btrim(a->>'name')) as name
     from jsonb_array_elements(coalesce(new.attendees, '[]'::jsonb)) a
     where btrim(coalesce(a->>'name', '')) <> ''
       and a->>'method' = 'NFC'
   ) att
  where lower(btrim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, ''))) = att.name
    and p.org_id is not distinct from new.org_id
    -- Jedno dítě = jedna kartička: stav se nikdy nepřepisuje, jen se poprvé
    -- založí. Vrácené / ztracené / proplacené zůstávají, jak jsou.
    and coalesce(p.nfc_card_status, 'none') = 'none';
  return new;
end;
$$;

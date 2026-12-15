-- Trenér je trenérem až po schválení adminem, i pro databázi (David 15. 12. 2026).
--
-- Roli „trenér“ si člověk při registraci vybírá sám a má čekat na schválení
-- (coach_profiles.approval_status). Ochranný trigger ale hlídal jen UPDATE: kdo si účet
-- založil mimo appku, mohl vložit vlastní řádek rovnou se stavem 'approved' a viděl děti,
-- docházku i dokumenty. Zneužité to není, všech 18 schválených trenérů schválil admin.
-- Pár pravidel se navíc ptalo jen na roli, takže je splnil i neschválený trenér.
--
-- Koordinátora se to netýká: bez řádku v coordinator_profiles (zakládá ho admin přiřazením
-- kraje) žádné pravidlo ani adresa na serveru nic nepustí.

-- 1) Vlastní trenérský profil vzniká vždy jako žádost.
create or replace function public.teamvys_protect_coach_approval_fields()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  -- Bez JWT (server se service rolí, SQL, trigger registrace) a admin schvalovat smí.
  if auth.uid() is null or public.teamvys_app_role() = 'admin' then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.approval_status := 'pending';
    new.approval_requested_at := now();
    new.approved_at := null;
    new.approved_by := null;
    new.rejected_at := null;
    new.rejected_by := null;
    new.rejection_reason := null;
    return new;
  end if;

  new.approval_status := old.approval_status;
  new.approval_requested_at := old.approval_requested_at;
  new.approved_at := old.approved_at;
  new.approved_by := old.approved_by;
  new.rejected_at := old.rejected_at;
  new.rejected_by := old.rejected_by;
  new.rejection_reason := old.rejection_reason;
  return new;
end;
$function$;

drop trigger if exists trg_teamvys_protect_coach_approval_fields on public.coach_profiles;
create trigger trg_teamvys_protect_coach_approval_fields
  before insert or update on public.coach_profiles
  for each row execute function public.teamvys_protect_coach_approval_fields();

-- 2) Pravidla, kterým stačila role, chtějí schváleného trenéra nebo admina.

-- Živá poloha trenérů na mapě míst.
alter policy coach_live_locations_select on public.coach_live_locations
  using (public.teamvys_is_staff() and public.teamvys_org_match(org_id));
alter policy coach_live_locations_insert on public.coach_live_locations
  with check (coach_id = auth.uid()::text and public.teamvys_is_staff() and public.teamvys_org_match(org_id));
alter policy coach_live_locations_update on public.coach_live_locations
  using (coach_id = auth.uid()::text and public.teamvys_is_staff() and public.teamvys_org_match(org_id))
  with check (coach_id = auth.uid()::text and public.teamvys_is_staff() and public.teamvys_org_match(org_id));

-- Místa na trénink přidává jen trenér nebo admin.
alter policy spots_insert on public.training_spots
  with check (auth.uid() = added_by and public.teamvys_is_staff() and public.teamvys_org_match(org_id));

-- Tréninkové hry trenérů.
alter policy "coach_training_games coach read" on public.coach_training_games
  using (public.teamvys_is_staff() and public.teamvys_org_match(org_id));
alter policy "coach_training_games coach insert" on public.coach_training_games
  with check (created_by = auth.uid()::text and public.teamvys_is_staff() and public.teamvys_org_match(org_id));
alter policy "coach_training_game_ratings coach read" on public.coach_training_game_ratings
  using (public.teamvys_is_staff() and public.teamvys_org_match(org_id));
alter policy "coach_training_game_ratings own insert" on public.coach_training_game_ratings
  with check (coach_id = auth.uid()::text and public.teamvys_is_staff() and public.teamvys_org_match(org_id));
alter policy "coach_training_game_favorites own insert" on public.coach_training_game_favorites
  with check (coach_id = auth.uid()::text and public.teamvys_is_staff() and public.teamvys_org_match(org_id));

-- 3) Deník přiložených čipů (jména dětí, místo, číslo čipu) četl a psal kdokoli přihlášený.
--    Zapisuje ho jen skener trenéra, číst ho z appky nepotřebuje nikdo (slouží k dohledání
--    chyb přes SQL). Řádek z appky nemá org_id, proto se klub nekontroluje.
drop policy if exists nfc_scan_log_read on public.nfc_scan_log;
alter policy nfc_scan_log_insert on public.nfc_scan_log
  with check (public.teamvys_is_staff());

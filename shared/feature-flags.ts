// Multi-tenant feature flags — mirrors organizations.feature_flags (jsonb).
// Canonical key list lives in supabase/migrations/20260612120000 (VYS seed)
// and server/server.js provisionOrganizationFromCheckout (external defaults).
// Tři stejné kopie: Vys-app/shared, aplikacevys.cz/shared, vys-aplikace/lib — měnit všechny.

export const VYS_ORG_ID = '00000000-0000-4000-8000-000000000001';

export type OrgType = 'vys' | 'external';

export type FeatureFlagKey =
  | 'participant_wristbands'
  | 'participant_trick_xp'
  | 'participant_vys_leaderboard'
  | 'participant_spots_map'
  | 'participant_vys_quest_map'
  | 'participant_tutorials'
  | 'trainer_workshop_registration'
  | 'trainer_qr_codes'
  | 'trainer_spots'
  | 'trainer_leaderboard_qr_xp'
  | 'trainer_camps'
  | 'shared_arenas'
  | 'shared_mascots'
  | 'shared_attendance_quest_map'
  | 'shared_leaderboard'
  // Hra pro děti: souboj maskotů, denní automat, kamarádi, výhry, HUD trofejí a
  // granulí. Jede všem organizacím — admin si odměny i cestu nastaví sám.
  | 'shared_game'
  // Koordinátor smí zapsat trenérům zapomenutou docházku (admin může vypnout).
  | 'coordinator_forgotten_attendance'
  // Koordinátor vidí hodnocení tréninků od trenérů (admin může vypnout).
  | 'coordinator_training_ratings'
  // Koordinátor vidí porovnání návštěvnosti kroužků svého kraje (admin může vypnout).
  | 'coordinator_attendance_stats'
  // Ruční zápis docházky nepřidá dítěti klubíčka — motivace nosit NFC kartičku.
  | 'attendance_coins_nfc_only'
  // Rodič dostane e-mail, když dítě přišlo bez NFC kartičky a zapsalo se ručně.
  | 'attendance_forgot_card_email'
  // Permanentka odchozená celá přes NFC dostane jeden bonusový vstup zdarma.
  | 'attendance_nfc_bonus_entry'
  // AI průzkum města pro koordinátory (Claude s webovým vyhledáváním, měsíční limit).
  | 'coordinator_city_research'
  // ── Moduly klubu (admin → Nastavení → Moduly). Vypnutí jen schová UI,
  // data v DB zůstávají a po zapnutí se vrátí ve stejném stavu.
  // Koordinátoři a kraje: sekce Koordinátoři, krajské pohledy, kraj u produktu.
  | 'module_coordinators'
  // NFC kartičky: sekce NFC kartičky a NFC motivace, čtečka u trenéra, záloha.
  // Vypnuto = docházka jen ručně.
  | 'module_nfc'
  // Chat: rodič ↔ trenér svého dítěte a rodič ↔ podpora klubu. Zapnutý všem,
  // klub si ho může vypnout (zprávy se nemažou, jen se schovají).
  | 'module_chat'
  // První lekce zdarma: nové dítě dostane v appce lístek s QR. Zapnutá všem;
  // vypnutí znamená, že nové QR nevzniknou, už vydaná platí dál.
  | 'module_free_lesson'
  // Plná verze (placený balíček, dohoda s Team VYS nebo Team VYS sám). Bez ní
  // běží klub ve verzi zdarma: jen základ, bez modulů. Píše ho jen server.
  | 'plan_full';

export type FeatureFlags = Record<FeatureFlagKey, boolean> & { org_type: OrgType };

export const VYS_FEATURE_FLAGS: FeatureFlags = {
  org_type: 'vys',
  participant_wristbands: true,
  participant_trick_xp: true,
  participant_vys_leaderboard: true,
  participant_spots_map: true,
  participant_vys_quest_map: true,
  participant_tutorials: true,
  trainer_workshop_registration: true,
  trainer_qr_codes: true,
  trainer_spots: true,
  trainer_leaderboard_qr_xp: true,
  trainer_camps: true,
  shared_arenas: true,
  shared_mascots: true,
  shared_attendance_quest_map: true,
  shared_leaderboard: true,
  shared_game: true,
  coordinator_forgotten_attendance: true,
  coordinator_training_ratings: true,
  coordinator_attendance_stats: true,
  attendance_coins_nfc_only: true,
  attendance_forgot_card_email: true,
  attendance_nfc_bonus_entry: true,
  coordinator_city_research: true,
  module_coordinators: true,
  module_nfc: true,
  module_chat: true,
  module_free_lesson: true,
  plan_full: true,
};

export const EXTERNAL_FEATURE_FLAGS: FeatureFlags = {
  org_type: 'external',
  participant_wristbands: false,
  participant_trick_xp: false,
  participant_vys_leaderboard: false,
  participant_spots_map: false,
  participant_vys_quest_map: false,
  participant_tutorials: false,
  trainer_workshop_registration: false,
  trainer_qr_codes: false,
  trainer_spots: false,
  trainer_leaderboard_qr_xp: false,
  trainer_camps: true,
  // Nový klub začíná s jednoduchým profilem dítěte (bez hry), bez koordinátorů
  // a bez NFC. Zapne si je v adminu nebo už při registraci.
  shared_arenas: false,
  shared_mascots: false,
  shared_attendance_quest_map: false,
  shared_leaderboard: false,
  shared_game: false,
  coordinator_forgotten_attendance: true,
  coordinator_training_ratings: true,
  coordinator_attendance_stats: true,
  attendance_coins_nfc_only: false,
  attendance_forgot_card_email: false,
  attendance_nfc_bonus_entry: false,
  coordinator_city_research: false,
  module_coordinators: false,
  module_nfc: false,
  module_chat: true,
  module_free_lesson: true,
  // Nový klub začíná zdarma; plnou verzi zapíná server (Nastavení → Předplatné).
  plan_full: false,
};

/** Parse a raw feature_flags jsonb value; unknown/missing keys fall back to org-type defaults. */
export function parseFeatureFlags(raw: unknown, orgType?: string | null): FeatureFlags {
  const type: OrgType = orgType === 'external' ? 'external' : 'vys';
  const defaults = type === 'external' ? EXTERNAL_FEATURE_FLAGS : VYS_FEATURE_FLAGS;
  if (!raw || typeof raw !== 'object') return defaults;

  const source = raw as Record<string, unknown>;
  const flags = { ...defaults };
  for (const key of Object.keys(defaults) as Array<keyof FeatureFlags>) {
    if (key === 'org_type') continue;
    const value = source[key];
    if (typeof value === 'boolean') flags[key] = value;
  }
  return flags;
}

// ── Moduly klubu ────────────────────────────────────────────────────────────
// Klub si sám vybere, co potřebuje (registrace → admin Nastavení → Moduly).
// Kód se jednotlivým klubům neupravuje, rozdíly jdou jen přes tyhle přepínače.
// Vypnutí modulu nic nemaže ani nemění v datech, jen schová jeho UI.

/**
 * Profil dítěte v appce — jedna volba se třemi stavy, protože arény, Cesta
 * odměn i trofeje stojí na trofejích ze souboje a do souboje se vchází z arén:
 * - `simple`  Jednoduchý: přehled, docházka, permanentka.
 * - `rewards` Herní: navíc klubíčka za docházku, bedny s maskoty, žebříček.
 * - `game`    Herní + hra: navíc souboj maskotů, arény, Cesta odměn, trofeje,
 *             automat, kamarádi a výhry.
 */
export type ChildProfileMode = 'simple' | 'rewards' | 'game';

export const CHILD_PROFILE_MODES: ChildProfileMode[] = ['simple', 'rewards', 'game'];

export type ChildProfileFlagKey = 'shared_mascots' | 'shared_leaderboard' | 'shared_game' | 'shared_arenas' | 'shared_attendance_quest_map';

export const CHILD_PROFILE_FLAGS: Record<ChildProfileMode, Record<ChildProfileFlagKey, boolean>> = {
  simple: { shared_mascots: false, shared_leaderboard: false, shared_game: false, shared_arenas: false, shared_attendance_quest_map: false },
  rewards: { shared_mascots: true, shared_leaderboard: true, shared_game: false, shared_arenas: false, shared_attendance_quest_map: false },
  game: { shared_mascots: true, shared_leaderboard: true, shared_game: true, shared_arenas: true, shared_attendance_quest_map: true },
};

export function childProfileMode(flags: Pick<FeatureFlags, ChildProfileFlagKey>): ChildProfileMode {
  if (flags.shared_game || flags.shared_arenas) return 'game';
  if (flags.shared_mascots || flags.shared_leaderboard) return 'rewards';
  return 'simple';
}

export type OrgModules = {
  coordinators: boolean;
  nfc: boolean;
  childProfile: ChildProfileMode;
  camps: boolean;
  workshops: boolean;
  chat: boolean;
  freeLesson: boolean;
};

export type OrgModuleKey = keyof OrgModules;

/** Minimum pro nový klub, když v registraci na nic neodpoví. */
export const DEFAULT_NEW_CLUB_MODULES: OrgModules = {
  coordinators: false,
  nfc: false,
  childProfile: 'simple',
  camps: true,
  workshops: false,
  chat: true,
  freeLesson: true,
};

export function orgModules(flags: FeatureFlags): OrgModules {
  return {
    coordinators: flags.module_coordinators,
    nfc: flags.module_nfc,
    childProfile: childProfileMode(flags),
    camps: flags.trainer_camps,
    workshops: flags.trainer_workshop_registration,
    chat: flags.module_chat,
    freeLesson: flags.module_free_lesson,
  };
}

/**
 * Klíče feature_flags, které daný stav modulů nastaví. Parkourový obsah Team VYS
 * (`participant_*`, `trainer_qr_codes`, `trainer_spots`, `trainer_leaderboard_qr_xp`)
 * tu záměrně není — cizí klub ho nezapne.
 */
export function moduleFeatureFlags(modules: Partial<OrgModules>): Partial<Record<FeatureFlagKey, boolean>> {
  const patch: Partial<Record<FeatureFlagKey, boolean>> = {};
  if (typeof modules.coordinators === 'boolean') patch.module_coordinators = modules.coordinators;
  if (typeof modules.nfc === 'boolean') patch.module_nfc = modules.nfc;
  if (modules.childProfile && CHILD_PROFILE_FLAGS[modules.childProfile]) Object.assign(patch, CHILD_PROFILE_FLAGS[modules.childProfile]);
  if (typeof modules.camps === 'boolean') patch.trainer_camps = modules.camps;
  if (typeof modules.workshops === 'boolean') patch.trainer_workshop_registration = modules.workshops;
  if (typeof modules.chat === 'boolean') patch.module_chat = modules.chat;
  if (typeof modules.freeLesson === 'boolean') patch.module_free_lesson = modules.freeLesson;
  return patch;
}

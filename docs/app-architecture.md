# Architektura platformy VYS

> **Stav k 16. 10. 2026.** Tenhle soubor popisuje **realitu**, ne plán. Předchozí verze (z 5/2026)
> popisovala zamýšlené rozdělení serveru na `routes/` a `services/`, které nikdy nevzniklo.
> Když něco změníš strukturálně, aktualizuj i tohle.

---

## 1. Tři repozitáře, jedna databáze

| # | Repo | Co to je | Běží na |
|---|---|---|---|
| 1 | `~/Documents/GitHub/Vys-app` | Express API + veřejný web teamvys.cz + Supabase migrace | `server-psi-ochre-40.vercel.app`, `teamvys.cz` |
| 2 | `~/Desktop/aplikacevys.cz` | Admin web + landing + právní dokumenty | `aplikacevys.cz` |
| 3 | `~/Desktop/vys-aplikace` | Expo appka (rodič / dítě / trenér / koordinátor) | `app.aplikacevys.cz`, App Store, Google Play |

Všechny tři mluví do **jedné Supabase** `qbelgyhzdjexhlrvttxc` a do **jednoho Stripe**.
GitHub org: `Team-VYS-s-r-o`.

### Tok dat

```
Expo appka ──┐
Admin web  ──┼──► lib/api-client.ts ──► Express (server-psi-ochre-40) ──► Supabase (service role)
teamvys.cz ──┘                                      │                          ▲
                                                    └──► Stripe                │
         Frontendy také čtou Supabase přímo (anon klíč + RLS) ─────────────────┘
```

**Pravidlo:** Stripe secret a Supabase service-role klíč jsou **jen na Expressu**. Frontendy mají
výhradně anon klíč a jsou chráněné přes RLS.

---

## 2. Repo 1 — `Vys-app`

```
server/        Express API — JEDEN soubor server.js (7 353 řádků)
teamvys.cz/    Next.js 15 veřejný web
supabase/      45 migrací + schema.sql + functions/
shared/        4 TS soubory sdílené napříč projekty
docs/          dokumentace (tenhle soubor, nfc-karticka-zaloha.md)
```

### 2.1 `server/` — Express API

- **Express 5.2**, nasazené na Vercel přes `api/index.js`, který jen re-exportuje `../server.js`.
  `vercel.json` posílá veškerý provoz na `/api/index.js`.
- **Vercel projekt `server`** má root-directory `server` → **deploy VŽDY z kořene repa**,
  jinak CLI spadne na „path …/server/server does not exist".
- **117 endpointů** v jednom souboru: 60× POST, 40× GET, 10× DELETE, 7× PATCH.

**Autorizační helpery** (tohle je páteř bezpečnosti):

| Helper | Pustí dál |
|---|---|
| `requireAuthenticatedProfile()` | kohokoliv přihlášeného (Supabase `getUser(token)`) |
| `requireAdmin()` | `app_profiles.role = 'admin'` |
| `requireParentOrAdmin()` | admin, parent, participant |
| `requireStaff()` | admin, coach **se schváleným** `coach_profiles.approval_status` |
| `requireStaff(request, { coordinator: true })` | navíc koordinátor; jen tam, kde si endpoint hned potom ohlídá kraj přes `requireCoordinator()` a `coordinatorRegionPlaces()` (zpětný zápis a smazání docházky dítěte přes `requireChildAttendanceEditor()`, děti po zkoušce bez platby) |
| `requireCoordinator()` | koordinátor s přiřazeným krajem a zapnutým modulem Koordinátoři; vrací `region` a `permissions` |
| `requireSuperAdminUser()` | admin, jehož e-mail = `SUPER_ADMIN_EMAIL` |
| `adminOrgId()` | vrátí `app_profiles.org_id`, fallback `VYS_ORG_ID` |

Navíc **org write lock**: organizace ve stavu `pending_approval` / `past_due` / `canceled`
mají zablokované všechny zápisové metody. Od 22. 12. 2026 se do `past_due` kvůli předplatnému
nikdo nedostane (neprošlá platba klub nezamyká, viz „Ceník klubů“); `canceled` zůstává jen pro
zamítnutou registraci a ruční vypnutí super adminem.

**Skupiny endpointů:** veřejné (`/api/public/*`, `/api/courses`, `/api/camps`, `/api/ticket/:id`),
autentizace (telefon + trenér), rodič, účastník, **hra Souboj maskotů** (`/api/game/profile|battle-result|upgrade|leaderboard`, sekce „Souboj maskotů“ v server.js — server losuje trofeje ±25–35, hlídá tier bota, denní limit 25 a strop granulí 80), trenér, platby (`/api/payments/*`),
produkty, dokumenty, finance a faktury, broadcasty, koordinátoři,
multi-tenant organizace (`/api/orgs/*`), Stripe webhook a VYS bot (`/api/bot/chat`, Anthropic API).

**Env:** `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`SMTP_*`, `ANTHROPIC_API_KEY`, `SUPER_ADMIN_EMAIL`, `TICKET_LINK_SECRET`, `CORS_ORIGIN`.

**Konstanty:** `VYS_ORG_ID = 00000000-0000-4000-8000-000000000001`,
`DEFAULT_COURSE_ATTENDANCE_RATE = 500`, `SOLO_COURSE_ATTENDANCE_RATE = 750`,
`WORKSHOP_INTEREST_THRESHOLD = 9`.

**Workshopy (od 27. 11. 2026):** vstupenka se prodává **hned po zveřejnění** produktu typu `Workshop`
(`workshopPurchaseGate`: zavřeno jen při `interest_mode` a po termínu; staré pravidlo „9 zájemců nebo
2 dny před termínem" je zrušené). Nákup jde stejnou cestou jako kroužek (dokumenty → Stripe → e-mail
s QR vstupenkou `/api/ticket/:id`). QR do aplikace vrací `GET /api/parent/purchases/:id/ticket-link`.
Trenér vstupenku načte přímo v aplikaci: `POST /api/staff/ticket/scan` `{purchaseId, token}` → jméno, platba,
podpisy dokumentů, zdravotní údaje (jen čtení).
**Vstupenky v appce (od 15. 12. 2026):** `components/child-tickets.tsx` — workshop jantarový
(`workshop-ticket-card.tsx`), tábor zelený (`camp-ticket-card.tsx`), první lekce fialová. Platné jsou
na Přehledu rodiče u dítěte a nahoře na úvodu účastníka, všechny v Děti → Vstupenky, proběhlé
u účastníka v „Zakoupeno". Tábor má stejný podepsaný QR jako workshop (do té doby jen nakreslený
vzorek, který trenér nenačetl). Termín, místo a „co s sebou" se berou z produktu
(`lib/camp-ticket.ts`, `hooks/use-camp-products.ts`): `event_date`, jinak `primary_meta`.
Potvrzovací e-mail k táboru QR schválně nemá (kód se v appce odemkne až po doplnění dokumentů), workshop ano;
e-mail místo toho vypíše, co rodič ještě doplní (`pendingAfterPaymentDocuments`), a pošle ho pro vstupenku do appky.
Dokumenty workshopu mají vlastní šablony (`document_templates`: „Podmínky a storno workshopu",
„GDPR – workshop" se souhlasem pro kanály hosta). Starší buildy appky u workshopu ukazují jen
„Mám zájem" → `POST /api/workshop-interests` jim pošle zprávu, kde vstupenku koupit.
**Šablona workshopu:** `products.workshop_details` (jsonb: `guestName`, `youtube`, `instagram`, `intro`,
`program[{title,text,minutes}]`, `notes[{label,text}]`) + první fotka = host. Vyplňuje se v adminu
(`aplikacevys.cz/src/components/admin/workshop-details-editor.tsx`, formulář nového produktu i úprava).
Web `teamvys.cz/src/components/workshop-feature.tsx` z toho kreslí stránku Workshopy: karta termínu
(víc termínů = karty jdou přetahovat), program na ciferníku (`PhaseDial compact`), „Dobré vědět předem",
návod. Nic o konkrétním workshopu není v kódu webu.
**Workshopy jiných klubů (od 15. 12. 2026):** klub s modulem Workshopy projde celou cestu: admin založí
termín, rodič koupí vstupenku v Platbách (záložka až za kroužky a tábory), přijde mu e-mail klubu,
trenér se zapíše v appce a u vchodu vstupenku načte. Dokumenty k workshopu si klub přidá v adminu
(dřív to server dovolil jen Team VYS), nákup, vstupenka i zájem se ukládají pod klub, který akci pořádá,
a vstupenku jiného klubu server při načtení odmítne. Jen Team VYS má popisek „s youtuberem“, města
Brno / Praha / Ostrava, odměnu 750 Kč/h, sezónu říjen až červen a parkourové výchozí texty a fotku.
Na web teamvys.cz se workshop klubu nedostane (`/api/public/products` vrací jen Team VYS).
- **Termín workshopu leží jen v `products.primary_meta`** („17. 7. 2027 · 10:00 - 13:00“, víkend
  „13. – 14. 2. 2027 · …“); `event_date` a `expires_at` zůstávají prázdné a `secondary_meta` je jen
  popisek („QR ticket po zaplacení“, „Hlavní host: …“). Čtou ho tři místa se stejným pravidlem: server
  `purchaseTerm()` / `lastDayInText()`, appka `lib/workshop-term.ts`, admin `parseProductDateRange()`.
- **Proběhlý workshop** se rodičům nenabízí (server by nákup stejně odmítl), trenérovi se nepočítá mezi
  volné a v adminu (Trenéři i Docházka) není „neúplný“.
- **Zápis trenéra** je řádek `coach_sessions` `coach-workshop-<trenér>-<produkt>`. Klub posílá appka
  a od migrace `20261215150000` ho databáze doplní i sama (bod 37 v kapitole 6). Přiřazenému trenérovi ho založí
  databáze (bod 20 v kapitole 6).
- **Děti z workshopu u trenéra (od 15. 12. 2026):** appka → Svěřenci → Workshop, `hooks/use-coach-workshops.ts` (děti se
  zaplacenou vstupenkou na workshopech trenéra, přiřazeného i zapsaného, do 30 dnů po konci). Schválně mimo
  `use-coach-wards.ts`, odkud bere děti docházka kroužků.
- **Lístek není permanentka (od 15. 12. 2026):** v `digital_passes` leží čtyři druhy (`pass_kind`): `course`, `membership`,
  `workshop` a `camp`. Docházka kroužku (čtečka, ruční i zpětný zápis, smazání zápisu) zná jen první dva. Lístek se u vstupu
  na akci jen ukáže a nikdy se neodečítá; do té doby ho docházka ve stejné hale brala místo permanentky. Kdo z tabulky
  počítá vstupy nebo permanentky, musí lístky vynechat: server `isTicketPass()`, appka `isTicketKind()`.
  Lístek dítěti nezapíše kroužek a workshop ho neoznačí jako platící, jinak by mu zmizela první lekce zdarma. To pravidlo je
  na dvou místech, **měnit obojí naráz**: server `syncParticipantPaidPurchases()` a spouštěč
  `teamvys_sync_paid_purchase_side_effects` (migrace `20261215190000_ticket_is_not_course_pass.sql`).

**První lekce zdarma a její hodnocení (hodnocení od 15. 12. 2026):** tabulka `free_lesson_claims`, jeden QR `TRIAL-…` na dítě,
RLS bez pravidel (čte a píše jen server). Rodič nebo účastník QR aktivuje (`POST /api/participant/free-lesson/claim`), trenér ho
načte a potvrdí (`POST /api/coach/free-lesson/scan` a `…/confirm`). Od té chvíle (`used_at`) má rodina **24 hodin** na jedno hodnocení:
`POST /api/participant/free-lesson/rating` `{participantId, rating 1–10, comment?}`, měnit ho nejde.
- `GET /api/participant/free-lesson/status` vrací u využité lekce `rating: { open, until, value }`. Podle něj se fialový lístek v appce
  (`components/free-lesson-card.tsx`) změní z QR na „Jak se trénink líbil?“ (`free-lesson-rating-sheet.tsx`) a po odeslání nebo po dni zmizí.
- **QR není přiřazené ke kroužku.** Ukládá se jen místo, které měl trenér při načtení vybrané (`used_location`). Hodnocení proto vidí
  trenér, který QR načetl, a všichni trenéři toho místa (stejná mapa jako chat, `chatCoachPlaceMap`), koordinátor kraje
  s oprávněním `training_ratings` a správce. Trenérům přijde i oznámení (`type: 'free-lesson-rating'`).
- Čtení: jediný endpoint `GET /api/staff/free-lessons`, rozsah podle role. Bez parametru jen děti bez platby (tak to čte appka
  do verze 1.0.15), s `?all=1` i ty, které potom zaplatily. K dítěti patří body, komentář a kdo QR načetl. Koordinátor bez oprávnění
  `children_data` nevidí kontakt na rodiče, bez `training_ratings` body a komentář.
- **Na první straně nikdy není** (David 15. 12. 2026: „nechci, aby to tam křičelo“). Všude je to tlačítko „První lekce N“ a okno:
  admin Účastníci v řádku města (`FirstLessonsDialog`), koordinátor Kroužky u kroužku, trenér Svěřenci (`components/first-lessons.tsx`).
  Nahoře děti bez platby s telefonem, pod nimi ostatní, komentář až po klepnutí. Klepnutí na oznámení otevře trenérovi okno samo (`/wards?hodnoceni=1`).
- Klub ji může vypnout (modul `module_free_lesson`): nové QR nevznikne a appka lístek nenabídne, vydané QR platí dál a jde i ohodnotit.
- Rodiči server nic nepřipomíná (staré verze appky hodnocení neumí). Připomínku za 2 hodiny po načtení si plánuje sama appka
  (`remindToRateFreeLesson` v `lib/push.ts`), jen v telefonu a od verze 1.0.16.
- Nemíchat s `training_ratings` (teploměr, trenér hodnotí vlastní trénink a má za to odměnu) ani s `coach_reviews`
  (hvězdičky trenérovi z Profilu rodiče, u trenéra „Hodnocení od rodičů“).
- Komentář po smazání dítěte zmizí, body zůstanou (spouštěč `teamvys_free_lesson_comment_forget`).

**Slevové kódy (od 15. 12. 2026):** `checkoutDiscount()` v `server.js`. Nejdřív výhra z automatu (`gameVoucherDiscount`), pak
obecné kódy podle konce (`…-KROUZEK-20`, `…-WORKSHOP-15`, `rewardDiscountRules`). Ty platí **jen u Team VYS**: zná je každý a jdou
použít pořád dokola. Klub dává slevu jen jako odměnu na herní cestě (`clubRewardDiscount`: kód `CESTA-KROUZEK-<%>`, odměna zapnutá
v Hře, dítě nebo sourozenec ji vyzvedli a ještě nepoužili).

#### Stripe tok — pořadí je důležité

```
POST /api/stripe/webhook
  └─ payment_intent.succeeded
      └─ finalizePaymentIntent
          ├─ metadata.nfc_fee === '1' → finalizeNfcFeePayment   ← MUSÍ být první
          └─ jinak purchaseRowFromPaymentIntent
              └─ upsert parent_purchases (id = stripe-pi-<pi.id>)
                  └─ syncPaidPurchaseSideEffects
                      → produkt, kapacita, enrollment,
                        parent_payments (payment-<purchase.id>),
                        digital_passes
```

NFC větev je první schválně — `getProduct('nfc-card-fee')` neexistuje a generická větev by spadla.

### 2.2 `teamvys.cz/` — veřejný web

Next.js 15.5, React 19, App Router, Tailwind, framer-motion, Leaflet.
**23 stránek.** Veřejné: `/`, `/o-nas`, `/krouzky`, `/krouzky/[id]`, `/tabory`, `/workshopy`,
`/aplikace`, `/kontakty`, `/pomocnik` (VYS bot), `/ochrana-osobnich-udaju`, `/sign-in`,
`/nastaveni-hesla`. Dál `/rodic`, `/admin`, `/checkout/*` a `/app/*` (přesměrování na appku).

- **Nákupy tu nejsou** — rodiče kupují v appce. Checkout routy jsou legacy.
- **`/tabory`** (přestavěno 24. 12. 2026, třetí kolo týž den): sekce jsou v `camp-sections.tsx`, nabídka v `camp-turnus.tsx`,
  mapa v `camp-map.tsx`.
  **Úvod (od 24. 12. 2026, páté kolo):** nadpis stojí vlevo na tmavé ploše, video vpravo (počítač: dva světlé pruhy
  přes celou výšku), nebo nad ním (telefon jeden pruh, tablet tři). Na počítači zasahuje pod pravou část nadpisu
  ještě jeden pruh videa, **silně ztmavený** (zbývá nejvýš pětina jasu, vlevo se ztrácí do tmy) — David: video
  může být částečně za textem, ale ztmavené být musí. Slabší ztmavení pod textem nedávat, nadpis pak nejde přečíst.
  Světlé pruhy jsou bez ztmavení a text přes ně neleží. Video `public/tabory/tabor-uvod.mp4` (1080 × 1920, 14 s,
  25 snímků/s, 6 MB) je sestřih z původního záběru z Facebooku Team VYS, jen záběry přímo z tábora (bez trampolínového
  parku, bez dětí bez trička). Dřívější `minule-tabory.mp4` bylo zmenšené na 720 × 1280 a třikrát překódované, proto
  vypadalo nekvalitně. Ani nové video neroztahovat přes víc než asi 540 bodů šířky — proto pruhy, v každém totéž video
  posunuté v čase. Fotky z táborů na stránce nejsou.
  **Nabídka:** turnusy se berou z publikovaných produktů typu `Tábor` a skládají se **podle místa** (město + škola).
  Vlevo posuvný pás karet měst (fotka, jméno, škola, termín; jde táhnout prstem i šipkami), vpravo světlá mapa
  **všech měst** (Leaflet, stejné dlaždice jako mapa kroužků; tmavě přebarvená nešla přečíst, nevracet). Město se dvěma a více turnusy má na mapě číslo u loga a „2 turnusy", na kartě obě data
  a pod kartou řádky „1. turnus", „2. turnus". Klik na město v mapě ho vybere a mapa přiblíží školu; tlačítko
  „Všechna města" ji vrátí na přehled, „Ukázat školu" přiblíží školu vybraného města. Pod tím turnusy vybraného
  města (datum, cena, volná místa jednou větou, tlačítko do appky), tři údaje (kdy, věk, skupina) a čtyři záložky:
  „V ceně", „Co s sebou", „Jak se přihlásit" (tři kroky) a „Dobré vědět". Položky v záložkách jsou linkovaná
  mřížka bez obrázků. (Podobu čistě textem s rozbalovacími řádky David 24. 12. odmítl — záložky nechat.)
  Při jediném městě zmizí šipky. Odkaz `/tabory?mesto=olomouc` otevře rovnou dané město.
  **Města „Připravujeme" (24. 12. 2026):** seznam `PLANNED_CITIES` v `camp-turnus.tsx` (Brandýs nad Labem, Jeseník,
  Olomouc, Šumperk, Vyškov — souřadnice středu města). Na mapě stojí jako tichý štítek bez loga s nápisem
  „Připravujeme", nejdou vybrat a nemají kartu ani turnus; na telefonu mají jen jméno a pod mapou je věta
  „Připravujeme: …". Jakmile město dostane v adminu první turnus, ze seznamu se na mapě samo přepne na běžné město
  (porovnává se jméno města). Smazat ho ze seznamu je potřeba jen tehdy, když se tábor konat nebude. Dokud je na
  mapě víc než jedno město (i chystané), mapa začíná přehledem všech měst, ne u školy.
  **Video návod „Jak koupit turnus" (24. 12. 2026):** `camp-guide.tsx` = společný `AppGuide` (kroky vlevo, telefon
  s videem vpravo, stejný jako na `/aplikace` a `/workshopy`) s pěti kroky: účet, dítě, turnus a přihláška, dokumenty
  po zaplacení, vstupenka s QR. Kroky tu nemají ikonu, jen číslo. Stojí před závěrečnou výzvou (`#navod-tabor`), vede
  na něj odkaz ze záložky „Jak se přihlásit" a bez vypsaného tábora se neukáže. Záběry 3–5 (`public/navod/tabor-*.mp4`)
  natáčí `REAL=1 node guide-videos.mjs t3|t4|t5` v `aplikacevys.cz/scripts/demo-shots/` nad náhledem appky bez
  přihlášení (skutečná nabídka, vymyšlené dítě; dokumenty tábora podstrčené z `tabor-slots.json` a
  `tabor-templates.json`). **V záběru je vidět cena turnusu** — po změně ceny nebo dokumentů přetočit.
  Past: obsah vybraného města ani záložky se nesmí měnit přes `AnimatePresence mode="wait"` — při rychlém listování se odchod
  zasekl a pod kartou jednoho města zůstaly termíny jiného. Blok se vymění hned (klíč) a jen se rozsvítí.
  Fotka produktu (`hero_image`) se na webu u táborů nepoužívá; fotky měst jsou v `public/mesta/` a v `CITY_VISUALS`,
  zdroje a licence v `teamvys.cz/zdroje-fotek-mest.md` (město bez fotky ukáže jméno na fialové ploše).
  Bez turnusu se ukáže „Turnusy na léto připravujeme".
  „Den na táboře" se rozklikává po částech dne (texty v `shared/content.ts` → `campSchedule.details`).
- Vercel projekt **`vys-web`**, **auto-deploy z GitHubu NEJEDE** → nasazovat ručně z kořene repa.

### 2.3 `supabase/`

45 migrací (`20260504` → `20261012`) + `schema.sql` + edge functions.
Velké vlny: core schéma (5/2026), XP a gamifikace (6/2026), **multi-tenant** (11 migrací, 6/2026),
NFC kartičky (10/2026).

### 2.4 `shared/`

`brand.ts` (barvy), `types.ts` (AppRole, Course, Camp…), `content.ts` (statická data kroužků),
`feature-flags.ts` — `VYS_FEATURE_FLAGS` (vše zapnuté) vs `EXTERNAL_FEATURE_FLAGS`
(cizí organizace začínají s minimem). Kopie žijí i v `aplikacevys.cz/shared/`
a `vys-aplikace/lib/feature-flags.ts` — **měnit všechny tři najednou**
(stará kopie `teamvys.cz/shared/feature-flags.ts` moduly nezná a nikde se pro ně nepoužívá).
`parseFeatureFlags(raw, orgType)` doplní chybějící klíč výchozí hodnotou podle typu organizace.
Team VYS nemá v DB žádný `module_*` klíč, takže má všechno zapnuté.

**Moduly klubu (od 12. 12. 2026).** Kód se klubům na míru neupravuje, rozdíly jdou jen přes `organizations.feature_flags`.
Admin klubu je přepíná v **Nastavení → Moduly klubu** (`aplikacevys.cz/src/components/admin/modules-section.tsx`).
Ukládá je `PATCH /api/admin/modules`, tělo `{ modules: { coordinators, nfc, chat, freeLesson, childProfile: 'simple'|'rewards'|'game', camps, workshops } }`,
a server je sloučí do `feature_flags` organizace přihlášeného admina. Změna platí hned, bez deploye.
**Vypnutí jen schová UI a ztlumí upozornění, data se nemažou ani nemění.** Po zapnutí je všechno ve stejném stavu jako předtím.
Ověřeno 12. 12. na testovací externí organizaci: všechny dotčené tabulky byly po cyklu vypnout → zapnout shodné, testovací org pak smazána.

| Modul | Klíče | Co vypnutí schová / ztlumí |
|---|---|---|
| Koordinátoři a kraje | `module_coordinators` | Admin: Uživatelé → Koordinátoři, záložka Koordinátoři ve Výplatách, filtr krajů, barvy koordinátorů, kraj ve formuláři produktu. Appka: koordinátor vidí jen vysvětlení „Koordinátoři jsou v klubu vypnutí“ (bez lišty, přímé odkazy vedou na něj). Server: koordinátorské endpointy vrací 403. |
| Profil dítěte (tři stavy) | `shared_mascots`, `shared_leaderboard`, `shared_game`, `shared_arenas`, `shared_attendance_quest_map` | `childProfileMode()`: **simple** = všech pět vypnuto (Přehled se jménem a dalším tréninkem, Docházka = „Moje tréninky“, bez HUD). **rewards** = maskoti + žebříček (klubíčka, bedny s maskoty bez karet a granulí, žebříček klubíček). **game** = všech pět (souboj, automat, arény, trofeje, kamarádi, Cesta). Záložka Cesta (`rewards.tsx`) jen při `shared_attendance_quest_map`. Sekce Hra v adminu jen v `game`. |
| NFC kartičky | `module_nfc` | Admin: sekce NFC kartičky. Appka: čip v permanentce, NFC sken u trenéra, záloha za kartičku. Docházka jde jen ručně, QR zůstává pro první lekci a vstupenky. Server: `nfcCardStateForParticipant` vrací `enabled: false`, upomínky kartiček 409, forgot-card a nfc-bonus-entry `sent: false, reason: 'module-off'`. `attendance_coins_nfc_only` platí jen se zapnutým NFC (migrace `20261212203000_module_nfc_manual_attendance.sql`). |
| Chat s rodiči a trenéry | `module_chat` | Výchozí zapnuto (VYS i nové kluby). Admin: sekce Chat. Appka: tlačítko Zprávy u rodiče a trenéra, obrazovky `/chat`, `/chat/konverzace` a `/chat/nova` (stará `/coach-chat` jen přesměruje). Server: `/api/chat/*` vrací `enabled: false` a psaní 403. Zprávy se mažou po 12 měsících. Popis v sekci „Chat“ na konci. |
| První lekce zdarma | `module_free_lesson` | Výchozí zapnuto (VYS i nové kluby), chybějící klíč = zapnuto. Server: `GET /api/participant/free-lesson/status` vrací `eligible: false` a aktivace nového QR 409. Už vydaná QR jdou dál ukázat, načíst i ohodnotit. Appka: lístek se neukáže, texty u rodiče a ve skeneru trenéra ji nezmiňují. |
| Tábory | `trainer_camps` | Prodej a docházka táborů. |
| Workshopy | `trainer_workshop_registration` | Prodej vstupenek, zápis trenérů a docházka workshopů. Vypnutý modul workshopy jen schová (admin, záložka v Platbách, karta a řádek v profilu trenéra, zmínka v tutoriálu). |

- **Parkourový obsah Team VYS není modul** a zůstává zamčený jen pro VYS: `participant_*`, `trainer_qr_codes`, `trainer_spots`, `trainer_leaderboard_qr_xp`.
- **Registrace** (aplikacevys.cz `/registrace`) má čtyři kroky: Balíček, Organizace, Moduly, Správce. Krok Moduly klade 5 otázek.
  Bez odpovědi platí `DEFAULT_NEW_CLUB_MODULES`: koordinátoři a NFC vypnuté, profil `simple`, tábory, chat a první lekce zdarma zapnuté, workshopy vypnuté.
  Volby jdou přes Stripe metadata `org_modules` do zakládání organizace (`provisionOrganizationFromCheckout`).
- **Server:** `orgModuleFlag(org, key)` / `orgModuleEnabled(orgId, key)`. Chybějící klíč znamená zapnuto pro VYS a vypnuto pro externí klub.
  `products.region` nesmí být prázdný, proto produkt bez kraje dostane `defaultProductRegion(orgId)`:
  nejčastější kraj produktů organizace, jinak kraj podle města organizace, jinak Praha.
- **Appka:** přepínače jsou v cache v AsyncStorage `vys.featureFlags.v2`. Obnoví se po návratu do appky
  (web `visibilitychange`/`focus`, nativně `AppState` active, nejvýš jednou za 30 s), takže změna v adminu se projeví bez nového buildu.
  Skrytá záložka má `href: null`. Obrazovku modulu obal do `ModuleGate`/`ParticipantModuleGate` (`components/module-gate.tsx`).
  Ten přesměruje přímý odkaz, ale jen u obrazovky, která má fokus.
  Tutoriál dostává texty podle modulů (`SpotlightTour stepOverrides`).
- **Nová funkce patřící k modulu:** schovat sekci v adminu (`hiddenSectionsFor`), záložku v appce (`href: null` + `ModuleGate`)
  a ztlumit její notifikace na serveru. Data nikdy nemazat.
Per-org přepínatelný flag `coordinator_forgotten_attendance` (default zapnuto):
koordinátor smí zapsat trenérům zapomenutou docházku (`POST /api/coordinator/attendance`,
status „Zapsáno koordinátorem"); admin to vypíná/zapíná přes `PATCH /api/admin/feature-flags`
(whitelist klíčů na serveru), toggle v admin webu v sekci Koordinátoři. Totéž oprávnění pouští koordinátora
ke zprávám trenérů „Zapomněl jsem zapsat docházku“, viz „Zapomenutá docházka“ na konci.

**Veřejný seznam trenérů:** `GET /api/public/coaches` vrací i fotky jako base64 (data: URL z `coach_profiles.profile_photo_url`)
— celá odpověď má ~5,5 MB. Appka proto volá `?lite=1` (jen jména, lokality a odkaz na fotku) a obrázek bere z
`GET /api/public/coaches/:id/photo` (jen schválení trenéři, cache 1 den / CDN 7 dní). Weby zatím používají plný seznam.

**Dokumenty dítěte u koordinátora:** `GET /api/coordinator/participants/:id/documents` — platné verze `course_documents` jednoho dítěte
(znění při podpisu, vyplněné údaje, kdo a kdy podepsal; bez IP). Jen děti z jeho kraje a jen s oprávněním `children_data`.
V appce: karta účastníka (`components/coordinator/participant-modal.tsx`) → sekce Dokumenty → `signed-document.tsx` (na PC iPhone + důkaz o podpisu v okně).

**Kdo náklad z faktury nese (od 15. 12. 2026):** `invoices.region` — prázdné = celý klub, jinak kraj. Admin ho volí ve formuláři
Přidat fakturu i v detailu faktury (pole „Kdo náklad nese“, `InvoiceRegionField` v `admin-dashboard.tsx`).
- Zisk kraje a provizi počítá `computeRegionFinance`: faktura s krajem se odečte **celá** (měsíc podle `datum_zaplaceni`, jen uhrazená),
  faktura celého klubu se štítkem obsahujícím „marketing“ se odečte **podílem** podle tržeb kraje, ostatní faktury klubu provizi nemění.
- **Nájem a trenéři se ke kraji nepřiřazují** (`invoiceCoveredByAttendance`, totéž pravidlo v adminu i v ukázce): kraji je počítá docházka,
  faktura je jen doklad. Server jim kraj sám vymaže a do výpočtu je nepustí, i kdyby ho měly z dřívějška.
- Faktura od koordinátora (`zdroj = 'koordinator'`) zůstává vždy u jeho kraje — podle něj se ukazuje u měsíce výplaty.
- `GET /api/admin/invoices` vrací i `regions` (`[{ region, coordinator }]`) = kraje, kde klub něco pořádá nebo má koordinátora.
  Klub bez koordinátorů nebo s vypnutým modulem dostane prázdný seznam a volbu nevidí.
- Koordinátor v appce vidí jen součet (Výplaty → měsíc → „Faktury kraje“), ne jednotlivé faktury.

**Mapa měst koordinátora:** `GET /api/coordinator/overview` vrací i `locations` (+ `locationsMissingPins`) —
rozpad kraje po městech (`buildRegionLocations`): souřadnice, termíny, děti, trenéři, dokumenty dětí,
hodnocení, zisk a výdaje za tento/minulý měsíc/celkem, smlouvy s halou (`product_admin_info`) a faktury
podle `invoices.gym_place`. Finance, smlouvy a faktury jen s oprávněním `finance`. Soubory otevírá
`GET /api/coordinator/location-file-url` (ověří, že patří do kraje). Appka: `components/coordinator/locations-map.tsx`
(Leaflet dokument `lib/locations-map-html.ts` — iframe na webu, WebView v nativu): na PC `CoordinatorMapStage`
= mapa přes celou stránku Přehledu, i pod nadpisem a boční lištou; na telefonu a tabletu `CoordinatorLocationsMap` = karta.
Mapa se otevře přesně na místech koordinátora. Město s víc halami nese v `locations[].spots` totéž pro každou halu
a po přiblížení se na ně rozpadne; starší server bez `spots` ukáže jen města. Rozložení bublin počítá
`lib/map-pin-layout.ts` (text skriptu pro mapovou stránku, stejný výpočet jako v adminu — měnit obojí).
Stejná mapa pro admina je v aplikacevys.cz (`locations-overview-map.tsx`), ta si data skládá v prohlížeči.

**Mapa kroužků v adminu:** výřez podle míst klubu (klub jen z Prahy vidí Prahu), město s víc halami se po přiblížení
rozpadne na haly (`LocationOverview.spots`, skládá `buildLocationOverviews`). Rozložení bublin = čistý výpočet
`src/components/admin/map-pin-layout.ts`. Nájem hal rozepisuje po kroužcích `buildLocationFinance` (`actualRentByCourse`).

**Společné pasti map (Leaflet):** přiblížení po čtvrtinách stupně (`zoomSnap: 0.25`) dělá na švech dlaždic bílé čáry —
drží je `outline: 1px solid transparent` na `.leaflet-tile` (admin, koordinátor, teamvys.cz), nemazat. Enter na bublině
Leaflet sám neobslouží, každá mapa má vlastní `keydown`; na teamvys.cz až po `fitBounds`, dřív prvky bublin neexistují.

**Barvy koordinátorů na mapě:** kolečko špendlíku nese barvu koordinátora, kterému město patří (podle `products.region`);
město bez koordinátora je černé. Barvy žijí v `organizations.feature_flags.coordinator_colors` (`{ <id>: '#RRGGBB' }`),
bez uložené barvy se bere paleta podle pořadí založení. `GET /api/admin/coordinators/colors` (lehký seznam pro mapu),
`PATCH /api/admin/coordinators/:id/color` (admin → Koordinátoři → „Barva na mapě").

---

## 3. Repo 2 — `aplikacevys.cz` (admin)

Next.js 15, Vercel projekt **`aplikacevys-web`**, `force-dynamic` všude (žádné cachování).

**Stránky:** `/` (landing s ceníkem SaaS 2 490 Kč/měs + ceník zprovoznění), `/registrace` (self-service nové organizace),
`/admin` + `/admin/prihlaseni` + `/admin/organizace`, `/koordinator`,
a právní: `/obchodni-podminky`, `/ochrana-osobnich-udaju`, `/zpracovatelska-smlouva`, `/smazani-uctu`.

`/nastaveni-hesla` (nové heslo správce — sem vede e-mail ze „Zapomenutého hesla").

**Prodejní web (landing) a přihlášení — přestavba 21. 11. 2026:**
- Sekce v `src/components/landing/`: `showcase-section` (admin v MacBooku se záložkami, koordinátor, telefony trenér/rodič/dítě),
  `hand-story-section` (ruka s telefonem, obrazovky se střídají při scrollu), `pricing-section` (karta Zdarma a karta Plná verze se
  třemi cenami vedle sebe podle počtu dětí, přepínač měsíčně/ročně, zprovoznění, FAQ; obě karty drží řádky ve stejné výšce přes
  CSS subgrid, pod 768 px jsou balíčky ceník po řádcích), `app-showcase` (App Store, návod pro rodiče). Rámečky zařízení: `device-frames.tsx`.
- Přihlášení, registrace i nastavení hesla sdílí tmavý `src/components/auth/auth-shell.tsx` (`AuthShell`, `AuthCollapse`);
  registrace je dvoukrokový průvodce (na pozvánku tříkrokový, s moduly). Styl polí: `.auth-input` v `globals.css`.
- **Screenshoty a videa jsou s vymyšlenými daty včetně kroužků** (`public/fotky/v2/*.webp`, `navod-*.mp4`). Přefocení:
  `scripts/demo-shots/` — `fixture-server.mjs` (místní server, tváří se jako Supabase REST i API) + `fake-products.mjs`
  (vymyšlený katalog) + launch konfigurace `aplikacevys-demo` (port 3111) + `admin-shots.mjs`; telefonní obrazovky a
  koordinátora fotí `site-app-shots.mjs` z dev náhledu appky (390×797, stavový řádek dokresluje `PhoneScreen`), videa
  návodu natáčí `guide-videos.mjs`. Zařízení (`MacbookFrame`, `PhoneFrame`) jsou kreslená v CSS.
- Ceny klubů jsou na třech místech a musí sedět: `ORG_PLAN_TIERS` (server, tam se účtuje), `src/lib/org-plans.ts`
  (web: ceník i registrace) a `supabase/functions/organizations-overview` (přehled super admina). Viz „Ceník klubů“.
- **Ukázkový admin `testadmin1` (od 13. 12. 2026)** pro prezentace: na `/admin/prihlaseni` stačí napsat `testadmin1`, heslo
  se schová. Nastaví cookie `vys_admin_ukazka=1` (12 h) a `/admin` pak vykreslí `AdminDemoPage` ještě před kontrolou
  přihlášení. Celý admin běží nad vymyšleným klubem „Sportovní klub Ukázka“ v paměti prohlížeče (`src/lib/demo/`:
  `demo-data.ts` data, `demo-fetch.ts` podvržený Supabase REST + Express API, `demo-client.ts` přesměruje `window.fetch`
  i `createBrowserSupabaseClient()`); skutečná DB ani API se nevolají, po obnovení stránky je vše zpět. Platby, výplaty
  a Stripe vrací „v ukázce nejde“. Nová sekce, která volá nový endpoint → doplnit ho do `demo-fetch.ts`, jinak v ukázce
  dostane prázdný seznam. Id v ukázce nesmí začínat `demo-` (admin je skrývá).

**Vlastní API routes jsou jen 4** (`/api/admin/org-logo`, `/api/admin/coaches/approval`,
`/api/admin/coaches/delete`, `/api/participants/link`) — zbytek jde přes `src/lib/api-client.ts`
na Express.

### `admin-dashboard.tsx` — 11 204 řádků, 14 sekcí

| Klíč | Sekce | Obsah |
|---|---|---|
| `overview` | Přehled | finanční souhrn, chybějící dokumenty, DPP, pending requesty |
| `attendance` | Docházka | kalendář lekcí, turnusy táborů, workshopy, ruční zápis |
| `participants` | Účastníci | seznam + detail (dokumenty, docházka, skills, kontakty) |
| `registry` | Registr | historicky všichni účastníci |
| `products` | Produkty | kroužky / tábory / workshopy, ceny, trenéři, dokumenty |
| `documents` | Dokumenty | šablony PDF, DPP šablony |
| `messages` | Zprávy | broadcasty rodičům i trenérům |
| `chat` | Chat | jedno okno přes celou výšku: vlevo záložky Rodiče, Trenéři (admin odpovídá jako podpora klubu) a Skupiny (místa tréninku), vpravo konverzace; v Trenérech dole zprávy trenérů s rodiči (jen čtení); čtvrtá záložka Docházka = zapomenuté docházky trenérů k potvrzení; `admin-chat.tsx`, `admin-forgotten-attendance.tsx` |
| `voting` | Hlasování | triky týdne (jen VYS) |
| `coaches` | Trenéři | profily, schvalování, DPP, docházka, XP, finance |
| `coordinators` | Koordinátoři | regionální koordinátoři a provize |
| `payouts` | Výplaty | Stripe výplaty trenérům |
| `invoices` | Faktury | přijaté faktury (vlastní, od trenérů, od koordinátorů); u každé jde zvolit, kdo náklad nese — celý klub, nebo jeden kraj |
| `finance` | Finance | cash flow, nájmy hal, předplatná klubu, trend |
| `nfc` | NFC kartičky | záloha, lhůta, poplatek (přes RPC) |

UI vzory: `Panel`, `SectionTitle`, `FinanceCollapse`, `EmptyState`;
styl `rounded-[14px] bg-brand-purple … font-black`.

**Průhlednost barev v Tailwindu jen po pěti** (`/5`, `/10` … `/95`): `text-white/48` ani `border-brand-purple/8` nevytvoří žádné CSS
a build nic nehlásí. Text zdědí barvu rodiče, rámeček zešedne (`#e5e7eb`), pozadí chybí. Jiný stupeň se píše `text-white/[0.48]`.
V adminu je takových tříd ještě asi 100; opravit je znamená změnit barvy, na které je David zvyklý.

**Okna detailu (`DetailModal`):** detail dítěte (`ParticipantDetailModal`) i docházka kroužku (`ActivityDetailModal`)
jsou okna nad aktuální sekcí — `openParticipantDetail` sekci nemění (do 4. 12. 2026 přepínal na Účastníky).
Dítě otevřené z docházky kroužku se položí nad ni; Escape zavírá jen horní okno (zásobník `openDetailModals`),
okna mají `z-[1150]`, aby byla nad panelem města na mapě Přehledu (`z-[1100]`). Panel města má tlačítko
**Docházka** (`openCourseAttendance(productId)` → stejný řádek jako karta kroužku v sekci Docházka;
dva kroužky ve městě = dvě tlačítka s dnem a časem).

**`src/components/legal/legal-layout.tsx`** drží `LEGAL_ENTITY` (Team VYS s.r.o., IČO 30059496,
Ruprechtov 198, oddíl C vložka 154077, účet 3730284010/3030) a **`LEGAL_VERSION = '2026-12-16'`** (datum textu).
Kdo ještě neodsouhlasil podmínky, počítá admin podle **`LEGAL_CONSENT_VERSION = '2026-10-06'`** (viz past 9).

---

## 4. Repo 3 — `vys-aplikace` (Expo)

Expo SDK 57, React 19.2, React Native 0.86, Expo Router, `typedRoutes` + `reactCompiler` (do 4. 12. 2026 SDK 54 / RN 0.81).
Verze **1.0.13**, Android versionCode **40**, iOS buildNumber **46** (5. 12. 2026), bundle `com.teamvys.app`.
iOS se staví s **Xcode 27 / iOS 27 SDK**: `eas.json` → `ios.image = macos-tahoe-26.6-xcode-27.1` + `app.json` → `expo-build-properties`
`ios.enableSceneSupport: true` (bez scén appka z Xcode 27 na iOS 27 nenaběhne). Podrobnosti a pasti: `vys-aplikace/CLAUDE.md`,
sekce „Expo SDK 57 + Xcode 27“.
37 souborů v `lib/`, 29 hooks, 40 komponent.

### Čtyři role = čtyři skupiny obrazovek

| Skupina | Role | Obrazovky |
|---|---|---|
| `(tabs)` | **dítě** | home, tricks, rewards, dochazka, souboj (skrytá, spouští ji FIGHT u arény; hra kočka vs pes, `lib/battle/engine.ts`), leaderboard, tutorials |
| `(parent)` | **rodič** | rodic, deti, platby, organizace, profil |
| `(coach)` | **trenér** | coach, attendance, qr, wards, ward-detail, coach-leaderboard, coach-profile, coach-games, coach-inspiration, participant-search, coach-chat (skrytá, jen přesměruje na `/chat`) |
| `chat` | **rodič, trenér, správce** | index (seznam), konverzace (`?id=`), nova (komu napsat); mimo záložky, bez spodní lišty, tlačítko Zprávy u zvonečku / v hlavičce |
| `(koordinator)` | **koordinátor** | koordinator, krouzky, dochazka, treneri, navrhy, ukoly, zpravy, vyplaty |

Mimo skupiny: `sign-in`, `index`, `qr-claim` (vázání dítěte QR kódem, bez loginu), `spots` (mapa).

**Koordinátor na PC (web, šířka ≥ 1100):** `useCoordDesktop()` v `components/coordinator/ui.tsx` přepíná
obrazovky na PC rozložení — tabulky a číselné karty z `components/coordinator/desktop.tsx`, detaily v okně
(`SheetModal` se `size`). Na PC se nic nerozbaluje do stránky; `CollapsiblePanel` se tam sám změní na dlaždici
s oknem. Telefon a nativní appka jedou původním rozložením.
**Přehled na PC** (8. 12. 2026) nemá hlavičku záložek ani karty s penězi: stránku vyplňuje mapa a dlaždice na ní plavou
(`CoordMapScreen`, `CoordPageTitle` v `screen.tsx`; `OnMapProvider` v `ui.tsx` dá dlaždicím rozmazané sklo). Kraj bez mapy,
načítání a chyba mají obal `CoordOverviewFrame`. Rozpis peněz kraje je ve Výplatách → karta „Provize“
(`region-finance-window.tsx`).

**Route guard** je v `app/_layout.tsx`: role se drží v AsyncStorage pod `vys.role`,
nepřihlášený letí na `/sign-in`, neschválený trenér se odhlásí, špatná sekce → přesměrování.
Přihlášeného z kořene `/` posílá na úvod role `app/index.tsx`. **Past:** `/sign-in` je kotva zásobníku
(`unstable_settings.anchor`), takže je skrytě připojená i pod stránkou otevřenou přímou adresou. Její přesměrování
„přihlášený jde dovnitř“ proto běží jen, když je vidět (`useIsFocused`). Do 10. 12. 2026 vracelo každé obnovení stránky
a návrat z platby na úvod role. Tlačítka Odhlásit musí odhlásit a smazat roli dřív, než přepnou na `/sign-in`.
Obejde se přes `EXPO_PUBLIC_DEV_BYPASS_AUTH` a `EXPO_PUBLIC_DEV_BYPASS_ROLE_GUARD`.

**NFC:** `lib/nfc.native.ts` (iOS CoreNFC TAG session + Android `registerTagEvent`) a
`lib/nfc.ts` (Web NFC fallback pro Chrome na Androidu). Hlavní vstup je
`app/(coach)/attendance.tsx` — trenér pípne čip, ten se mapuje na dítě a zapíše docházku.
iOS potřebuje TAG session, protože NDEF-only session nevidí prázdné čipy.

**Živá docházka trenéra (od 4. 12. 2026, build 1.0.12 — iOS 45 / Android 39):** `hooks/use-coach-operations.ts`
drží docházku dětí v modulové cache; nově ji dorovnává (`refreshChildAttendance`) přes Realtime odběr
`child_attendance_records` (kanál `coach-child-attendance`), při návratu appky do popředí (`AppState`) a při
otevření záložky Docházka (`useFocusEffect`). Dřív se docházka načetla jen jednou při startu → trenér neviděl
děti načtené kolegou (ani sebou z jiného zařízení), dokud appku nezabil. Záznamy se slučují podle jmen dětí,
takže čerstvé lokální načtení se nepřepíše starší verzí ze serveru. **Od 15. 12. 2026 rozhoduje server:** navíc v telefonu
zůstane jen sken čekající na signál a zápis starý nejvýš minutu, který server ještě nepotvrdil (`localEntries`). Koho server
nemá, toho smazal admin nebo koordinátor, a trenérovi zmizí taky. Starší buildy si smazané dítě nechají do restartu appky
a „Dnes už je docházka zapsaná“ ho nepustí zapsat znovu.

**Tutoriál:** `components/onboarding/spotlight-tour.tsx` (`SpotlightTour`) — karta nad spodní lištou a kolečko se šipkou nad
popisovanou záložkou. Kreslí se **uvnitř layoutu role, ne v Modalu** (stejné souřadnice jako lišta; v telefonním shellu na PC
zůstane v telefonu). Že ho uživatel viděl, si pamatuje **účet** (`user_metadata.vys_tours.<role>` přes `supabase.auth.updateUser`)
i zařízení (`vys.tour.<role>.v2` v AsyncStorage); zapisuje se už při zobrazení. Funkce `hasSeenTour` / `markTourSeen` v
`lib/onboarding.ts`. Reset na testování = smazat klíč v zařízení **a** `vys_tours` v metadatech účtu (v prototypovém režimu
bez přihlášení stačí klíč). Dokud tutoriál čeká nebo běží (`lib/tour-state.ts`), nové oznámení rodiče přes celý displej
i prosba o recenzi počkají — okna se dřív otevírala přes sebe.

**Ukázka bez hesla — `testrodic1`, `testucastnik1`, `testtrener1` (od 14. 12. 2026):** prezentační verze rodiče,
účastníka a trenéra, obdoba ukázkového adminu `testadmin1` (sekce 3). Na `/sign-in` stačí napsat login (pole hesla se schová)
nebo otevřít `https://app.aplikacevys.cz/?ukazka=testrodic1`. Značka `vys.ukazka` žije na webu v `sessionStorage` (jen ta
záložka; skutečné přihlášení v `localStorage` zůstává netknuté), v nativní appce v souboru; po zapnutí i vypnutí se appka
načte znovu. `lib/supabase.ts` pak vrací klienta nad podvrženým `fetch` (`lib/demo/demo-client.ts`), globální `fetch` má
pojistku pro API server i `*.supabase.co` a AsyncStorage je v paměti. Data vymyšleného klubu „Sportovní klub Ukázka“ jsou
v `lib/demo/demo-data.ts`, podvržený server (dotazy do tabulek, RPC, přihlášení, soubory, všechny `/api/*`, napodobený
Realtime) v `lib/demo/demo-server.ts` — načítá se líně. Stav je jen v paměti, obnovení stránky ho vrátí na začátek.
Platba je tlačítko bez Stripu, čtečka čipů se simuluje (`demo-nfc.ts`), docházku trenéra jde zapsat kdykoli.
**Nový endpoint, tabulka nebo RPC v obrazovkách těchto tří rolí → doplnit do `demo-server.ts`**, jinak ukázka vrátí
„Tohle ukázka neumí.“ a do konzole napíše `[ukazka] neznámý požadavek na API`. Podrobnosti: `vys-aplikace/CLAUDE.md`,
sekce „Ukázkový režim“.

**`lib/legal.ts`:** `LEGAL_BASE_URL = 'https://aplikacevys.cz'`, `LEGAL_VERSION = '2026-12-16'`,
`LEGAL_CONSENT_VERSION = '2026-10-06'` (viz past 9).

---

## 5. Supabase — co tam reálně je

**63 tabulek**, **42 funkcí** (z toho 40 `SECURITY DEFINER`), **7 storage bucketů**.
Reálná data: 170 dětí, 132 rodičů, 11 trenérů, 2 admini, 1 koordinátor, 35 produktů, 88 permanentek.

**Jedna jediná organizace — Team VYS** (`00000000-0000-4000-8000-000000000001`).
Multi-tenancy je kompletně postavená a otestovaná, ale zatím ji nikdo zvenčí nepoužívá.

### Buckety

| Bucket | Veřejný | Na co |
|---|---|---|
| `product-contracts` | ❌ | smlouvy k tělocvičnám (signed URL 300 s) |
| `dpp-files` | ❌ | DPP trenérů |
| `invoices` | ❌ | faktury |
| `participant-docs` | ❌ | dokumenty dětí |
| `document-templates` | ✅ | šablony |
| `org-assets` | ✅ | loga organizací |
| `product-videos` | ✅ | videa u produktů |
| `admin-navody` | ✅ | videonávody k sekcím adminu (jen vymyšlená data z ukázkového adminu) |

### Důležité RPC

`teamvys_is_staff()`, `teamvys_app_role()`, `teamvys_actor_in_org()` — základ RLS.
`teamvys_scan_digital_pass()` — pípnutí čipu. `teamvys_set_nfc_card_status()` — trenér mění stav
kartičky. `teamvys_update_nfc_settings()` / `teamvys_update_org_name()` — zápis do `organizations`.
`teamvys_record_manual_attendance()`, `teamvys_recalculate_coach_payout()`,
`teamvys_approve_coach()` / `_reject_coach()` / `_delete_coach()`.

---

## 6. Pasti, na které se dá naletět

1. **Datum jako TEXT.** `digital_passes.expires_at`, `last_scan_at`, `parent_purchases.paid_at`
   a `expires_at`, `products.expires_at` jsou **TEXT** a obsahují mix ISO a českého `d.m.yyyy`.
   Vždy parsovat přes `parseFlexibleDate()`. Naproti tomu `created_at` je normální timestamptz.
2. **`participants.id` je TEXT, `organizations.id` je uuid.** Většina `*_id` sloupců je TEXT,
   jen `org_id` je uuid. Join bez přetypování selže.
3. **`products` má public-read RLS.** Cokoliv tam přidáš přečte kdokoliv s anon klíčem.
   Interní data patří do `product_admin_info` (RLS zapnuté, žádné policies → jen service role).
   `products.gym_contact` je kvůli tomu veřejně čitelný — legacy.
4. **`organizations` nemá UPDATE policy** → zápis jen přes SECURITY DEFINER RPC.
5. **Trenéři nesmí přímo UPDATE `participants`** → přes `teamvys_set_nfc_card_status`.
   Profilová fotka dítěte: `participants.avatar_path` = cesta v soukromém úložišti `participant-docs`
   (`<id rodiče>/<id dítěte>/avatar-<čas>.jpg`); zapisuje ji rodič z appky (`components/parent/child-avatar.tsx`),
   zobrazuje se přes podepsaný odkaz. Samotný obrázek do DB nikdy.
6. **`parent_notifications`** vyžaduje `org_id` a idempotenci řeší deterministické `id`
   + upsert s `ignoreDuplicates`.
7. **NFC větev ve Stripe webhooku musí zůstat před generickou.**
8. **Deploy serveru jen z kořene repa.**
9. **`LEGAL_VERSION` i `LEGAL_CONSENT_VERSION` jsou na dvou místech** (admin `legal-layout.tsx`, appka `lib/legal.ts`) —
   měnit obě současně. `LEGAL_VERSION` = datum textu, zapisuje se k nové registraci a podpisu. `LEGAL_CONSENT_VERSION` =
   nejstarší verze, kterou rodič nemusí potvrzovat znovu; kdo má starší, nezaplatí. Zvednout ji jen tehdy, když mají
   podmínky znovu potvrdit všichni, a až když v telefonech nejsou appky do 1.0.15: ty znají jen `2026-10-06`
   a porovnávají na přesnou shodu, takže by se web a telefon přetahovaly.
10. **Nativní buildy zaostávají za webem.** `npm run deploy:web` nasadí web okamžitě,
    ale telefony mají pořád starý kód, dokud do nich neodejde úprava (`npm run update:phones`, od verze 1.0.16)
    nebo neproběhne `eas build`. Co kdy stačí: sekce 7, „Úprava do telefonů, nebo nové sestavení“.
11. **`teamvys_org_match(org_id)` vrací pro nepřihlášeného TRUE** (`auth.uid() is null`).
    Policy typu `using (true AND teamvys_org_match(org_id))` nebo policy bez `to authenticated`
    (tj. pro roli `public`) proto pustí kohokoli s anon klíčem. Takhle do 21. 11. 2026 unikaly
    `parent_purchases` a `parent_notifications` (staré „prototype" policies vytvořené mimo migrace;
    zrušeno migrací `20261121120000_drop_prototype_public_policies.sql`). Každá nová policy musí
    mít `to authenticated` a podmínku na `auth.uid()` / roli. Kontrola:
    `select tablename, policyname, cmd, qual from pg_policies where schemaname='public' and roles::text ~ 'public|anon';`
    — s `true` smí zůstat jen `products` a `product_faqs`.
12. **Výplata trenéra se nepočítá podle `created_at`.** Patří do ní nevyplacené záznamy docházky
    (`paid_period_key is null`) podle **měsíce tréninku**; po odeslání převodu server záznamy označí.
    Výběr podle data zápisu platil zpětné zápisy dvakrát nebo vůbec. Viz sekce *Výplaty trenérů* na konci.
13. **`parent_notifications` je feed docházky, ne schránka zpráv.** Check constraint povoluje jen
    `method` `'NFC'` / `'Ručně'` a appka řádky kreslí jako trénink (text nezobrazuje). Zprávu rodiči posílej
    do zvonečku: `parent_broadcasts` + `parent_broadcast_recipients` (serverový helper `deliverParentInboxMessage`).
    NFC upozornění kvůli tomu do 4. 12. 2026 nikdy neodešla (viz `docs/nfc-karticka-zaloha.md`).
14. **Supabase Realtime posílá jen tabulky v publikaci `supabase_realtime`.** Do 4. 12. 2026 byla
    publikace **prázdná** → žádné `postgres_changes` v appce nikdy nepřišly (odběry na `participants`,
    `coach_manual_trick_awards`, `parent_notifications` dodnes nic nedostávají). Teď v ní je jen
    `child_attendance_records` (migrace `20261204180000_realtime_child_attendance.sql`) — trenéři díky tomu
    vidí děti načtené kolegou hned. Novou tabulku pro živé změny je nutné do publikace přidat
    (`alter publication supabase_realtime add table public.<tabulka>`); RLS platí i pro doručení.
    Kontrola: `select tablename from pg_publication_tables where pubname='supabase_realtime';`
    Od 14. 12. 2026 je v publikaci i `chat_conversations` (chat; `chat_messages` schválně ne, viz sekce „Chat“).
15. **Web appky v Safari na iPhonu (opraveno 7. 12. 2026).** QR skener na webu má vlastní soubor
    `components/qr-scanner.web.tsx` (getUserMedia + `jsqr`), protože `expo-camera` v prohlížeči na iPhonu QR
    nenačítala; vzhled sdílí s telefonem přes `qr-scanner-chrome.tsx` (ruční zadání kódu, vysvětlení když kamera nejde).
    Šířku spodních lišt nikdy nedržet pevným minimem (dřív 320 px → na užším zobrazení lišta vyjela z obrazovky).
    Pole na dotykových zařízeních mají aspoň 16 px (`lib/web-global-styles.ts`), jinak Safari po klepnutí stránku
    přiblíží a nechá ji posunutou. Bez Xcode jde Safari nasimulovat přes Playwright WebKit (`npx playwright install webkit`),
    kameru podvrhnout přes `canvas.captureStream()`.
16. **Velké písmo v telefonu (od 7. 12. 2026, build 1.0.13/49).** Appka (vys-aplikace) roste s nastavením písma
    telefonu nejvýš na 1,35× (`MAX_FONT_SCALE` v `lib/jsx/scaled-text.ts`). `Text.defaultProps` v Reactu 19 nefunguje,
    proto to řeší vlastní JSX vrstva: `babel.config.js` dává kódu appky `jsxImportSource: '@/lib/jsx'` (node_modules
    jdou přes běžný preset — alias tam neplatí; `test` v `overrides` musí být funkce, ne RegExp) a ta přidá
    `maxFontSizeMultiplier` každému `Text`/`TextInput`/`Animated.Text`. Komponenta, která chce jiný strop, si
    `maxFontSizeMultiplier` nastaví sama. Náhled bez telefonu: na dev webu `localStorage.setItem('vys.fontPreview','1.35')`
    a obnovit. Nové prvky s textem nedělat s pevnou šířkou (útržek vstupenky první lekce se kvůli `width: 72` usekával).
17. **Výsledek načtení čipu / QR u trenéra** je plovoucí karta nad spodní lištou (`components/coach/scan-outcome.tsx`:
    `ScanDock`, `ScanOutcomeCard`, `TrialScanCard`), ne řádek textu v kartě. V `attendance.tsx` se hlásí přes
    `report({ tone, name, headline, detail, entries })`. Není to `Modal` (pral by se se systémovým oknem NFC na iPhonu).
    Úspěch zmizí sám po 7 s, varování a chyby čekají na zavření. Pozadí karty je skoro plná bílá — průhledné sklo
    nad seznamem nešlo číst.
18. **Příchod a odchod dítěte (od 7. 12. 2026).** `participants.arrival_mode` (`parent` | `alone` | `afterschool` =
    trenér si dítě vyzvedne ve školní družině; `NULL` = rodič ještě nevybral) a `participants.departure_mode`
    (`parent` | `alone` | `authorized` + `authorized_people`). Rodič obojí mění u dítěte v dlaždici **Doprovod**
    (`components/parent/escort-picker.tsx`) — zapisuje rovnou do `participants` (RLS mu dovolí jen jeho děti), ne přes server.
    Server bere `arrivalMode` jen při ručním založení dítěte (`POST /api/participants/manual`) a přenáší ho při převodu účtu.
    Trenér: v Docházce blok „Vyzvednout v družině" se jmény pro vybranou lokalitu, řádek v seznamu svěřenců a v detailu
    (Zdraví → Příchod a odchod); koordinátor v okně dítěte. Pozor: detail svěřence dává přednost podepsanému dokumentu
    o odchodu před `departure_mode` — takové dokumenty se dnes nevystavují (7. 12. žádný), kdyby se začaly, musí se to sjednotit.
    Admin web příchod ani odchod nezobrazuje.
19. **Trénink má v appce dvě „plánovaná" místa pro trenéry, ale trenérů na něm může být víc.**
    `loadSharedCoachSessionSlots()` (`hooks/use-coach-sessions.ts`) skládá trénink podle `město|místo|den|čas` z produktů
    a řádků `coach_sessions`. První dva trenéři jdou do `assignedCoachId` / `secondCoachId`, třetí a další do
    `extraCoaches`. Otázku „je to můj trénink" vždy řešit přes `slotHasCoach()` (`lib/coach-content.ts`), ne porovnáním
    dvou polí — do 7. 12. 2026 třetí trenér trénink mezi dnešními neviděl a nešla mu zapsat docházka
    (Hradec Králové, Šumperk; čtyři trenéři Jeseník a Písečná). Opraveno ve webu 8. 12. a v buildu 1.0.13 (iOS 51 / Android 45).
    Zápis docházky trenéra jde jen v okně trénink ± 15 minut a s GPS do 300 m; mimo okno ji doplní koordinátor nebo admin
    (trenér jim od 15. 12. 2026 pošle den z appky, viz „Zapomenutá docházka“ na konci).
20. **Kdo trénuje který kroužek nebo workshop = `products.coach_ids` (přiřadil admin nebo koordinátor) ∪ `coach_sessions`
    (zapsal se sám v aplikaci).** Podle `coach_ids` ukazují trenéra rodičům appka i web, proto zápis v aplikaci schváleného
    trenéra rovnou přiřadí (Davidovo rozhodnutí 15. 12. 2026; předtím rodiče u 10 z 16 kroužků neviděli nikoho).
    Od 15. 12. 2026 to drží pohromadě databáze (migrace `20261215170000_product_coaches_sync.sql`
    a `20261215191000_signed_coach_is_assigned.sql`), ať píše kdokoli:
    - trenér se v aplikaci zapíše (`teamvys_coach_session_signed`, jen nový řádek) → přibude do `coach_ids` u obou variant kroužku;
    - změna `coach_ids` (spouštěč `teamvys_product_coaches_sync`) přiřazenému založí trénink v `coach_sessions` a místo
      v `assigned_courses`, odebranému je smaže, i když si řádek založil sám. Jiný čas kroužku přepíše i čas tréninku;
    - trenér se v aplikaci odhlásí (`teamvys_coach_session_left`) → zmizí i z `coach_ids`;
    - který trénink patří ke kterému kroužku, určuje `teamvys_coach_row_fits()` (id kroužku v id řádku, jinak město + hala + den + začátek;
      `-15` je tentýž kroužek). Admin má stejné pravidlo v `productsForCoachSession()`, **měnit obojí naráz**.

    Ze serveru se trenéři mění jen přes `teamvys_change_product_coaches(produkt, přidat, odebrat)`, upraví obě varianty kroužku.
    Endpointy `POST /api/admin/products/:id/coaches` a `POST /api/coordinator/products/:id/coaches` berou
    `{ coachIds, previousCoachIds }` a ukládají jen rozdíl, takže si dva lidé změny nepřepíšou; starší appka posílá jen `coachIds`.
    Zapsané bez přiřazení vrací `teamvys_signed_coaches(klub)`, jen schválené. Zbývá jako výjimka: kdo se zapsal dřív, než
    kroužek na tom místě a čase vznikl nebo než ho klub schválil. `/api/coordinator/overview` je přidává rovnou
    do `coach_ids`, admin si je skládá sám (`withSignedCoaches`, štítek „zapsáno v aplikaci“, klepnutím se přiřadí).
    Koordinátor má v jedné kartě všechny hodiny stejného názvu a místa (Písečná 16:00 a 17:00): trenéry ukazuje za všechny
    a změnu posílá pro každou zvlášť.
    Zamítnutý trenér může v `coach_ids` zůstat, rodič ho nevidí: `/api/public/coaches` i `/api/parent/coaches` vrací jen schválené.
21. **`parent_payments.status`** smí být `paid` | `due` | `overdue` | `refunded` (poslední až od 8. 12. 2026 — do té doby
    check constraint zápis `refunded` tiše odmítal a vrácené platby zůstávaly `paid`). Vratka ve Stripe dashboardu se do
    systému propíše sama přes webhook `charge.refunded` (nákup `Stornováno`, permanentka smazaná, e-mail rodiči).
22. **Kartičku jako vydanou (`participants.nfc_card_status = 'issued'`) označí jen zápis přes kartičku.** Trigger
    `child_attendance_marks_nfc_issued` bere od 9. 12. 2026 jen účastníky s `method = 'NFC'`; ruční a zpětný zápis stav
    nemění (dřív ano → dítě bez kartičky bylo vedené jako „má kartičku" a po skončení permanentky by mu běžela lhůta
    na vrácení a záloha). Trigger páruje podle jména v rámci organizace, takže označí i duplicitní profil stejného jména.

---

23. **`supabase.auth.signOut()` bez rozsahu odhlásí účet na VŠECH zařízeních.** Výchozí rozsah je `global` — zruší všechny relace
    uživatele. Appka i admin volají odhlášení i uvnitř přihlašování (kód z e-mailu na novém zařízení: heslo projde → odhlásit →
    poslat kód; špatně zvolená role; neschválený trenér), takže přihlášení na webu odhlásilo telefon a naopak („pořád to chce
    přihlášení", 9. 12. 2026). Všude proto `signOut({ scope: 'local' })`; výjimka je odhlášení po změně hesla, to má zůstat globální.
24. **Výstupní sloupec RPC se nesmí jmenovat jako sloupec tabulky, na kterou funkce sahá.** `RETURNS TABLE (…, trick_id text)`
    dělá z `trick_id` proměnnou PL/pgSQL; neoznačené `where trick_id = …` i `on conflict (participant_id, trick_id)` pak spadnou
    na 42702 „column reference is ambiguous" — a to až za běhu, `create function` projde. Takhle od června do 12. 12. 2026
    nefungovalo načtení QR kódu triku (`teamvys_claim_qr_trick`; dítě vidělo jen „QR se nepodařilo potvrdit", tabulka
    `coach_manual_trick_awards` zůstala prázdná a tím pádem nešlo ani XP za workshop). Oprava: `#variable_conflict use_column`
    + aliasy tabulek. Novou nebo upravenou RPC vždy jednou zavolat v `do $$ … raise exception … $$` bloku (vše se vrátí zpět).
25. **Profil účastníka má každá obrazovka zvlášť** (`hooks/use-participant-profile.ts` není sdílený store). Potvrzení triku
    na `/qr-claim` se proto do arény (`(tabs)/tricks`) samo nedostane. Od 12. 12. 2026 si instance hooku dávají vědět přes
    modulový seznam `profileListeners` (`markTrickCompleted` a `refresh` platí pro všechny obrazovky, obnova je tichá — bez
    přepnutí do načítání). Záloha přes Realtime funguje až od téhož dne: v publikaci `supabase_realtime` byla do té doby jen
    `child_attendance_records`, teď i `participants` a `coach_manual_trick_awards`. **Odběr `postgres_changes` na tabulku,
    která není v publikaci, tiše nic nedělá** — při přidávání odběru vždy zkontrolovat `pg_publication_tables`.
    **Realtime nedorazí appce na pozadí.** QR triku je webová adresa — kdo ho načte foťákem telefonu, potvrdí trik
    v prohlížeči a nainstalovaná appka o tom neví. Proto se profil od 12. 12. 2026 (build 58/52) tiše obnoví i při návratu
    na popředí (`ensureForegroundWatcher`: `AppState` v telefonu, `visibilitychange`/`focus` na webu).
26. **QR trik nemá zámek arény** (David 12. 12. 2026). `teamvys_claim_qr_trick` potvrdí trik z jakékoli úrovně bez ohledu na XP;
    stav `arena-locked` už server nevrací. V cestě náramků je takový trik „Hotovo" i u ještě neodemčeného náramku.
27. **V `server/server.js` nesmí být dvě funkce stejného jména.** Soubor je jeden a obě definice jsou na nejvyšší úrovni —
    platí ta pozdější, i pro kód nad ní. 12. 12. 2026 tak druhá `pragueDayKey(date)` přepsala herní `pragueDayKey(ms)`
    a Automat štěstí padal na „date.getTime is not a function". Teď je jedna a bere `Date` i číslo. Před přidáním pomocné
    funkce do serveru: `grep -n "^function <jméno>" server/server.js`.
28. **Účastník má skleněné bloky a průhledné stránky** (`app/(tabs)/_layout.tsx` kreslí `GlassBackdrop`, bloky mají `...CoachGlass`).
    Záložky účastníka se přepínají bez animace a **na webu navigace neaktivní záložku neschová, jen ji dá pod aktivní** —
    proto má `sceneStyle` u neaktivní `opacity: 0`. Bez toho pod průhlednou stránkou prosvítá předchozí záložka i s nadpisem.
    Lobby (`tricks`), Souboj a Automat mají vlastní pozadí přes celou obrazovku.
29. **Záře za obrázky (`filter: blur`) funguje jen v prohlížeči.** V telefonu z průsvitného kolečka zbude tvrdý kruh —
    záři proto kreslit jen při `Platform.OS === 'web'`, nebo jako radiální přechod v SVG (vzor `components/glass/backdrop.tsx`).
30. **NFC na iPhonu: „Zrušit" v systémovém okně je chyba `UserCancel` s PRÁZDNOU zprávou.** `lib/nfc.native.ts` ji musí
    poznat přes `instanceof nfcModule.NfcError.UserCancel`, ne podle textu — jinak se zrušení bere jako timeout a okno
    „Připraveno ke skenování" vyskakuje znovu (až 150×). Opraveno 12. 12. 2026, platí od buildu 56/50.
31. **Obecný sken trenéra** (`Načíst QR kód` v Docházce, `Naskenovat QR` na obrazovce QR → `attendance?scan=…`) rozlišuje
    kód podle tvaru: odkaz `/api/ticket/<id>?t=<podpis>` → `POST /api/staff/ticket/scan` (jen čtení, nic se neodbavuje),
    odkaz s `qr-claim` → hláška „QR pro děti", cokoli jiného → první lekce zdarma (`TRIAL-…`).

32. **Výpadek sítě není odhlášení** (`vys-aplikace/lib/auth-session.ts`, `hooks/use-auth.ts`, od 12. 12. 2026, build 57/51).
    `supabase.auth.getSession()` při startu obnovuje token (platí hodinu) a při chybě sítě vrátí `session: null`, i když relace
    v úložišti zůstala platná. Appka to dřív brala jako odhlášení → formulář, heslo a kód z e-mailu (typicky v tělocvičně
    se slabým signálem). Teď odhlásí jen chybějící relace nebo `SIGNED_OUT` (server relaci odmítl); uloženou relaci čte
    `readStoredSessionUserId()` hned a bez sítě. **Kdo potřebuje vědět „je přihlášený?", volá `resolveSessionUserId()` nebo
    `useAuth()`, ne holé `getSession()`.** Obnova tokenu v telefonu běží jen na popředí (`AppState` v `lib/supabase.ts`).

33. **Roli admin dává jen pozvánka v `admin_account_invites`, nikdy metadata registrace** (migrace
    `20261214230000_admin_role_only_with_invite.sql`). Do 14. 12. 2026 stačilo poslat veřejným anon klíčem
    `signUp` s `data: { role: 'admin' }` a účet byl admin Team VYS (nebo klubu z `data.org_id`): trigger na `auth.users`
    (`teamvys_sync_auth_user_profile`) věřil metadatům a `teamvys_protect_app_profile_role` kontroloval pozvánku jen
    s `auth.uid()`, které při registraci není. Zneužití v datech není (3 admini, všichni Davidovi). Teď:
    - registrace s `role: 'admin'` bez pozvánky = `parent`; s pozvánkou admin **v organizaci z pozvánky**, ne z metadat;
    - pozvánka se páruje na e-mail účtu v `auth.users`, ne na `app_profiles.email` (ten si klient napíše sám);
    - pozvánka je jednorázová: po použití (`used_at`) ji nezíská nikdo další, ani po smazání účtu. Stará
      `admin@teamvys.cz` je tím zavřená;
    - `INSERT` admina bez pozvánky skončí jako `parent` **i ze SQL editoru a ze serveru**. Povýšit jde jen `UPDATE`
      bez JWT (service role, SQL) — tak to dělá `provisionOrganization`: účet z registrace klubu vznikne jako `parent`
      a adminem se stane až po zaplacení nebo pozvánce;
    - `coach` a `coordinator` si při registraci zvolit jde (appka to nabízí), druhou pojistkou je
      `coach_profiles.approval_status` a řádek v `coordinator_profiles`. **Nová oprávnění proto nikdy nevázat jen na
      `app_profiles.role`** u těchhle dvou rolí. Na serveru to hlídá `requireCoach` / `requireStaff` (schválený trenér)
      a `requireCoordinator` (přiřazený kraj), v DB `teamvys_is_approved_coach()` a `teamvys_is_assigned_coordinator()`
      (od 14. 12. 2026 ji používá `teamvys_set_nfc_card_status`; do té doby stačila samozvaná role). Schválení
      trenéra viz bod 34.
    Potvrzení e-mailu je v Supabase vypnuté (`mailer_autoconfirm: true`), takže e-mail u účtu není důkaz, že ho člověk
    vlastní: pozvánku na ještě nezaregistrovaný e-mail získá ten, kdo se s ním zaregistruje první. Zkouška triggeru
    bez dat na produkci: `do $$ … insert into auth.users … raise exception … $$` (výjimka vše vrátí zpět).
34. **Trenér je trenérem až po schválení, i pro databázi** (migrace `20261215100000_coach_only_after_approval.sql`).
    Stav schválení v `coach_profiles` hlídal trigger jen při `UPDATE`. Kdo si účet založil mimo appku, mohl vložit vlastní
    řádek rovnou s `approval_status: 'approved'` a viděl děti, docházku i dokumenty. Zneužití v datech není (všech
    18 schválených trenérů schválil admin). Teď vlastní `INSERT` vždy skončí jako `pending`; schválený rovnou smí vzniknout
    jen od admina, ze serveru nebo ze SQL. V RLS pro trenéry proto vždy `teamvys_is_staff()` (admin nebo schválený trenér),
    **nikdy `teamvys_app_role() = 'coach'`** — to splní i neschválený. Takhle byly otevřené `coach_live_locations`,
    `training_spots` (zápis), `coach_training_game*` a hlavně `nfc_scan_log` (deník přiložených čipů se jmény dětí četl
    kdokoli přihlášený). Deník dnes jen zapisuje skener trenéra, číst ho jde jen přes SQL.
35. **Funkce `SECURITY DEFINER` obchází RLS, oprávnění si musí zkontrolovat sama** (migrace
    `20261215110000_staff_functions_guarded.sql`). Supabase dává `EXECUTE` na každou novou funkci v `public` i roli `anon`,
    tedy komukoli s veřejným klíčem appky. Do 15. 12. 2026 tak šlo bez přihlášení zapsat dítěti docházku a odepsat vstup
    (`teamvys_scan_digital_pass`, `teamvys_record_manual_attendance`), přečíst hodiny a sazbu trenéra
    (`teamvys_recalculate_coach_payout`) a stáhnout jména všech dětí (`teamvys_klubicka_leaderboard`, limit určoval volající).
    Podle `pg_stat_statements` (od 10. 9.) to nikdo cizí neudělal. U každé nové funkce:
    - `revoke execute … from public, anon`, a když ji volají jen triggery, i `from authenticated`;
    - na začátku `if auth.uid() is not null and not public.teamvys_is_staff() then raise … '42501'` (bez JWT pak dosáhne
      jen server a SQL); u seznamů jen klub volajícího a pevný strop počtu řádků;
    - **NULL v podmínce kontrolu přeskočí** (`NULL <> 'admin'` ani `not NULL` neplatí). Proto `teamvys_app_role()` vrací
      u člověka bez profilu `''`, nikdy NULL. Na tom stojí i `teamvys_is_staff()`.
    Co smí spustit nepřihlášený: `select proname from pg_proc where pronamespace = 'public'::regnamespace and prosecdef
    and has_function_privilege('anon', oid, 'execute');` — vedle triggerů jen pomocné `teamvys_is_*`, `teamvys_app_role`,
    `teamvys_org_match`, `teamvys_actor_in_org`, `teamvys_user_org_ids`, `teamvys_klubicka_my_rank`,
    `teamvys_public_organizations` (výběr klubu při registraci) a `teamvys_claim_qr_trick` (sama vrátí `not-authenticated`).
36. **Docházku dítěte nemazat ručně v tabulce, jen přes `teamvys_remove_child_attendance`** (migrace
    `20261215130000_remove_child_attendance.sql`, endpoint `POST /api/staff/child-attendance/remove` s `recordId` a `childName`;
    admin ve svém klubu, koordinátor na místech svého kraje s oprávněním `backdated_child_attendance`). Jeden zápis totiž mění
    pět míst: záznam lekce, vstup na permanentce (i `manual_entries` a „naposledy načteno"), `participants.attendance_done`
    (klubíčka), oznámení v `parent_notifications` (z něj se rodiči skládá docházka) a deník. Funkce vrací všechno najednou
    pod zámkem, druhé volání skončí jako `not-found`. Záznam lekce si nepamatuje, ze které permanentky se vstup odečetl,
    a ruční nebo zpětný zápis bez platné permanentky neodečetl nic; funkce to pozná podle času posledního načtení, jinak
    podle počtu zápisů a odečtených vstupů dítěte, a vstup pak nevrací. Kdo co smazal: `nfc_scan_log`, `status = 'removed'`.
37. **Výchozí `org_id` je klub přihlášeného, ne pevně Team VYS** (migrace `20261215150000_default_org_from_member.sql`).
    43 tabulek má default `teamvys_default_org_id()` = `app_profiles.org_id` přihlášeného, bez přihlášení Team VYS.
    Server (service role) tedy u klubu musí `org_id` dál posílat sám. Nové tabulce s `org_id` dát stejný default, ne natvrdo uuid.
    Sazbu trenéra klubu bere databáze z `organizations.default_coach_hourly_rate` (`teamvys_club_coach_rate`), když zapisuje
    sám trenér: appka posílá pevných 500 Kč. Pro Team VYS funkce vrací null a sazba se počítá jako dřív. Řádek v `coach_payouts`
    patří klubu trenéra, i když přepočet spustí server.
38. **Plný kroužek pouští k nákupu děti, které do něj už chodí** (17. 12. 2026, server `e55430a`, appka `b08d8d6d`).
    `ensureProductCapacity(productId, participantId)` počítá různé děti se zaplaceným nákupem kroužku (10 i 15 vstupů,
    `capacityProductIds`). Dítě, které tam nákup nebo permanentku už má (`participantAlreadyInCourse`, projde i převedená
    papírová permanentka bez nákupu), nové místo nezabírá, takže si obnovu koupí i v plném kroužku. Jen kroužky,
    u workshopu a tábora ne. Všech pět míst, která kapacitu hlídají (Stripe platba, Checkout, členství, poukaz, nadace),
    musí `participantId` posílat. Appka (`platby.tsx`) bere kroužky dítěte z jeho permanentek (`product_id` bez `-15`)
    a místo „Obsazeno“ mu ukáže „Místo máte“ s tlačítkem Koupit.
39. **Dítě s vyčerpanou permanentkou zapsané ručně** (17. 12. 2026). Čtečka vstup odmítne a trenér dítě zapíše ručně,
    databáze přitom nic neodečte (`teamvys_record_manual_attendance` vrací jen `registered`, signaturu neměnit kvůli starým
    verzím appky). Appka si proto zaplacené vstupy na tom místě zjistí sama ještě před zápisem (`paidEntriesBefore`
    v `attendance.tsx`, počítá jako ta funkce) a ukáže „Zapsáno bez zaplaceného vstupu“; rodiči se k oznámení o příchodu
    připíše, že je permanentka vyčerpaná. Bez permanentek v klubu žádné varování. E-mail „dítě zapomnělo kartičku“
    (`POST /api/notifications/forgot-card`) server pošle, jen když ruční zápis dnes na tom místě opravdu odečetl vstup:
    `last_scan_at` píše databáze anglicky („Tuesday 15. December 2026 17:36“), zpětný zápis česky, obojí čte `passScanDayKey`.
40. **Ruční zápis dítěte, které mezi svěřenci není** (19. 12. 2026, appka `96ba3301`). Svěřenci trenéra (`use-coach-wards.ts`)
    jsou jen děti s jeho kroužkem v `active_course` / `extra_courses`. Ten dítě dostane nákupem permanentky nebo prvním
    zápisem přes `teamvys_record_manual_attendance` (zpětný zápis z adminu ho nenastaví). Zaregistrované dítě bez platby
    proto trenér dřív nezapsal vůbec („není v seznamu svěřenců“, Zdiměřice 18. 12.). Teď `logManualChild`
    hledá i v celém klubu (`findClubChildByFullName`: RLS pustí trenéra na děti jeho klubu, háčky nerozhodují, ze
    stejnojmenných bere jako databázová funkce nejdřív dítě s tímhle kroužkem, pak nejstarší) a funkci posílá jméno
    přesně podle profilu. Dítě s kroužkem jinde dál dostane „Chodí do jiného kroužku“. Bez permanentky varování
    „Nemá zaplacenou permanentku“ a věta rodiči, pokud klub permanentky vůbec prodává. Status `unknown` se už nehlásí jako zapsaný.
41. **Trenér pošle rodiči zprávu o platbě jedním klepnutím** (19. 12. 2026, appka `583c0c9f`). Karta „Zapsáno bez
    zaplaceného vstupu“ po ručním zápisu i karta „Vstup se nezapsal“ po čipu, který neprošel kvůli placení
    (`all-passes-used`, `membership-expired`, `wrong-location`, `no-active-pass`), má tlačítko „Poslat rodiči zprávu“
    (`OutcomeAction` v `components/coach/scan-outcome.tsx`). Odešle hotový text z `lib/payment-reminder.ts` do chatu
    trenér–rodič přes běžné `/api/chat/conversations` a `/messages`, takže rodiči přijde i oznámení s textem. Rodiče hledá
    podle `participants.parent_profile_id` (id dítěte z karty: u čipu `assignment.wardId`, to je `pass.participantId`;
    tabulka `nfc_chip_assignments` je prázdná). Tlačítko jen při zapnutém `module_chat`; že dítě chodí na místo trenéra,
    hlídá server (`chatLinkedChildren`). Dítě nalezené ručně v celém klubu (past 40) tam projde, protože ruční zápis mu
    předtím nastaví `active_course`. Chyba (rodič bez účtu, bez signálu) se plynule rozbalí pod tlačítkem.
42. **Data jednoho účtu nesmí přežít odhlášení** (19. 12. 2026, appka `2b0706a3`, web nasazen týž den, do telefonů
    s 1.0.16). Hooky drží načtená data v proměnné modulu a načtou je znovu, jen když je mezipaměť prázdná. Odhlášení
    appku nerestartuje, takže další účet ve stejném běhu (rodič a dítě na jednom telefonu) dostal nákupy, permanentky,
    oznámení, dokumenty dítěte se zdravotními údaji, docházku i účty trenérů k výplatě toho předchozího. Změnu
    přihlášeného uživatele teď hlídá jediné místo `lib/account-scope.ts` (načítá ho `hooks/use-auth.ts`, běží od
    spuštění appky). Při změně:
    - zvedne pořadí účtu, takže opožděné odpovědi pro předchozí účet se zahodí;
    - zavolá úklidy hooků;
    - smaže kopie dat účtu v telefonu (`ACCOUNT_STORAGE_KEYS`, vlastník v `vys.accountOwner`);
    - obrazovkám, které zůstaly otevřené pro nový účet, načte data znovu.

    Odhlášení je jen `SIGNED_OUT` (past 32). Obnovení tokenu téhož účtu nic nemaže a obrazovka, která při odhlášení mizí,
    se nepřekresluje naprázdno. Fronta NFC skenů bez signálu (`vys.pendingScans.v1`) zůstává, protože je to docházka dětí.
    Předvolby zařízení a pomůcky k přihlášení (`vys.role`, `vys.authProfile`, souhlas s cookies, tutoriály) taky zůstávají.
    Chat (`use-chat.ts`) hlídání účtu přebírá odtud.

    **Nový hook s mezipamětí v modulu musí:**
    - zaregistrovat `onAccountChange`: vymazat paměť a u nového účtu s otevřenou obrazovkou poslat prázdný stav a vrátit
      funkci, která data načte znovu;
    - načítat přes `loadForAccount(načti, ulož)`;
    - přidat klíč s daty účtu v AsyncStorage do `ACCOUNT_STORAGE_KEYS`.

    Test: `node scripts/account-switch-test.mjs` spustí skutečné hooky v Node s podvrženým Supabase a úložištěm. Na kódu
    před opravou ukáže 29 chyb.

## 7. Deploy — rychlá tabulka

| Co | Příkaz | Vercel projekt |
|---|---|---|
| Express API | `cd ~/Documents/GitHub/Vys-app && npx vercel deploy --prod --yes` | `server` |
| teamvys.cz | totéž z kořene repa (auto-deploy nejede) | `vys-web` |
| Admin | `cd ~/Desktop/aplikacevys.cz && npm run build && npx vercel --prod --yes` | `aplikacevys-web` |
| Web appka | `cd ~/Desktop/vys-aplikace && npm run deploy:web` | `vys-expo-web-export` |
| Úprava do telefonů | `cd ~/Desktop/vys-aplikace && npm run update:phones -- "Co se mění"` (od verze 1.0.16) | — |
| Store buildy | `npm install`, pak `npx eas-cli@latest build --platform all --profile production --non-interactive --auto-submit-with-profile alpha --no-wait` (Node 22+) | — |

**Domény, které jen přesměrovávají** (koupené 10. 12. 2026 u WEDOSu, DNS míří na Vercel): parkourtabory.cz → `/tabory`,
parkourworkshopy.cz → `/workshopy`, parkourlekce.cz a parkourkruzky.sk → `/krouzky`, teamvys.sk → teamvys.cz (cesta zůstává).
Řeší je pravidla `has: host` v `teamvys.cz/next.config.ts` (s `utm_source=<doména>`), domény visí na projektu `vys-web`.
aplikaciavys.sk → www.aplikacevys.cz je doménový redirect v projektu `aplikacevys-web`. Nová doména = připojit k projektu
(i s www) + u WEDOSu záznamy A a CNAME podle Vercel `get_domain_config`; detail v paměti `reference_domeny.md`.

Web appka má veřejnou URL **`https://app.aplikacevys.cz`**. Odkazy nehardcodovat —
používat `lib/app-urls.ts` (`webAppUrl()`), jinak uživatel po návratu z Stripe přijde o session.

### Úprava do telefonů, nebo nové sestavení (od 16. 12. 2026)

Appka má Expo úpravy (EAS Update, balíček `expo-updates`, kanál `production`). Telefon si úpravu stáhne na pozadí
při spuštění nebo po návratu po víc než 10 minutách a použije ji **až při dalším spuštění**. Verze 1.0.15 a starší
úpravy přijmout neumí.

- **Stačí úprava:** obrazovky, texty, barvy, logika, volání serveru, obrázky a zvuky načítané kódem, balíčky čistě v JavaScriptu.
- **Je potřeba nové sestavení:** nativní balíček (přidat, odebrat, zvednout verzi), oprávnění a jejich texty, ikona,
  úvodní obrazovka, pluginy v `app.json`, verze Expo SDK nebo React Native, `build` v `eas.json`.
- **Rozhodne `npm run update:check`:** porovná otisk nativního základu (`runtimeVersion` = `fingerprint`, pravidla ve
  `fingerprint.config.js`) s hotovými sestaveními. Do telefonu s jiným otiskem se úprava nedostane.
- **Vrácení poslední úpravy:** `npm run update:undo`. Telefony dostanou předchozí úpravu, a když žádná nebyla, verzi z obchodu.
- **Úprava odnese celý `main`.** Když nová obrazovka potřebuje nový endpoint nebo sloupec, nasadit nejdřív server a migraci.
  Server musí dál rozumět i starší appce: úprava se projeví až při druhém otevření a verze 1.0.15 ji nedostane vůbec.

Pasti (holé `eas update`, druhé vrácení, nativní změna v `main`) jsou ve `vys-aplikace/CLAUDE.md`, sekce „Úpravy rovnou do telefonů“.

### Git push (token z Keychainu)

```bash
TOKEN=$(security find-generic-password -s "GitHub - https://api.github.com" -a kropadave -w) && \
git -c credential.helper= -c "http.https://github.com/.extraheader=Authorization: Basic $(printf 'kropadave:%s' "$TOKEN" | base64)" push origin main
```

---

## 8. Známé nesrovnalosti (k 16. 10. 2026)

- **Značka se píše „Team VYS" S MEZEROU.** Nikdy `TeamVYS`. Sjednoceno 16. 10. 2026 napříč všemi
  třemi repy (předměty e-mailů v `server/server.js`, Stripe `description`, PDF potvrzení,
  obchodní podmínky, GDPR, store listing) i ve 3 řádcích `participants.last_name`.
  **Výjimka, která zůstat musí: `"slug": "TeamVYS"` v `vys-aplikace/app.json`** — identifikátor
  Expo/EAS projektu, změna rozbije buildy. Historické migrace se nepřepisují.
- **E-maily nesou značku organizace (od 12. 12. 2026).** `emailBrandForOrg(orgId)` v `server/server.js`
  vrací značku: Team VYS má svou natvrdo (`VYS_EMAIL_BRAND`, HTML se nesmí změnit), cizí klub dostane
  `organizations.name` + `contact_email` (cache 5 min; při chybě neutrální značka, nikdy Team VYS).
  Od 14. 12. 2026 si to klub přepíše sám v adminu (Nastavení → E-maily klubu, `organizations.email_settings`:
  `senderName`, `replyTo`, `signature`; prázdné = název a kontakt klubu) — viz sekce „Kluby: Stripe z adminu…“.
  `brandEmailHtml({ …, brand })` ji dá do hlavičky, podpisu a patičky („Odesláno přes aplikacevys.cz"),
  `emailSenderFor(brand)` nastaví jméno odesílatele na název klubu (adresa zůstává naše `SMTP_FROM`)
  a `replyTo` na kontakt klubu. **Nový e-mail = vždy předat `brand` a `...emailSenderFor(brand)`**,
  jinak cizímu klubu odejde pod Team VYS. Záměrně pod Team VYS zůstává: dárkové poukazy (jen VYS),
  e-maily platformy správcům organizací (schválení, konec zkušební doby) a auth e-maily ze Supabase
  (společné pro všechny organizace, viz další bod).
- **Šablony Supabase Auth e-mailů pořád říkají „TeamVYS".** Předmět „Obnova hesla TeamVYS" nejde
  z kódu — žije v Supabase dashboardu (Authentication → Emails). Opravit ručně.
- **Fallback příjmení při registraci bez příjmení je název firmy.** Trigger
  `handle_new_user` dosazuje `last_name = 'Team VYS'` → v DB jsou děti „Mytlepek Team VYS",
  „Deniel Team VYS", „Matyáš Team VYS". Chtělo by to doplnit skutečná příjmení a změnit fallback.
- **Supabase běží na FREE plánu a NEMÁ ŽÁDNÉ ZÁLOHY.** Org `rnmnlhlauakvsfypxbmt`
  („kropadave's Org"), plán `free`, compute NANO, region eu-west-1, Postgres 17.6.
  Free plán neumí PITR ani denní zálohy → v DB je 170 dětí, 132 rodičů a 85 reálných plateb
  bez možnosti obnovy. **Největší otevřené riziko celé platformy.**
- **Security advisors (16. 10. 2026):** 1× ERROR `security_definer_view` na
  `public.camp_medical_overview` (**opraveno 21. 11. 2026** — `security_invoker = true`); 6× tabulka s RLS bez policies (`coordinator_*`,
  `product_admin_info`, `product_interests` — záměr: service-role only); 40 `SECURITY DEFINER`
  RPC volatelných rolí `anon`; `teamvys_coach_session_is_workshop` a `teamvys_touch_document_slot`
  mají mutable `search_path`; vypnutá ochrana proti uniklým heslům v Auth.
- ~~**`workshop_xp_awards` měla otevřenou policy** `workshop_xp_awards prototype all`~~ — **zavřeno
  21. 11. 2026** (migrace `20261121150000_close_client_writes_purchases_workshop_xp.sql`). XP za
  workshop zapisuje jen SECURITY DEFINER RPC `teamvys_claim_workshop_xp(p_product_id,
  p_product_title, p_ts, p_coach_id, p_participant_id)`: smí ji volat přihlášený účastník sám za
  sebe nebo rodič za své dítě, XP počítá server z `coach_tricks` (1 ze 2 triků = polovina).
  Čtení: vlastník, rodič dítěte, staff. Dvojice triků workshopu je v té funkci **a** ve
  `vys-aplikace/lib/workshop-ticket.ts` (`workshopSkillIds`) — nový workshop doplnit na obou místech.
  Pozn.: řádek ve `workshop_xp_awards` je jen záznam, do `participants.xp` se nepřičítá (tak to
  bylo i dřív).
- ~~**`parent_purchases scoped write` dovolovala přihlášenému rodiči vložit vlastní řádek**~~ —
  **zavřeno 21. 11. 2026** (stejná migrace). Zápisová policy zrušena bez náhrady a rolím `anon`
  i `authenticated` odebrána práva INSERT/UPDATE/DELETE: do `parent_purchases` zapisuje **jen
  server** (service role). Žádný klient tam nepíše — admin jen čte. V appce odstraněn
  `addParentPurchase`; „Skrýt z profilu" u proběhlé vstupenky (workshop i tábor) ji schová jen v zařízení
  (`hideParentPurchase`, AsyncStorage), řádek nákupu zůstává jako doklad o platbě.
- **Kontaktní e-mail je rozdvojený.** `LEGAL_ENTITY` v obchodních podmínkách, `shared/content.ts`
  i `vys-aplikace/lib/public-content.ts` uvádějí **`ahoj@teamvys.cz`**, zatímco Stripe účtenky
  a Google Play mají **`info@teamvys.cz`**.
  **Rozhodnutí Davida (16. 10. 2026):** `ahoj@` je skutečná schránka, `info@` je skupina,
  ale navenek se má všude používat **`info@teamvys.cz`** → nahrazovat `ahoj@` za `info@`.
- **Telefon je rozdvojený.** V kódu a DB `734 167 417`, na plakátech a v náboru `602 120 115`.
- **Na webu není Meta Pixel ani GA4** → konverze z reklam se neměří.
- **Zastaralý duplikát repa** v `~/Desktop/VYSE-vše/Vys-app` (poslední commit 24. 9. 2026)
  a vedle něj `Vys-app (kopie)`. Celkem **24 GB**. Needitovat — pracovní kopie je v
  `~/Documents/GitHub/Vys-app`.
- **POZOR: „VYSE" není „VYS".** Složka `~/Desktop/VYSE-vše/` a Vercel projekty `vyse` / `vyse-app`
  patří k **úplně jinému, staršímu Davidovu projektu** (appka na online coaching) a s Team VYS
  nemají nic společného. Nemíchat je dohromady.

## Elektronické podpisy dokumentů rodičů (od 19. 11. 2026)

- Rodič podepisuje sloty z `document_slots` (šablona `document_templates.body` = intro/clauses/fields) v `vys-aplikace/components/document-slots-checklist.tsx`; brána před platbou `components/purchase-doc-gate.tsx` + server `assertRequiredDocumentsSigned`.
- **Podpis zapisuje jen server:** `POST /api/course-documents/sign` (`requireParentOrAdmin` + `assertParticipantAccessible`). Ukládá do `course_documents` navíc `signed_by_profile_id`, `signed_by_role` (parent / participant / **admin = zapsáno za rodiče**), `signed_at`, `signed_ip`, `signed_user_agent`, `template_snapshot` (celá šablona, jak ji rodič viděl), `template_version` (sha256 + updated_at), `legal_version`, `app_version`. Nahraný sken jde stejným endpointem (`scan: {path, filename}`), soubor se nahrává do storage z klienta.
- **Verzování:** podepsaný řádek se nikdy nepřepisuje. Nový podpis téhož slotu = nový řádek `version+1` (id s příponou `-v<N>`), starý dostane `superseded_by`. Čtení aktuálního stavu vždy filtrovat `superseded_by is null` (appka, admin, `assertRequiredDocumentsSigned`, vstupenka).
- **Podpis před platbou:** nákup ještě neexistuje, proto se ukládá s `purchase_id = presign-<product_id>` (`presignPurchaseId` v `vys-aplikace/lib/course-documents.ts`). Kdo hledá dokumenty k zaplacenému nákupu, musí číst obě id — `useDocumentSlots` to dělá sám a o novém podpisu řekne všem otevřeným místům (`onDocumentSigned`).
- **RLS** `course_documents parent write`: rodič z klienta nesmí vkládat/měnit řádky se `status='signed'` (čtení přes `scoped read` zůstává). Migrace `20261119120000_course_documents_signature_provenance.sql`.
- Po podpisu jde rodiči automatický e-mail (SMTP přes `paymentEmailer`, od 12. 12. 2026 všem organizacím pod jejich značkou) se zněním dokumentu, hodnotami a časem podpisu.
- Admin (aplikacevys.cz, sekce dokumentů) ukazuje u podepsaného řádku kdo · kdy přesně · roli · verzi · IP a náhled „Znění dokumentu v okamžiku podpisu“ ze snapshotu.

## Dokumenty u produktu (od 7. 12. 2026 i ve formuláři Přidat produkt)

- Dokument produktu = řádek `document_slots` s `product_id` (výchozí dokumenty organizace mají `product_id` NULL a platí pro celý typ aktivity). `fulfillment`: `electronic` = šablona z knihovny (`template_id` → `document_templates.body`), rodič vyplní a podepíše v appce; `upload` = soubor ke stažení (`template_path` v bucketu `document-templates`), rodič ho vyplní a nahraje zpět.
- **Admin:** u existujícího produktu karta `ProductDocumentSlotsCard`; při zakládání oddíl „Dokumenty" (`NewProductDocumentsField` v `product-document-slots-card.tsx`) — koncepty se zapíšou hned po vytvoření produktu (`persistProductDocumentDrafts`), protože dřív produkt nemá id. Jde přidat dokument z knihovny (elektronický i souborový) nebo nahrát vlastní soubor.
- **Dokumenty visí na základním produktu.** Varianta kroužku `-15` a další turnusy tábora (`-t2`… → `-t1`) je sdílejí: appka `documentSlotProductIds()` v `hooks/use-document-slots.ts`, server stejnojmenná funkce (brána před platbou `assertRequiredDocumentsSigned` i `POST /api/course-documents/sign`). **Appka to umí až od buildu 1.0.13 (iOS 47 / Android 41)** — starší verze u varianty `-15` dokument produktu neukážou.
- Server před platbou vynucuje jen povinné **elektronické** dokumenty; povinné nahrání souboru hlídá brána v appce (`purchase-doc-gate.tsx`).
- **„Povinné až po zaplacení" (od 23. 12. 2026):** `document_slots.required_after_payment` (s `required = false`). Platbu neblokuje
  (server `assertRequiredDocumentsSigned` ho nevidí), ale po zaplacení ho appka bere jako povinný: `useDocumentSlots` má `phase`
  — `'before'` (brána před platbou) takové sloty vynechá a jen je vyjmenuje v šedém řádku „Po zaplacení ještě doplníš: …",
  `'after'` (výchozí: karta dítěte, vstupenka, okno po platbě) je počítá mezi povinné. Hned po platbě se v Platbách otevře okno
  „Zaplaceno. Ještě dokumenty" (`PurchaseDocGate` s `justPaid`), jde zavřít a doplnit později. Admin: tři volby u dokumentu
  „Před platbou / Po zaplacení / Nepovinné" (`product-document-slots-card.tsx`). Migrace `20261223100000_…`.
- **Upomínky na tyhle dokumenty (od 23. 12. 2026):** cron `/api/cron/document-reminders` (denně 16:30 UTC, `CRON_SECRET`),
  `runDocumentReminders` v `server.js`. Projde zaplacené nákupy (`parent_purchases.status = 'Zaplaceno'`) typů, které mají
  dokument „po zaplacení", a komu něco chybí, pošle zprávu do zvonečku + push + e-mail. Nejvýš tři na nákup: `after3` (3 dny
  po zaplacení, akce dál než 14 dní), `before14` (14 až 4 dny před prvním dnem), `before3` (3 dny až den předem, s větou,
  že bez dokumentů dítě nepřijmeme). V den platby nic, mezi dvěma upomínkami aspoň 2 dny, od prvního dne akce nic.
  Proti dvojímu odeslání tabulka `document_reminders` (id `<nákup>:<fáze>`, jen service role). První den se čte z textu
  termínu (`firstDayInText`, bere ho z produktu, ne z nákupu). `?dryRun=1` jen vypíše, komu by šla (bez jmen), s ním jde
  přes `&day=RRRR-MM-DD` zkusit jiný den. Zkouška bez databáze: `node scripts/zkouska-upominky-dokumentu.js`.
  **Past:** dvě děti jednoho rodiče na stejném táboře = dvě samostatné upomínky.
  **Past:** appky do verze 1.0.15 sloupec neznají — takový dokument berou jako nepovinný před platbou i po ní (web hned, telefony od 1.0.16).
- **Tábory Team VYS (od 23. 12. 2026):** výchozí sloty typu `Tábor` jsou tři — „Přihláška na tábor" (elektronická, před platbou;
  smluvní podmínky, storno, závazek zdravého dítěte, GDPR), „Zdravotní dotazník" (elektronický, po zaplacení; klíče `allergies`,
  `health_limits`, `medication`, `emergency_phone` se přes `syncHealthFromSignedDocument` propíšou k dítěti) a „Prohlášení
  k odchodu dítěte a lékům" (PDF ke stažení, rodič nahraje podepsané; po zaplacení). Posudek lékaře ani bezinfekčnost se nechtějí:
  pětidenní příměstský tábor není zotavovací akce (§ 8 zákona 258/2000 Sb.), jen „jiná podobná akce pro děti" (§ 12); šestý den nepřidávat.
- **Předvyplnění:** nový elektronický dokument si vezme textové hodnoty z posledních podepsaných dokumentů dítěte (`signedPrefill`
  v `document-slots-checklist.tsx`, bez souhlasů) a přes ně údaje z profilu dítěte a rodiče (`accountPrefill`).

## SMS leadům z reklam (od 23. 11. 2026)

Leady z Meta formulářů **nejsou v DB** — žijí v Google Tabulkách „Leady Meta - <Město>". Aby jim šla poslat SMS přes stejnou bránu (BulkGate) jako rodičům:

- **Tabulka `lead_sms_outbox`** (`supabase/migrations/20261123170000_lead_sms_outbox.sql`): `phone`, `body`, `city`, `dedupe_key` (unikát `telefon|město` → stejné číslo nedostane návod dvakrát), `status` queued → sending → sent/failed, `provider_response`. RLS zapnuté bez policies = jen service role.
- **`POST /api/lead-sms/flush`** (server.js, hned za `sendSmsToParents`): odešle, co je ve frontě (max 60 na zavolání, atomické převzetí řádku), vrátí `{sent, failed, remaining, credit}`. **Nepřijímá číslo ani text**, proto je veřejný — bez zápisu do DB přes něj nikdo SMS neodešle. Jen čísla +420, text bez diakritiky max 306 znaků (2 segmenty), **mimo 8–21 h neposílá** (vrací `deferred`).
- **Kdo do fronty zapisuje:** marketingový autopilot skriptem `~/.claude/scheduled-tasks/marketing-autopilot/lead_sms.py <Mesto> <telefony…>` (SQL přes `npx supabase db query --linked`, pak flush). Šablona SMS a rozvrhy měst jsou v tom skriptu — při změně rozvrhu upravit i tam.
- Kredit BulkGate: ~2 kredity za SMS (2 segmenty); stav vrací flush (`credit.credit`).

## Výplaty trenérů (od 4. 12. 2026)

- **Částku určuje jen server:** `POST /api/admin/trainer-payouts` → `calculateTrainerPayout()` v `server.js`. Částka poslaná z adminu slouží jen ke kontrole, žádný fallback na ni není. Když server spočítá 0, vrátí 400 („Za YYYY-MM už není co vyplácet … Obnov stránku.").
- **Co patří do výplaty za měsíc P:** nevyplacené řádky `coach_attendance_records` a `admin_attendance_adjustments` (`paid_period_key is null`), jejichž měsíc tréninku je P (`trainingMonthKey()`: `date_text` „d. m. yyyy", jinak `created_at`). Nevyplacený řádek ze staršího měsíce, za který už výplata odešla (zpětný zápis), jde jako **doplatek** do nejbližší další výplaty.
- **Značka zaplacení:** po upsertu převodu do `admin_coach_payout_transfers` server zapíše `paid_period_key = P` na použité řádky. Když se to nepovede, výplata platí a odpověď nese `warning`. Trigger `teamvys_guard_paid_period_key()` nedovolí značku měnit nikomu kromě service role (trenér si upsertem z appky záznam „neodznačí").
- **Bonusy:** `coach_payouts.approved_bonuses` je celoživotní součet. Do výplaty jde jen `approved_bonuses − Σ admin_coach_payout_transfers.bonus_amount` (vyplacená část se ukládá ke každému převodu). Bonus vítěze žebříčku se počítá za konkrétní měsíc.
- **Admin (aplikacevys.cz, `admin-dashboard.tsx`) počítá stejně:** Výplaty = `payoutForPeriod()` (měsíc s odeslanou výplatou ukazuje 0 + řádek doplatku); detail trenéra = `coachOwedSummary()` („k výplatě" jen za uzavřené nevyplacené měsíce, běžící měsíc zvlášť); Finance → dlaždice Trenéři podle vybraného období; karta v Přehledu = aktuální měsíc.
- **Trenér zaplacený výjimečně ručně z banky (od 14. 12. 2026):** hlavní cesta je dál Stripe, tohle jen zapíše, že peníze už odešly jinudy — server nic neposílá.
  - `POST /api/admin/trainer-payouts/bank-transfer` (`coachId, coachName, periodKey, amount` hrubá, `netAmount` po dani, `paidOn` ISO datum): částku počítá server stejně (`calculateTrainerPayout` + 15 % daň u DPP bez růžovky); když se od adminu liší, 409 a nic se nezapíše. Jen uzavřený měsíc. Vznikne řádek v `admin_coach_payout_transfers` s `mode = 'bank_transfer'`, bez Stripe ID, `created_at_text` = den platby, a docházka dostane `paid_period_key` jako u Stripe. Jeden měsíc = jedna výplata, takže Stripe už za něj nic nepošle.
  - `DELETE /api/admin/trainer-payouts/bank-transfer/:coachId/:periodKey`: vrátí omyl přes `teamvys_undo_bank_payout()` — smaže řádek a uvolní přesně záznamy z `paid_record_ids` (dřív označená docházka zůstane). Výplatu přes Stripe vrátit nejde (409).
  - Admin: `components/admin/bank-payout.tsx` („Zaplaceno převodem" / „Vrátit zpět") v rozbaleném řádku Výplat a v detailu trenéra na tmavé kartě „K výplatě" (`components/admin/coach-payout-card.tsx`, od 21. 12. 2026 vlastní soubor). Funguje i klubům bez Stripe výplat. Migrace `20261214120000_manual_bank_payouts.sql`.
- Migrace `20261204120000_coach_payout_paid_markers.sql`: sloupce `paid_period_key` a `bonus_amount`, guard trigger, backfill podle `created_at` v období odeslaných výplat (ověřeno: označené součty = hrubé říjnové částky všech 7 převodů) a ruční výjimka Karolína Ryšková (trénink 17. 10. zapsaný 9. 11. → `2026-10`).

## Předplatná klubu ve Financích (od 13. 12. 2026)

Pravidelné platby organizace (nástroje, telefon, domény, pojištění) se zapisují v adminu → Finance → dlaždice
**Předplatná** a samy se počítají do výdajů. Platí pro každou organizaci zvlášť.

- **Tabulka `org_subscriptions`** (`org_id`, `name`, `supplier_match`, `amount`, `period` monthly/yearly, `billing_day`,
  `started_month`, `ended_month`, `confirmed_through` — měsíce jako text `YYYY-MM`). RLS: jen admin své organizace
  (`teamvys_app_role() = 'admin' AND teamvys_org_match(org_id)`). Admin čte a zapisuje přímo z prohlížeče, server v tom není.
- **Logika je celá v `aplikacevys.cz/src/lib/org-subscriptions.ts`**, okno v `src/components/admin/finance-subscriptions.tsx`,
  zapojení ve `FinanceOverviewSection` (umělé položky `subscription:<id>:<měsíc>` přidané k `financeEntries`, kategorie „Předplatná").
- **Jak se počítá:** měsíční každý měsíc od `started_month`, roční jednou ročně ve stejném měsíci (ne po dvanáctinách);
  v běžícím měsíci až ode dne stržení; nejdéle do `ended_month`.
- **Měsíční otázka „Platíte tohle pořád?":** počítají se měsíce do `confirmed_through` a k nim **jedna** další platba.
  Bez odpovědi se dál nepočítá nic — zrušená a zapomenutá služba tak nezkresluje výdaje. „Platím" posune `confirmed_through`
  na běžící měsíc, „Už ne" nastaví `ended_month` (poslední zaplacený měsíc). Na čekající otázku upozorňuje odznak u Financí
  v menu a kulička na dlaždici.
- **Faktury se nepočítají dvakrát:** faktura (mimo trenéry, koordinátory a haly), jejíž dodavatel nebo popis obsahuje
  `supplier_match` (celé slovo; prázdné = název předplatného), se počítá sama a ve Financích spadne do kategorie „Předplatná".
  Odhad za ten měsíc se vynechá, pokud faktury dají aspoň polovinu ceny předplatného (drobný doplatek, třeba dokoupený kredit,
  odhad nenahradí).
- Změna částky platí zpětně pro měsíce bez faktury → při zdražení ukončit a založit znovu s novou cenou.
- **Návrhy z faktur** (`suggestSubscriptions`): faktura, která k žádnému předplatnému nepatří a vypadá jako pravidelná
  platba (v popisu období, „předplatné / tarif / vyúčtování / na 1 rok", nebo stejný dodavatel s podobnou částkou dva měsíce
  po sobě), se v okně nabídne na jedno kliknutí. Reklama, hodiny práce, poplatky a jednorázové nákupy se nenabízejí.
  Odmítnuté návrhy si pamatuje prohlížeč (`localStorage`).

## SMS kredit klubů (od 13. 12. 2026)

SMS cizích organizací odcházejí přes naši bránu (jeden účet BulkGate, env `SMS_BULKGATE_*`) a klub je platí
předplaceným kreditem. **Team VYS kredit nemá** — bránu platí přímo a v knize se neobjevuje.

- **1 kredit = 1 SMS do 160 znaků bez diakritiky; delší (nejvýš 306 znaků) = 2 kredity.** SMS cizího klubu začíná jeho názvem
  (`smsTitleForOrg`), odesílatel je obecné číslo brány.
- **Kniha `org_sms_ledger`** (`delta`, `kind` purchase / grant / send / refund). Zůstatek = součet, čte se přes RPC
  `teamvys_sms_balance`; odečtení dělá RPC `teamvys_sms_spend` se zámkem na organizaci (vrací −1, když kredit nestačí).
  Zapisuje jen server (service role), admin klubu knihu jen čte.
- **Odeslání** (`sendSmsToParents(ids, title, body, { orgId, sentBy, label })`): kredit se ověří PŘED odesláním čehokoli
  (`smsQuote` + `assertSmsCredit` → 402), pak se strhne a co brána nepřijme, vrátí se řádkem `refund`. Platí pro hromadné
  zprávy admina, zprávy koordinátora i upomínky NFC kartiček.
- **Dokoupení:** `GET /api/admin/sms/credit` (zůstatek, spotřeba, balíčky, pohyby), `POST …/checkout` (jednorázová platba na
  platformním Stripe, metadata `sms_credit: '1'`), `POST …/confirm` (připsání po návratu). Webhook `payment_intent.succeeded`
  má pro `sms_credit` vlastní větev ve `finalizePaymentIntent` (stejně jako NFC poplatek a poukaz). Připsání je idempotentní
  (`stripe-<pi.id>`). Checkout záměrně nepoužívá `stripe_customer_id` klubu — faktura na zákazníka s předplatným by přes
  `invoice.paid` přepsala konec předplatného.
- **Ceny** jsou jen v `SMS_CREDIT_PACKS` v `server.js` (100 / 300 / 1000 SMS za 190 / 490 / 1 490 Kč), admin si je načítá.
  `SMS_PLAN_CREDITS_PER_INVOICE` (výchozí 0) = SMS v ceně předplatného, připsané s každou zaplacenou fakturou za software.
- **Admin:** karta „SMS kredit" ve Zprávách (`sms-credit-card.tsx`), vidí ji jen cizí klub. Návrat z platby
  (`/admin?sms_session=…`) otevře rovnou Zprávy.
- Ruční připsání kreditu klubu (dar, reklamace): `insert into org_sms_ledger (id, org_id, delta, kind, note) values ('grant-…', '<org>', 50, 'grant', 'Dárek na zkoušku')`.

## Příspěvky od nadací — Patron dětí (od 13. 12. 2026)

Rodič, který nemá na kroužek nebo tábor, požádá v aplikaci o příspěvek nadace (zatím jen **Patron dětí = Nadace Sirius**,
pravidla: veřejná sbírka na dítě, aspoň 1 měsíc, aspoň 1 500 Kč, peníze jdou klubu). Kód je v `server/server.js`
v bloku „Příspěvky od nadací“, tabulka `foundation_requests` (migrace `20261213120000_foundation_requests.sql`).

- **Zapnutí:** `organizations.foundation_settings` = `{ patron_deti: { enabled, email }, bank_account }`. Výchozí je vypnuto,
  admin klubu to zapne v sekci Nadace. Bez zapnutí appka nabídku neukáže a server žádost odmítne (409).
- **Tok:** `POST /api/parent/foundation-requests` uloží žádost se stavem `sent` a hned ji pošle e-mailem na `patron_deti.email`
  (když chybí, jde klubu na `contact_email` s poznámkou „K přeposlání“). E-mail má v příloze PDF „Potvrzení o přihlášení
  a ceně“ (IČO, kontakt pro platby, účet, variabilní symbol = `foundation_requests.vs`) a tlačítka Schválit / Zamítnout.
- **Rozhodnutí nadace:** odkaz `GET /api/foundation/requests/:id/decision?t=<hmac>` jen ukáže stránku. Schválí nebo zamítne
  se až tlačítkem (POST), takže skenery odkazů v e-mailech nic neschválí. Token = HMAC z `TICKET_LINK_SECRET`, nevyprší.
  Rozhodnout jde jen jednou (zámek `status = 'sent'`).
- **Po schválení** vznikne nákup `foundation-<id žádosti>` se stavem **Zaplaceno** (`price_label` „Hradí Patron dětí“)
  a proběhne `syncPaidPurchaseSideEffects` jako po kartě: permanentka, kapacita, zápis do kroužku, řádek v `parent_payments`.
  Do tržeb se tedy počítá od schválení. Peníze od nadace přijdou převodem později a admin je zapíše akcí `funds`
  (stav `funded`, `funds_amount`, `funds_received_at`). Automatické párování podle VS z banky zatím není.
- **Ochrany:** k nákupu `foundation-*` nejde vystavit potvrzení o platbě pro pojišťovnu (rodič neplatil) ani ho rodič
  nestornuje přes Stripe (`/api/parent/purchases/:id/cancel` → 409).
- **Endpointy:** rodič `GET /api/parent/foundation-options?productId=`, `GET|POST /api/parent/foundation-requests`,
  `POST /api/parent/foundation-requests/:id/cancel`. Nadace `GET|POST /api/foundation/requests/:id/decision`,
  `GET /api/foundation/requests/:id/confirmation.pdf`. Admin `GET /api/admin/foundation-requests`,
  `POST /api/admin/foundation-requests/:id/action` (`approve | reject | funds | cancel | resend | resync`),
  `GET|PUT /api/admin/foundation-settings`.
- Rodič dostane zprávu do zvonečku, push i e-mail při odeslání, schválení a zamítnutí (`notifyParentAboutFoundation`).
- **Víc klubů:** žádost patří organizaci produktu (`product.org_id`). Admin endpointy filtrují podle `adminOrgId`.
  Nastavení i číslo účtu má každý klub vlastní a peníze od nadace jdou rovnou klubu.
  Cizí klub má v PDF jméno, IČO, město a e-mail z `organizations`. Team VYS má pevné údaje `VYS_CONFIRMATION_ISSUER`.
- **Admin** (`~/Desktop/aplikacevys.cz`): Finance → Nadace, `src/components/admin/foundations-section.tsx`.
  Obsahuje nastavení a seznam žádostí s akcemi. Stav se ukazuje jen jako text, bez bublin.
- **Appka** (`~/Desktop/vys-aplikace`):
  - v pokladně pod Zaplatit je odkaz `components/payment/foundation-request.tsx` (formulář, napojený v `checkout-sheet(.web).tsx`);
  - v Platbách je karta `components/parent/foundation-requests-card.tsx`;
  - nákupy `foundation-*` nemají pojišťovnu ani storno a nepočítají se do „Uhrazeno“.
  - v telefonech je to od verze 1.0.14.
- **Chybí:**
  - ruční zápis žádosti, kterou rodina podala rovnou u Patrona (bez naší appky);
  - automatické párování plateb z banky (Air Bank nemá API, cesta je Fio);
  - upomínka, když peníze dlouho nejdou.

## Kluby: Stripe z adminu, e-maily klubu, pozvánky zdarma (od 14. 12. 2026)

Cíl: další klub se rozjede sám, bez zásahu do kódu a bez Davida.

**Platby klubu = Stripe Connect, přímé platby.** Klub v adminu otevře Nastavení → Platby od rodičů, klikne na
„Zapnout platby kartou“, průvodce mu řekne, co si připravit, a tlačítko „Pokračovat ke Stripu“ →
`POST /api/orgs/connect/onboarding` založí připojený účet s plným Stripe dashboardem
(`controller.stripe_dashboard.type = full`, poplatky platí klub, ztráty řeší Stripe; záloha `type: 'standard'`)
a vrátí odkaz na formulář u Stripu. Stav: `GET /api/orgs/connect/status`. Do DB se ukládá jen
`organizations.stripe_connect_account_id` + `stripe_connect_charges_enabled`.

- **Průvodce pro někoho, kdo o Stripu nikdy neslyšel** (`org-stripe-connect-card.tsx`, `org-stripe-guide.tsx`,
  společné díly `stripe-guide-parts.tsx`). Všechno je v jedné kartě v Nastavení, žádný pruh nad adminem (David
  14. 12. 2026: ať to není tak nápadné). Stavy: `none` → `unfinished` → `review` → `active`, k tomu `rejected`.
  Seznam „Připravte si“ se liší pro živnostníka, spolek a firmu podle toho, co Stripe chce po českých účtech;
  volba mění jen text, typ podnikání si klub vybere až u Stripu.
- Stav drží celý admin (`useOrgConnect` v `admin-dashboard.tsx`): když je klub na tahu (`none`, `unfinished`,
  `rejected`), svítí u Nastavení v menu jednička a po otevření sekce zhasne, stejně jako u žádostí trenérů. Návrat ze
  Stripu (`?stripe=…`, i tlačítkem Zpět) otevře rovnou Nastavení přes `initialSection` v `admin/page.tsx`.
- Server účtu předem vyplní obor (MCC 7941), popis činnosti a e-mail (`createClubStripeAccount`), protože bez popisu
  by Stripe chtěl adresu webu. Jde to jen před prvním odkazem na formulář. Když to Stripe odmítne, zkusí se účet bez nich.
  Chyby Stripu při zakládání překládá `rethrowClubOnboardingError` (správci česká věta, super adminovi e-mail).
- `refresh_url` (`?stripe=znovu`) Stripe použije i u zamítnutého účtu. Formulář se proto sám otevře znovu nejvýš jednou
  za 2 minuty (`sessionStorage`), jinak by se stránka zacyklila.
- Server platí za klub platformním klíčem s hlavičkou `Stripe-Account`: `getOrgStripe(orgId)` /
  `getProductOrgStripe(product)` vrací `stripeForAccount(acct_…)`. Team VYS dál dostává platformní `stripe`.
  **Vlastní klíče klubů skončily**, sloupce `stripe_secret_key/_publishable_key/_webhook_secret` jsou smazané
  (tajný klíč mohl přes RLS přečíst každý člen klubu). `/api/orgs/stripe/*` vrací 410.
- Klient: `GET /api/payments/publishable-key` vrací platformní `pk_` + `stripeAccount` + `merchantName`.
  Web: `loadStripe(pk, { stripeAccount })`, nativní: `initStripe({ stripeAccountId })`. Appka posílá do
  `payment-intent` příznak `connect: true`; bez něj server platbu cizímu klubu odmítne (starý build by spadl).
- Potvrzení (`/api/payments/confirm-payment-intent`, `/api/payments/confirm`) hledá platbu přes
  `retrieveFromOwningStripe` (podle `productId`, jinak Team VYS a kluby, kam člověk patří).
- **Webhook připojených účtů:** stejná adresa s `?connect=1`. Server si ho ve Stripu založí sám
  (`ensureConnectWebhook`, při prvním propojení klubu nebo tlačítkem v `/admin/organizace`) a tajemství
  uloží do `platform_secrets` (RLS bez policy, jen service role). Jde přebít proměnnou `STRIPE_CONNECT_WEBHOOK_SECRET`.
  Produkční adresa dostává i testovací události → s ostrým klíčem se `livemode: false` přeskakuje.
- **Pojistka:** klub má plný dashboard a metadata platby si může napsat sám. Platba z jeho účtu proto smí
  zapsat jen nákup produktu (u NFC poplatku dítěte) téhož klubu — `assertConnectPaymentOrg`; `org_id` se bere
  z účtu, ne z metadat.
- **Oprávnění klíče:** server jede na restricted klíči. Pro kluby potřebuje ve sloupci „Connect“ zápis na
  PaymentIntents, Checkout Sessions, Refunds, Customers a Subscriptions a u vlastního účtu Webhook Endpoints.
  Když něco chybí, rodič dostane obecnou hlášku a super adminovi přijde e-mail s názvem oprávnění
  (`notifyPlatformStripeProblem`, pro každou adresu nejvýš jednou za 12 h). **Naostro to k 14. 12. nikdo nevyzkoušel** —
  živý zkušební účet s plným dashboardem nejde přes API smazat.
- Jen pro Team VYS zůstává: Meta pixel/CAPI, sourozenecká sleva, dárkové poukazy.
- **Meta CAPI jen se souhlasem (15. 12. 2026):** webová appka posílá u platby `adConsent` (cookie lišta = „Přijmout vše“), server
  ho uloží do metadat platby (`ad_consent`) a bez něj Metě neodešle nic. Telefon a starší appky souhlas nemají, tedy nic.

**Výplaty trenérům klubu jdou z jeho Stripu, ne přes Team VYS (David, 14. 12. 2026).** U Team VYS je
platformou jeho vlastní účet a trenéři jsou jeho podúčty; klub to má stejně na svém účtu. Stripe platformě
nedovolí sáhnout na zůstatek připojeného účtu, kde za ztráty ručí Stripe (account debits jsou jen pro účty,
za které ručí platforma; „Pay with Stripe balance“ smí jen na předplatné), takže server u výplat vystupuje
přímo jako klub — **jeho vlastním klíčem**. Klub proto musí: (1) ve svém Stripu zapnout Connect,
(2) v adminu vložit tajný klíč (Nastavení → Výplaty trenérům, `org-trainer-payouts-card.tsx`),
(3) nechat peníze ležet na Stripu (ruční výplaty na banku nebo minimální zůstatek).
Klíč je v `org_payout_stripe_keys` (RLS bez policy, jen service role), klient dostane jen poslední 4 znaky.
`requirePayoutStripe(orgId)`: Team VYS → platformní `stripe`, klub → klient z jeho klíče (409, když chybí).
Chyby ze Stripu klubu nesou příznak `clubPayoutStripe` a obsluha chyb je přeloží (málo peněz, neplatný klíč,
chybí oprávnění) místo hlášky „potíž na naší straně“. Endpointy: `GET/PUT/DELETE /api/orgs/payout-stripe`.
Poplatky Connectu za účty trenérů platí Stripu klub. Naostro nevyzkoušeno.

Na výplaty přijde řada **až po zapnutí plateb** (účet klubu do té doby neexistuje): karta to napíše a server klíč
bez účtu klubu odmítne (409). Pak se kroky rozbalí na tlačítko „Nastavit výplaty“, kdo trenéry neplatí, je nevidí.
Karta je **průvodce o třech krocích** (klíč → Connect → rezerva), protože klíč a Connect si klub
musí ve Stripu vytvořit sám a nesmí u toho tápat: u každého kroku je přesně, co ve Stripu kliknout, odkaz
na správnou stránku a po návratu do okna adminu se stav ověří sám (`focus`/`visibilitychange`). Když Stripe
Connect nezapne hned, karta nabídne hotovou zprávu pro jeho podporu i s číslem účtu. Třetí krok dělá server
za klub: `PUT /api/orgs/payout-stripe/reserve` nastaví ve Stripu klubu minimální zůstatek
(`POST /v1/balance_settings`, `payments.payouts.minimum_balance_by_currency.czk`; knihovna serveru je starší,
proto `rawRequest` s verzí `2025-09-30.clover`). Zbytek chodí klubu na banku dál. Když to Stripe klíčem
nedovolí, odpověď nese `reserveRefused` a karta ukáže, kde to ve Stripu nakliká. Názvy tlačítek ve Stripu
jsou v návodu podle jeho dokumentace, na živém účtu klubu neověřené.

**E-maily klubu:** `GET/PUT /api/orgs/email-settings`, `POST /api/orgs/email-settings/test` (zkouška jde jen
přihlášenému správci). Karta `org-email-settings-card.tsx` v Nastavení. Odesílá se dál z naší adresy;
přihlašovací e-maily ze Supabase jsou pořád společné s hlavičkou Team VYS.

**Pozvánka zdarma:** super admin ji vytvoří v `/admin/organizace` (`GET/POST/DELETE /api/admin/org-invites`,
tabulka `org_invites`, platí 60 dní, jednou). Odkaz `/registrace?pozvanka=KÓD` → formulář bez balíčku a bez
karty, IČO nepovinné → `POST /api/orgs/register` s `inviteCode` založí klub rovnou jako `active` bez
`stripe_customer_id` (bez schvalování) přes `provisionOrganization` a pošle uvítací e-mail s prvními kroky.
Od 22. 12. 2026 má pozvaný klub `plan = 'full_custom'` (plná verze po dohodě, bez placení, bez limitu dětí);
do příjmu v přehledu organizací se nepočítá.

## Ceník klubů: verze zdarma a plná verze podle dětí (od 22. 12. 2026)

David: „nově to bude zdarma, ale jen základní funkce a velmi omezené, pak plná verze a balíčky podle dětí“.
Starý ceník (2 490 Kč za všechno, půlroční a roční sleva, karta při registraci) je pryč.

| Balíček (`organizations.plan`) | Limit aktivních dětí | Cena |
|---|---|---|
| `free` | 20 | 0 Kč, bez karty, bez časového omezení |
| `full_100` | 100 | 990 Kč měsíčně / 9 900 Kč ročně |
| `full_300` | 300 | 2 490 Kč měsíčně / 24 900 Kč ročně |
| `full_600` | 600 | 3 490 Kč měsíčně / 34 900 Kč ročně |
| `full_custom` | `plan_child_limit`, prázdné = bez limitu | po dohodě (pozvánka, partner, Team VYS) |

Roční platba = 10 měsíců. **Zkušební měsíc plné verze není** (David 22. 12. 2026: „ten měsíc zdarma nedávej“),
platí se hned při zapnutí; `ORG_TRIAL_DAYS = 0`, kladné číslo by ho vrátilo jednou za klub. Čísla se mění na serveru v `ORG_PLAN_TIERS`, `ORG_FREE_CHILD_LIMIT`, `ORG_TRIAL_DAYS`
a stejně v `aplikacevys.cz/src/lib/org-plans.ts` a v edge funkci `organizations-overview`.

**Aktivní dítě** = dítě se zaplaceným nákupem v klubu za posledních 180 dní. Počítá ho jen SQL funkce
`teamvys_org_child_usage(p_org, p_participant)` (EXECUTE má jen `service_role`). Z docházky se počítat nedá,
`child_attendance_records.attendees` nese jen jména.

**Co verze zdarma umí:** evidence dětí a rodičů, kroužky, platby kartou na účet klubu (bez nich by zápis
dítěte nevznikl), ruční docházka, appka. **Co nemá:** všechny moduly (koordinátoři, NFC, herní profil, chat,
první lekce zdarma, tábory, workshopy), výplaty trenérům ze Stripu klubu, hromadné zprávy, a v adminu sekce
Statistiky, Zprávy, Dokumenty, Výplaty, Faktury, Finance a Nadace.

**Jak se to vynucuje:**
- `feature_flags.plan_full` (píše jen server, `featureFlagsForPlan`). Admin podle něj schová sekce
  (`FULL_PLAN_SECTIONS` + `hiddenSectionsFor`), kartu Moduly nahradí jednou větou a schová kartu Výplaty trenérům.
  Při přechodu na zdarma se moduly vypnou a uloží do `feature_flags.plan_saved_modules`, po návratu se vrátí.
- Server: `assertOrgFullPlan` vrací 403 u `PATCH /api/admin/modules`, `POST /api/admin/broadcasts`
  a `PUT /api/orgs/payout-stripe`. Dokumenty a finance jsou schované jen v adminu.
- Limit dětí: `assertOrgHasRoomForChild(product.org_id, participantId)` hned za `ensureProductCapacity` na
  pěti místech (platba kartou, členství s obnovou, checkout, poukaz, žádost nadaci). Plný klub → 409
  „Klub … má teď plno“, správci přijde e-mail nejvýš jednou denně (`plan_limit_notified_at`). Dítě, které už
  aktivní je, platí dál. Docházka se neblokuje. **Mezera:** klub, který nevybírá přes appku, limit nenaplní.

**Registrace** (`POST /api/orgs/register`) je bez karty a bez Stripu: klub vznikne jako `free`
+ `pending_approval`, super admin ho schválí (`/api/orgs/:orgId/approve` → `active`, žádná zkušební doba).
IČO a ARES zůstává. Pozvánka = `full_custom`, hned aktivní, ptá se na moduly. `/api/orgs/finalize` už není.

**Plná verze z adminu** (Nastavení → Předplatné, `org-plan-card.tsx`, `useOrgPlan` drží stav pro celý admin):

| Endpoint | Co dělá |
|---|---|
| `GET /api/orgs/plan` | balíček, limit, aktivní děti, ceník, termíny, `featureFlags` |
| `POST /api/orgs/plan/checkout` | Stripe Checkout (subscription, `price_data` + `product_data`, metadata `org_plan_checkout`, `org_id`, `plan`, `interval`); balíček menší než počet dětí odmítne |
| `POST /api/orgs/plan/confirm` | po návratu ověří session u Stripu, na webhook nečeká; umí i novou kartu |
| `POST /api/orgs/plan/change` | jiný balíček nebo období (`subscriptions.update`, poměrné doúčtování) |
| `POST /api/orgs/plan/cancel`, `/resume` | zrušení ke konci období a jeho odvolání |
| `POST /api/orgs/plan/card` | Checkout v režimu `setup`; nová karta se nastaví jako výchozí a zkusí doplatit dluh |
| `GET /api/orgs/plan/invoices` | doklady ze Stripu |

Správce se ze Stripu vrací na `/admin?predplatne=<id session>` (`admin/page.tsx` podle parametru otevře
Nastavení). Adresu návratu skládá server sám (`orgPlanReturnBase`: jen aplikacevys.cz nebo localhost).

**Webhook platformy:** `checkout.session.completed` s `org_plan_checkout` → `applyOrgPlanCheckoutSession`;
`customer.subscription.updated/deleted` → `syncOrgSubscriptionStatus` (pozná se podle metadat, cizí
předplatná ignoruje; konec předplatného = `downgradeOrgToFree`, klub běží dál zdarma); `invoice.paid`
→ `handleOrgInvoicePaid` (nulovou fakturu přeskočí). Neprošlá platba jen zapíše
`plan_payment_failed_at`; po 14 dnech klub převede na zdarma denní běh `/api/cron/pass-reminders`
(`enforceOrgPlanPayments`) a předplatné u Stripu zruší.

**Jednička u Nastavení** svítí i za předplatné (`plan:<org>:<stav>`): 90 % limitu, plno, neprošlá platba.

**Zkoušky:** `node scripts/zkouska-cenik-klubu.js` (43 kontrol nad skutečnými trasami serveru, Stripe i databáze podvržené v paměti).
**Se skutečným Stripem nevyzkoušeno** (chybí zkušební klíč `sk_test_`).

**Past:** podmínky pro kluby (`/obchodni-podminky`, bod 4) pořád popisují starý ceník. Text patří do chatu
Úřední a mění se spolu s `LEGAL_VERSION` v obou repech.

## Chat: rodič ↔ trenér, rodič i trenér ↔ podpora klubu, skupiny míst (od 14. 12. 2026)

David: „chat přehledný, trenér i admin hned uvidí, kdo píše, rodič a jeho dítě, jestli platil, kam chodí na trénink“.
Rodič smí napsat **trenérovi svého dítěte** a **podpoře klubu** (admin), trenér **rodičům dětí ze svých kroužků** a
**podpoře klubu**. Oba navíc do **skupiny místa tréninku**, kam patří (od 15. 12., viz „Skupiny“ níž). Nikomu jinému.
Hromadné zprávy (broadcasty, sekce Zprávy) zůstaly beze změny, chat je vedle nich.

**Záložky podle protistrany (David 14. 12.: „u admina jako rodiče, trenéři, u rodičů podpora a trenéři, a u trenéra podpora
a rodiče“):** admin **Rodiče | Trenéři**, rodič **Podpora | Trenéři**, trenér **Podpora | Rodiče**, od 15. 12. u všech ještě
**Skupiny**. U každé záložky je počet nepřečtených (šedý, když je nové jen ve ztlumených skupinách) a chat se otevře na té,
kde něco čeká.

**Skupiny podle místa tréninku (David 15. 12.: „skupiny, které se vytvoří automaticky, jako na WhatsAppu, podle místa
tréninku; trenér uvidí jen svoje, admin všechny a rodič taky svoje“).** Nikdo je nezakládá ani neplní:
- Jedno místo kroužku v klubu = jedna skupina (`kind = 'group'`, `place` je tentýž text jako `products.place`
  a `participants.active_course`). Objeví se, jakmile na místo chodí první dítě, jehož rodič má účet. Řádek v databázi
  založí první načtení Zpráv kýmkoli z ní (`chatMyGroups`); dokud Zprávy nikdo neotevře, v tabulce není.
- **Kdo do ní patří, počítá server pokaždé znovu** (`chatGroupRoster`): rodiče dětí podle `active_course` + `extra_courses`
  (jen účty s rolí rodič), schválení trenéři místa (`chatCoachPlaceMap`) a správci klubu ve všech. Přejde-li dítě jinam,
  stará skupina rodiči hned zmizí (404) a nová se ukáže. Nový člen vidí i starší zprávy.
- Rodič vidí, kdo zprávu napsal (jméno, u trenéra „trenér“, u správce „vedení klubu“) a kolik rodičů ve skupině je.
  Jména všech rodičů a dětí vidí jen trenér a správce.
- **Oznámení:** v podrobnostech skupiny jde vypnout. Ztlumená skupina necinká a nepočítá se do kuličky. Správci ji mají
  ztlumenou, dokud si ji nezapnou (jsou ve všech).
- **Smazat** smí každý svou zprávu, trenér i zprávy rodičů, správce všechny. Text zmizí i z databáze, zůstane
  „Zpráva byla smazána.“ **Nahlásit** (rodič, trenér) pošle zprávu klubu do podpory. **Zablokovat** smí jen rodič rodiče.
  App Store tohle u chatu mezi lidmi, kteří se neznají, vyžaduje (pravidlo 1.2), proto to neodstraňovat.
- Správce, který má místo jména jen začátek e-mailu, se ve skupině podepíše jménem klubu (`chatGroupSenderName`).
- **Past (přejmenování místa):** nový text místa = nová, prázdná skupina. Stará se zprávami zůstane vidět jen správci.
  Má-li historie zůstat, změnit zároveň `chat_conversations.place`.

**Tabulky** (migrace `20261214150000_chat.sql`, `20261214235000_chat_coach_support.sql` a `20261215140000_chat_groups.sql`):
- `chat_conversations` — `kind` `'coach'` (rodič + trenér), `'support'` (rodič + klub), `'coach_support'` (trenér + klub)
  nebo `'group'` (místo tréninku; jen ona má `place`, `last_sender_id` a `last_sender_name`, unikátní je (org, místo)).
  Podpora je jedno vlákno na člověka, sdílené všemi adminy klubu. Jména obou stran, poslední zpráva (náhled 140 znaků),
  počítadla `parent_unread` / `staff_unread` a `parent_read_at` / `staff_read_at`. Unikátní: (org, rodič, trenér) u `coach`,
  (org, rodič) u `support`, (org, trenér) u `coach_support`.
  **Past:** u `coach_support` je `parent_profile_id` NULL (jinak už jen u skupiny, hlídá to CHECK) a sloupce `parent_*`
  v ní patří **trenérovi** (tomu, kdo klubu píše); `staff_*` jsou správci klubu. O straně rozhoduje druh konverzace, ne role.
  Skupina tahle počítadla nepoužívá.
- `chat_messages` — `conversation_id`, odesílatel (`sender_profile_id`, `sender_role` parent/coach/admin, `sender_name`), `body` 1–4000 znaků,
  `deleted_at` a `deleted_by` (mazat jde jen ve skupině).
- `chat_group_members` — **otisk** členství ve skupinách (nepřečtené, `muted`; NULL = výchozí podle role). Slouží jen pro
  počty, ztlumení a RLS; členství se tu nenastavuje, server ho srovná při načtení seznamu a před každou zprávou.
- `chat_profile_settings` — řádek má účet, který se ozval z appky se skupinami, a v `hidden_profile_ids` koho si zablokoval.
- **RLS: jen SELECT pro přihlášené.** Rodič své konverzace, schválený trenér ty, kde je `coach_profile_id` (s rodiči
  i s podporou), skupinu ten, kdo má řádek v `chat_group_members`, admin vše ve své organizaci
  (`organization_members.role = 'admin'`). Zprávy podle konverzace. Klient nic nezapisuje.
- **Zápis jen přes server**: SQL funkce `teamvys_chat_post_message` (SECURITY DEFINER, spustit ji smí jen `service_role`)
  vloží zprávu a ve stejné transakci posune konverzaci a počítadla. Skupiny mají svoje: `teamvys_chat_post_group_message`,
  `teamvys_chat_sync_my_groups` a `teamvys_chat_delete_message`.
- Realtime: v publikaci je jen `chat_conversations` (každá zpráva ji změní). Appka i admin na změnu zareagují
  dotazem na server; RLS platí i pro doručení, cizí člověk nedostane nic.

**Server** (`server/server.js`, blok „Chat“ před error handlerem; všechno ověřuje, kdo komu smí psát):

| Endpoint | Co dělá |
|---|---|
| `GET /api/chat/unread` | `{ unread, conversations }` pro kuličku (rodič, trenér; admin = podpora rodičů i trenérů); s `?groups=1` i neztlumené skupiny |
| `GET /api/chat/overview` | konverzace + kontakty, kterým jde napsat. Admin: `?scope=parents`, `coaches`, `oversight` (rodič ↔ trenér, jen čtení), `groups`, bez `scope` všechno naráz (tak se ptá appka); `unreadByScope { parents, coaches, groups }` je vždy za všechny záložky. **Skupiny jen s `?groups=1`**, starší appky je v seznamu nedostanou |
| `POST /api/chat/conversations` | najde nebo založí vlákno: rodič `{kind:'coach', coachId}` / `{kind:'support'}`, trenér `{kind:'coach', parentProfileId}` / `{kind:'coach_support'}`, admin `{kind:'support', parentProfileId}` / `{kind:'coach_support', coachId}` |
| `GET /api/chat/conversations/:id` | zprávy (posledních 200) + karta „kdo píše“ + `canWrite`; otevření označí přečtené (`?peek=1` ne) |
| `POST /api/chat/conversations/:id/read` | označí přečtené |
| `POST /api/chat/conversations/:id/messages` | `{ body }` do 2000 znaků, limit 20 zpráv za minutu, push protistraně (ve skupině všem, kdo ji nemají ztlumenou) |
| `POST /api/chat/conversations/:id/mute` | jen skupina: `{ muted }` |
| `POST /api/chat/conversations/:id/messages/:messageId/delete`, `/report`, `/block` | jen skupina: smazat všem, nahlásit klubu, `{ blocked }` skrýt si jiného rodiče |

- **Kdo s kým:** trenér je k dítěti vázaný přes místa kroužků (`chatCoachPlaceMap`: `assigned_courses` ∪ `products.place`
  podle `coach_ids` ∪ `coach_sessions` jako `město · místo`, jen schválení trenéři) proti `participants.active_course` /
  `extra_courses`. Když dítě z kroužku odejde, konverzace zůstane ke čtení, psát už nejde. Cizí konverzace vrací 404.
- **Karta „kdo píše“** (`chatContext`, `chatChildSummaries`): děti, místa, „Zaplaceno / Nezaplaceno / Permanentka vyčerpaná“,
  „Zbývá X z Y vstupů“ nebo „Členství do …“ z `digital_passes` (lístky na workshop a tábor se nepočítají), telefon rodiče.
  Trenér vidí jen děti ze svých kroužků a nevidí e-mail. Admin vidí všechny děti rodiče, e-mail a posledních 5 nákupů.
  U vlákna s trenérem vidí admin jeho fotku, telefon, e-mail a místa, kde trénuje.
- **Dohled (rozhodnutí 14. 12.):** admin klubu konverzace rodič ↔ trenér **čte, ale nepíše do nich** (403). Rodič i trenér
  to mají napsané přímo u vlákna („Konverzaci může číst i vedení klubu“). Chce-li admin
  některému z nich napsat, otevře s ním podporu (tlačítka „Napsat rodiči“ a „Napsat trenérovi“ přímo pod vláknem).
- **Push** přes `sendExpoPushToProfiles`, text zprávy je rovnou v oznámení (přečte ho i člověk se starší appkou bez chatu).
  Oznámení **cinká** (`sound: 'default'`, Android kanál `default` s nejvyšší důležitostí, `lib/push.ts`) a nese
  `data: { type: 'chat', conversationId }`: klepnutí otevře rovnou tu konverzaci (`chat-launcher.tsx`,
  `useLastNotificationResponse`; funguje až v buildu, který chat obsahuje). Cinká jen tomu, kdo má oznámení povolená.
  Podpora: push dostanou všichni admini klubu a v nadpisu mají „· rodič“ nebo „· trenér“, ale jen ti, kdo se správcovským
  účtem přihlásili v telefonní appce (15. 12. v Team VYS zatím nikdo). Web cinkat neumí. E-mail se neposílá nikdy.
  Ve skupině je v nadpisu místo a v textu „Jana Nováková: …“. Zprávy **ostatních rodičů** cinkají jen rodiči, jehož appka umí
  skupinu ztlumit (má řádek v `chat_profile_settings`); zprávy trenéra a klubu cinkají všem.
- **Komu telefon cinká:** účtu rodiče, trenéra nebo správce, který se v něm přihlásil naposledy (účastník a koordinátor
  se k oznámením nepřihlašují). Token (`push_tokens.token`) patří telefonu, ne člověku;
  při přihlášení jiného účtu ho ten nový převezme (trigger `push_tokens_takeover`, migrace
  `20261215002500_push_token_takeover.sql`, platí i pro starší appky). Dřív zápis druhého účtu potichu odmítlo RLS a telefon
  cinkal dál prvnímu.
- **Po odhlášení telefon necinká** (15. 12. 2026, migrace `20261215101000_push_tokens_follow_session.sql`):
  `push_tokens.session_id` ukazuje na přihlášení v `auth.sessions` (`on delete cascade`), doplňuje ho trigger z JWT.
  Odhlášení relaci na serveru smaže a token zmizí s ní; stejně tak smazání účtu nebo odhlášení všude po změně hesla.
  Platí i pro starší appky. Bez připojení se odhlásit nejde (server se to nedozví) a appka to od 15. 12. řekne
  (`vys-aplikace/lib/sign-out.ts`); do té doby odhlášení jen předstírala.
- Prázdné vlákno (založené, bez zprávy) se v seznamech neukazuje.
- **Doba uchování 12 měsíců** (David schválil 15. 12. 2026, migrace `20261215160000_chat_retention.sql`): Vercel cron
  `GET /api/cron/chat-retention` (denně 2:30 UTC, klíč `CRON_SECRET`) volá `teamvys_chat_purge_old()`. Smaže zprávy starší
  než 12 měsíců a soukromé konverzace, kde rok nikdo nenapsal; skupina zůstane, jen bez náhledu. Dobu slibují zásady
  ochrany osobních údajů (aplikacevys.cz i teamvys.cz) a zpracovatelská smlouva, měnit jen všechno zároveň.
  Stejný cron maže i zprávy o zapomenuté docházce (`coach_attendance_requests`), zapsaná docházka zůstává.
- **Zrušený účet:** trigger `trg_teamvys_chat_forget_profile` (před smazáním řádku v `app_profiles`) odstraní text i jméno
  u zpráv ve skupinách. Soukromé konverzace rodiče smaže cizí klíč, konverzace s odešlým trenérem rodiči zůstane.

**Appka** (`vys-aplikace`, nový vzhled 15. 12. 2026, commit `ed40ecec`; David: „ten design chatového prostředí se mi
nelíbí, ať v chatu není ten bar dole a chybí nenápadná šipka zpět“): `lib/chat-api.ts`, `hooks/use-chat.ts` (sdílený stav
přes `useSyncExternalStore`: seznam, nepřečtené, vlákna a rozepsané zprávy; jeden Realtime kanál, obnova při návratu do
popředí, pojistka 60 s; po odhlášení nebo přihlášení jiného účtu se všechno zahodí, hlídá to `lib/account-scope.ts`,
past 42), `lib/chat-format.ts` (časy, skupiny
zpráv, texty), `lib/chat-routes.ts` (adresy a cesta zpět). Které záložky kdo má, je v `CHAT_TABS` a `chatTabOf`
v `lib/chat-api.ts`. Chat je vlastní skupina `app/chat/` **mimo záložky**, takže v něm není spodní lišta:
`/chat` (seznam, záložku drží `?zalozka=podpora|rodice|treneri|skupiny`), `/chat/konverzace?id=` a `/chat/nova?zalozka=` (komu
napsat; rodič tam nemá co dělat a skončí v seznamu). Šipka zpět je obyčejná šipka bez kolečka: ze seznamu vede tam, odkud
člověk přišel (po obnovení stránky na přehled role), z konverzace na seznam do stejné záložky. Konverzace z oznámení se
otevře nad seznamem (`openChatThread(…, 'notification')` = `withAnchor`), výběr komu napsat se po založení konverzace
nahradí (zpět vede rovnou na seznam). Stará adresa `/coach-chat` jen přesměruje na `/chat`. Obrazovky skládají
`components/chat/` (`chat-list`, `chat-thread`, `chat-bubble`, `chat-composer`, `chat-details`, `chat-compose`,
`chat-rows`, `chat-ui`); tlačítko Zprávy je `chat-launcher.tsx` (rodič vedle zvonečku, trenér v hlavičce).
**Past (Reanimated na webu):** `entering` u prvku, který se potom překreslí, mu v prohlížeči nechá `position: absolute`
s pevnou výškou a další zpráva se přes něj překryje. Co zůstává a mění se, animovat vlastní hodnotou (`Appear`
v `chat-ui.tsx`), ne přes `entering`.
**Past:** `/zpravy` už patří koordinátorovi (hromadné zprávy kraji). Dvě obrazovky se stejným jménem v různých skupinách
mají stejnou adresu a po obnovení stránky vyhraje jedna z nich, proto je chat jen v `app/chat/`
(`app/(parent)/chat.tsx` je smazaná).
**Sklo (19. 12. 2026, commit `aafe9113`; David: „skleněný, třeba WhatsApp“):** konverzace leží na fialovém pozadí appky
(`ChatSurface wallpaper`), hlavička i pole na psaní nad ní plavou jako sklo (`GlassButton`, `GlassFill`, `ChatGlass`
v `chat-ui.tsx`), zprávy pod nimi projíždějí a u okraje se ztrácejí (`EdgeVeil`). Výška hlavičky a spodku se měří
(`onLayout`) a o tolik jsou zprávy odsazené. Seznam a „Napsat …“ zůstávají bílé. **Pasti (web):** sklo přes `<textarea>`
rozmaže psaný text → sklo má `zIndex: -1`; padding obsahu ScrollView nespustí `onContentSizeChange` → odsazení výplňovými
`View`; `backdrop-filter` nerozmazává pod předkem s průhledností < 1.
**Správce klubu v appce** se přihlašuje do trenérské části a chat otevírá stejným tlačítkem. Má tam
záložky Rodiče | Trenéři | Skupiny, vidí jména lidí, kteří klubu píšou, a odpovídá za podporu. Kdo se dívá, bere obrazovka z odpovědi
serveru (`overview.role`), přihlášení je jen odhad, než seznam dorazí. „Napsat …“ ukáže prvních 40 jmen, zbytek najde hledání.

**Vzhled seznamu (David 14. 12.: „víc přehledné, podobně jako Instagram, pořád je tam moc textu“):** řádek = kulatá fotka
nebo iniciály, jméno, šedě křestní jména dětí (`who`), jeden řádek náhledu a čas. „Nezaplaceno“ oranžově jen tam, kde to
platí (`due`). Místo, vstupy a telefon do seznamu nepatří: trenér je má v hlavičce vlákna (dítě, pod tím „Plzeň,
ZŠ Komenského, zaplaceno“), klepnutí na hlavičku rozbalí podrobnosti, telefon je tlačítko vpravo. Náhled se krátí na celá slova podle šířky řádku
(šířka z `onLayout`), ne přes `numberOfLines`. Počet nepřečtených je jen fialové číslo, bez kolečka. Chyba odeslání
se ukáže jednou, pod zprávou, i s důvodem od serveru. Pole `who`, `due`, `photoUrl`, `places`, `orgName` posílá server.
**Podržení řádku (David 15. 12.: „když dlouze podržím, chci vědět, kde to je, trenér, a v chatu to bude nahoře
v hlavičce“):** ukáže se, kde trenér trénuje (rodič vidí jen místa, kam chodí jeho děti), u rodiče kam chodí
jeho děti (sourozenci na různých místech každý zvlášť) a u podpory název klubu. Klepnutí dál otevírá konverzaci, otevřený je
vždy jen jeden řádek. Funguje i ve výběru „Napsat …“. Texty skládá `holdInfo` v `lib/chat-format.ts`.
Od 19. 12. (commit `70703518`; David: „ať se hezky plynule roztáhne jako kapka“) je to skleněná bublina, která vyteče zpod
fotky (`chat-hold.tsx`: `useHeldRow`, `HoldDrop`): nejdřív steče dolů, pak se rozleje do šířky s lehkým zhoupnutím, text se
pod ní odkryje a řádky pod ní plynule odjedou. Obsah se změří neviditelně předem, bublina teče přesně k jeho velikosti.
Zavření je rychlejší a bez zhoupnutí, při omezeném pohybu se bublina jen prolne. V hlavičce konverzace je totéž místo pořád vidět, u trenéra i u rodiče stejně napsané
(`headerPlaces`; ve víc než dvou městech jen města). Místa píše jedna funkce `placeLines`: bez „ · “, město se neopakuje,
když je už v názvu školy.
**Podrobnosti pod jménem (David 15. 12.: „to samé jako trenér a lepší animace tohoto“, commit `f4f951e1`; od 19. 12.
kapka, commit `f04b7314`):** `chat-details.tsx`. Klepnutím nebo podržením (`onLongPress` 280 ms, v telefonu lehké ťuknutí)
se kapsle se jménem sama roztáhne do skleněné karty (David 19. 12.: „nevypadá to ani, že by se ta bublina roztáhla“; do té
doby sklo kapsle jen zmizelo a shora sjel bílý pruh). Do šířky (`spread`) je karta hotová o chlup dřív, do výšky
(`progress`) ji dožene s lehkým zhoupnutím, obě pružiny jdou otočit uprostřed. Fotka a jméno stojí, šipka zpět a telefon
zůstanou v horních rozích karty (rohy soustředné s kolečky, `CARD_INSET`). Sklo kreslí `GlassShape` z `chat-ui.tsx`: totéž
sklo jako `GlassFill` kapsle, jen v jednom prvku s animovanou polohou, velikostí a zaoblením. Jakmile se karta pohne,
kapsle svoje sklo schová, a protože jsou na začátku na stejném místě a stejně velké, nic neproblikne. Obsah karty stojí na
místě (posouvá se přesně opačně než karta) a karta ho jen odkrývá. Odstavec se ukáže, až ho spodní hrana karty celý
přejede (`reach`), a při zavírání zmizí dřív, než k němu dojede, takže se písmena nikde neřežou. Při omezeném pohybu je
karta hned velká a jen se prolne. Neanimovat výšku hlavičky (posouvalo to jméno a každý snímek přeměřoval zprávy): roste
jen karta, která leží pod hlavičkou. Dlouhý seznam rodičů se posouvá uvnitř karty.
**Past (`ReduceMotion.System`):** Reanimated při zapnutém omezeném pohybu přeskočí na konec každou animaci, i prolnutí
(výchozí `reduceMotion` je `System`). Kde se má při omezeném pohybu jen prolnout, patří do `withTiming` i `withDelay`
`ReduceMotion.Never`, jinak se nic neprolne, jen přeskočí (opraveno 19. 12. i u kapky v seznamu).
**Past (`onLayout` na prvku, který změní roli, web):** react-native-web kreslí `Pressable` s rolí `button` jako `<button>`,
bez role jako `<div>`. Když se role změní (kapsle dostane `onPress`, až dorazí podrobnosti konverzace), prohlížeč dostane
nový prvek a `onLayout` u něj už nehlídá (`useElementLayout` se znovu nenapojí). Kapsle tak u konverzace otevřené odkazem
zůstala 0 × 0 a karta rostla z bodu v rohu (David 19. 12.: „je to bugnuté“, opraveno commitem `d774adf9`). Ze seznamu
podrobnosti často dorazí dřív, proto se to tam neukázalo. `onLayout` proto patří na prvek uvnitř, který se s novým
prvkem vytvoří znovu, nebo na prvek, jehož role se nemění.
**Jak animace kontrolovat:** `~/Downloads/VYS-workshop-video/tools/app-chat-hlavicka.mjs` zpomalí v prohlížeči čas
(`performance.now` i `requestAnimationFrame`, `window.__speed`), takže snímky po 40 ms sedí přesně, a ověří, že sklo karty
před otevřením sedí přesně na kapsli. `DIRECT=<id konverzace>` ji otevře rovnou odkazem (jako z upozornění nebo po obnovení
stránky), ne ze seznamu: zkoušet obojí. `app-chat-hlavicka-drzeni.mjs` zkouší podržení, otočení uprostřed a klávesnici.
**Skupiny v appce** (commit `17c5c4bd`): řádek má místo fotky špendlík a v náhledu křestní jméno („Lenka: …“). Ve vlákně je
nad cizí zprávou jméno a vedle ní fotka. Klepnutí na zprávu pod ní rozbalí čas, Smazat, Nahlásit a Zablokovat, vždy
s otázkou (`Foot` v `chat-bubble.tsx`). V podrobnostech pod názvem místa je vypínač oznámení, trenéři a rodiče.
**Past (rámeček v prohlížeči):** prvek zaměřený klepnutím dostane oranžový rámeček, jakmile se stiskne jakákoli klávesa
(třeba zkratka na snímek obrazovky). V chatu proto místo `Pressable` používat `Tap` z `chat-ui.tsx`; kdo se posouvá
klávesnicí, rámeček vidí dál.
**Past (`Collapsible` s jedním řádkem):** text by se ukázal uříznutý napůl, proto má vlastnost `lateFade`.
**Past (Safari):** zákaz označování textu při podržení musí mít i `WebkitUserSelect`, samotné `userSelect` jako vložený
styl react-native-web nedoplní a iPhone by při podržení označoval text.
**Logo u Podpory:** místo fotky je logo klubu (`photoUrl` u podpory = `organizations.logo_url` z úložiště `org-assets`, server
`chatOrgLogo`; Team VYS ho v databázi nemá, server posílá ikonu webu appky a appka kreslí přibalenou kočku). Klub bez loga má
iniciály názvu. Ukázkový klub má vymyšlené logo `DEMO_CLUB_LOGO`, je proto i na jeho kartičce permanentky.
**Fotky trenérů:** server posílá jen cestu `/api/public/coaches/<id>/photo` (`chatCoachPhotos`), obrázek sám je v DB jako
`data:` URL a do seznamu nesmí; klient cestu doplní o adresu API (`chatPhotoUrl`, v adminu `adminChatPhotoUrl`). Rodiče
fotky nemají, mají iniciály. Název klubu u „Podpora“ vidí jen rodič s dětmi ve více klubech.

**Admin** (`aplikacevys.cz`, nový vzhled 15. 12. 2026, commit `039b5ee`): `src/components/admin/admin-chat.tsx` — jedno
okno přes celou výšku obrazovky (`useFillHeight`; seznam i zprávy se posouvají uvnitř, pole na psaní je vždy vidět). Vlevo
záložky Rodiče a Trenéři s klouzající čárou, hledání a tužka „Napsat rodiči“ / „Napsat trenérovi“ (výběr se otevře místo
seznamu; admin může začít první). Vpravo konverzace: v hlavičce kdo píše, děti, kam chodí a jestli mají zaplaceno,
klepnutí na jméno ukáže kontakt, vstupy a poslední nákupy (Esc zavře). Pole na psaní na jeden řádek, Enter odešle,
Shift + Enter nový řádek, rozepsaný text drží podle konverzace. Na telefonu je vidět seznam, nebo konverzace se šipkou
zpět. Nic se samo neotevírá (otevření označí přečtené). Kulička v menu (`useAdminChatUnread` → `pendingFor('chat')`).
Záložka **Skupiny** (commit `57d33fc`) ukazuje všechna místa klubu, hledá se v ní i podle trenéra a tužku nemá (skupina
vznikne sama). Klepnutí na zprávu nabídne smazání, klepnutí na název místa vypínač oznámení, trenéry a rodiče s dětmi.
Dohled je v záložce Trenéři dole pod rozbalovacím řádkem „Zprávy trenérů s rodiči“ (jen čtení, dole „Napsat rodiči“ /
„Napsat trenérovi“). Vypnutý modul sekci schová (`hiddenSectionsFor`).
**Sklo v adminu (19. 12. 2026, commit `c3243ae`):** konverzace vpravo vypadá jako v appce. Má fialovou tapetu, bílé
bubliny a plovoucí skleněnou hlavičku i pole na psaní; nahoře a dole jsou závoje (třídy `vys-chat-*` v `globals.css`).
Odsazení zpráv drží `useFloatingEdges` přes CSS proměnné `--chat-top` a `--chat-bottom`, takže se React nepřekresluje.
Když pole s textem vyroste, poslední zpráva zůstane nad ním. Podrobnosti jsou bílý list a sklo hlavičky se na něm
rozplyne (`data-flat`). Seznam vlevo a Docházka (formulář) zůstávají bílé.

**Ukázka:** appka `lib/demo/demo-chat.ts`, admin `src/lib/demo/demo-chat.ts`. Hotové konverzace a po odeslání zprávy
automatická odpověď, která sama říká, že je ukázková. Data ukázky appky a adminu nejsou propojená.

**Ověřeno 14. 12. na produkci** dočasným klubem a pěti účty (pak smazáno): rodič → trenér → odpověď, rodič → podpora →
odpověď, nepřečtené, karta „kdo píše“, cizí rodič a cizí trenér dostanou 404 na čtení i zápis a přes PostgREST 0 řádků,
přímý INSERT klientem odmítnut, Realtime dorazí jen účastníkům konverzace. Trenér ↔ podpora (večer 14. 12.) je ověřená
lokálním testem serveru proti náhradní databázi, právy zkoušenými v transakci na produkci (vrácená) a přes ukázkové účty.

Skupiny (15. 12.) jsou ověřené stejně: kontroly skutečného `server.js` proti náhradní databázi, proti němu appka i admin
v Chromu a Safari, práva v transakci na produkci. Ve 12 místech klubu chybí jen Písečná (zatím tam není rodič s účtem).

**Verze v telefonech:** chat je v nativní appce od **1.0.14** (iOS 59, Android 53, commit `c923c494`), ale ještě **bez
záložek**, build vznikl před nimi; ty přijdou s dalším buildem. Trenér v 1.0.14 vidí podporu v seznamu jako „Podpora · klub“
a poprvé jí napíše přes „Napsat rodiči“, kde je první (ověřeno 15. 12.: obrazovky z 1.0.14 s daty nového serveru). Správce
v 1.0.14 vidí jeden seznam se jmény rodičů i trenérů. Odpovědi
serveru proto neměnit tak, aby jim 1.0.14 nerozuměla. Kdo má starší verzi, dostává push s textem zprávy a odpoví na webu appky.
Nový vzhled z 15. 12. (bez spodní lišty, `/chat/…`) i skupiny jsou na webu appky hned, do telefonů přijdou s buildem po 1.0.14.
Starší verze skupinu v seznamu nemá. Otevře ji jen z oznámení, a to ke čtení: ukázala by ji jako konverzaci s jedním
člověkem a rodič by mohl napsat něco soukromého všem. Server jí proto vrací `canWrite: false` s vysvětlením (`CHAT_GROUP_OLD_APP`).

**Co chybí / na příště:** přílohy a fotky chat neumí; koordinátor v chatu není.
Videonávod k sekci Chat v adminu je z doby před skupinami.

## Videonávody k adminu (od 14. 12. 2026)

V hlavičce každé sekce adminu, která má video, je nenápadné tlačítko **„Jak to funguje"**. Otevře okno s krátkým
mluveným videem s titulky: k čemu sekce je a jak se s ní pracuje. Video se **nikdy nespouští samo**, ani po
otevření okna (pustí ho až klik na přehrávač), a dokud ho nikdo nepustí, nic se nestahuje (`preload="none"`).
Funguje i v ukázkovém adminu.

- Tlačítko a okno: `aplikacevys.cz/src/components/admin/guide-video.tsx` (`GuideVideoButton` v `AdminHeader`).
  Ovládání je vlastní a leží **pod** videem, protože to z prohlížeče zakrývalo titulky.
- Seznam videí podle sekcí: `aplikacevys.cz/src/lib/guide-videos.ts` (`GUIDE_VIDEOS`). Sekce bez záznamu tlačítko
  nemá. Sekce smí mít víc videí (Nastavení: platby, výplaty trenérům, e-maily, moduly) – v okně se přepínají.
  `clubOnly: true` = video vidí jen cizí kluby (Platby kartou, Výplaty trenérům a E-maily klubu, Team VYS ty karty
  v adminu nemá). Napojení Stripu od začátku do konce = Platby kartou → Výplaty trenérům → Výplaty; prostřední
  video je proto i v sekci Výplaty („Jak výplaty zapnout").
- Video má každá sekce kromě Hlasování (jen Team VYS): Přehled, Docházka, Statistiky, Registr, Zprávy, Chat,
  Účastníci, Trenéři, Koordinátoři, Produkty, Dokumenty, Finance, Výplaty, Faktury, Nadace, Hra, NFC kartičky
  a Nastavení (Platby kartou, Výplaty trenérům, E-maily klubu, Moduly). Hotovo 15. 12. 2026.
- Soubory: Supabase Storage, veřejný bucket `admin-navody`, `<klíč>-v<verze>.mp4` + `.jpg` (náhled). Verze je
  v názvu, mezipaměť na rok. **Ne** v `public/` adminu: šlo by to přes Vercel a do jeho limitů přenosu.
- Výroba: `aplikacevys.cz/scripts/admin-navody/` (postup v `README.md` tamtéž). Hlas z Higgsfieldu (Harrison,
  ElevenLabs v4) → zarovnání po slovech (`hlas.py`, faster-whisper) → natočení ukázkového adminu podle hlasu
  (`natoc.mjs`, Chrome bez okna) → složení s kamerou, kurzorem a titulky (`sloz.mjs`) → nahrání (`nahraj.mjs`).
  Pracovní soubory jsou mimo repo v `~/Downloads/VYS-admin-navody/`.
- Styl videí (David 14. 12. 2026): klidná kamera, mírné přiblížení, žádné rámečky kolem všeho, akce se děje na
  stránce. Pravidla: `scripts/admin-navody/JAK-PSAT-SCENAR.md`, stav všech videí: `scripts/admin-navody/SCENARE.md`.
- Ukázkový admin má kvůli videům i stavy, které jinde nejsou: trenéra čekajícího na schválení (Matěj Urban,
  `approval_status: 'pending'`) a vymyšlená čísla účtů trenérů, která schválně neprojdou kontrolou banky (mod 11).
  Scénář si může ukázku přepnout ve `setup(ctx)`: video Plateb kartou nastaví localStorage `vys-ukazka-platby` =
  `nezapnuto` (`demo-fetch.ts`), aby šlo ukázat zapínání plateb od začátku. Video Výplaty trenérům zachytí odpověď
  `/api/orgs/payout-stripe` přímo ve scénáři a projde kartou od klíče po rezervu; na server ani do Stripu nic nejde.
- Titulky jsou dole; věta s `top: true` je má nahoře (Chat celý, protože okno chatu sahá k dolnímu okraji
  a pole pro zprávu by zakryly).
- **Past:** natáčí se jen nad ukázkovým adminem (cookie `vys_admin_ukazka=1`). Videa vidí i cizí kluby, skutečné
  děti, rodiče ani čísla Team VYS v nich být nesmí. Když se sekce změní, video je potřeba přetočit (scénář má
  kroky navázané na názvy tlačítek).

## Zapomenutá docházka (trenér pošle den, klub ji potvrdí; 15. 12. 2026)

David: „trenér vybere jen datum a pošle a admin nebo koordinátor uvidí zprávu jako dobrý den, zapomněl jsem… a bude to
v nějakém filtru, ať v tom admin ani koordinátor nemá bordel.“ A ještě týž den: trenér ji má mít „přímo v tom chatu“, ne na první straně.

**Jak to jde:** trenér v appce otevře Zprávy → Podpora a nad polem na psaní klepne na Zapomenutá docházka, vybere den (nejvýš
100 dní zpět, i dnešek) a pošle. Nic dalšího nevyplňuje. Server z rozvrhu dohledá, kde a v kolik ten den trénoval. Správce nebo koordinátor kraje
dostane hotovou zprávu „Dobrý den, v pondělí 8. 12. jsem si zapomněl/a zapsat docházku. Prosím o doplnění.“ a pod ní trénink:
jedno klepnutí ho zapíše. Když to bylo jinde nebo jinak dlouho, vybere místo a hodiny. Trenérovi přijde oznámení, které otevře
konverzaci s podporou. Tam má svou zprávu jako každou jinou a pod ní, jak dopadla („Čeká, až ji klub potvrdí“ a Vzít zpět,
„Doplněno: …“, „Klub ji nezapsal“).

**Od 24. 12. 2026 (David: „jen na dny, kdy mají zapsané tréninky, takže i místo u toho musí být, aby to pak admin schválil,
a trenérovi se pak pošle mail i zpráva, že bylo potvrzeno“):**
- **Vybrat jde jen den s tréninkem v rozvrhu**, který ještě zapsaný není. Kalendář dostane dny ze serveru (`days` v
  `GET /api/coach/forgotten-attendance`, skládá je `forgottenCoachDays` stejným `forgottenLessons` jako návrh pro správce), ostatní dny
  jsou šedé. Server totéž hlídá při odeslání (den bez tréninku 400, den už zapsaný 409). Kdo zaskakoval mimo rozvrh a zástup si
  v appce nepřevzal, napíše podpoře obyčejnou zprávu a klub hodinu doplní ručně. Na otisku skutečného rozvrhu (24. 12.) byly mimo
  rozvrh 2 ze 155 zápisů za 100 dní.
- **Zpráva nese místo a čas.** Pod kalendářem je trénink toho dne (u dvou tréninků jde jeden odškrtnout), appka posílá
  `{ date, lessons: [key] }` a server je uloží do `requested_lessons` (`[{ key, place, time, hours }]`, migrace `20261224100000`). Text je pak
  „Dobrý den, v pondělí 8. 12. jsem si zapomněl/a zapsat docházku: Vyškov, ZŠ Purkyňova, 16:00–17:00. Prosím o doplnění.“
  (`forgottenText` + `forgottenWhere`, v appce `attendanceMessage` + `lessonsWhere`, musí dávat stejný text). Správce i koordinátor mají
  předvybrané jen to, co trenér poslal (`lessons[].requested`). Starší žádosti bez místa fungují dál jako dřív.
- **Po vyřízení dostane trenér zprávu od podpory a e-mail** (`forgottenNotifyCoach`), při potvrzení, při „zápis už máš“ i při
  nepotvrzení. Zpráva je skutečná zpráva v jeho konverzaci `coach_support` (přes `chatPost`, takže mu cinkne a svítí nepřečtená).
  Protože je automatická, server po ní vrátí klubu počítadlo nepřečtených (`staff_unread`, `staff_read_at`), jinak by správci zmizelo,
  co trenér mezitím napsal. Žádost dostane `notified_at` a appka pak stav pod bublinou neopakuje (`attendance.notified`), je ve zprávě
  hned pod ní. Samotná žádost v `chat_messages` dál není. E-mail jde na `app_profiles.email` trenéra, selhání e-mailu ani zprávy
  vyřízení nezastaví (bez zprávy odejde aspoň oznámení).
- Zkouška: `node scripts/zkouska-zapomenuta-dochazka.js` (43 kontrol nad podvrženou databází).

| Kdo | Kde | Soubory |
|---|---|---|
| Trenér | Zprávy → Podpora, tlačítko nad polem na psaní; pod dnešním tréninkem, když už zapsat nejde, je odkaz, který tam vede s předvybraným dneškem | `components/chat/chat-attendance.tsx`, `lib/forgotten-attendance.ts`, odeslání `hooks/use-chat.ts` (`sendAttendance`, `withdraw`) |
| Koordinátor | Trenéři → záložka Zapomenutá docházka (`/treneri?zalozka=dochazka`), kulička u Trenérů | `components/coordinator/forgotten-requests.tsx`, `hooks/use-forgotten-attendance.ts` |
| Správce | admin Chat → záložka Docházka | `src/components/admin/admin-forgotten-attendance.tsx` (společné prvky chatu jsou v `admin-chat-ui.tsx`) |

**Databáze:** `coach_attendance_requests` (migrace `20261215180000`): trenér, den, `status` pending / recorded / dismissed, kdo a kdy
to vyřídil, `recorded_lessons`, od 24. 12. i `requested_lessons` a `notified_at`. Na jeden den čeká od trenéra nejvýš jedna zpráva. RLS bez politik, čte a zapisuje jen server.
V `chat_messages` tyhle zprávy **nejsou schválně**: správce by je měl v Podpoře mezi ostatními a musel by je vyřizovat dvakrát.
Do vlákna i do náhledu v seznamu je server přimíchá jen trenérovi.

**Server** (oddíl „Zapomenutá docházka“ v `server.js`):

| Endpoint | Co dělá |
|---|---|
| `GET` / `POST /api/coach/forgotten-attendance`, `DELETE …/:id` | podklady pro kalendář (odkdy dokdy, co čeká, `recorded` = zapsané dny, `days` = dny s tréninkem v rozvrhu a jejich tréninky); poslat `{ date, lessons: [key] }`; vzít zpátky, dokud čeká |
| `GET /api/chat/conversations/:id` a `/api/chat/overview` | trenérovi u konverzace `coach_support` navíc jeho zprávy o docházce (`message.attendance` = den a stav), správci nic (`forgottenMessages`) |
| `GET /api/staff/forgotten-attendance` | správce: celý klub; koordinátor: jen jeho kraj. Čekající + vyřízené za 30 dní, u každé navržené tréninky, co má ten den už zapsané a ověření (`checks` u tréninku, `placeChecks` pro každé místo) |
| `POST /api/staff/forgotten-attendance/:id/resolve` | `{ action: 'record', lessons: [key] }` nebo `{ action: 'record', place, durationHours, extra }`, `{ action: 'done' }` (zápis už má), `{ action: 'dismiss' }` |
| `GET /api/chat/unread?attendance=1` | pro kuličku v adminu navíc časy čekajících zpráv; kulička počítá jen novější než poslední otevření záložky |

- Zápis je obyčejný řádek `coach_attendance_records`, jaký by si trenér zapsal sám, jen `present` = „Zapomenutá docházka“ a
  `status` „Zapsáno adminem“ nebo „Zapsáno koordinátorem“. Sazbu a výplatu dopočítají triggery jako vždy. Druhý zápis na stejné místo
  a den server odmítne, dokud ho člověk nepotvrdí (`extra`).
- **Ověření před potvrzením (David 17. 12. 2026):** pod každým tréninkem je, jestli opravdu proběhl (kolik dětí je zapsaných a kolik z nich
  zapsal ten, kdo píše), jestli u něj nemá hodinu nebo děti jiný trenér a jestli se z něj trenér ten den sám neodhlásil
  (`shared_training_overrides`, `remove`). Věty skládá server (`forgottenChecks`), admin i appka je jen vypíšou; `ok: false` = něco nesedí,
  řádek je barevný a tlačítko říká „Přesto zapsat“, zapsat ale jde vždycky. Druhý trenér nevadí, když děti zapisoval i ten, kdo píše. Jména
  dětí ze serveru neodcházejí, jen počty. **Pasti:** den zápisu dětí brát z konce `id` (text data má různé mezery); dvě hodiny na
  jednom místě se rozlišují podle času pípnutí stejně jako v adminu (`lessonStartFor`); „Zpětně adminem / koordinátorem“ nedokazuje, že
  tam trenér byl; na workshopu a táboře se děti nezapisují, prázdno tam nic neznamená.
- Po odeslání, vzetí zpět i vyřízení uloží server řádek konverzace trenéra s podporou beze změny (`forgottenAnnounce`). Appka
  i admin poslouchají jen `chat_conversations`, takže se díky tomu stav hned přepne trenérovi i klubu.
- Patří k modulu chatu (`module_chat`) a u koordinátora k oprávnění `forgotten_attendance`. Bez nich se nikde neukáže.
- Návrh tréninku = `products.coach_ids` + `coach_sessions` + jednodenní zástupy (`shared_training_overrides`). **Past:** město v
  `coach_sessions` může být z `products.city` i z názvu místa (kroužek „Jesenice · ZŠ Zdiměřice“ má město Zdiměřice), porovnávat
  obojí, jinak je trénink v návrhu dvakrát. **Past:** datum v `coach_attendance_records.date_text` z appky má úzké mezery,
  porovnávat den, měsíc a rok (`czechDateParts`), ne text.
- **Ruční zápis z adminu** (Docházka → „Doplnit docházku ručně“, nebo karta trenéra → Docházka; `POST /api/coach/attendance` bez
  tréninku) je od 17. 12. 2026 vždy nový řádek `admin-att-<trenér>-<čas>-<den>`. Předtím měl v id jen místo a den, takže druhá
  hodina ve stejný den (nebo druhý trenér na stejném místě) přepsala první, i vyplacenou. Co už trenér ten den na místě zapsané má,
  server ohlásí (409) a trénink navíc správce potvrdí (`extra`, tlačítko „Přesto zapsat“). Datum jen ve tvaru „20. 11. 2026“, den
  v budoucnu se odmítne. Formulář ukazuje to, co server opravdu uložil.

Ukázka: appka `testtrener1` a admin `testadmin1` (`src/lib/demo/demo-forgotten.ts`), data nejsou propojená.

## Hodiny trenérů bez dětí (od 21. 12. 2026)

David: „druhou hodinu nikdo nepřišel … nelíbí se mi platit někoho, když neučil.“ Trenérova appka zapíše na místě se dvěma hodinami
obě najednou, i když na jednu žádné dítě nepřišlo. Hodina se sama nemaže ani neblokuje, klub ji jen uvidí a před výplatou smaže.

- **Server** (oddíl „Hodiny trenérů bez dětí“ v `server.js`, `emptyCoachHours`): pro zápisy trenérů za posledních 62 dní spočítá,
  kolik dětí je na té hodině zapsaných. Děti přiřazuje k hodinám stejně jako ověření u zapomenuté docházky (`forgottenRecordsOn`).
  `GET /api/admin/coach-attendance/empty-hours` (jen správce) vrací `{ hours: [{ id, coachId, coachName, place, date, time, hours, amount, paid, text }] }`,
  `id` je id řádku `coach_attendance_records`, větu `text` skládá server.
- **Kdy se hodina hlásí:** (a) ten den jsou na místě děti zapsané, ale všechny na jiné hodině, nebo (b) ten den tam není zapsané žádné
  dítě a na místě se děti už dřív zapisovaly. **Kdy ne:** místo, kde se děti nezapisují vůbec (Písečná) nebo se tehdy ještě
  nezapisovaly; workshop a tábor; dnešní zápis mladší než 3 hodiny (trenér se zapisuje na začátku, děti načítá potom); zápis bez známé
  hodiny (doplněný klubem, starý tvar id) na místě se dvěma hodinami, tomu stačí jakékoli dítě toho dne.
- **Past:** když trenér načte děti první hodiny až po začátku druhé, přiřadí se podle času k druhé a první vypadá prázdná. Proto věta říká
  „není zapsané“, ne „nepřišlo“, a rozhoduje člověk.
- **E-mail:** cron `/api/cron/empty-coach-hours` (denně 5:30 UTC, `CRON_SECRET`) pošle správcům klubu (`app_profiles.role = 'admin'`)
  včerejší hodiny bez dětí, jeden e-mail na klub; bez nálezu nic. Jen včerejšek, takže se nic neposílá dvakrát a zpětně doplněné hodiny
  ukáže jen admin. `?day=RRRR-MM-DD&dry=1` vypíše, co by odešlo, a nic nepošle. Jména dětí v e-mailu nejsou.
- **Admin** (`admin-dashboard.tsx`, `EmptyCoachHoursContext`): oranžová věta u hodiny v kartě trenéra → Docházka (u vyplacené hodiny
  šedá), počet v podtitulu „Celá docházka trenéra“, „1 hodina bez dětí“ v řádku trenéra a ve Výplatách u nevyplaceného měsíce, kulička
  u Trenérů v menu (zhasne po otevření sekce, id `emptyhour:<zápis>`). Počítají se jen nevyplacené. Smazání košem hodinu z upozornění
  hned odebere. Ukázka `testadmin1` má jednu vymyšlenou (`demo-fetch.ts`).
- Koordinátor ani trenér to v appce nevidí.

## AI asistent správce v adminu (od 25. 12. 2026)

Tlačítko **Asistent** vpravo dole v adminu (jen plná verze, `orgFlags.plan_full`). Správce napíše
nebo nadiktuje dotaz; asistent odpoví z dat klubu a umí připravit nový produkt nebo zprávu rodičům.

- **Server:** `POST /api/admin/assistant` (`server/admin-assistant.js`, zapojeno v `server.js` před
  ošetřením chyb). Tělo `{ messages: [{ role, text }] }` — posílá se jen text rozhovoru, posledních 16 zpráv.
  Odpověď `{ reply, actions }`. Hlídá `requireAdmin` + `assertOrgFullPlan`.
- **Cena (od 25. 12. 2026 večer):** výchozí model `claude-haiku-5-5` (0,10 $ / 0,50 $ za milion tokenů), úsilí
  `medium`; dotaz stojí jednotky haléřů. Strop na klub: 60 dotazů denně a 600 měsíčně (počítá se z
  `admin_assistant_log`, i chybné dotazy). Vše jde změnit proměnnými `ADMIN_ASSISTANT_MODEL`,
  `ADMIN_ASSISTANT_EFFORT`, `ADMIN_ASSISTANT_DAILY_LIMIT`, `ADMIN_ASSISTANT_MONTHLY_LIMIT`. Skutečnou útratu
  ukáže součet `input_tokens` a `output_tokens` v té tabulce.
- **Volání:** Anthropic Messages API přímo přes `fetch` jako ostatní AI na serveru. Smyčka nejvýš 6 kol a 110 s.
  U modelů mimo řadu Haiku posílá `fallbacks: "default"` (hlavička `anthropic-beta:
  server-side-fallback-2026-07-01`); když to API odmítne (400), jede dál bez toho.
- **Nástroje na čtení** (každý dotaz má `.eq('org_id', …)`): `prehled_klubu`, `seznam_produktu`,
  `nfc_karticky`, `dochazka_deti`, `dochazka_mista`, `hledej_dite`, `permanentky`, `deti_seznam`, `trzby`,
  `treneri`, `hodnoceni_treninku`. Modelu se neposílají telefony, e-maily, adresy, rodná čísla ani zdravotní údaje.
- **Nástroje na zápis jsou jen návrhy:** `navrhni_produkt`, `navrhni_zpravu_rodicum`, `otevri_sekci` nic
  neukládají. Vrátí `actions`, admin je ukáže jako kartu a zápis proběhne až po kliknutí, stejnou cestou jako
  z formulářů: `addAdminCreatedProduct` → `POST /api/admin/products`, `sendBroadcast` → `POST /api/admin/broadcasts`
  (odeslání zprávy se potvrzuje dvakrát, SMS asistent neposílá). Příjemce zprávy vybírá server z dětí klubu.
- **Sklad NFC** se počítá stejně jako v sekci NFC kartičky: nakoupeno − vydané − ztracené a proplacené.
- **Docházka dětí** se zapisuje jménem (`child_attendance_records.attendees[].name`), ne id dítěte: dvě děti
  se stejným jménem asistent sečte dohromady.
- **Záznam:** tabulka `admin_assistant_log` (dotaz, odpověď, použité nástroje, návrhy, spotřeba, chyba).
  RLS zapnuté bez pravidel, čte a píše jen server. Podle ní běží denní limit a dá se v ní dohledat špatná odpověď.
- **Admin:** `src/components/admin/admin-assistant.tsx`, připojeno na konci `admin-dashboard.tsx`;
  volání `askAdminAssistant` v `lib/api-client.ts`. V sekci Chat se tlačítko zmenší a posune nad psaní zprávy.
  Ukázkový režim odpovídá z vymyšlených dat (`assistantDemoReply` v `lib/demo/demo-fetch.ts`).
- **Past:** nový nástroj = definice v `TOOLS` i funkce v `createTools`; zápisový nástroj nikdy nesmí
  zapisovat sám, jen přidat položku do `actions`.

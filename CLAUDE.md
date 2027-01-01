# Vys-app — backend + web teamvys.cz

Tohle repo: Express API server (`server/`), public web (`teamvys.cz/`), Supabase migrace (`supabase/`), sdílený kód (`shared/`), dokumentace (`docs/`).
Mobilní/web aplikace pro rodiče+trenéry je v **samostatném repu** `/Users/davidkropac/Desktop/vys-aplikace`.
Admin web běží z **`/Users/davidkropac/Desktop/aplikacevys.cz`** (aplikacevys.cz) — NE z tohoto repa.

## Jazyk a pravidla
- Uživatel (David) je Čech — **vždy odpovídat česky**.
- Commit, push, build i deploy dělat rovnou bez ptaní (stálé svolení).
- E-maily lidem NEPOSÍLAT — David chce hotové texty, posílá si je sám.
  **Výjimka (David 10. 12. 2026):** odpovědi rodičům a zájemcům o kroužky a workshopy (info@teamvys.cz) odesílá chat **Mailingy** i naplánovaný asistent `komu-se-ozvat` sám, nenechává je v konceptech (jen běžné dotazy s ověřenými fakty; školám, halám, trenérům a nic o penězích). Postup a pasti: paměť `reference_mailing_odpovedi_rodicum.md` a `reference_asistent_komu_se_ozvat.md`.
  **Výjimka (David 1. 1. 2027):** naplánovaný asistent `rozjezd-krouzku` (každý den 10:30 a 15:30) sám dává příspěvky „Hledáme trenéry“ do facebookových skupin z Davidova profilu, čte zprávy na Facebooku a Instagramu, zájemcům o trénování posílá otázky e-mailem z info@ i přímo v těch zprávách a ve schválených městech píše školám a halám poptávky tělocvičen. Nové město jen navrhuje, schvaluje ho David. Nikomu nic neslibuje a o penězích smí říct jen 500 Kč za odučenou hodinu. Davidovi hlásí do Poznámek, Připomínek a Kalendáře „Rozjezd kroužků“. Paměť `reference_asistent_rozjezd_krouzku.md`.

## Deploy serveru — POZOR
Vercel projekt `server` (prj_10j4ed9mkGUeYVMTiC2fVjqOds9b) má root-directory = `server`.
**Deploy VŽDY z kořene repa**, jinak CLI selže ("path …/server/server does not exist"):
```bash
cd /Users/davidkropac/Documents/GitHub/Vys-app && npx vercel deploy --prod --yes
```
Produkční URL API: `https://server-psi-ochre-40.vercel.app` (používá ji `lib/api-client.ts` ve vys-aplikace).
Web teamvys.cz = Vercel projekt `vys-web`, auto-deploy z GitHubu NEJEDE → nasazovat ručně z kořene repa.

## Git push (token z Keychain)
```bash
TOKEN=$(security find-generic-password -s "GitHub - https://api.github.com" -a kropadave -w) && \
git -c credential.helper= -c "http.https://github.com/.extraheader=Authorization: Basic $(printf 'kropadave:%s' "$TOKEN" | base64)" push origin main
```

## Supabase (produkce)
- Projekt `qbelgyhzdjexhlrvttxc`, přístup přes Supabase MCP (`execute_sql` / `apply_migration`).
- `VYS_ORG_ID = '00000000-0000-4000-8000-000000000001'` (Team VYS).
- **Datové typy — pozor:** `participants.id` je TEXT, `organizations.id` je uuid. `digital_passes.expires_at` a `last_scan_at` jsou **TEXT s mixem formátů** (ISO i české `d.m.yyyy`) → na serveru parsovat přes `parseFlexibleDate()`.
- `organizations` NEMÁ UPDATE RLS policy → admin zápisy jen přes SECURITY DEFINER RPC (např. `teamvys_update_nfc_settings`).
- Trenéři nesmí přímo UPDATE `participants` → RPC `teamvys_set_nfc_card_status` hlídané přes `teamvys_is_staff()`.
- `parent_notifications`: povinné `org_id`; idempotence přes deterministická `id` + upsert `ignoreDuplicates`.

## server/server.js — Stripe tok
- Webhook `/api/stripe/webhook` → `payment_intent.succeeded` → `finalizePaymentIntent` → `purchaseRowFromPaymentIntent` (vyžaduje metadata `product_id/participant_id/participant_name/type/title`; řádek id `stripe-pi-<pi.id>`) → upsert `parent_purchases` → `syncPaidPurchaseSideEffects` (produkt, kapacita, enrollment, `parent_payments` řádek `payment-<purchase.id>`, digitální permanentka).
- **NFC poplatek se odbavuje DŘÍV než generická větev** (metadata `nfc_fee === '1'` → `finalizeNfcFeePayment`), protože `getProduct('nfc-card-fee')` by spadl. Detaily: `docs/nfc-karticka-zaloha.md`.
- Externí organizace: `getOrgStripe`/`requireOrgStripe`; Team VYS jede přes platformní Stripe.

## Důležité záznamy
- Legal verze webu: aplikacevys.cz `src/components/legal/legal-layout.tsx` (`LEGAL_VERSION`) + vys-aplikace `lib/legal.ts` — **bumpovat obě současně** při změně podmínek. Znovu potvrdit je rodiče musí jen po zvednutí `LEGAL_CONSENT_VERSION` (past 9 v `docs/app-architecture.md`).
- Platby rodičů jen přes web/aplikaci (Stripe), ne in-app purchases (30% poplatek storů).

---

# Team VYS — společná pravidla pro všechny tři složky
(Přesunuto z globálního `~/.claude/CLAUDE.md` 26. 11. 2026, aby se Team VYS nemíchal s jinými Davidovými projekty.
Platí jen pro Team VYS. Složky `aplikacevys.cz`, `vys-aplikace` a `Team VYS s.r.o..o` sem odkazují.)

## Stálá svolení (Team VYS)
- Výplaty trenérům jen přes Stripe, ruční bankovní převod nikdy nenabízet.

## Mapa projektu Team VYS — tři složky, jeden byznys
| Složka | Co to je | Deploy |
|---|---|---|
| `~/Documents/GitHub/Vys-app` | Express API (`server/`), web teamvys.cz (`teamvys.cz/`), Supabase migrace, docs | `cd` do kořene repa, `npx vercel deploy --prod --yes` |
| `~/Desktop/aplikacevys.cz` | Admin web aplikacevys.cz (Next.js 15) | `npx vercel --prod --yes` |
| `~/Desktop/vys-aplikace` | Expo appka pro rodiče + trenéry (`com.teamvys.app`) | `npm run deploy:web`; store přes `eas submit` |

Každá z těch složek má **vlastní `CLAUDE.md`** s detaily — přečíst ho, když se v ní pracuje.

**Kompletní mapa celé platformy: `~/Documents/GitHub/Vys-app/docs/app-architecture.md`.**
Tři repa, jedna Supabase, jeden Stripe. Endpointy, tabulky, role, deploy, pasti.
U technických úkolů ho číst jako první. Když se změní struktura, aktualizovat ho.

## Paměť — kde je společné vědění
Ověřená fakta o byznysu žijí v `~/.claude/projects/-Users-davidkropac-Documents-GitHub-Vys-app/memory/`
(index `MEMORY.md` + tematické soubory: byznys, marketing, deploy, admin…).

**Tahle paměť se načítá jen u chatů spuštěných ve složce `Vys-app`.** Pokud pracuješ v jiné
složce Team VYS a narazíš na fakt o byznysu, přečti si ten adresář přímo — je to jediný zdroj pravdy.

Nová ověřená fakta tam zapisovat, ne je držet jen v konverzaci.

## Jak jsou rozdělené chaty — TŘI, nic víc
David vede **tři** chaty nad **stejnou složkou** `Vys-app`. Sdílejí CLAUDE.md a paměť,
ale **ne historii konverzace**.

| Chat | Co se v něm řeší |
|---|---|
| **Technika** | kód, appka, server, Supabase, deploy, bugy, buildy a Google Play po technické stránce |
| **Úřední a smlouvy** | s.r.o., IČO/DIČ, finanční úřad, obchodní podmínky a GDPR, smlouvy s halami, DPP a výplaty trenérů |
| **Marketing** | Meta reklamy, nábor, leady, texty, weby z pohledu propagace |

Pravidla:
- Na začátku chatu si z jeho názvu odvoď téma a **drž se ho**.
- Když přijde dotaz mimo téma chatu, krátce odpověz, ale řekni, do kterého chatu patří.
- Nepředpokládej, že víš, co padlo v jiném chatu — **co má přežít, patří do paměti**.
- Každý chat čte `MEMORY.md` → sekci **Základ** + svou sekci (1 Technika / 2 Úřední / 3 Marketing).

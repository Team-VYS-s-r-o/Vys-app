'use strict';

// AI asistent správce klubu (admin → tlačítko Asistent).
//
// Správce napíše nebo řekne dotaz, model si podle něj sáhne pro data klubu (nástroje níž) a odpoví.
// Nic sám nemění: založení produktu a zprávu rodičům jen PŘIPRAVÍ jako návrh, který admin ukáže
// na kartě a správce ho potvrdí tlačítkem. Zápis pak jde stejnou cestou jako z formulářů v adminu.
//
// Všechny dotazy jsou omezené na klub přihlášeného správce (org_id). Modelu se neposílají telefony,
// e-maily, adresy, rodná čísla ani zdravotní údaje.

// Cena: výchozí je nejlevnější současný model (0,10 $ za milion tokenů na vstupu, 0,50 $ na výstupu),
// jeden dotaz stojí jednotky haléřů. Dražší model jde zapnout proměnnou, limity níž drží strop útraty.
const MODEL = process.env.ADMIN_ASSISTANT_MODEL || 'claude-haiku-5-5';
const EFFORT = process.env.ADMIN_ASSISTANT_EFFORT || 'medium';
// Náhradní model při odmítnutí umí API jen u větších modelů, u řady Haiku by pole vrátilo chybu.
const MODEL_HAS_FALLBACKS = !/haiku/i.test(MODEL);
const MAX_TURNS = 6;
const TIME_BUDGET_MS = 110000;
const positiveInt = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
const DAILY_LIMIT = positiveInt(process.env.ADMIN_ASSISTANT_DAILY_LIMIT, 60);
const MONTHLY_LIMIT = positiveInt(process.env.ADMIN_ASSISTANT_MONTHLY_LIMIT, 600);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

const WEEK_DAYS = ['Pondělí', 'Úterý', 'Středa', 'Čtvrtek', 'Pátek', 'Sobota', 'Neděle'];
const SECTIONS = {
  overview: 'Přehled', attendance: 'Docházka', 'attendance-stats': 'Statistiky', registry: 'Registr',
  messages: 'Zprávy', chat: 'Chat', participants: 'Účastníci', coaches: 'Trenéři', coordinators: 'Koordinátoři',
  products: 'Produkty', documents: 'Dokumenty', voting: 'Hlasování', payouts: 'Výplaty', invoices: 'Faktury',
  finance: 'Finance', foundations: 'Nadace', game: 'Hra', nfc: 'NFC kartičky', settings: 'Nastavení',
};

// ---------- pomocné ----------

function norm(value) {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function matchesAll(haystack, query) {
  const text = norm(haystack);
  return norm(query).split(' ').filter(Boolean).every((token) => text.includes(token));
}

// „21. 12. 2026“ (i s nezlomitelnými mezerami z iPhonu) → Date v poledne; jinak null.
function czechDate(value) {
  const match = String(value ?? '').replace(/[\s\u00a0\u202f]+/g, ' ').match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1]), 12));
  return Number.isNaN(date.getTime()) ? null : date;
}

function isoDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
  return Number.isNaN(date.getTime()) ? null : date;
}

function period(input) {
  const from = isoDay(input?.od);
  const to = isoDay(input?.do);
  return {
    from,
    to,
    has(date) {
      if (!date) return !from && !to;
      if (from && date < from) return false;
      if (to && date > to) return false;
      return true;
    },
    label: from || to ? `${from ? czDay(from) : 'začátek'} – ${to ? czDay(to) : 'dnes'}` : 'celé období v systému',
  };
}

function czDay(date) {
  return `${date.getUTCDate()}. ${date.getUTCMonth() + 1}. ${date.getUTCFullYear()}`;
}

function recordDate(row) {
  return czechDate(row.date_text) || (row.created_at ? new Date(row.created_at) : null);
}

function clampInt(value, min, max, fallback) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function timeText(value) {
  const match = /^(\d{1,2})[:.](\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function money(value) {
  return `${Math.round(Number(value) || 0).toLocaleString('cs-CZ').replace(/[\u00a0\u202f]/g, ' ')} Kč`;
}

function baseProductId(id) {
  return String(id ?? '').replace(/-15$/, '');
}

// ---------- nástroje: definice pro model ----------

const PERIOD_PROPS = {
  od: { type: 'string', description: 'Začátek období, formát RRRR-MM-DD. Vynech pro celé období.' },
  do: { type: 'string', description: 'Konec období včetně, formát RRRR-MM-DD. Vynech pro „do dneška“.' },
};
const PLACE_PROP = { type: 'string', description: 'Část názvu města nebo místa, např. „Vyškov“ nebo „Purkyňova“. Vynech pro všechna místa.' };

const TOOLS = [
  {
    name: 'prehled_klubu',
    description: 'Základní čísla klubu: počet dětí, aktivních permanentek, trenérů, produktů, tržby za tento a minulý měsíc, docházka za posledních 30 dní. Zavolej na obecné dotazy typu „jak jsme na tom“ nebo „kolik máme dětí“.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'seznam_produktu',
    description: 'Kroužky, tábory a workshopy klubu: místo, termín, cena, kapacita, kolik dětí má zaplaceno, jestli je produkt vidět. Zavolej na dotazy o nabídce, cenách, obsazenosti a volných místech, a také před návrhem nového produktu, ať nevznikne duplicita.',
    input_schema: {
      type: 'object',
      properties: {
        typ: { type: 'string', enum: ['Kroužek', 'Tábor', 'Workshop'], description: 'Jen jeden typ. Vynech pro všechny.' },
        misto: PLACE_PROP,
      },
    },
  },
  {
    name: 'nfc_karticky',
    description: 'Sklad NFC kartiček: kolik je nakoupeno, kolik je venku u dětí, kolik je ztracených, kolik zbývá na skladě a kolik dětí na kartičku čeká. Zavolej na „kolik zbývá NFC“, „mám doobjednat kartičky“.',
    input_schema: {
      type: 'object',
      properties: { jmena: { type: 'boolean', description: 'true = vrať i jména dětí, které na kartičku čekají.' } },
    },
  },
  {
    name: 'dochazka_deti',
    description: 'Žebříček dětí podle počtu tréninků, na kterých byly. Zavolej na „kdo má největší docházku“, „kdo chodí nejmíň“, „kolikrát bylo dítě X na tréninku“.',
    input_schema: {
      type: 'object',
      properties: {
        ...PERIOD_PROPS,
        misto: PLACE_PROP,
        poradi: { type: 'string', enum: ['nejvic', 'nejmene'], description: 'Výchozí nejvic.' },
        pocet: { type: 'integer', description: 'Kolik dětí vrátit, výchozí 10, nejvýš 50.' },
      },
    },
  },
  {
    name: 'dochazka_mista',
    description: 'Docházka po místech: počet tréninků, součet příchodů, průměr dětí na trénink, poslední trénink. Zavolej na „kde chodí nejvíc dětí“, „kolik dětí chodí v Blansku“.',
    input_schema: { type: 'object', properties: { ...PERIOD_PROPS } },
  },
  {
    name: 'hledej_dite',
    description: 'Najde dítě podle jména a vrátí jeho místo, permanentky (využité a zbývající vstupy), stav platby, NFC kartičku a docházku. Zavolej na dotazy o konkrétním dítěti.',
    input_schema: {
      type: 'object',
      properties: { jmeno: { type: 'string', description: 'Jméno, příjmení nebo jejich část.' } },
      required: ['jmeno'],
    },
  },
  {
    name: 'permanentky',
    description: 'Permanentky na kroužky podle zbývajících vstupů. Zavolej na „komu dochází permanentka“, „kdo má vyčerpáno“, „kolik je aktivních permanentek“.',
    input_schema: {
      type: 'object',
      properties: {
        stav: { type: 'string', enum: ['dochazejici', 'vycerpane', 'aktivni'], description: 'dochazejici = zbývají 1–2 vstupy, vycerpane = 0, aktivni = aspoň 1.' },
        misto: PLACE_PROP,
      },
      required: ['stav'],
    },
  },
  {
    name: 'deti_seznam',
    description: 'Seznam dětí podle stavu: bez zaplacené permanentky nebo bez vydané kartičky. Zavolej na „kdo nemá zaplaceno“, „kolik dětí je ve Vyškově“.',
    input_schema: {
      type: 'object',
      properties: {
        filtr: { type: 'string', enum: ['vsechny', 'bez_platby', 'bez_karticky'] },
        misto: PLACE_PROP,
      },
      required: ['filtr'],
    },
  },
  {
    name: 'trzby',
    description: 'Zaplacené nákupy rodičů (permanentky, tábory, workshopy) sečtené podle měsíce, místa, typu nebo produktu. Zavolej na dotazy o tržbách a počtu prodejů.',
    input_schema: {
      type: 'object',
      properties: {
        ...PERIOD_PROPS,
        seskupit: { type: 'string', enum: ['mesic', 'misto', 'typ', 'produkt'] },
      },
      required: ['seskupit'],
    },
  },
  {
    name: 'treneri',
    description: 'Trenéři a jejich odučené hodiny: počet tréninků, hodin, odměna a kolik z toho ještě není vyplaceno. Zavolej na „kolik hodin odučil X“, „kolik dlužíme trenérům“.',
    input_schema: { type: 'object', properties: { ...PERIOD_PROPS } },
  },
  {
    name: 'hodnoceni_treninku',
    description: 'Hodnocení tréninků od rodičů (1–10): průměr a počet podle trenéra a podle místa.',
    input_schema: { type: 'object', properties: { ...PERIOD_PROPS } },
  },
  {
    name: 'navrhni_produkt',
    description: 'Připraví návrh nového kroužku, tábora nebo workshopu. Nic neukládá: správce uvidí kartu s návrhem a potvrdí ji tlačítkem. Zavolej, až znáš typ, město, místo, termín, cenu a kapacitu. Co nevíš, si nevymýšlej a zeptej se.',
    input_schema: {
      type: 'object',
      properties: {
        typ: { type: 'string', enum: ['Kroužek', 'Tábor', 'Workshop'] },
        nazev: { type: 'string', description: 'Název. Vynech, admin ho složí z města a místa.' },
        mesto: { type: 'string' },
        misto: { type: 'string', description: 'Škola nebo hala, např. „ZŠ Sluneční“. Bez města.' },
        dny: { type: 'array', items: { type: 'string', enum: WEEK_DAYS }, description: 'Jen kroužek: dny v týdnu.' },
        cas_od: { type: 'string', description: 'Kroužek a workshop: začátek HH:MM.' },
        cas_do: { type: 'string', description: 'Kroužek a workshop: konec HH:MM.' },
        datum: { type: 'string', description: 'Workshop: den konání RRRR-MM-DD. Tábor: první den turnusu RRRR-MM-DD.' },
        datum_do: { type: 'string', description: 'Jen tábor: poslední den turnusu RRRR-MM-DD.' },
        cena: { type: 'integer', description: 'Cena v Kč. U kroužku cena základní permanentky.' },
        cena_vetsi: { type: 'integer', description: 'Jen kroužek: cena větší permanentky. Vynech, dopočítá se.' },
        vstupu: { type: 'integer', description: 'Jen kroužek: počet vstupů základní permanentky, výchozí 10.' },
        kapacita: { type: 'integer', description: 'Počet míst.' },
        popis: { type: 'string', description: 'Krátký popis pro rodiče, 1–3 věty.' },
        jen_sber_zajmu: { type: 'boolean', description: 'Jen kroužek: true = zatím nejde koupit, jen sbírá zájemce.' },
      },
      required: ['typ', 'mesto', 'misto', 'cena', 'kapacita'],
    },
  },
  {
    name: 'navrhni_zpravu_rodicum',
    description: 'Připraví hromadnou zprávu rodičům (do aplikace, jako upozornění a e-mailem). Nic neodesílá: správce uvidí kartu s textem a počtem příjemců a odešle ji tlačítkem. Zavolej, když správce chce rodičům něco napsat nebo oznámit.',
    input_schema: {
      type: 'object',
      properties: {
        nadpis: { type: 'string', description: 'Nejvýš 70 znaků, věcný, s dnem a místem, pokud jsou známé.' },
        text: { type: 'string', description: '3–6 vět, vykání, oslovení „Milí rodiče,“. Jen fakta od správce.' },
        komu: { type: 'string', enum: ['vsem', 'misto', 'bez_platby'], description: 'misto = rodiče dětí z jednoho města nebo místa.' },
        misto: PLACE_PROP,
        email: { type: 'boolean', description: 'Poslat i e-mailem. Výchozí true.' },
      },
      required: ['nadpis', 'text', 'komu'],
    },
  },
  {
    name: 'otevri_sekci',
    description: 'Otevře správci sekci adminu. Zavolej, když chce někam přejít nebo když odpověď najde jen tam (např. telefon na rodiče je v sekci Účastníci).',
    input_schema: {
      type: 'object',
      properties: { sekce: { type: 'string', enum: Object.keys(SECTIONS) } },
      required: ['sekce'],
    },
  },
];

const SYSTEM_PROMPT = `Jsi asistent správce sportovního klubu v administraci aplikace. Správce se tě ptá na data svého klubu a chce po tobě připravit produkt nebo zprávu rodičům.

Jak pracuješ:
- Čísla, jména a termíny bereš jen z nástrojů. Když nástroj odpověď nedá, řekni to rovnou a neodhaduj.
- Nástroje vidí jen klub přihlášeného správce.
- Na jeden dotaz klidně zavolej víc nástrojů najednou.
- Když je dotaz na období („tento měsíc“, „od září“, „minulý týden“), spočítej si data z dnešního data níž a pošli je nástroji.

Návrhy (produkt, zpráva rodičům):
- Sám nic neukládáš ani neodesíláš. Nástroj připraví kartu a správce ji potvrdí tlačítkem pod tvou odpovědí. Proto nikdy nepiš, že je produkt vytvořený nebo zpráva odeslaná. Napiš jednou větou, co jsi připravil a že to má potvrdit.
- Cenu, termín, místo a kapacitu si nevymýšlej. Když chybí, zeptej se na všechno chybějící najednou.
- Ve zprávě rodičům používej jen fakta od správce. Žádné smyšlené časy, důvody ani sliby.
- O jednu věc žádej jednou kartou. Když správce chce návrh upravit, připrav novou kartu.

Jak odpovídáš:
- Česky, stručně, tykáš. Nejdřív odpověď, pak nejvýš pár řádků podrobností.
- Prostý text. Výčty piš na řádky začínající pomlčkou. Žádné tabulky, nadpisy, tučné písmo ani emoji.
- Částky piš jako „4 490 Kč“, data jako „21. 12. 2026“.
- Telefony, e-maily, adresy a zdravotní údaje nemáš. Když je správce chce, otevři mu sekci Účastníci.
- Peníze trenérům ani rodičům neposíláš a nenabízíš.`;

// ---------- nástroje: provedení ----------

function createTools({ supabase, orgId, orgName }) {
  const cache = new Map();
  async function allRows(table, columns, refine) {
    const key = `${table}|${columns}|${refine ? refine.toString() : ''}`;
    if (cache.has(key)) return cache.get(key);
    const rows = [];
    for (;;) {
      let query = supabase.from(table).select(columns).eq('org_id', orgId);
      if (refine) query = refine(query);
      const { data, error } = await query.order('id').range(rows.length, rows.length + 999);
      if (error) throw error;
      rows.push(...(data || []));
      if ((data || []).length < 1000) break;
    }
    cache.set(key, rows);
    return rows;
  }

  const participants = () => allRows('participants', 'id,first_name,last_name,parent_profile_id,parent_name,active_course,extra_courses,paid_status,nfc_card_status,level,xp');
  const coursePasses = () => allRows('digital_passes', 'id,participant_id,holder_name,title,location,nfc_chip_id,total_entries,used_entries,last_scan_at,pass_kind', (query) => query.eq('pass_kind', 'course'));
  const childAttendance = () => allRows('child_attendance_records', 'id,date_text,location,attendees,created_at');
  const products = () => allRows('products', 'id,type,title,city,place,venue,primary_meta,price,price_label,entries_total,capacity_total,is_published,interest_mode,coach_ids,billing_model');
  const paidPurchases = () => allRows('parent_purchases', 'id,product_id,participant_id,type,title,amount,place,status,created_at', (query) => query.eq('status', 'Zaplaceno'));

  const fullName = (row) => `${row.first_name || ''} ${row.last_name || ''}`.trim();
  const childPlaces = (row) => [row.active_course, ...(Array.isArray(row.extra_courses) ? row.extra_courses : [])].filter(Boolean);
  const atPlace = (row, query) => !query || childPlaces(row).some((place) => matchesAll(place, query));

  // Docházka se zapisuje jménem, ne id dítěte.
  async function attendanceByChild(range, placeQuery) {
    const byName = new Map();
    let trainings = 0;
    let visits = 0;
    for (const record of await childAttendance()) {
      const date = recordDate(record);
      if (!range.has(date)) continue;
      if (placeQuery && !matchesAll(record.location, placeQuery)) continue;
      const attendees = Array.isArray(record.attendees) ? record.attendees : [];
      trainings += 1;
      for (const attendee of attendees) {
        const name = String(attendee?.name || '').trim();
        if (!name) continue;
        visits += 1;
        const key = norm(name);
        const entry = byName.get(key) || { jmeno: name, treninku: 0, mista: new Set(), posledni: null };
        entry.treninku += 1;
        if (record.location) entry.mista.add(record.location);
        if (date && (!entry.posledni || date > entry.posledni)) entry.posledni = date;
        byName.set(key, entry);
      }
    }
    return { byName, trainings, visits };
  }

  const handlers = {
    async prehled_klubu() {
      const [children, passes, purchases, productRows, attendance] = await Promise.all([participants(), coursePasses(), paidPurchases(), products(), childAttendance()]);
      const { count: coachCount } = await supabase.from('coach_profiles').select('id', { count: 'exact', head: true }).eq('org_id', orgId).eq('approval_status', 'approved');
      const now = new Date();
      const monthKey = (date) => `${date.getUTCFullYear()}-${date.getUTCMonth()}`;
      const thisMonth = monthKey(now);
      const previous = monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)));
      const revenue = { [thisMonth]: 0, [previous]: 0 };
      for (const purchase of purchases) {
        const key = monthKey(new Date(purchase.created_at));
        if (key in revenue) revenue[key] += Number(purchase.amount) || 0;
      }
      const since = new Date(now.getTime() - 30 * 86400000);
      const recent = attendance.filter((record) => (recordDate(record) || 0) >= since);
      const activeChildren = new Set(passes.filter((pass) => (pass.total_entries || 0) - (pass.used_entries || 0) > 0).map((pass) => pass.participant_id));
      const visible = productRows.filter((product) => product.is_published !== false);
      const places = new Set(visible.filter((product) => product.type === 'Kroužek').map((product) => product.place));
      return {
        klub: orgName,
        deti_celkem: children.length,
        deti_s_aktivni_permanentkou: activeChildren.size,
        deti_bez_zaplacene_permanentky: children.filter((child) => child.paid_status !== 'paid').length,
        schvalenych_treneru: coachCount ?? null,
        krouzku_mist: places.size,
        produktu_v_nabidce: { krouzky: new Set(visible.filter((p) => p.type === 'Kroužek').map((p) => baseProductId(p.id))).size, tabory: visible.filter((p) => p.type === 'Tábor').length, workshopy: visible.filter((p) => p.type === 'Workshop').length },
        trzby_tento_mesic: money(revenue[thisMonth]),
        trzby_minuly_mesic: money(revenue[previous]),
        trzby_celkem: money(purchases.reduce((sum, purchase) => sum + (Number(purchase.amount) || 0), 0)),
        dochazka_30_dni: { treninku: recent.length, prichodu: recent.reduce((sum, record) => sum + (Array.isArray(record.attendees) ? record.attendees.length : 0), 0) },
      };
    },

    async seznam_produktu(input) {
      const [productRows, purchases] = await Promise.all([products(), paidPurchases()]);
      const paidByProduct = new Map();
      for (const purchase of purchases) {
        const key = baseProductId(purchase.product_id);
        if (!paidByProduct.has(key)) paidByProduct.set(key, new Set());
        paidByProduct.get(key).add(purchase.participant_id || purchase.id);
      }
      const groups = new Map();
      for (const product of productRows) {
        if (input.typ && product.type !== input.typ) continue;
        if (input.misto && !matchesAll(`${product.city} ${product.place} ${product.title}`, input.misto)) continue;
        const key = baseProductId(product.id);
        const group = groups.get(key) || { nazev: product.title, typ: product.type, misto: product.place, termin: product.primary_meta, kapacita: product.capacity_total, ceny: [], trenery: (product.coach_ids || []).length, viditelny: product.is_published !== false, jen_sber_zajmu: product.interest_mode === true };
        group.ceny.push(product.price_label || money(product.price));
        groups.set(key, group);
      }
      const list = [...groups.entries()].map(([key, group]) => {
        const paid = paidByProduct.get(key)?.size || 0;
        return { ...group, ceny: group.ceny.join(' / '), deti_se_zaplacenym_nakupem: paid, volnych_mist: group.kapacita ? Math.max(0, group.kapacita - paid) : null };
      });
      return { pocet: list.length, produkty: list.slice(0, 80) };
    },

    async nfc_karticky(input) {
      const { data: org, error } = await supabase.from('organizations').select('nfc_cards_purchased,nfc_deposit_enabled,nfc_deposit_fee').eq('id', orgId).maybeSingle();
      if (error) throw error;
      const [children, passes] = await Promise.all([participants(), coursePasses()]);
      const status = (child) => child.nfc_card_status || 'none';
      const out = children.filter((child) => status(child) === 'issued').length;
      const gone = children.filter((child) => ['lost', 'fee_paid'].includes(status(child))).length;
      const returned = children.filter((child) => status(child) === 'returned').length;
      const purchased = Math.max(0, Number(org?.nfc_cards_purchased) || 0);
      const stock = Math.max(0, purchased - out - gone);
      const withPass = new Set(passes.map((pass) => pass.participant_id));
      const waiting = children.filter((child) => withPass.has(child.id) && status(child) === 'none');
      const reserved = Math.min(waiting.length, stock);
      return {
        nakoupeno: purchased,
        venku_u_deti: out,
        ztracene_a_proplacene: gone,
        vracene: returned,
        zbyva_na_sklade: stock,
        z_toho_ceka_na_vydani: reserved,
        volne_na_nove_deti: stock - reserved,
        deti_ceka_na_karticku: waiting.length,
        chybi_karticek: Math.max(0, waiting.length - stock),
        zaloha: org?.nfc_deposit_enabled ? money(org.nfc_deposit_fee) : 'vypnutá',
        ...(input.jmena ? { cekajici_deti: waiting.slice(0, 60).map((child) => ({ jmeno: fullName(child), misto: child.active_course || '' })) } : {}),
      };
    },

    async dochazka_deti(input) {
      const range = period(input);
      const { byName, trainings, visits } = await attendanceByChild(range, input.misto);
      const limit = clampInt(input.pocet, 1, 50, 10);
      const sorted = [...byName.values()].sort((a, b) => (input.poradi === 'nejmene' ? a.treninku - b.treninku : b.treninku - a.treninku) || a.jmeno.localeCompare(b.jmeno, 'cs'));
      return {
        obdobi: range.label,
        misto: input.misto || 'všechna místa',
        treninku_celkem: trainings,
        prichodu_celkem: visits,
        deti_s_dochazkou: byName.size,
        poradi: sorted.slice(0, limit).map((entry, index) => ({ poradi: index + 1, jmeno: entry.jmeno, treninku: entry.treninku, mista: [...entry.mista].join(', '), posledni: entry.posledni ? czDay(entry.posledni) : null })),
        ...(input.poradi === 'nejmene' ? { poznamka: 'Jen děti, které v období přišly aspoň jednou.' } : {}),
      };
    },

    async dochazka_mista(input) {
      const range = period(input);
      const byPlace = new Map();
      for (const record of await childAttendance()) {
        const date = recordDate(record);
        if (!range.has(date)) continue;
        const place = record.location || 'neznámé místo';
        const entry = byPlace.get(place) || { misto: place, treninku: 0, prichodu: 0, posledni: null };
        entry.treninku += 1;
        entry.prichodu += Array.isArray(record.attendees) ? record.attendees.length : 0;
        if (date && (!entry.posledni || date > entry.posledni)) entry.posledni = date;
        byPlace.set(place, entry);
      }
      const list = [...byPlace.values()].sort((a, b) => b.prichodu - a.prichodu).map((entry) => ({ ...entry, prumer_deti_na_trenink: Math.round((entry.prichodu / Math.max(1, entry.treninku)) * 10) / 10, posledni: entry.posledni ? czDay(entry.posledni) : null }));
      return { obdobi: range.label, mista: list };
    },

    async hledej_dite(input) {
      const [children, passes] = await Promise.all([participants(), coursePasses()]);
      const found = children.filter((child) => matchesAll(fullName(child), input.jmeno)).slice(0, 8);
      if (found.length === 0) return { nalezeno: 0, poznamka: 'Žádné dítě s takovým jménem v klubu není.' };
      const { byName } = await attendanceByChild(period({}), null);
      return {
        nalezeno: found.length,
        deti: found.map((child) => {
          const attendance = byName.get(norm(fullName(child)));
          return {
            jmeno: fullName(child),
            mista: childPlaces(child).join(', ') || 'bez místa',
            rodic: child.parent_name || (child.parent_profile_id ? 'má účet rodiče' : 'bez účtu rodiče'),
            zaplaceno: child.paid_status === 'paid' ? 'ano' : 'ne',
            nfc_karticka: { none: 'nevydaná', issued: 'vydaná', lost: 'ztracená', fee_paid: 'proplacená poplatkem', returned: 'vrácená' }[child.nfc_card_status || 'none'] || child.nfc_card_status,
            permanentky: passes.filter((pass) => pass.participant_id === child.id).map((pass) => ({ nazev: pass.title, misto: pass.location, vyuzito: pass.used_entries || 0, celkem: pass.total_entries || 0, zbyva: Math.max(0, (pass.total_entries || 0) - (pass.used_entries || 0)), posledni_pipnuti: pass.last_scan_at || null })),
            treninku_v_dochazce: attendance?.treninku || 0,
            posledni_trenink: attendance?.posledni ? czDay(attendance.posledni) : null,
            uroven: child.level ?? null,
          };
        }),
      };
    },

    async permanentky(input) {
      const passes = (await coursePasses()).filter((pass) => !input.misto || matchesAll(pass.location, input.misto));
      const remaining = (pass) => (pass.total_entries || 0) - (pass.used_entries || 0);
      const groups = {
        aktivni: passes.filter((pass) => remaining(pass) >= 1),
        dochazejici: passes.filter((pass) => remaining(pass) >= 1 && remaining(pass) <= 2),
        vycerpane: passes.filter((pass) => remaining(pass) <= 0),
      };
      const chosen = (groups[input.stav] || groups.aktivni).sort((a, b) => remaining(a) - remaining(b));
      return {
        misto: input.misto || 'všechna místa',
        pocty: { aktivni: groups.aktivni.length, dochazejici: groups.dochazejici.length, vycerpane: groups.vycerpane.length, celkem: passes.length },
        stav: input.stav,
        seznam: chosen.slice(0, 60).map((pass) => ({ jmeno: pass.holder_name, misto: pass.location, zbyva: Math.max(0, remaining(pass)), celkem: pass.total_entries || 0, posledni_pipnuti: pass.last_scan_at || null })),
        ...(chosen.length > 60 ? { poznamka: `Vypsáno prvních 60 z ${chosen.length}.` } : {}),
      };
    },

    async deti_seznam(input) {
      const children = (await participants()).filter((child) => atPlace(child, input.misto));
      const chosen = children.filter((child) => (input.filtr === 'bez_platby' ? child.paid_status !== 'paid' : input.filtr === 'bez_karticky' ? (child.nfc_card_status || 'none') === 'none' : true));
      const byPlace = {};
      for (const child of chosen) byPlace[child.active_course || 'bez místa'] = (byPlace[child.active_course || 'bez místa'] || 0) + 1;
      return {
        filtr: input.filtr,
        misto: input.misto || 'všechna místa',
        pocet: chosen.length,
        podle_mista: byPlace,
        deti: chosen.slice(0, 60).map((child) => ({ jmeno: fullName(child), misto: child.active_course || 'bez místa' })),
        ...(chosen.length > 60 ? { poznamka: `Vypsáno prvních 60 z ${chosen.length}.` } : {}),
      };
    },

    async trzby(input) {
      const range = period(input);
      const groups = new Map();
      let total = 0;
      let count = 0;
      for (const purchase of await paidPurchases()) {
        const date = new Date(purchase.created_at);
        if (!range.has(date)) continue;
        const key = input.seskupit === 'mesic' ? `${date.getUTCMonth() + 1}/${date.getUTCFullYear()}`
          : input.seskupit === 'misto' ? (purchase.place || 'bez místa')
            : input.seskupit === 'typ' ? (purchase.type || 'jiné')
              : (purchase.title || purchase.product_id || 'bez názvu');
        const entry = groups.get(key) || { skupina: key, castka: 0, nakupu: 0, order: date.getTime() };
        entry.castka += Number(purchase.amount) || 0;
        entry.nakupu += 1;
        entry.order = Math.min(entry.order, date.getTime());
        groups.set(key, entry);
        total += Number(purchase.amount) || 0;
        count += 1;
      }
      const list = [...groups.values()].sort((a, b) => (input.seskupit === 'mesic' ? a.order - b.order : b.castka - a.castka));
      return { obdobi: range.label, celkem: money(total), nakupu: count, skupiny: list.slice(0, 60).map((entry) => ({ skupina: entry.skupina, castka: money(entry.castka), nakupu: entry.nakupu })), poznamka: 'Jen zaplacené nákupy rodičů přes aplikaci, podle dne nákupu.' };
    },

    async treneri(input) {
      const range = period(input);
      const records = await allRows('coach_attendance_records', 'id,coach_id,date_text,place,duration_hours,amount,paid_period_key,created_at');
      const byCoach = new Map();
      for (const record of records) {
        if (!range.has(recordDate(record))) continue;
        const entry = byCoach.get(record.coach_id) || { treninku: 0, hodin: 0, odmena: 0, nevyplaceno: 0, mista: new Set() };
        entry.treninku += 1;
        entry.hodin += Number(record.duration_hours) || 0;
        entry.odmena += Number(record.amount) || 0;
        if (!record.paid_period_key) entry.nevyplaceno += Number(record.amount) || 0;
        if (record.place) entry.mista.add(record.place);
        byCoach.set(record.coach_id, entry);
      }
      const ids = [...byCoach.keys()].filter(Boolean);
      const names = new Map();
      if (ids.length > 0) {
        const { data, error } = await supabase.from('app_profiles').select('id,name').in('id', ids);
        if (error) throw error;
        for (const row of data || []) names.set(row.id, row.name);
      }
      const list = [...byCoach.entries()].map(([id, entry]) => ({ trener: names.get(id) || 'neznámý trenér', treninku: entry.treninku, hodin: Math.round(entry.hodin * 10) / 10, odmena: money(entry.odmena), nevyplaceno: money(entry.nevyplaceno), mista: [...entry.mista].join(', ') })).sort((a, b) => b.hodin - a.hodin);
      return {
        obdobi: range.label,
        treneru: list.length,
        hodin_celkem: Math.round(list.reduce((sum, row) => sum + row.hodin, 0) * 10) / 10,
        nevyplaceno_celkem: money([...byCoach.values()].reduce((sum, entry) => sum + entry.nevyplaceno, 0)),
        treneri: list,
        poznamka: 'Nevyplaceno = zápisy bez označené výplaty. Výplaty se posílají v sekci Výplaty.',
      };
    },

    async hodnoceni_treninku(input) {
      const range = period(input);
      const ratings = (await allRows('training_ratings', 'id,coach_name,place,rating_date,rating')).filter((row) => range.has(row.rating_date ? isoDay(row.rating_date) : null));
      const summarize = (keyOf) => {
        const groups = new Map();
        for (const row of ratings) {
          const key = keyOf(row) || 'neuvedeno';
          const entry = groups.get(key) || { sum: 0, count: 0 };
          entry.sum += Number(row.rating) || 0;
          entry.count += 1;
          groups.set(key, entry);
        }
        return [...groups.entries()].map(([key, entry]) => ({ nazev: key, prumer: Math.round((entry.sum / entry.count) * 10) / 10, hodnoceni: entry.count })).sort((a, b) => b.prumer - a.prumer);
      };
      const average = ratings.length ? Math.round((ratings.reduce((sum, row) => sum + (Number(row.rating) || 0), 0) / ratings.length) * 10) / 10 : null;
      return { obdobi: range.label, hodnoceni_celkem: ratings.length, prumer: average, podle_trenera: summarize((row) => row.coach_name), podle_mista: summarize((row) => row.place) };
    },

    async navrhni_produkt(input, actions) {
      const type = { 'Kroužek': 'Krouzek', 'Tábor': 'Tabor', Workshop: 'Workshop' }[input.typ];
      const missing = [];
      const city = String(input.mesto || '').trim();
      const venue = String(input.misto || '').trim();
      const price = Math.round(Number(input.cena));
      const capacity = Math.round(Number(input.kapacita));
      if (!type) missing.push('typ');
      if (!city) missing.push('město');
      if (!venue) missing.push('místo');
      if (!(price > 0)) missing.push('cena');
      if (!(capacity > 0)) missing.push('kapacita');
      const from = timeText(input.cas_od);
      const to = timeText(input.cas_do);
      let primaryMeta = '';
      let turnusy;
      if (type === 'Krouzek') {
        const days = WEEK_DAYS.filter((day) => (input.dny || []).includes(day));
        if (days.length === 0) missing.push('den v týdnu');
        if (!from || !to) missing.push('čas od–do');
        primaryMeta = `${days.join(' / ')} ${from} - ${to}`;
      } else if (type === 'Workshop') {
        const day = isoDay(input.datum);
        if (!day) missing.push('datum');
        if (!from || !to) missing.push('čas od–do');
        if (day) primaryMeta = `${czDay(day)} · ${from} - ${to}`;
      } else if (type === 'Tabor') {
        const start = isoDay(input.datum);
        const end = isoDay(input.datum_do);
        if (!start || !end || end < start) missing.push('první a poslední den turnusu');
        if (start && end) {
          primaryMeta = `${start.getUTCDate()}. ${start.getUTCMonth() + 1}. \u2013 ${end.getUTCDate()}. ${end.getUTCMonth() + 1}. ${end.getUTCFullYear()}`;
          turnusy = [{ dateFrom: input.datum, dateTo: input.datum_do }];
        }
      }
      if (missing.length > 0) throw new Error(`Návrh nejde připravit, chybí: ${missing.join(', ')}. Zeptej se na to správce.`);

      const place = `${city} · ${venue}`;
      const duplicate = (await products()).find((product) => norm(product.place) === norm(place) && norm(product.primary_meta) === norm(primaryMeta) && product.type === input.typ);
      if (duplicate) throw new Error(`Stejný produkt už existuje: ${duplicate.title} (${duplicate.place}, ${duplicate.primary_meta}). Nový návrh nevznikl.`);

      const entries = type === 'Krouzek' ? clampInt(input.vstupu, 1, 100, 10) : undefined;
      let price15 = type === 'Krouzek' && Number(input.cena_vetsi) > 0 ? Math.round(Number(input.cena_vetsi)) : undefined;
      if (type === 'Krouzek' && !price15) {
        // Klub má větší permanentku většinou za stejnou cenu u všech kroužků: vezmi ji od kroužku se stejnou základní cenou.
        const all = await products();
        const sameBase = all.find((product) => product.type === 'Kroužek' && !String(product.id).endsWith('-15') && Number(product.price) === price && all.some((other) => other.id === `${product.id}-15`));
        const bigger = sameBase ? all.find((other) => other.id === `${sameBase.id}-15`) : null;
        if (bigger && Number(bigger.price) > price) price15 = Math.round(Number(bigger.price));
      }
      const productInput = {
        type,
        title: String(input.nazev || '').trim(),
        city,
        venue,
        primaryMeta,
        price,
        ...(price15 ? { price15 } : {}),
        ...(entries ? { entries1: entries } : {}),
        capacityTotal: capacity,
        capacityCurrent: 0,
        description: String(input.popis || '').trim(),
        trainingFocus: '',
        ...(type === 'Krouzek' && input.jen_sber_zajmu === true ? { interestMode: true } : {}),
        ...(turnusy ? { turnusy } : {}),
      };
      const lines = [
        ['Typ', input.typ],
        ['Místo', place],
        ['Termín', primaryMeta],
        ['Cena', type === 'Krouzek' ? `${entries} vstupů za ${money(price)}${price15 ? `, větší permanentka za ${money(price15)}` : ', větší permanentka se dopočítá'}` : money(price)],
        ['Kapacita', `${capacity} míst`],
        ...(productInput.title ? [['Název', productInput.title]] : []),
        ...(productInput.description ? [['Popis', productInput.description]] : []),
        ...(productInput.interestMode ? [['Režim', 'jen sbírá zájemce, zatím nejde koupit']] : []),
      ];
      actions.push({ kind: 'create_product', input: productInput, lines, note: productInput.interestMode ? 'Po vytvoření bude produkt vidět na webu a v aplikaci jako sběr zájmu.' : 'Po vytvoření bude produkt hned v nabídce pro rodiče. Fotku a trenéry doplníš v sekci Produkty.' });
      return { stav: 'Návrh je připravený na kartě pod odpovědí. Produkt vznikne, až ho správce potvrdí tlačítkem.', navrh: Object.fromEntries(lines) };
    },

    async navrhni_zpravu_rodicum(input, actions) {
      const title = String(input.nadpis || '').trim().slice(0, 120);
      const body = String(input.text || '').trim().slice(0, 3000);
      if (!title || !body) throw new Error('Zpráva potřebuje nadpis i text.');
      const withParent = (await participants()).filter((child) => child.parent_profile_id);
      let chosen = withParent;
      let label = 'všem rodičům';
      if (input.komu === 'misto') {
        if (!String(input.misto || '').trim()) throw new Error('Chybí město nebo místo. Zeptej se správce, komu má zpráva jít.');
        chosen = withParent.filter((child) => atPlace(child, input.misto));
        const places = [...new Set(chosen.flatMap((child) => childPlaces(child).filter((place) => matchesAll(place, input.misto))))];
        if (places.length === 0) throw new Error(`Místo „${input.misto}“ jsem mezi dětmi nenašel. Místa klubu: ${[...new Set(withParent.flatMap(childPlaces))].slice(0, 40).join('; ')}.`);
        label = `rodičům z: ${places.join(', ')}`;
      } else if (input.komu === 'bez_platby') {
        chosen = withParent.filter((child) => child.paid_status !== 'paid');
        label = 'rodičům dětí bez zaplacené permanentky';
      }
      const parentIds = [...new Set(chosen.map((child) => child.parent_profile_id))];
      if (parentIds.length === 0) throw new Error('Tomuhle výběru neodpovídá žádný rodič s účtem.');
      const sendEmail = input.email !== false;
      actions.push({ kind: 'send_broadcast', title, body, audience: input.komu === 'vsem' ? 'all' : 'selected', audienceLabel: label, parentProfileIds: parentIds, recipients: parentIds.length, sendEmail });
      return { stav: 'Zpráva je připravená na kartě pod odpovědí. Odejde, až ji správce odešle tlačítkem.', komu: label, rodicu: parentIds.length, deti: chosen.length, kanaly: sendEmail ? 'aplikace, upozornění, e-mail' : 'aplikace, upozornění' };
    },

    async otevri_sekci(input, actions) {
      if (!SECTIONS[input.sekce]) throw new Error('Taková sekce v adminu není.');
      actions.push({ kind: 'open_section', section: input.sekce, label: SECTIONS[input.sekce] });
      return { stav: `Sekce ${SECTIONS[input.sekce]} se správci otevře.` };
    },
  };

  return async function runTool(name, input, actions) {
    const handler = handlers[name];
    if (!handler) throw new Error(`Neznámý nástroj ${name}.`);
    return handler(input && typeof input === 'object' ? input : {}, actions);
  };
}

// ---------- volání modelu ----------

let fallbackSupported = MODEL_HAS_FALLBACKS;

async function callModel(apiKey, body, fetchImpl, timeoutMs = 90000) {
  const send = (withFallback) => fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      ...(withFallback ? { 'anthropic-beta': FALLBACK_BETA } : {}),
    },
    body: JSON.stringify(withFallback ? { ...body, fallbacks: 'default' } : body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await send(fallbackSupported);
    if (response.ok) return response.json();
    const detail = await response.text().catch(() => '');
    // Server může náhradní model při odmítnutí neznat (jiná verze API). Bez něj dotaz projde stejně.
    if (response.status === 400 && fallbackSupported && /fallback|beta/i.test(detail)) {
      fallbackSupported = false;
      console.error('Admin assistant: fallbacks rejected, continuing without them:', detail.slice(0, 300));
      continue;
    }
    if ([429, 500, 502, 503, 529].includes(response.status) && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
      continue;
    }
    const error = new Error(`Anthropic API ${response.status}: ${detail.slice(0, 500)}`);
    error.status = response.status;
    throw error;
  }
  throw new Error('Anthropic API: opakování nepomohlo.');
}

// Po přepnutí na náhradní model se zpět neposílají bloky původního modelu před posledním přepnutím.
function contentForReplay(content) {
  const blocks = Array.isArray(content) ? content : [];
  const lastFallback = blocks.map((block) => block.type).lastIndexOf('fallback');
  if (lastFallback === -1) return blocks;
  return blocks.filter((block, index) => index >= lastFallback || !['thinking', 'redacted_thinking', 'tool_use'].includes(block.type));
}

function conversationFromRequest(rawMessages) {
  const list = (Array.isArray(rawMessages) ? rawMessages : [])
    .map((message) => ({ role: message?.role === 'assistant' ? 'assistant' : 'user', text: String(message?.text ?? '').trim().slice(0, 4000) }))
    .filter((message) => message.text)
    .slice(-16);
  while (list.length > 0 && list[0].role !== 'user') list.shift();
  if (list.length === 0 || list[list.length - 1].role !== 'user') return null;
  return list.map((message) => ({ role: message.role, content: message.text }));
}

async function runAssistant({ apiKey, supabase, orgId, orgName, adminName, messages, fetchImpl = fetch, now = new Date() }) {
  const runTool = createTools({ supabase, orgId, orgName });
  const actions = [];
  const toolsUsed = [];
  const usage = { input: 0, output: 0, cacheRead: 0 };
  const today = now.toLocaleDateString('cs-CZ', { weekday: 'long', day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'Europe/Prague' });
  const isoToday = now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
  const body = {
    model: MODEL,
    max_tokens: 6000,
    output_config: { effort: EFFORT },
    // Nástroje a stálá část zadání se ukládají do mezipaměti; datum a klub jsou až za ní.
    system: [
      { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: `Dnes je ${today} (${isoToday}). Klub: ${orgName}. Správce: ${adminName || 'správce'}.` },
    ],
    tools: TOOLS,
    messages: [...messages],
  };

  let reply = '';
  let model = MODEL;
  const startedAt = Date.now();
  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const remaining = TIME_BUDGET_MS - (Date.now() - startedAt);
    if (remaining < 8000) {
      reply = 'Tohle mi trvalo moc dlouho. Zkus dotaz rozdělit na menší.';
      break;
    }
    const response = await callModel(apiKey, body, fetchImpl, Math.min(90000, remaining));
    model = response.model || model;
    usage.input += (response.usage?.input_tokens || 0) + (response.usage?.cache_creation_input_tokens || 0) + (response.usage?.cache_read_input_tokens || 0);
    usage.cacheRead += response.usage?.cache_read_input_tokens || 0;
    usage.output += response.usage?.output_tokens || 0;
    const content = Array.isArray(response.content) ? response.content : [];
    const text = content.filter((block) => block.type === 'text').map((block) => block.text).join('\n').trim();

    if (response.stop_reason === 'refusal') {
      reply = 'Na tohle odpovědět nemůžu. Zkus dotaz napsat jinak.';
      break;
    }
    if (response.stop_reason !== 'tool_use') {
      reply = text || (response.stop_reason === 'max_tokens' ? 'Odpověď se nevešla. Zkus se zeptat na menší kus.' : '');
      break;
    }

    const replay = contentForReplay(content);
    const calls = replay.filter((block) => block.type === 'tool_use');
    const results = await Promise.all(calls.map(async (call) => {
      toolsUsed.push(call.name);
      try {
        const result = await runTool(call.name, call.input, actions);
        return { type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(result).slice(0, 24000) };
      } catch (error) {
        return { type: 'tool_result', tool_use_id: call.id, is_error: true, content: String(error?.message || error).slice(0, 2000) };
      }
    }));
    body.messages.push({ role: 'assistant', content: replay });
    body.messages.push({ role: 'user', content: results });
    if (turn === MAX_TURNS - 1) reply = text || 'Na tohle jsem potřeboval víc kroků, než mám. Zkus dotaz rozdělit.';
  }

  if (!reply) reply = actions.length > 0 ? 'Připravil jsem návrh, potvrď ho prosím níž.' : 'Na tohle teď nemám odpověď.';
  return { reply, actions, toolsUsed, usage, model };
}

// ---------- endpoint ----------

function registerAdminAssistant(app, deps) {
  const { asyncRoute, requireServices, requireAdmin, adminOrgId, assertOrgFullPlan, httpError, getSupabase, getApiKey } = deps;

  app.post('/api/admin/assistant', asyncRoute(async (request, response) => {
    requireServices();
    const profile = await requireAdmin(request);
    const orgId = await adminOrgId(profile);
    await assertOrgFullPlan(orgId, 'AI asistent je');
    const apiKey = getApiKey();
    if (!apiKey) throw httpError('AI asistent není na serveru nakonfigurovaný.', 503);
    const supabase = getSupabase();

    const messages = conversationFromRequest(request.body?.messages);
    if (!messages) throw httpError('Napiš dotaz.', 400);

    // Strop útraty: počítá se každý dotaz klubu, i ten, který skončil chybou.
    const now = new Date();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const usedSince = async (since) => {
      const { count, error } = await supabase.from('admin_assistant_log').select('id', { count: 'exact', head: true }).eq('org_id', orgId).gte('created_at', since.toISOString());
      if (error) throw error;
      return count || 0;
    };
    const [usedToday, usedThisMonth] = await Promise.all([usedSince(dayStart), usedSince(monthStart)]);
    if (usedThisMonth >= MONTHLY_LIMIT) throw httpError(`Tento měsíc už asistent odpověděl na ${MONTHLY_LIMIT} dotazů, víc jich v měsíci není. Od prvního pojede znovu.`, 429);
    if (usedToday >= DAILY_LIMIT) throw httpError(`Dnešní limit ${DAILY_LIMIT} dotazů na asistenta je vyčerpaný. Zítra pojede znovu.`, 429);

    const { data: org } = await supabase.from('organizations').select('name').eq('id', orgId).maybeSingle();
    const question = messages[messages.length - 1].content;
    const startedAt = Date.now();
    let result;
    try {
      result = await runAssistant({ apiKey, supabase, orgId, orgName: org?.name || 'klub', adminName: profile.name, messages });
    } catch (error) {
      console.error('Admin assistant failed:', error?.message || error);
      await supabase.from('admin_assistant_log').insert({ org_id: orgId, profile_id: profile.id, question: question.slice(0, 2000), error: String(error?.message || error).slice(0, 1000), duration_ms: Date.now() - startedAt }).then(() => {}, () => {});
      throw httpError(error?.name === 'TimeoutError' ? 'Asistent odpovídal moc dlouho. Zkus to prosím znovu.' : 'Asistent teď neodpovídá. Zkus to prosím za chvíli.', 502);
    }

    await supabase.from('admin_assistant_log').insert({
      org_id: orgId,
      profile_id: profile.id,
      question: question.slice(0, 2000),
      reply: result.reply.slice(0, 4000),
      tools: result.toolsUsed,
      actions: result.actions.map((action) => action.kind),
      model: result.model,
      input_tokens: result.usage.input,
      output_tokens: result.usage.output,
      duration_ms: Date.now() - startedAt,
    }).then(({ error }) => { if (error) console.error('Admin assistant log failed:', error.message); }, () => {});

    response.json({ reply: result.reply, actions: result.actions });
  }));
}

module.exports = { registerAdminAssistant, runAssistant, createTools, conversationFromRequest, contentForReplay, TOOLS, SYSTEM_PROMPT, SECTIONS };

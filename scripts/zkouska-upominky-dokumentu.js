// Upomínky na dokumenty po zaplacení (tábor) na skutečné trase serveru /api/cron/document-reminders.
// Databáze, e-maily i push jsou podvržené v paměti, nic se nikam neposílá.
// Spuštění: node scripts/zkouska-upominky-dokumentu.js   (HTML e-mailu uloží do složky z UKAZKA_DIR, když je zadaná)
const fs = require('fs');
const path = require('path');
const SERVER = process.env.SERVER_JS || path.join(__dirname, '..', 'server', 'server.js');
const dir = path.dirname(SERVER);
Object.assign(process.env, { STRIPE_SECRET_KEY: 'sk_test_dummy', STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy', STRIPE_WEBHOOK_SECRET: 'whsec_x', SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'dummy', CRON_SECRET: 'tajne', SMTP_HOST: 'smtp.example.com', SMTP_FROM: 'Team VYS <info@example.com>', SMTP_USER: '', SMTP_PASS: '' });

const VYS = '00000000-0000-4000-8000-000000000001';
const KLUB = '11111111-1111-4111-8111-111111111111';
const SLOT_ZDRAVI = 'aaaaaaaa-0000-4000-8000-000000000001';
const SLOT_ODCHOD = 'aaaaaaaa-0000-4000-8000-000000000002';
const db = {};
let mails = [];
let pushes = [];

const pragueKey = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
const today = pragueKey(new Date());
const shift = (key, days) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10); };
const cz = (key, withYear = true) => { const [y, m, d] = key.split('-').map(Number); return `${d}. ${m}.${withYear ? ` ${y}` : ''}`; };
// Termín pětidenního turnusu, který začíná za `inDays` dní: „26. 7. – 30. 7. 2027“.
const term = (inDays, from = today) => `${cz(shift(from, inDays), false)} – ${cz(shift(from, inDays + 4))}`;
const paidAgo = (days) => new Date(Date.now() - days * 86400000 - 3600000).toISOString();

function reset({ startsIn = 200, paidDaysAgo = 5, status = 'Zaplaceno', email = 'rodic@example.com', primaryMeta = null } = {}) {
  mails = []; pushes = [];
  db.document_slots = [
    { id: 'aaaaaaaa-0000-4000-8000-000000000000', label: 'Přihláška na tábor', org_id: VYS, product_id: null, activity_type: 'Tábor', fulfillment: 'electronic', sort_order: 0, active: true, required_after_payment: false },
    { id: SLOT_ZDRAVI, label: 'Zdravotní dotazník', org_id: VYS, product_id: null, activity_type: 'Tábor', fulfillment: 'electronic', sort_order: 1, active: true, required_after_payment: true },
    { id: SLOT_ODCHOD, label: 'Prohlášení k odchodu dítěte a lékům', org_id: VYS, product_id: null, activity_type: 'Tábor', fulfillment: 'upload', sort_order: 2, active: true, required_after_payment: true },
    { id: 'bbbbbbbb-0000-4000-8000-000000000001', label: 'Dokument jiného klubu', org_id: KLUB, product_id: null, activity_type: 'Tábor', fulfillment: 'electronic', sort_order: 0, active: true, required_after_payment: true },
  ];
  db.products = [{ id: 'camp-test-t1', type: 'Tábor', primary_meta: primaryMeta || term(startsIn), event_date: primaryMeta ? '' : term(startsIn), expires_at: primaryMeta ? '' : shift(today, startsIn + 4) }];
  db.parent_purchases = [
    { id: 'n1', product_id: 'camp-test-t1', participant_id: 'kid1', participant_name: 'Ukázkové Dítě', type: 'Tábor', title: 'Příměstský tábor Ukázka', place: 'Ukázkov · ZŠ Zkušební', status, event_date: term(startsIn), expires_at: shift(today, startsIn + 4), created_at: paidAgo(paidDaysAgo), parent_profile_id: 'rodic1', org_id: VYS },
    { id: 'n2', product_id: 'krouzek-1', participant_id: 'kid1', participant_name: 'Ukázkové Dítě', type: 'Kroužek', title: 'Permanentka', place: 'Ukázkov', status: 'Zaplaceno', event_date: '', expires_at: '', created_at: paidAgo(30), parent_profile_id: 'rodic1', org_id: VYS },
  ];
  db.course_documents = [];
  db.document_reminders = [];
  db.participants = [{ id: 'kid1', parent_profile_id: 'rodic1' }];
  db.app_profiles = [{ id: 'rodic1', email }];
  db.organizations = [{ id: VYS, name: 'Team VYS' }];
  db.push_tokens = [{ profile_id: 'rodic1', token: 'ExponentPushToken[zkouska]' }];
  db.parent_broadcasts = []; db.parent_broadcast_recipients = [];
}
const sign = (slotId, productId = 'camp-test-t1') => db.course_documents.push({ participant_id: 'kid1', product_id: productId, slot_id: slotId, status: 'signed', superseded_by: null });

const UNIQUE = new Set(['document_reminders']);
class Query {
  constructor(table) { this.table = table; this.rows = db[table] || (db[table] = []); this.filters = []; this.op = 'select'; }
  select() { return this; }
  eq(k, v) { this.filters.push((r) => r[k] === v); return this; }
  is(k, v) { this.filters.push((r) => (r[k] ?? null) === v); return this; }
  in(k, v) { this.filters.push((r) => v.includes(r[k])); return this; }
  gte(k, v) { this.filters.push((r) => r[k] != null && r[k] >= v); return this; }
  order() { return this; }
  range(from, to) { this.slice = [from, to + 1]; return this; }
  insert(v) { this.op = 'insert'; this.value = v; return this; }
  run() {
    if (this.op === 'insert') {
      const list = Array.isArray(this.value) ? this.value : [this.value];
      if (UNIQUE.has(this.table) && list.some((v) => this.rows.some((r) => r.id === v.id))) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      const made = list.map((v) => ({ id: v.id || `${this.table}-${this.rows.length + 1}`, sent_at: new Date().toISOString(), ...v }));
      this.rows.push(...made); return { data: made, error: null };
    }
    const hit = this.rows.filter((r) => this.filters.every((f) => f(r)));
    return { data: this.slice ? hit.slice(...this.slice) : hit, error: null };
  }
  async maybeSingle() { const r = this.run(); return r.error ? r : { data: r.data[0] || null, error: null }; }
  async single() { return this.maybeSingle(); }
  then(a, b) { return Promise.resolve(this.run()).then(a, b); }
}
function stub(name, value) {
  const file = require.resolve(name, { paths: [dir] });
  require.cache[file] = { id: file, filename: file, loaded: true, exports: value, children: [], paths: [] };
}
class FakeStripe { constructor() { this.webhooks = {}; } }
stub('stripe', Object.assign(FakeStripe, { default: FakeStripe, Stripe: FakeStripe }));
stub('@supabase/supabase-js', { createClient: () => ({ from: (t) => new Query(t), rpc: async () => ({ data: null, error: null }), auth: {}, storage: { from: () => ({}) } }) });
stub('nodemailer', { createTransport: () => ({ sendMail: async (mail) => { mails.push(mail); return {}; } }) });
const realFetch = global.fetch;
global.fetch = async (url, init) => {
  if (String(url).includes('exp.host')) { pushes.push(...JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) }; }
  return realFetch(url, init);
};
console.warn = () => {}; console.info = () => {}; const realError = console.error; console.error = () => {};

const app = require(SERVER);
let failed = 0;
const check = (label, ok, extra = '') => { if (!ok) failed += 1; console.log(`${ok ? 'OK   ' : 'CHYBA'} ${label}${!ok && extra ? `  ${extra}` : ''}`); };
const server = app.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = async (query = '', secret = 'tajne') => {
    const r = await realFetch(`${base}/api/cron/document-reminders${query}`, { headers: secret ? { Authorization: `Bearer ${secret}` } : {} });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const brief = (r) => JSON.stringify(r.body);
  try {
    // ── přístup
    reset();
    let r = await run('', null);
    check('bez klíče se nic nespustí', r.status === 401 && mails.length === 0, brief(r));
    r = await run(`?day=${today}`);
    check('jiný den jde zkusit jen nanečisto', r.status === 400 && mails.length === 0, brief(r));

    // ── tři dny po zaplacení, tábor je daleko
    reset({ startsIn: 200, paidDaysAgo: 5 });
    r = await run('?dryRun=1');
    check('nanečisto: řekne komu, nic nepošle ani nezapíše', r.body.candidates === 1 && r.body.details[0].stage === 'after3' && mails.length === 0 && db.document_reminders.length === 0 && !brief(r).includes('Ukázkové'), brief(r));
    r = await run();
    const first = mails[0] || {};
    check('odejde e-mail, zpráva do aplikace i push', r.body.sent === 1 && r.body.inApp === 1 && mails.length === 1 && db.parent_broadcast_recipients.length === 1 && pushes.length === 1 && first.to === 'rodic@example.com', brief(r));
    check('předmět a text: oba dokumenty, bez výhrůžky', first.subject === 'K táboru ještě chybí dokumenty — Ukázkové Dítě' && /Zdravotní dotazník: Vyplníte a podepíšete přímo v aplikaci\./.test(first.text) && /Prohlášení k odchodu dítěte a lékům: Formulář si v aplikaci stáhnete/.test(first.text) && !/nemůžeme přijmout/.test(first.text) && !/Přihláška na tábor/.test(first.text) && !/jiného klubu/.test(first.text), first.subject);
    check('zpráva v aplikaci říká, co chybí a kde to je', /ještě chybí Zdravotní dotazník a Prohlášení k odchodu dítěte a lékům\. Doplníte to v aplikaci v sekci Děti\.$/.test(db.parent_broadcast_recipients[0].body) && pushes[0].title === first.subject, db.parent_broadcast_recipients[0].body);
    check('zapíše se, co odešlo', db.document_reminders[0]?.id === 'n1:after3' && db.document_reminders[0].missing.length === 2 && db.document_reminders[0].sent_to === 'rodic@example.com');
    if (process.env.UKAZKA_DIR) fs.writeFileSync(path.join(process.env.UKAZKA_DIR, 'upominka-po-zaplaceni.html'), first.html);
    r = await run();
    check('druhý běh tentýž den nepošle nic znovu', r.body.sent === 0 && r.body.alreadySent === 1 && mails.length === 1, brief(r));

    // ── kdy se neozývat
    reset({ startsIn: 200, paidDaysAgo: 2 }); r = await run();
    check('dva dny po zaplacení ještě nic', r.body.candidates === 0 && mails.length === 0, brief(r));
    reset({ startsIn: 10, paidDaysAgo: 0 }); r = await run();
    check('v den platby nic, i když je tábor blízko', mails.length === 0, brief(r));
    reset({ startsIn: 200, paidDaysAgo: 5 }); sign(SLOT_ZDRAVI); sign(SLOT_ODCHOD); r = await run();
    check('kdo má všechno doplněné, nedostane nic', mails.length === 0 && db.document_reminders.length === 0, brief(r));
    reset({ startsIn: 200, paidDaysAgo: 5, status: 'Stornováno' }); r = await run();
    check('stornovaný nákup nic', mails.length === 0, brief(r));
    reset({ startsIn: 0, paidDaysAgo: 20 }); r = await run();
    check('první den tábora už nic', mails.length === 0, brief(r));
    reset({ startsIn: -10, paidDaysAgo: 40 }); r = await run();
    check('po táboře nic', mails.length === 0, brief(r));

    // ── jen jeden dokument chybí
    reset({ startsIn: 200, paidDaysAgo: 5 }); sign(SLOT_ZDRAVI); r = await run();
    check('podepsaný dotazník se už nepřipomíná', mails.length === 1 && !/Zdravotní dotazník/.test(mails[0].text) && /Prohlášení k odchodu/.test(mails[0].text) && /ještě chybí Prohlášení k odchodu dítěte a lékům\./.test(db.parent_broadcast_recipients[0].body), mails[0]?.text);

    // ── 14 dní před táborem
    reset({ startsIn: 10, paidDaysAgo: 30 });
    db.document_reminders.push({ id: 'n1:after3', purchase_id: 'n1', sent_at: paidAgo(27) });
    r = await run();
    check('deset dní před táborem druhá upomínka', mails.length === 1 && mails[0].subject === 'Tábor začíná za 10 dní, chybí dokumenty — Ukázkové Dítě' && db.document_reminders.some((row) => row.id === 'n1:before14') && !/nemůžeme přijmout/.test(mails[0].text), mails[0]?.subject || brief(r));
    if (process.env.UKAZKA_DIR && mails[0]) fs.writeFileSync(path.join(process.env.UKAZKA_DIR, 'upominka-14-dni.html'), mails[0].html);

    // ── odstup mezi upomínkami
    reset({ startsIn: 10, paidDaysAgo: 4 });
    db.document_reminders.push({ id: 'n1:after3', purchase_id: 'n1', sent_at: paidAgo(1) });
    r = await run();
    check('den po předchozí upomínce se čeká', mails.length === 0 && r.body.tooSoon === 1, brief(r));
    db.document_reminders[0].sent_at = paidAgo(2);
    r = await run();
    check('dva dny po předchozí už odejde', mails.length === 1 && r.body.sent === 1, brief(r));

    // ── poslední výzva
    reset({ startsIn: 2, paidDaysAgo: 30 }); r = await run();
    check('dva dny předem poslední výzva', mails.length === 1 && mails[0].subject === 'Tábor začíná za 2 dny, chybí dokumenty — Ukázkové Dítě' && /Bez doplněných dokumentů dítě na tábor nemůžeme přijmout\./.test(mails[0].text) && /nemůžeme přijmout\.$/.test(db.parent_broadcast_recipients[0].body) && db.document_reminders[0].id === 'n1:before3', mails[0]?.subject || brief(r));
    if (process.env.UKAZKA_DIR && mails[0]) fs.writeFileSync(path.join(process.env.UKAZKA_DIR, 'upominka-posledni.html'), mails[0].html);
    reset({ startsIn: 1, paidDaysAgo: 30 }); r = await run();
    check('den předem píše „zítra“', mails[0]?.subject === 'Tábor začíná zítra, chybí dokumenty — Ukázkové Dítě', mails[0]?.subject || brief(r));
    reset({ startsIn: 1, paidDaysAgo: 0 }); r = await run();
    check('zaplaceno dnes na zítřek: stačí potvrzení platby', mails.length === 0, brief(r));

    // ── rodič bez e-mailu
    reset({ startsIn: 200, paidDaysAgo: 5, email: null }); r = await run();
    check('bez e-mailu aspoň zpráva v aplikaci', mails.length === 0 && r.body.inApp === 1 && r.body.noEmail === 1 && db.parent_broadcast_recipients.length === 1, brief(r));

    // ── čtení termínu (nanečisto, s vymyšleným dnem)
    const stageOn = async (primaryMeta, day) => { reset({ primaryMeta, paidDaysAgo: 30 }); db.parent_purchases[0].event_date = ''; db.parent_purchases[0].expires_at = ''; const x = await run(`?dryRun=1&day=${day}`); return x.body.details?.[0] || null; };
    let d = await stageOn('26. 7. – 30. 7. 2027', '2027-07-16');
    check('„26. 7. – 30. 7. 2027“ začíná 26. 7.', d?.stage === 'before14' && d.daysToStart === 10, JSON.stringify(d));
    d = await stageOn('1. turnus · 8.–12. 7. 2027', '2027-07-06');
    check('„1. turnus · 8.–12. 7. 2027“ začíná 8. 7.', d?.stage === 'before3' && d.daysToStart === 2, JSON.stringify(d));
    d = await stageOn('29. 12. – 2. 1. 2028', '2027-12-20');
    check('turnus přes Silvestra začíná v roce před koncem', d?.stage === 'before14' && d.daysToStart === 9, JSON.stringify(d));
    d = await stageOn('13. 7. 2027 – 17. 7. 2027', '2027-07-10');
    check('rok u obou dat', d?.stage === 'before3' && d.daysToStart === 3, JSON.stringify(d));
    d = await stageOn('26. 7. – 30. 7. 2027', '2027-07-27');
    check('běžící tábor nanečisto nic', d === null, JSON.stringify(d));
    d = await stageOn('Léto 2027', today);
    check('termín bez data: jen upomínka po zaplacení', d?.stage === 'after3' && d.daysToStart === null, JSON.stringify(d));
  } catch (error) { failed += 1; realError(error); }
  console.log(failed ? `\n${failed} chyb` : '\nvše prošlo');
  process.exit(failed ? 1 : 0);
});

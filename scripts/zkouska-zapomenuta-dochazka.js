// Zapomenutá docházka trenéra na skutečných trasách serveru: poslat jde jen den s tréninkem v rozvrhu,
// zpráva nese místo a po vyřízení dostane trenér zprávu od podpory a e-mail.
// Databáze, e-maily i push jsou podvržené v paměti, nic se nikam neposílá.
// Spuštění: node scripts/zkouska-zapomenuta-dochazka.js   (HTML e-mailu uloží do složky z UKAZKA_DIR, když je zadaná)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SERVER = process.env.SERVER_JS || path.join(__dirname, '..', 'server', 'server.js');
const dir = path.dirname(SERVER);
Object.assign(process.env, { STRIPE_SECRET_KEY: 'sk_test_dummy', STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy', STRIPE_WEBHOOK_SECRET: 'whsec_x', SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'dummy', CRON_SECRET: 'tajne', SMTP_HOST: 'smtp.example.com', SMTP_FROM: 'Team VYS <info@example.com>', SMTP_USER: '', SMTP_PASS: '' });

const VYS = '00000000-0000-4000-8000-000000000001';
const TRENER = 'c0000000-0000-4000-8000-000000000001';
const DRUHY = 'c0000000-0000-4000-8000-000000000002';
const SPRAVCE = 'a0000000-0000-4000-8000-000000000001';
const SKOLA = 'Ukázkov · ZŠ Zkušební';
const HALA = 'Druhov · Sokolovna';
const db = {};
let mails = [];
let pushes = [];

const pragueKey = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
const today = pragueKey(new Date());
const shift = (key, days) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10); };
const weekday = (key) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
// Poslední takový den v týdnu před dneškem (1 = pondělí … 0 = neděle), `weeks` týdnů zpátky.
const last = (day, weeks = 0) => { let key = shift(today, -1); while (weekday(key) !== day) key = shift(key, -1); return shift(key, -7 * weeks); };
const czDate = (key) => { const [y, m, d] = key.split('-').map(Number); return `${d}. ${m}. ${y}`; };
const DNY = ['neděli', 'pondělí', 'úterý', 'středu', 'čtvrtek', 'pátek', 'sobotu'];
const zaDen = (key) => { const [y, m, d] = key.split('-').map(Number); return `${DNY[weekday(key)]} ${d}. ${m}.${String(y) === today.slice(0, 4) ? '' : ` ${y}`}`; };
const PONDELI = last(1);
const STREDA = last(3);
const UTERY = last(2);

function reset({ email = 'trener@example.com' } = {}) {
  mails = []; pushes = [];
  db.organizations = [{ id: VYS, name: 'Team VYS s.r.o.', feature_flags: {}, org_type: 'vys', default_coach_hourly_rate: 500 }];
  db.app_profiles = [
    { id: TRENER, role: 'coach', name: 'Trenér Zkušební', email, org_id: VYS },
    { id: DRUHY, role: 'coach', name: 'Druhý Trenér', email: 'druhy@example.com', org_id: VYS },
    { id: SPRAVCE, role: 'admin', name: 'Správce Klubu', email: 'spravce@example.com', org_id: VYS },
  ];
  db.coach_profiles = [
    { id: TRENER, approval_status: 'approved', org_id: VYS, assigned_courses: [], profile_photo_url: null },
    { id: DRUHY, approval_status: 'approved', org_id: VYS, assigned_courses: [], profile_photo_url: null },
  ];
  // Pondělí jeden trénink ve škole, středa dva za sebou v hale. Úterý nic.
  db.products = [
    { id: 'krouzek-skola', org_id: VYS, type: 'Kroužek', place: SKOLA, city: 'Ukázkov', venue: 'ZŠ Zkušební', primary_meta: 'Pondělí 16:00 - 17:00', coach_ids: [TRENER] },
    { id: 'krouzek-hala-1', org_id: VYS, type: 'Kroužek', place: HALA, city: 'Druhov', venue: 'Sokolovna', primary_meta: 'Středa 15:00 - 16:00', coach_ids: [TRENER] },
    { id: 'krouzek-hala-2', org_id: VYS, type: 'Kroužek', place: HALA, city: 'Druhov', venue: 'Sokolovna', primary_meta: 'Středa 16:00 - 17:00', coach_ids: [TRENER] },
    { id: 'krouzek-ctvrtek', org_id: VYS, type: 'Kroužek', place: SKOLA, city: 'Ukázkov', venue: 'ZŠ Zkušební', primary_meta: 'Čtvrtek 16:00 - 17:00', coach_ids: [DRUHY] },
  ];
  db.coach_sessions = [];
  db.shared_training_overrides = [];
  db.coach_attendance_records = [];
  db.child_attendance_records = [];
  db.coach_attendance_requests = [];
  db.coach_payouts = [];
  db.organization_members = [{ org_id: VYS, profile_id: SPRAVCE, role: 'admin' }];
  db.coordinator_profiles = [];
  db.chat_conversations = [];
  db.chat_messages = [];
  db.push_tokens = [{ profile_id: TRENER, token: 'ExponentPushToken[trener]' }, { profile_id: SPRAVCE, token: 'ExponentPushToken[spravce]' }];
}
const record = (coachId, productId, day, place, hours = 1) => db.coach_attendance_records.push({ id: `coach-att-${coachId}-${productId}-${day}`, coach_id: coachId, org_id: VYS, date_text: czDate(day), place, duration_hours: hours, created_at: `${day}T15:00:00Z` });

const UNIQUE = new Set(['coach_attendance_records']);
class Query {
  constructor(table) { this.table = table; this.rows = db[table] || (db[table] = []); this.filters = []; this.op = 'select'; }
  select() { this.returning = true; return this; }
  eq(k, v) { this.filters.push((r) => r[k] === v); return this; }
  neq(k, v) { this.filters.push((r) => r[k] !== v); return this; }
  is(k, v) { this.filters.push((r) => (r[k] ?? null) === v); return this; }
  not(k, op, v) { this.filters.push((r) => (op === 'is' ? (r[k] ?? null) !== v : true)); return this; }
  in(k, v) { this.filters.push((r) => v.includes(r[k])); return this; }
  gte(k, v) { this.filters.push((r) => r[k] != null && String(r[k]) >= String(v)); return this; }
  gt(k, v) { this.filters.push((r) => r[k] != null && r[k] > v); return this; }
  lt(k, v) { this.filters.push((r) => r[k] != null && r[k] < v); return this; }
  or(text) {
    const tests = String(text).split(',').map((part) => { const [column, op, ...rest] = part.split('.'); const value = rest.join('.'); return (r) => (op === 'like' ? String(r[column]).endsWith(value.replace(/^%/, '')) : false); });
    this.filters.push((r) => tests.some((test) => test(r))); return this;
  }
  order(k, options = {}) { this.sort = [k, options.ascending === false ? -1 : 1]; return this; }
  limit(n) { this.max = n; return this; }
  range(from, to) { this.slice = [from, to + 1]; return this; }
  insert(v) { this.op = 'insert'; this.value = v; return this; }
  update(v) { this.op = 'update'; this.value = v; return this; }
  delete() { this.op = 'delete'; return this; }
  run() {
    if (this.op === 'insert') {
      const list = Array.isArray(this.value) ? this.value : [this.value];
      if (UNIQUE.has(this.table) && list.some((v) => this.rows.some((r) => r.id === v.id))) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      if (this.table === 'coach_attendance_requests' && list.some((v) => this.rows.some((r) => r.coach_id === v.coach_id && r.lesson_date === v.lesson_date && r.status === 'pending'))) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      const defaults = this.table === 'coach_attendance_requests' ? { status: 'pending', resolved_at: null, resolved_by_name: null, recorded_lessons: [], requested_lessons: [], notified_at: null }
        : this.table === 'chat_conversations' ? { last_message_at: null, last_message_preview: '', last_sender_role: null, parent_unread: 0, staff_unread: 0, parent_read_at: null, staff_read_at: null, place: null } : {};
      const made = list.map((v) => ({ id: v.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...defaults, ...v }));
      this.rows.push(...made); return { data: made, error: null };
    }
    let hit = this.rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.op === 'update') { for (const row of hit) Object.assign(row, this.value); return { data: hit, error: null }; }
    if (this.op === 'delete') { db[this.table] = this.rows.filter((r) => !hit.includes(r)); return { data: hit, error: null }; }
    if (this.sort) { const [k, way] = this.sort; hit = [...hit].sort((a, b) => (String(a[k]) < String(b[k]) ? -way : String(a[k]) > String(b[k]) ? way : 0)); }
    if (this.slice) hit = hit.slice(...this.slice);
    if (this.max) hit = hit.slice(0, this.max);
    return { data: hit, error: null };
  }
  async maybeSingle() { const r = this.run(); return r.error ? r : { data: r.data[0] || null, error: null }; }
  async single() { return this.maybeSingle(); }
  then(a, b) { return Promise.resolve(this.run()).then(a, b); }
}
// Stejné počítání jako teamvys_chat_post_message v databázi (migrace 20261214235000).
async function rpc(name, args) {
  if (name !== 'teamvys_chat_post_message') return { data: null, error: null };
  const conversation = db.chat_conversations.find((row) => row.id === args.p_conversation_id);
  if (!conversation) return { data: null, error: { message: 'Konverzace nebyla nalezena.' } };
  const fromMember = args.p_sender_role === 'parent' || (conversation.kind === 'coach_support' && args.p_sender_role === 'coach');
  const message = { id: crypto.randomUUID(), conversation_id: conversation.id, org_id: conversation.org_id, sender_profile_id: args.p_sender_id, sender_role: args.p_sender_role, sender_name: args.p_sender_name, body: args.p_body, created_at: new Date().toISOString(), deleted_at: null };
  db.chat_messages.push(message);
  Object.assign(conversation, {
    last_message_at: message.created_at, last_message_preview: args.p_body.slice(0, 140), last_sender_role: args.p_sender_role,
    parent_unread: fromMember ? 0 : conversation.parent_unread + 1, staff_unread: fromMember ? conversation.staff_unread + 1 : 0,
    parent_read_at: fromMember ? message.created_at : conversation.parent_read_at, staff_read_at: fromMember ? conversation.staff_read_at : message.created_at,
  });
  return { data: message, error: null };
}
function stub(name, value) {
  const file = require.resolve(name, { paths: [dir] });
  require.cache[file] = { id: file, filename: file, loaded: true, exports: value, children: [], paths: [] };
}
class FakeStripe { constructor() { this.webhooks = {}; } }
stub('stripe', Object.assign(FakeStripe, { default: FakeStripe, Stripe: FakeStripe }));
// Přihlašovací token = id účtu.
stub('@supabase/supabase-js', { createClient: () => ({ from: (t) => new Query(t), rpc, auth: { getUser: async (token) => ({ data: { user: { id: token } }, error: null }) }, storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: '' } }) }) } }) });
stub('nodemailer', { createTransport: () => ({ sendMail: async (mail) => { mails.push(mail); return {}; } }) });
const realFetch = global.fetch;
global.fetch = async (url, init) => {
  if (String(url).includes('exp.host')) { pushes.push(...JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) }; }
  return realFetch(url, init);
};
console.warn = () => {}; console.info = () => {}; const problems = []; console.error = (...args) => { problems.push(args.join(' ')); };

const app = require(SERVER);
let failed = 0;
const check = (label, ok, extra = '') => { if (!ok) failed += 1; console.log(`${ok ? 'OK   ' : 'CHYBA'} ${label}${!ok && extra ? `  ${extra}` : ''}`); };
const server = app.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, method, route, body) => {
    const r = await realFetch(base + route, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${who}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const brief = (r) => JSON.stringify(r.body).slice(0, 600);
  const send = (day, lessons) => call(TRENER, 'POST', '/api/coach/forgotten-attendance', lessons ? { date: day, lessons } : { date: day });
  const resolve = (id, payload) => call(SPRAVCE, 'POST', `/api/staff/forgotten-attendance/${id}/resolve`, payload);
  const support = () => db.chat_conversations.find((row) => row.kind === 'coach_support' && row.coach_profile_id === TRENER);
  try {
    // ── kalendář: jen dny s tréninkem
    reset();
    record(TRENER, 'krouzek-skola', last(1, 1), SKOLA);
    let r = await call(TRENER, 'GET', '/api/coach/forgotten-attendance');
    const days = new Map((r.body.days || []).map((item) => [item.day, item.lessons]));
    check('kalendář vrací dny s tréninkem', r.status === 200 && days.size > 20, brief(r));
    check('jen pondělky a středy, nic jiného', Array.from(days.keys()).every((day) => [1, 3].includes(weekday(day))) && !days.has(UTERY) && !days.has(last(4)), Array.from(days.keys()).slice(-6).join(' '));
    check('u dne je místo, čas a hodiny', days.get(PONDELI)?.length === 1 && days.get(PONDELI)[0].place === SKOLA && days.get(PONDELI)[0].time === '16:00–17:00' && days.get(PONDELI)[0].hours === 1 && days.get(PONDELI)[0].recorded === false, JSON.stringify(days.get(PONDELI)));
    check('středa má dva tréninky v hale', days.get(STREDA)?.length === 2 && days.get(STREDA).every((lesson) => lesson.place === HALA), JSON.stringify(days.get(STREDA)));
    check('zapsaný trénink je označený jako zapsaný', days.get(last(1, 1))?.[0].recorded === true, JSON.stringify(days.get(last(1, 1))));
    check('cizí trénink (čtvrtek druhého trenéra) v kalendáři není', !Array.from(days.values()).flat().some((lesson) => lesson.key === 'krouzek-ctvrtek'));
    check('žádný den v budoucnu ani starší než 100 dní', Array.from(days.keys()).every((day) => day <= today && day >= shift(today, -100)));

    // ── odeslání
    r = await send(UTERY);
    check('den bez tréninku poslat nejde', r.status === 400 && /nemáš v rozvrhu žádný trénink/.test(r.body.error) && db.coach_attendance_requests.length === 0, brief(r));
    r = await send(last(4));
    check('den, kdy trénuje jen jiný trenér, poslat nejde', r.status === 400 && db.coach_attendance_requests.length === 0, brief(r));
    r = await send(shift(today, 7));
    check('den v budoucnu poslat nejde', r.status === 400 && db.coach_attendance_requests.length === 0, brief(r));
    r = await send(last(1, 1));
    check('den, který už zapsaný má, poslat nejde', r.status === 409 && /už docházku zapsanou máš/.test(r.body.error) && db.coach_attendance_requests.length === 0, brief(r));
    r = await send(PONDELI, ['neco-jineho']);
    check('trénink, který ten den nemá, poslat nejde', r.status === 400 && /Vyber trénink/.test(r.body.error) && db.coach_attendance_requests.length === 0, brief(r));

    r = await send(PONDELI, ['krouzek-skola']);
    const row = db.coach_attendance_requests[0];
    check('den s tréninkem se pošle a uloží i s místem', r.status === 201 && row?.requested_lessons.length === 1 && row.requested_lessons[0].place === SKOLA && row.requested_lessons[0].time === '16:00–17:00' && row.requested_lessons[0].key === 'krouzek-skola', brief(r));
    check('ve zprávě je místo i čas', r.body.request.text === `Dobrý den, v ${zaDen(PONDELI)} jsem si zapomněl/a zapsat docházku: Ukázkov, ZŠ Zkušební, 16:00–17:00. Prosím o doplnění.`, r.body.request.text);
    check('správci cinkne oznámení s místem', pushes.length === 1 && pushes[0].to === 'ExponentPushToken[spravce]' && /Ukázkov, ZŠ Zkušební/.test(pushes[0].body), JSON.stringify(pushes));
    r = await send(PONDELI, ['krouzek-skola']);
    check('druhé odeslání téhož dne nevytvoří druhou zprávu', r.status === 200 && r.body.already === true && db.coach_attendance_requests.length === 1, brief(r));

    r = await send(STREDA, ['krouzek-hala-2']);
    check('ze dvou tréninků jde poslat jen ten druhý', r.status === 201 && db.coach_attendance_requests[1].requested_lessons.length === 1 && /: Druhov, Sokolovna, 16:00–17:00\. Prosím/.test(r.body.request.text), brief(r));
    r = await send(last(3, 1));
    check('starší otevřená stránka (bez výběru) pošle všechny nezapsané', r.status === 201 && db.coach_attendance_requests[2].requested_lessons.length === 2 && /: Druhov, Sokolovna, 15:00–16:00 a 16:00–17:00\. Prosím/.test(r.body.request.text), brief(r));

    // ── co vidí správce
    r = await call(SPRAVCE, 'GET', '/api/staff/forgotten-attendance');
    const forStaff = new Map((r.body.requests || []).map((item) => [item.date, item]));
    check('správce vidí zprávu s místem', r.status === 200 && /Ukázkov, ZŠ Zkušební, 16:00–17:00/.test(forStaff.get(PONDELI)?.text || ''), brief(r));
    check('označený je jen trénink, který trenér poslal', forStaff.get(STREDA)?.lessons.filter((lesson) => lesson.requested).map((lesson) => lesson.key).join() === 'krouzek-hala-2' && forStaff.get(PONDELI).lessons[0].requested === true, JSON.stringify(forStaff.get(STREDA)?.lessons));

    // ── potvrzení: zápis, zpráva od podpory, oznámení, e-mail
    pushes = []; mails = [];
    r = await resolve(row.id, { action: 'record', lessons: ['krouzek-skola'] });
    const written = db.coach_attendance_records.find((item) => item.id === `coach-att-${TRENER}-krouzek-skola-${PONDELI}`);
    check('potvrzení zapíše hodinu trenérovi', r.status === 200 && written?.place === SKOLA && written.duration_hours === 1 && written.amount === 500 && written.date_text === czDate(PONDELI) && written.present === 'Zapomenutá docházka', brief(r));
    const chat = support();
    const reply = db.chat_messages[0];
    check('trenér dostane zprávu od podpory', db.chat_messages.length === 1 && reply.conversation_id === chat?.id && reply.sender_role === 'admin' && reply.body === `Docházka za ${zaDen(PONDELI)} je potvrzená. Zapsáno: Ukázkov, ZŠ Zkušební, 1\u00a0h.`, reply?.body);
    check('zpráva je u trenéra nepřečtená a klubu nic nepřibylo', chat?.parent_unread === 1 && chat.staff_unread === 0 && chat.last_sender_role === 'admin');
    check('trenérovi cinkne oznámení od podpory', pushes.length === 1 && pushes[0].to === 'ExponentPushToken[trener]' && pushes[0].title === 'Podpora · Team VYS' && /je potvrzená/.test(pushes[0].body) && pushes[0].data?.conversationId === chat?.id, JSON.stringify(pushes));
    const mail = mails[0] || {};
    check('trenérovi odejde e-mail', mails.length === 1 && mail.to === 'trener@example.com' && mail.subject === `Docházka za ${zaDen(PONDELI)} je potvrzená`, `${mail.to} ${mail.subject}`);
    check('v e-mailu je datum, místo, čas a hodiny', new RegExp(`Datum: ${czDate(PONDELI).replace(/\./g, '\\.')}`).test(mail.text) && /Zapsáno: Ukázkov, ZŠ Zkušební, 16:00–17:00, 1\u00a0h/.test(mail.text) && /započítá se ti do výplaty/.test(mail.text) && /Otevřít aplikaci/.test(mail.html), mail.text);
    check('žádost má poznačeno, že trenér ví', Boolean(row.notified_at) && row.status === 'recorded' && r.body.notified?.message === true && r.body.notified.email === true, brief(r));
    if (process.env.UKAZKA_DIR) fs.writeFileSync(path.join(process.env.UKAZKA_DIR, 'dochazka-potvrzena.html'), mail.html);
    r = await resolve(row.id, { action: 'record', lessons: ['krouzek-skola'] });
    check('podruhé potvrdit nejde a nic dalšího neodejde', r.status === 409 && mails.length === 1 && db.chat_messages.length === 1, brief(r));

    // ── vlákno trenéra s podporou
    r = await call(TRENER, 'GET', `/api/chat/conversations/${chat.id}`);
    const bubble = (r.body.messages || []).find((item) => item.attendance?.id === row.id);
    const fromClub = (r.body.messages || []).find((item) => item.id === reply.id);
    check('ve vlákně je žádost i odpověď podpory', r.status === 200 && bubble?.attendance.notified === true && bubble.attendance.requestedLessons[0].place === SKOLA && fromClub?.mine === false && fromClub.senderRole === 'admin', brief(r));
    check('odpověď je ve vlákně až za žádostí', r.body.messages.indexOf(fromClub) > r.body.messages.indexOf(bubble));

    // ── co trenér napsal a klub nečetl, zůstane nepřečtené
    Object.assign(chat, { staff_unread: 2, staff_read_at: '2026-12-01T10:00:00.000Z' });
    const second = db.coach_attendance_requests[1];
    pushes = []; mails = [];
    r = await resolve(second.id, { action: 'record', lessons: ['krouzek-hala-2'] });
    check('automatická zpráva nesmaže klubu nepřečtené zprávy trenéra', r.status === 200 && chat.staff_unread === 2 && chat.staff_read_at === '2026-12-01T10:00:00.000Z' && db.chat_messages.length === 2, `${chat.staff_unread} ${chat.staff_read_at}`);
    check('zapsal se jen poslaný trénink, ne oba', db.coach_attendance_records.filter((item) => item.date_text === czDate(STREDA)).length === 1 && /Zapsáno: Druhov, Sokolovna, 1\u00a0h\.$/.test(db.chat_messages[1].body), db.chat_messages[1].body);

    // ── nepotvrzeno
    const third = db.coach_attendance_requests[2];
    pushes = []; mails = [];
    const before = db.coach_attendance_records.length;
    r = await resolve(third.id, { action: 'dismiss' });
    check('nepotvrzená: nic se nezapíše, trenér dostane zprávu i e-mail', r.status === 200 && db.coach_attendance_records.length === before && db.chat_messages[2].body === `Docházku za ${zaDen(last(3, 1))} klub nepotvrdil a nezapsal. Jestli je to omyl, napiš sem.` && mails[0]?.subject === `Docházka za ${zaDen(last(3, 1))} nebyla potvrzena` && pushes.length === 1, `${db.chat_messages[2]?.body} | ${mails[0]?.subject}`);

    // ── trenér se mezitím zapsal sám
    reset();
    await send(PONDELI, ['krouzek-skola']);
    record(TRENER, 'krouzek-skola', PONDELI, SKOLA);
    pushes = []; mails = [];
    r = await resolve(db.coach_attendance_requests[0].id, { action: 'done' });
    check('už zapsaná: zpráva i e-mail řeknou, že zápis má', r.status === 200 && db.chat_messages[0].body === `Za ${zaDen(PONDELI)} už docházku zapsanou máš, nic dalšího není potřeba.` && mails[0]?.subject === `Docházka za ${zaDen(PONDELI)} už je zapsaná` && db.coach_attendance_records.length === 1, `${db.chat_messages[0]?.body} | ${mails[0]?.subject}`);

    // ── trenér bez e-mailu
    reset({ email: null });
    await send(PONDELI, ['krouzek-skola']);
    pushes = []; mails = [];
    r = await resolve(db.coach_attendance_requests[0].id, { action: 'record', lessons: ['krouzek-skola'] });
    check('trenér bez e-mailu dostane aspoň zprávu', r.status === 200 && mails.length === 0 && db.chat_messages.length === 1 && r.body.notified.email === false && r.body.notified.message === true, brief(r));

    // ── starší žádost jen s dnem (poslaná před změnou)
    reset();
    db.coach_attendance_requests.push({ id: crypto.randomUUID(), org_id: VYS, coach_id: TRENER, lesson_date: STREDA, status: 'pending', created_at: new Date().toISOString(), resolved_at: null, resolved_by_name: null, recorded_lessons: [], requested_lessons: [], notified_at: null });
    r = await call(SPRAVCE, 'GET', '/api/staff/forgotten-attendance');
    check('starší žádost bez místa se ukáže jako dřív', r.body.requests?.[0]?.text === `Dobrý den, ve ${zaDen(STREDA)} jsem si zapomněl/a zapsat docházku. Prosím o doplnění.` && r.body.requests[0].lessons.length === 2 && r.body.requests[0].lessons.every((lesson) => !lesson.requested), brief(r));
    r = await resolve(db.coach_attendance_requests[0].id, { action: 'record', lessons: ['krouzek-hala-1', 'krouzek-hala-2'] });
    check('a jde potvrdit oba tréninky naráz', r.status === 200 && db.coach_attendance_records.length === 2 && /Zapsáno: Druhov, Sokolovna, 2\u00a0h\.$/.test(db.chat_messages[0].body), db.chat_messages[0]?.body);

    // ── zástup a odhlášení z tréninku
    reset();
    db.shared_training_overrides.push({ org_id: VYS, product_id: 'krouzek-ctvrtek', occurrence_date: last(4), coach_id: TRENER, action: 'add' });
    db.shared_training_overrides.push({ org_id: VYS, product_id: 'krouzek-skola', occurrence_date: PONDELI, coach_id: TRENER, action: 'remove' });
    r = await call(TRENER, 'GET', '/api/coach/forgotten-attendance');
    const changed = new Map((r.body.days || []).map((item) => [item.day, item.lessons]));
    check('zástup převzatý v aplikaci se počítá jako trénink', changed.get(last(4))?.[0].place === SKOLA && (await send(last(4))).status === 201, JSON.stringify(changed.get(last(4))));
    check('den, ze kterého se odhlásil, poslat nejde', !changed.has(PONDELI) && (await send(PONDELI)).status === 400);

    // ── vzít zpět
    reset();
    r = await send(PONDELI, ['krouzek-skola']);
    r = await call(TRENER, 'DELETE', `/api/coach/forgotten-attendance/${r.body.request.id}`);
    check('čekající zprávu jde vzít zpátky', r.status === 200 && db.coach_attendance_requests.length === 0, brief(r));

    // ── kdo smí
    r = await call(SPRAVCE, 'POST', '/api/coach/forgotten-attendance', { date: PONDELI });
    check('správce za trenéra poslat nemůže', r.status === 403, brief(r));
    r = await call(DRUHY, 'GET', '/api/staff/forgotten-attendance');
    check('trenér žádosti ostatních nevidí', r.status === 403, brief(r));

    const unexpected = problems.filter((line) => !/SMTP|not configured/i.test(line));
    check('server při tom nic nezalogoval jako chybu', unexpected.length === 0, unexpected.slice(0, 3).join(' | '));
  } catch (error) {
    failed += 1;
    console.log('CHYBA zkouška spadla:', error.stack || error);
  }
  console.log(failed === 0 ? '\nvše prošlo' : `\n${failed} chyb`);
  server.close();
  process.exit(failed === 0 ? 0 : 1);
});

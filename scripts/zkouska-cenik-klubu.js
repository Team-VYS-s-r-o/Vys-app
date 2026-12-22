// Ceník klubů (verze zdarma, plná verze podle dětí) na skutečných trasách serveru.
// Stripe i databáze jsou podvržené v paměti, nic se nikam neposílá. Spuštění: node scripts/zkouska-cenik-klubu.js
const path = require('path');
const SERVER = process.env.SERVER_JS || path.join(__dirname, '..', 'server', 'server.js');
const dir = path.dirname(SERVER);
Object.assign(process.env, { STRIPE_SECRET_KEY: 'sk_test_dummy', STRIPE_PUBLISHABLE_KEY: 'pk_test_dummy', STRIPE_WEBHOOK_SECRET: 'whsec_x', SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'dummy', CRON_SECRET: 'tajne' });

const ORG = '11111111-1111-4111-8111-111111111111';
const VYS = '00000000-0000-4000-8000-000000000001';
const db = {};
let active = 0; // kolik aktivních dětí vrátí databáze
let activeIds = [];
let role = 'admin';
let sessions = {}; let subs = {}; let stripeCalls = [];
function reset(org = {}) {
  db.app_profiles = [{ id: 'u1', role, email: 'a@b.cz', org_id: ORG, super_admin: true }];
  db.organizations = [{ id: ORG, name: 'BMX Ukázka', contact_email: 'klub@example.com', org_type: 'external', subscription_status: 'active', plan: 'free', plan_interval: null, plan_child_limit: null, feature_flags: { org_type: 'external', plan_full: false, module_chat: false }, stripe_customer_id: null, stripe_subscription_id: null, trial_ends_at: null, subscription_ends_at: null, plan_cancel_at: null, plan_payment_failed_at: null, plan_limit_notified_at: null, ...org }];
  db.org_invites = []; db.legal_consents = []; db.admin_account_invites = []; db.organization_members = [];
  db.products = [{ id: 'p1', org_id: ORG, title: 'Kroužek', type: 'Krouzek', price: 800, capacity_total: 50, capacity_current: 0, place: 'Hala' }];
  active = 0; activeIds = []; sessions = {}; subs = {}; stripeCalls = [];
}
const now = () => Math.floor(Date.now() / 1000);
class FakeStripe {
  constructor() {
    this.webhooks = { constructEvent: (body) => JSON.parse(body.toString()) };
    this.checkout = { sessions: {
      create: async (params) => {
        stripeCalls.push(['checkout', params]);
        const id = `cs_test_${Object.keys(sessions).length + 1}abc`;
        sessions[id] = { id, url: `https://checkout.stripe.com/${id}`, mode: params.mode, status: 'open', metadata: params.metadata, params };
        return sessions[id];
      },
      retrieve: async (id) => { if (!sessions[id]) throw Object.assign(new Error('No such session'), { type: 'StripeInvalidRequestError' }); return sessions[id]; },
    } };
    this.subscriptions = {
      retrieve: async (id) => { if (!subs[id]) throw Object.assign(new Error('No such subscription'), { type: 'StripeInvalidRequestError' }); return subs[id]; },
      update: async (id, params) => {
        stripeCalls.push(['sub.update', id, params]);
        const s = subs[id];
        if (params.metadata) s.metadata = params.metadata;
        if (typeof params.cancel_at_period_end === 'boolean') s.cancel_at_period_end = params.cancel_at_period_end;
        if (params.default_payment_method) s.default_payment_method = params.default_payment_method;
        if (params.items) s.items.data[0].price = { product: params.items[0].price_data.product, unit_amount: params.items[0].price_data.unit_amount };
        return s;
      },
      cancel: async (id) => { stripeCalls.push(['sub.cancel', id]); subs[id].status = 'canceled'; return subs[id]; },
      list: async () => ({ data: [] }),
    };
    this.accounts = { retrieve: async () => ({}) };
    this.setupIntents = { retrieve: async () => ({ id: 'seti_1', payment_method: 'pm_nova' }) };
    this.customers = { update: async (id, params) => { stripeCalls.push(['customer.update', id, params]); return { id }; } };
    this.invoices = {
      pay: async (id, params) => { stripeCalls.push(['invoice.pay', id, params]); Object.values(subs).forEach((x) => { if (x.latest_invoice === id) x.status = 'active'; }); return { id }; },
      list: async () => ({ data: [
        { id: 'in_1', number: 'VYS-0001', created: now(), total: 249000, status: 'paid', hosted_invoice_url: 'https://invoice.stripe.com/i/1' },
        { id: 'in_0', number: null, created: now(), total: 0, status: 'paid', hosted_invoice_url: 'https://invoice.stripe.com/i/0' },
      ] }),
    };
    this.products = this.prices = this.paymentIntents = {};
  }
}
// Dokončení platby u Stripu: vznikne zaplacené předplatné.
function pay(sessionId, status = 'active') {
  const s = sessions[sessionId];
  const id = `sub_${Object.keys(subs).length + 1}`;
  subs[id] = { id, customer: 'cus_1', status, metadata: s.params.subscription_data.metadata, cancel_at_period_end: false, cancel_at: null, trial_end: s.params.subscription_data.trial_period_days ? now() + 30 * 86400 : null, items: { data: [{ id: 'si_1', current_period_end: now() + 30 * 86400, price: { product: 'prod_1', unit_amount: s.params.line_items[0].price_data.unit_amount } }] } };
  s.status = 'complete'; s.subscription = id;
  return id;
}
class Query {
  constructor(table) { this.rows = db[table] || (db[table] = []); this.filters = []; this.op = 'select'; }
  select() { return this; }
  eq(k, v) { this.filters.push((r) => r[k] === v); return this; }
  is(k, v) { this.filters.push((r) => (r[k] ?? null) === v); return this; }
  neq(k, v) { this.filters.push((r) => r[k] !== v); return this; }
  lt(k, v) { this.filters.push((r) => r[k] != null && r[k] < v); return this; }
  in(k, v) { this.filters.push((r) => v.includes(r[k])); return this; }
  order() { return this; } limit() { return this; } not() { return this; } gte() { return this; } lte() { return this; } ilike() { return this; } or() { return this; }
  update(v) { this.op = 'update'; this.value = v; return this; }
  upsert(v) { this.op = 'upsert'; this.value = v; return this; }
  insert(v) { this.op = 'insert'; this.value = v; return this; }
  delete() { this.op = 'delete'; return this; }
  hit() { return this.rows.filter((r) => this.filters.every((f) => f(r))); }
  run() {
    if (this.op === 'update') { const h = this.hit(); h.forEach((r) => Object.assign(r, this.value)); return { data: h, error: null }; }
    if (this.op === 'upsert' || this.op === 'insert') {
      const list = Array.isArray(this.value) ? this.value : [this.value];
      const made = list.map((v) => ({ id: v.id || `22222222-2222-4222-8222-${String(this.rows.length + 1).padStart(12, '0')}`, ...v }));
      this.rows.push(...made); return { data: made, error: null };
    }
    if (this.op === 'delete') { this.hit().forEach((r) => this.rows.splice(this.rows.indexOf(r), 1)); return { data: [], error: null }; }
    return { data: this.hit(), error: null };
  }
  async maybeSingle() { const r = this.run(); return { data: r.data[0] || null, error: null }; }
  async single() { return this.maybeSingle(); }
  then(a, b) { return Promise.resolve(this.run()).then(a, b); }
}
const fakeSupabase = { createClient: () => ({
  from: (t) => new Query(t),
  rpc: async (name, args) => (name === 'teamvys_org_child_usage' ? { data: [{ active_children: active, participant_active: activeIds.includes(args.p_participant) }], error: null } : { data: null, error: null }),
  auth: { getUser: async () => ({ data: { user: { id: 'u1' } }, error: null }), admin: { createUser: async (p) => ({ data: { user: { id: `new-${p.email}` } }, error: null }), updateUserById: async () => ({ data: {}, error: null }), listUsers: async () => ({ data: { users: [] }, error: null }) } },
  storage: { from: () => ({}) },
}) };
function stub(name, value) {
  const file = require.resolve(name, { paths: [dir] });
  require.cache[file] = { id: file, filename: file, loaded: true, exports: value, children: [], paths: [] };
}
stub('stripe', Object.assign(FakeStripe, { default: FakeStripe, Stripe: FakeStripe }));
stub('@supabase/supabase-js', fakeSupabase);
// ARES: IČO 12345678 existuje.
const realFetch = global.fetch;
global.fetch = async (url, init) => (String(url).includes('ares.gov.cz') ? { status: 200, ok: true, json: async () => ({ obchodniJmeno: 'Gymnastika Test z.s.' }) } : realFetch(url, init));
console.warn = () => {}; console.info = () => {}; const realError = console.error; console.error = () => {};

const app = require(SERVER);
let failed = 0;
const check = (label, ok, extra = '') => { if (!ok) failed += 1; console.log(`${ok ? 'OK   ' : 'CHYBA'} ${label}${extra ? `  ${extra}` : ''}`); };
const server = app.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, headers = {}) => {
    const r = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer x', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const hook = (type, object) => call('POST', '/api/stripe/webhook', { type, data: { object } }, { 'stripe-signature': 'x' });
  const org = () => db.organizations.find((o) => o.id === ORG);
  const msg = (r) => `${r.status} ${r.body.error || r.body.message || ''}`;
  try {
    // ── registrace zdarma
    reset(); db.organizations = [];
    let r = await call('POST', '/api/orgs/register', { orgName: 'Gymnastika Test', contactEmail: 'novy@klub.cz', adminFirstName: 'Jana', adminLastName: 'Nová', password: 'heslo12345', ico: '12345678', legalVersion: 'v1', acceptedTerms: true, acceptedDpa: true });
    const fresh = db.organizations[0];
    check('registrace nechce kartu a klub čeká na schválení', r.status === 200 && r.body.pending === true && fresh?.subscription_status === 'pending_approval' && fresh?.plan === 'free' && stripeCalls.length === 0, msg(r));
    check('nový klub má vypnuté moduly plné verze', fresh?.feature_flags.plan_full === false && fresh.feature_flags.module_chat === false && fresh.feature_flags.trainer_camps === false && fresh.feature_flags.module_free_lesson === false);
    r = await call('POST', `/api/orgs/${fresh.id}/approve`);
    check('schválení: klub je aktivní ve verzi zdarma, bez zkušební doby', r.status === 200 && fresh.subscription_status === 'active' && fresh.plan === 'free' && fresh.trial_ends_at === null, msg(r));

    // ── pozvánka = plná verze po dohodě
    reset(); db.organizations = []; db.org_invites = [{ code: 'BMXKLUB1', used_at: null, expires_at: null }];
    r = await call('POST', '/api/orgs/register', { inviteCode: 'BMXKLUB1', orgName: 'BMX Novák', contactEmail: 'bmx@klub.cz', adminFirstName: 'Petr', adminLastName: 'Novák', password: 'heslo12345', legalVersion: 'v1', acceptedTerms: true, acceptedDpa: true, modules: { nfc: true } });
    const invited = db.organizations[0];
    check('pozvaný klub má plnou verzi bez placení a hned běží', r.status === 200 && r.body.free === true && invited?.plan === 'full_custom' && invited.subscription_status === 'active' && invited.feature_flags.plan_full === true && invited.feature_flags.module_nfc === true && invited.feature_flags.module_chat === true, msg(r));

    // ── stav verze zdarma
    reset(); active = 12;
    r = await call('GET', '/api/orgs/plan');
    check('stav: zdarma, 12 z 20 dětí, tři balíčky, bez zkušební doby', r.status === 200 && r.body.plan === 'free' && r.body.full === false && r.body.childLimit === 20 && r.body.activeChildren === 12 && r.body.tiers.length === 3 && r.body.tiers[0].monthlyCzk === 990 && r.body.tiers[1].yearlyCzk === 24900 && r.body.trialAvailable === false && r.body.trialDays === 0, JSON.stringify(r.body).slice(0, 160));

    // ── zámky verze zdarma
    r = await call('PATCH', '/api/admin/modules', { modules: { nfc: true } });
    check('zdarma: modul nejde zapnout', r.status === 403 && /plné verzi/.test(r.body.error) && org().feature_flags.module_nfc !== true, msg(r));
    r = await call('POST', '/api/admin/broadcasts', { title: 'a', body: 'b' });
    check('zdarma: hromadná zpráva nejde poslat', r.status === 403 && /plné verzi/.test(r.body.error), msg(r));
    r = await call('PUT', '/api/orgs/payout-stripe', { secretKey: `sk_test_${'A'.repeat(24)}` });
    check('zdarma: výplaty trenérům nejdou nastavit', r.status === 403 && /plné verzi/.test(r.body.error), msg(r));

    // ── limit dětí u platby
    role = 'parent'; reset(); db.participants = [{ id: 'kid1', parent_profile_id: 'u1', org_id: ORG, first_name: 'A', last_name: 'B' }, { id: 'kid2', parent_profile_id: 'u1', org_id: ORG, first_name: 'C', last_name: 'D' }];
    active = 20; activeIds = ['kid1'];
    r = await call('POST', '/api/payments/payment-intent', { productId: 'p1', participantId: 'kid2', participantName: 'C D', connect: true });
    check('plný klub: platba za 21. dítě neprojde a rodič ví proč', r.status === 409 && /má teď plno/.test(r.body.error) && org().plan_limit_notified_at !== null, msg(r));
    r = await call('POST', '/api/payments/payment-intent', { productId: 'p1', participantId: 'kid1', participantName: 'A B', connect: true });
    check('plný klub: dítě, které už aktivní je, limit nezastaví', !/má teď plno/.test(r.body.error || ''), msg(r));
    active = 19; activeIds = [];
    r = await call('POST', '/api/payments/payment-intent', { productId: 'p1', participantId: 'kid2', participantName: 'C D', connect: true });
    check('19 dětí: limit platbu nezastaví', !/má teď plno/.test(r.body.error || ''), msg(r));
    role = 'admin';

    // ── přechod na plnou verzi
    reset(); active = 130;
    r = await call('POST', '/api/orgs/plan/checkout', { plan: 'full_100', interval: 'month' });
    check('130 dětí se do balíčku do 100 nevejde', r.status === 409 && /Vyberte prosím větší/.test(r.body.error), msg(r));
    r = await call('POST', '/api/orgs/plan/checkout', { plan: 'neco' });
    check('neznámý balíček server odmítne', r.status === 400, msg(r));
    r = await call('POST', '/api/orgs/plan/checkout', { plan: 'full_300', interval: 'year', origin: 'https://zly.example' });
    const co = stripeCalls[0]?.[1];
    check('pokladna: 24 900 Kč ročně, platí se hned, návrat jen na náš web', r.status === 200 && co.line_items[0].price_data.unit_amount === 2490000 && co.line_items[0].price_data.recurring.interval === 'year' && !co.subscription_data.trial_period_days && !/zdarma/.test(co.line_items[0].price_data.product_data.description) && co.success_url.startsWith('https://www.aplikacevys.cz/admin?predplatne=') && co.customer_email === 'klub@example.com' && co.metadata.org_id === ORG, msg(r));
    const sid = r.body.id;
    r = await call('POST', '/api/orgs/plan/confirm', { sessionId: sid });
    check('nedokončená platba plnou verzi nezapne', r.status === 409 && org().plan === 'free', msg(r));
    const subId = pay(sid);
    r = await call('POST', '/api/orgs/plan/confirm', { sessionId: sid });
    check('po zaplacení: plná verze do 300 dětí, bez zkušební doby', r.status === 200 && r.body.plan === 'full_300' && r.body.full === true && r.body.interval === 'year' && r.body.priceCzk === 24900 && r.body.childLimit === 300 && r.body.trialEndsAt === null && r.body.trialAvailable === false && org().subscription_status === 'active' && org().trial_ends_at === null && org().stripe_subscription_id === subId && org().stripe_customer_id === 'cus_1', msg(r));
    check('po zaplacení: zapnou se výchozí moduly', org().feature_flags.plan_full === true && org().feature_flags.module_chat === true && org().feature_flags.trainer_camps === true && org().feature_flags.module_nfc === false);
    r = await call('POST', '/api/orgs/plan/confirm', { sessionId: sid });
    check('druhé potvrzení nic nerozbije', r.status === 200 && r.body.plan === 'full_300');
    r = await call('PATCH', '/api/admin/modules', { modules: { nfc: true, coordinators: true } });
    check('plná verze: moduly jdou zapnout', r.status === 200 && org().feature_flags.module_nfc === true, msg(r));
    r = await call('POST', '/api/orgs/plan/checkout', { plan: 'full_600' });
    check('druhé předplatné vedle prvního nevznikne', r.status === 409, msg(r));

    // ── změna balíčku
    r = await call('POST', '/api/orgs/plan/change', { plan: 'full_100', interval: 'month' });
    check('menší balíček, než je dětí, nejde', r.status === 409 && org().plan === 'full_300', msg(r));
    r = await call('POST', '/api/orgs/plan/change', { plan: 'full_300', interval: 'year' });
    check('stejný balíček znovu nejde', r.status === 409, msg(r));
    r = await call('POST', '/api/orgs/plan/change', { plan: 'full_600', interval: 'month' });
    const up = stripeCalls.find((c) => c[0] === 'sub.update')?.[2];
    check('větší balíček: Stripe dostane novou cenu na stejný produkt', r.status === 200 && r.body.plan === 'full_600' && r.body.priceCzk === 3490 && up.items[0].id === 'si_1' && up.items[0].price_data.product === 'prod_1' && up.items[0].price_data.unit_amount === 349000 && up.proration_behavior === 'create_prorations' && org().feature_flags.module_nfc === true, msg(r));

    // ── zrušení a obnovení
    r = await call('POST', '/api/orgs/plan/cancel');
    check('zrušení: plná verze doběhne do konce období', r.status === 200 && r.body.full === true && r.body.cancelAt && org().plan === 'full_600', msg(r));
    r = await call('POST', '/api/orgs/plan/resume');
    check('obnovení: zrušení je pryč', r.status === 200 && r.body.cancelAt === null, msg(r));

    // ── nulová faktura a doklady
    r = await hook('invoice.paid', { id: 'in_0', customer: 'cus_1', amount_paid: 0, lines: { data: [{ period: { end: now() + 86400 } }] } });
    check('nulová faktura stav nemění', r.status === 200 && org().subscription_status === 'active', msg(r));
    r = await call('GET', '/api/orgs/plan/invoices');
    check('doklady: jen skutečné platby', r.status === 200 && r.body.invoices.length === 1 && r.body.invoices[0].amountCzk === 2490 && r.body.invoices[0].url.startsWith('https://invoice.stripe.com/'), msg(r));

    // ── neúspěšná platba
    subs[subId].status = 'past_due'; subs[subId].latest_invoice = 'in_dluh';
    r = await hook('customer.subscription.updated', subs[subId]);
    check('neprošlá platba klub nezamkne', r.status === 200 && org().subscription_status === 'active' && org().plan === 'full_600' && org().plan_payment_failed_at !== null, msg(r));
    r = await call('GET', '/api/orgs/plan');
    check('stav ukáže, do kdy je potřeba zaplatit', r.body.paymentFailedAt && r.body.paymentDeadline);
    r = await call('GET', '/api/cron/pass-reminders', null, { Authorization: 'Bearer tajne' });
    check('do 14 dnů klub o plnou verzi nepřijde', org().plan === 'full_600');
    // ── jiná karta doplatí dluh
    r = await call('POST', '/api/orgs/plan/card', {});
    const cardCall = stripeCalls.filter((c) => c[0] === 'checkout').pop()?.[1];
    check('jiná karta: Stripe ji jen uloží, nic nestrhne', r.status === 200 && cardCall.mode === 'setup' && cardCall.customer === 'cus_1' && cardCall.metadata.org_plan_card === 'true', msg(r));
    sessions[r.body.id].status = 'complete'; sessions[r.body.id].setup_intent = 'seti_1';
    r = await call('POST', '/api/orgs/plan/confirm', { sessionId: r.body.id });
    check('nová karta je výchozí a dluh se hned doplatil', r.status === 200 && r.body.paymentFailedAt === null && subs[subId].default_payment_method === 'pm_nova' && stripeCalls.some((c) => c[0] === 'invoice.pay' && c[1] === 'in_dluh') && stripeCalls.some((c) => c[0] === 'customer.update'), msg(r));
    r = await hook('invoice.paid', { id: 'in_dluh', customer: 'cus_1', amount_paid: 349000, lines: { data: [{ period: { end: now() + 30 * 86400 } }] } });
    check('zaplacená faktura: klub je v pořádku', org().subscription_status === 'active' && org().plan === 'full_600' && org().plan_payment_failed_at === null);
    subs[subId].status = 'past_due';
    await hook('customer.subscription.updated', subs[subId]);
    org().plan_payment_failed_at = new Date(Date.now() - 15 * 86400000).toISOString();
    r = await call('GET', '/api/cron/pass-reminders', null, { Authorization: 'Bearer tajne' });
    check('po 14 dnech bez platby: verze zdarma, předplatné zrušené, klub běží', org().plan === 'free' && org().subscription_status === 'active' && org().stripe_subscription_id === null && stripeCalls.some((c) => c[0] === 'sub.cancel') && org().feature_flags.plan_full === false && org().feature_flags.module_nfc === false, `${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
    check('volby modulů si klub pamatuje', org().feature_flags.plan_saved_modules?.nfc === true && org().feature_flags.plan_saved_modules?.coordinators === true);

    // ── návrat na plnou verzi: zákazník u Stripu zůstává, moduly zpátky
    stripeCalls = [];
    r = await call('POST', '/api/orgs/plan/checkout', { plan: 'full_300', interval: 'month' });
    const co2 = stripeCalls[0]?.[1];
    check('druhý přechod: platí se hned a zákazník u Stripu zůstává', r.status === 200 && !co2.subscription_data.trial_period_days && co2.customer === 'cus_1' && !co2.customer_email, msg(r));
    const sub2 = pay(r.body.id, 'active');
    r = await hook('checkout.session.completed', sessions[r.body.id]);
    check('webhook sám zapne plnou verzi a vrátí moduly', r.status === 200 && org().plan === 'full_300' && org().subscription_status === 'active' && org().feature_flags.module_nfc === true && org().feature_flags.module_coordinators === true && !org().feature_flags.plan_saved_modules, msg(r));

    // ── konec předplatného
    r = await hook('customer.subscription.deleted', subs[subId]);
    check('konec starého předplatného nové neshodí', org().plan === 'full_300' && org().stripe_subscription_id === sub2);
    r = await hook('customer.subscription.deleted', subs[sub2]);
    check('konec předplatného: klub běží dál zdarma', org().plan === 'free' && org().subscription_status === 'active' && org().feature_flags.plan_full === false);
    r = await hook('customer.subscription.updated', { id: 'sub_x', customer: 'cus_9', status: 'active', metadata: { membership_subscription: '1' }, items: { data: [] } });
    check('cizí předplatné (členství rodiče) se klubu netýká', r.status === 200 && org().plan === 'free');

    // ── dohoda a Team VYS
    reset({ plan: 'full_custom', feature_flags: { plan_full: true } }); active = 900;
    r = await call('GET', '/api/orgs/plan');
    check('plná verze po dohodě: bez limitu a bez placení', r.body.full === true && r.body.agreed === true && r.body.childLimit === null && r.body.priceCzk === 0);
    r = await call('POST', '/api/orgs/plan/checkout', { plan: 'full_100' });
    check('klub s dohodou nic platit nemusí', r.status === 409, msg(r));
    reset(); db.app_profiles[0].org_id = VYS;
    r = await call('GET', '/api/orgs/plan');
    check('Team VYS předplatné nemá', r.status === 400, msg(r));
  } catch (error) { failed += 1; realError(error); }
  console.log(failed ? `\n${failed} chyb` : '\nvše prošlo');
  process.exit(failed ? 1 : 0);
});

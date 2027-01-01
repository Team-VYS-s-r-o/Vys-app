const crypto = require('crypto');
const cors = require('cors');
const dotenv = require('dotenv');
const express = require('express');
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');
const { registerAdminAssistant } = require('./admin-assistant');

dotenv.config();

const app = express();

function envValue(name) {
  return (process.env[name] || '').replace(/\\n/g, '\n').trim();
}

const port = Number(process.env.SERVER_PORT || 3001);
const defaultCorsOrigins = [
  'https://teamvys.cz',
  'https://www.teamvys.cz',
  'https://vys-web.vercel.app',
  'https://vys-app.vercel.app',
  'https://aplikacevys-web.vercel.app',
  'https://aplikacevys.cz',
  'https://www.aplikacevys.cz',
  // Web export aplikace (vys-aplikace) — veřejná doména i záložní vercel.app URL.
  'https://app.aplikacevys.cz',
  'https://vys-expo-web-export.vercel.app',
  'http://localhost:3000',
  'http://localhost:3002',
  'http://localhost:8081',
  'http://localhost:8088',
];
const configuredCorsOrigins = envValue('CORS_ORIGIN')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const allowedOrigins = Array.from(new Set([...defaultCorsOrigins, ...configuredCorsOrigins]));

const supabaseUrl = envValue('SUPABASE_URL') || envValue('EXPO_PUBLIC_SUPABASE_URL');
const supabaseServiceKey = envValue('SUPABASE_SERVICE_ROLE_KEY');
const stripeSecretKey = envValue('STRIPE_SECRET_KEY');
const stripeWebhookSecret = envValue('STRIPE_WEBHOOK_SECRET');
const stripePublishableKey = envValue('STRIPE_PUBLISHABLE_KEY');
const smtpHost = envValue('SMTP_HOST');
const smtpPort = Number(envValue('SMTP_PORT') || 587);
const smtpUser = envValue('SMTP_USER');
const smtpPass = envValue('SMTP_PASS');
const smtpFrom = envValue('SMTP_FROM') || envValue('PAYMENT_CONFIRMATION_FROM') || smtpUser;
const anthropicApiKey = envValue('ANTHROPIC_API_KEY');
const ticketLinkSecret = envValue('TICKET_LINK_SECRET') || stripeWebhookSecret || supabaseServiceKey || 'vys-ticket-secret';
const serverPublicUrl = (envValue('SERVER_PUBLIC_URL') || 'https://server-psi-ochre-40.vercel.app').replace(/\/+$/, '');
const isProduction = envValue('NODE_ENV') === 'production';

const supabase = supabaseUrl && supabaseServiceKey
  ? createClient(supabaseUrl, supabaseServiceKey, { auth: { persistSession: false } })
  : null;
const stripe = stripeSecretKey ? new Stripe(stripeSecretKey) : null;
let paymentEmailTransporter = null;

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin) || /^http:\/\/localhost:\d+$/.test(origin) || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
      callback(null, true);
      return;
    }

    callback(new Error(`Origin ${origin} is not allowed by CORS.`));
  },
  credentials: true,
}));

app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), asyncRoute(async (request, response) => {
  requireServices();

  // ?connect=1 = události z připojených Stripe účtů klubů (Connect, přímé platby).
  const isConnectWebhook = optionalString(request.query.connect) === '1';
  const signature = request.headers['stripe-signature'];
  let event;
  let webhookClient = stripe;
  let connectOrgId = null;

  if (isConnectWebhook) {
    requireStripe();
    const connectSecret = await connectWebhookSecret();
    if (!connectSecret) throw new Error('Missing Stripe Connect webhook secret. Refusing unsigned webhook.');
    if (!signature) throw new Error('Missing Stripe webhook signature.');
    event = stripe.webhooks.constructEvent(request.body, signature, connectSecret);
    // Produkční adresa dostává i testovací události připojených účtů — s ostrým klíčem je přeskočíme.
    if (!event.account || (stripeLiveMode && event.livemode === false)) {
      response.json({ received: true, ignored: true });
      return;
    }
    if (event.type === 'account.updated') {
      await syncOrgConnectAccount(event.data.object);
      response.json({ received: true });
      return;
    }
    const connectOrg = await orgByConnectAccountId(event.account);
    if (!connectOrg) {
      response.json({ received: true, ignored: true });
      return;
    }
    connectOrgId = connectOrg.id;
    webhookClient = stripeForAccount(event.account);
    // Klub má plný Stripe a může přes něj prodávat i jinde — bereme jen platby, které založil náš server.
    const eventMetadata = event.data.object?.metadata || {};
    if (event.type.startsWith('payment_intent.') && !eventMetadata.product_id && eventMetadata.nfc_fee !== '1') {
      response.json({ received: true, ignored: true });
      return;
    }
  } else {
    // VYS platform webhook.
    requireStripe();
    if (!stripeWebhookSecret) {
      if (isProduction) throw new Error('Missing STRIPE_WEBHOOK_SECRET on the backend. Refusing unsigned Stripe webhook.');
      event = JSON.parse(request.body.toString('utf8'));
    } else {
      if (!signature) throw new Error('Missing Stripe webhook signature.');
      event = stripe.webhooks.constructEvent(request.body, signature, stripeWebhookSecret);
    }
  }

  if (event.type === 'payment_intent.succeeded') {
    await finalizePaymentIntent(event.data.object, { sourceOrgId: connectOrgId });
  }

  if (event.type === 'payment_intent.payment_failed' || event.type === 'payment_intent.canceled') {
    await markPaymentIntentFailed(event.data.object);
  }

  if (event.type === 'charge.refunded') {
    await handleChargeRefunded(event.data.object);
  }

  // Členství s automatickou obnovou — platí pro VYS i cizí organizace.
  let membershipHandled = false;
  if (event.type === 'checkout.session.completed' && event.data.object.mode === 'subscription' && event.data.object.metadata?.membership_subscription === '1') {
    await handleMembershipCheckoutCompleted(event.data.object, webhookClient, connectOrgId);
    membershipHandled = true;
  }
  if (event.type === 'invoice.paid' && webhookClient) {
    membershipHandled = await handleMembershipInvoicePaid(event.data.object, webhookClient, connectOrgId);
  }
  if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
    membershipHandled = await handleMembershipSubscriptionUpdated(event.data.object, event.type === 'customer.subscription.deleted');
  }

  // Org subscription lifecycle — only relevant for VYS platform webhook.
  if (!isConnectWebhook && !membershipHandled) {
    if (event.type === 'checkout.session.completed' && event.data.object.mode === 'subscription'
      && event.data.object.metadata?.org_plan_checkout === 'true') {
      await applyOrgPlanCheckoutSession(event.data.object);
    }

    if (event.type === 'invoice.paid') {
      await handleOrgInvoicePaid(event.data.object);
    }

    if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      await syncOrgSubscriptionStatus(event.data.object, event.type === 'customer.subscription.deleted');
    }

    if (event.type === 'customer.subscription.trial_will_end') {
      await sendOrgTrialEndingEmail(event.data.object);
    }
  }

  response.json({ received: true });
}));

app.use(express.json({ limit: '15mb' }));

// --- Multi-tenant read-only mode --------------------------------------------
// Organizations with a lapsed subscription (past_due / canceled) are blocked
// on every write endpoint except billing-related ones, so they can still
// renew. The VYS org is 'exempt' and never locked. Anonymous requests pass
// through — anon flows default to the exempt VYS org and each route still
// enforces its own auth.
const ORG_LOCKED_STATUSES = new Set(['pending_approval', 'past_due', 'canceled']);
const ORG_WRITE_EXEMPT_PATHS = new Set(['/api/orgs/register', '/api/orgs/connect/onboarding', '/api/stripe/webhook']);
const ORG_STATUS_CACHE_TTL_MS = 60 * 1000;
const orgStatusCache = new Map(); // orgId -> { status, expiresAt }

async function organizationSubscriptionStatus(orgId) {
  const cachedStatus = orgStatusCache.get(orgId);
  if (cachedStatus && cachedStatus.expiresAt > Date.now()) return cachedStatus.status;

  const { data, error } = await supabase
    .from('organizations')
    .select('subscription_status')
    .eq('id', orgId)
    .maybeSingle();
  if (error) throw error;

  const subscriptionStatus = data?.subscription_status ?? null;
  orgStatusCache.set(orgId, { status: subscriptionStatus, expiresAt: Date.now() + ORG_STATUS_CACHE_TTL_MS });
  return subscriptionStatus;
}

app.use(asyncRoute(async (request, _response, next) => {
  const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase());
  if (!isWrite || ORG_WRITE_EXEMPT_PATHS.has(request.path) || !supabase) {
    next();
    return;
  }

  const token = bearerTokenFromRequest(request);
  if (!token) {
    next();
    return;
  }

  const { data: userResult } = await supabase.auth.getUser(token);
  const userId = userResult?.user?.id;
  if (!userId) {
    next();
    return;
  }

  const { data: profile } = await supabase
    .from('app_profiles')
    .select('org_id')
    .eq('id', userId)
    .maybeSingle();
  const orgId = profile?.org_id;
  if (!orgId) {
    next();
    return;
  }

  const subscriptionStatus = await organizationSubscriptionStatus(orgId);
  if (ORG_LOCKED_STATUSES.has(subscriptionStatus)) {
    throw httpError(
      subscriptionStatus === 'pending_approval'
        ? 'Organizace čeká na schválení správcem platformy.'
        : 'Předplatné vypršelo — obnovte platbu pro plný přístup.',
      402,
    );
  }

  next();
}));

function requireServices() {
  if (!supabase) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY on the backend.');
}

function requireStripe() {
  if (!stripe) throw new Error('Missing STRIPE_SECRET_KEY on the backend.');
}

// Stripe klient pro organizaci.
// Team VYS → platformní Stripe (klíč z prostředí).
// Cizí klub → jeho připojený Stripe účet (Connect, plný Stripe dashboard). Voláme
// ho platformním klíčem s hlavičkou Stripe-Account, takže jde o přímou platbu:
// obchodníkem je klub, peníze i poplatky Stripu jdou jemu a u nás neleží žádný jeho klíč.
const stripeLiveMode = Boolean(stripeSecretKey) && !/^(sk|rk)_test_/.test(stripeSecretKey);
const connectClients = new Map(); // acct_… → Stripe klient
function stripeForAccount(accountId) {
  if (!stripeSecretKey || !accountId) return null;
  let client = connectClients.get(accountId);
  if (!client) {
    client = new Stripe(stripeSecretKey, { stripeAccount: accountId });
    connectClients.set(accountId, client);
  }
  return client;
}

const orgConnectCache = new Map(); // orgId → { row, expiresAt }
const ORG_CONNECT_CACHE_TTL_MS = 60 * 1000;
const ORG_CONNECT_COLUMNS = 'id,name,contact_email,stripe_connect_account_id,stripe_connect_charges_enabled';

async function orgConnectRow(orgId, { fresh = false } = {}) {
  const cached = orgConnectCache.get(orgId);
  if (!fresh && cached && cached.expiresAt > Date.now()) return cached.row;
  const { data, error } = await supabase.from('organizations').select(ORG_CONNECT_COLUMNS).eq('id', orgId).maybeSingle();
  if (error) throw error;
  orgConnectCache.set(orgId, { row: data || null, expiresAt: Date.now() + ORG_CONNECT_CACHE_TTL_MS });
  return data || null;
}

async function orgByConnectAccountId(accountId) {
  if (!accountId) return null;
  const { data, error } = await supabase.from('organizations').select(ORG_CONNECT_COLUMNS).eq('stripe_connect_account_id', accountId).maybeSingle();
  if (error) throw error;
  return data || null;
}

// Stripe hlásí změnu připojeného účtu (dokončený onboarding, ověření, omezení).
async function syncOrgConnectAccount(account) {
  const org = await orgByConnectAccountId(account?.id);
  if (!org) return null;
  const chargesEnabled = account.charges_enabled === true;
  if (chargesEnabled !== org.stripe_connect_charges_enabled) {
    const { error } = await supabase.from('organizations').update({ stripe_connect_charges_enabled: chargesEnabled }).eq('id', org.id);
    if (error) throw error;
  }
  orgConnectCache.delete(org.id);
  return { ...org, stripe_connect_charges_enabled: chargesEnabled };
}

async function getOrgStripe(orgId) {
  if (!orgId || orgId === VYS_ORG_ID) return stripe;
  const org = await orgConnectRow(orgId);
  return stripeForAccount(org?.stripe_connect_account_id);
}

// Like getOrgStripe but throws a user-facing 409 when not configured.
async function requireOrgStripe(orgId, orgName) {
  const client = await getOrgStripe(orgId);
  if (!client) {
    const label = orgName ? `Klub ${orgName}` : 'Klub';
    throw httpError(`${label} zatím nemá zapnuté platby kartou. Správce klubu je zapne v administraci: Nastavení, část Platby od rodičů.`, 409);
  }
  return client;
}

// Výplaty trenérům jdou vždy ze Stripu toho, kdo trenéry platí — nikdy přes Team VYS.
// Team VYS → platformní Stripe (jeho účet je platforma, trenéři jsou jeho podúčty).
// Klub → jeho vlastní Stripe účet se zapnutým Connectem. Stripe nedovolí platformě
// sáhnout na zůstatek připojeného účtu klubu, proto tu server vystupuje přímo jako klub:
// jeho klíčem z tabulky org_payout_stripe_keys, kam klient nevidí.
const orgPayoutClients = new Map(); // orgId → { client, expiresAt }
const ORG_PAYOUT_CACHE_TTL_MS = 60 * 1000;

// Chyby ze Stripu klubu označíme, aby je obsluha chyb nepletla s potíží na naší straně.
function tagClubStripeErrors(target) {
  return new Proxy(target, {
    get(obj, prop) {
      const value = obj[prop];
      if (typeof value === 'function') {
        return (...args) => {
          const result = value.apply(obj, args);
          if (result && typeof result.catch === 'function') {
            return result.catch((error) => {
              if (error && typeof error === 'object') error.clubPayoutStripe = true;
              throw error;
            });
          }
          return result;
        };
      }
      if (value && typeof value === 'object') return tagClubStripeErrors(value);
      return value;
    },
  });
}

async function orgPayoutKeyRow(orgId) {
  const { data, error } = await supabase
    .from('org_payout_stripe_keys')
    .select('org_id,secret_key,key_hint,stripe_account_id,updated_at')
    .eq('org_id', orgId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function getPayoutStripe(orgId) {
  if (!orgId || orgId === VYS_ORG_ID) return stripe;
  const cached = orgPayoutClients.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.client;
  const row = await orgPayoutKeyRow(orgId);
  const client = row?.secret_key ? tagClubStripeErrors(new Stripe(row.secret_key)) : null;
  orgPayoutClients.set(orgId, { client, expiresAt: Date.now() + ORG_PAYOUT_CACHE_TTL_MS });
  return client;
}

async function requirePayoutStripe(orgId) {
  if (!orgId || orgId === VYS_ORG_ID) {
    requireStripe();
    return stripe;
  }
  const client = await getPayoutStripe(orgId);
  if (!client) {
    throw httpError('Klub zatím nemá zapnuté výplaty trenérům přes Stripe. Správce klubu je zapne v administraci: Nastavení, část Výplaty trenérům.', 409);
  }
  return client;
}

// Co klíč klubu umí: komu patří, jestli má jeho Stripe zapnutý Connect (bez něj nejde
// trenérům založit účty ani poslat peníze) a kolik je na účtu k dispozici.
async function inspectPayoutKey(secretKey) {
  const client = new Stripe(secretKey);
  const result = { accountId: null, connectReady: false, problem: null, problemDetail: null, availableCzk: null, reserveCzk: null, payoutInterval: null };

  try {
    const account = await client.accounts.retrieveCurrent();
    result.accountId = account?.id || null;
  } catch (error) {
    if (error?.type === 'StripeAuthenticationError') {
      result.problem = 'invalid-key';
      return result;
    }
    // Omezený klíč vlastní účet číst nemusí — nevadí, komu patří, pak neověříme.
  }

  try {
    await client.accounts.list({ limit: 1 });
    result.connectReady = true;
  } catch (error) {
    if (error?.type === 'StripeAuthenticationError') {
      result.problem = 'invalid-key';
      return result;
    }
    result.problem = error?.type === 'StripePermissionError' ? 'key-permissions' : 'connect-off';
    result.problemDetail = stripeProblemText(error);
  }

  try {
    const balance = await client.balance.retrieve();
    const czk = (balance.available || []).find((item) => item.currency === 'czk');
    result.availableCzk = czk ? Math.floor(czk.amount / 100) : 0;
  } catch (error) {
    if (!result.problem && error?.type === 'StripePermissionError') {
      result.problem = 'key-permissions';
      result.problemDetail = stripeProblemText(error);
    }
  }

  const reserve = await readPayoutReserve(secretKey);
  result.reserveCzk = reserve.reserveCzk;
  result.payoutInterval = reserve.payoutInterval;
  return result;
}

// Kolik peněz Stripe klubu nechává ležet na účtu (zbytek posílá na banku) a jak často
// na banku vyplácí. Nastavení zůstatku je v novější verzi API, než jakou má knihovna
// serveru, proto vlastní klient s pevnou verzí. Když to klíč číst nesmí, vrátí null.
const BALANCE_SETTINGS_API_VERSION = '2025-09-30.clover';
function balanceSettingsClient(secretKey) {
  return new Stripe(secretKey, { apiVersion: BALANCE_SETTINGS_API_VERSION });
}
function reserveFromBalanceSettings(settings) {
  const payouts = settings?.payments?.payouts || {};
  const minimum = payouts.minimum_balance_by_currency?.czk;
  return {
    reserveCzk: Number.isFinite(Number(minimum)) && minimum !== null && minimum !== undefined ? Math.floor(Number(minimum) / 100) : 0,
    payoutInterval: optionalString(payouts.schedule?.interval) || null,
  };
}
async function readPayoutReserve(secretKey) {
  try {
    const settings = await balanceSettingsClient(secretKey).rawRequest('GET', '/v1/balance_settings');
    return reserveFromBalanceSettings(settings);
  } catch {
    return { reserveCzk: null, payoutInterval: null };
  }
}

// Tajemství webhooku pro připojené účty. Server si webhook ve Stripu založí sám
// při prvním propojení klubu a tajemství uloží do tabulky, kam klient nevidí.
let connectWebhookSecretCache = null; // { value, at }
async function connectWebhookSecret() {
  const fromEnv = envValue('STRIPE_CONNECT_WEBHOOK_SECRET');
  if (fromEnv) return fromEnv;
  if (connectWebhookSecretCache && Date.now() - connectWebhookSecretCache.at < 5 * 60 * 1000) return connectWebhookSecretCache.value;
  const { data, error } = await supabase.from('platform_secrets').select('value').eq('key', 'stripe_connect_webhook').maybeSingle();
  if (error) throw error;
  const value = optionalString(data?.value?.secret) || null;
  if (value) connectWebhookSecretCache = { value, at: Date.now() };
  return value;
}

const CONNECT_WEBHOOK_EVENTS = [
  'account.updated',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'payment_intent.canceled',
  'charge.refunded',
  'checkout.session.completed',
  'invoice.paid',
  'customer.subscription.updated',
  'customer.subscription.deleted',
];

// Text chyby ze Stripu bez tajných hodnot (Stripe v hlášce vypisuje začátek klíče).
function stripeProblemText(error) {
  return String(error?.message || error || 'neznámá chyba').replace(/\b(rk|sk|pk|whsec)_(live|test)_[A-Za-z0-9*.…]+/g, '$1_$2_…');
}

// Super admin dostane e-mail, když u klubu narazíme na potíž se Stripem (typicky
// platformnímu klíči chybí oprávnění). Pro každé místo nejvýš jednou za 12 hodin,
// ať se schránka nezaplní při každém pokusu o platbu.
async function notifyPlatformStripeProblem(error, where) {
  try {
    const noticeKey = `stripe_problem_notice:${where}`;
    const { data: last } = await supabase.from('platform_secrets').select('value').eq('key', noticeKey).maybeSingle();
    if (last?.value?.at && Date.now() - new Date(last.value.at).getTime() < 12 * 60 * 60 * 1000) return;
    await supabase.from('platform_secrets').upsert({ key: noticeKey, value: { at: new Date().toISOString(), where } }, { onConflict: 'key' });

    const emailer = paymentEmailer();
    const recipients = emailer ? await superAdminEmails() : [];
    if (!emailer || recipients.length === 0) return;
    await emailer.sendMail({
      from: smtpFrom,
      to: recipients.join(', '),
      subject: 'Stripe: potíž s platbami klubů',
      text: [
        'Server u klubu narazil na potíž se Stripem.',
        '',
        `Kde: ${where}`,
        `Co řekl Stripe: ${stripeProblemText(error)}`,
        '',
        'Když Stripe píše o oprávnění (permissions): Stripe → Developers → API keys → klíč, který používá server → přidat oprávnění, které Stripe jmenuje výš.',
        'U plateb klubů jde o sloupec „Connect“ (akce na připojených účtech).',
        '',
        'Dokud to nebude opravené, platby kartou u klubů mimo Team VYS neprojdou. Team VYS se to netýká.',
      ].join('\n'),
    });
  } catch (notifyError) {
    console.error('Stripe problem notice failed:', notifyError?.message || notifyError);
  }
}

async function ensureConnectWebhook() {
  if (!stripe) return { ready: false, reason: 'Na serveru chybí Stripe klíč.' };
  if (await connectWebhookSecret()) return { ready: true };
  const url = `${serverPublicUrl}/api/stripe/webhook?connect=1`;
  const endpoint = await stripe.webhookEndpoints.create({
    url,
    connect: true,
    description: 'Platby klubů (Connect) — založil server',
    enabled_events: CONNECT_WEBHOOK_EVENTS,
  });
  const { error } = await supabase
    .from('platform_secrets')
    .upsert({ key: 'stripe_connect_webhook', value: { id: endpoint.id, secret: endpoint.secret, url } }, { onConflict: 'key', ignoreDuplicates: true });
  if (error) throw error;
  // Dva souběžné požadavky: platí první uložený, druhý webhook hned zrušíme.
  const { data: stored } = await supabase.from('platform_secrets').select('value').eq('key', 'stripe_connect_webhook').maybeSingle();
  if (stored?.value?.id && stored.value.id !== endpoint.id) {
    await stripe.webhookEndpoints.del(endpoint.id).catch(() => {});
  }
  connectWebhookSecretCache = null;
  return { ready: true, created: true };
}

function requiredString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) throw httpError(`Vyplň pole: ${label}.`, 400);
  return value.trim();
}

function optionalString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

const rewardDiscountRules = [
  { suffix: 'KROUZEK-5', type: 'Krouzek', percent: 5 },
  { suffix: 'WORKSHOP-10', type: 'Workshop', percent: 10 },
  { suffix: 'KROUZEK-12', type: 'Krouzek', percent: 12 },
  { suffix: 'WORKSHOP-15', type: 'Workshop', percent: 15 },
  { suffix: 'KROUZEK-20', type: 'Krouzek', percent: 20 },
];

const WORKSHOP_INTEREST_THRESHOLD = 9;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_COURSE_ATTENDANCE_RATE = 500;
const VYS_ORG_ID = '00000000-0000-4000-8000-000000000001';
// Výchozí body „Co je v ceně" / „Co s sebou" pro kroužky VYS — stejné texty
// používá web i admin; jiné organizace startují s prázdnými poli.
const VYS_COURSE_INCLUDED_ITEMS = [
  'Permanentka 10 nebo 15 vstupů',
  'NFC docházka v rodičovském přehledu',
  'Skill tree s XP a barevnými náramky',
  'Profesionální trenéři a žíněnky',
];
const VYS_COURSE_BRING_ITEMS = [
  'Sálové boty se světlou podrážkou',
  'Volné tričko',
  'Tepláky nebo volné kraťasy',
  'Pití',
];

function normalizeActivityType(value) {
  const normalized = String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (normalized.includes('workshop')) return 'Workshop';
  if (normalized.includes('krouzek')) return 'Krouzek';
  return null;
}

// Typ aktivity bez diakritiky a velikosti písmen („Tábor" i „Tabor" → „tabor"). normalizeActivityType zná jen kroužek a workshop.
function activityTypeKey(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function isCampType(value) {
  return activityTypeKey(value).includes('tabor');
}

function normalizeDiscountCode(code) {
  return String(code || '').trim().toUpperCase().replace(/\s+/g, '');
}

/** Obecné kódy Team VYS. U jiných klubů neplatí, viz clubRewardDiscount. */
function rewardDiscountForCode(code, productType) {
  const normalizedCode = normalizeDiscountCode(code);
  const normalizedType = normalizeActivityType(productType);
  if (!normalizedCode) return null;
  return rewardDiscountRules.find((rule) => normalizedCode.endsWith(rule.suffix) && rule.type === normalizedType) || null;
}

// ─── Dárkové poukazy ─────────────────────────────────────────────────────────
// Poukaz na permanentku (10 nebo 15 vstupů) kupuje kdokoliv bez účtu a bez
// výběru města — ceny permanentek jsou napříč lokalitami jednotné. Obdarovaný
// zadá kód v checkoutu u libovolného kroužku a poukaz pokryje cenu permanentky
// (pevnou částkou, ne procenty — poukaz na 10 vstupů uplatněný na dražší
// 15vstupovou permanentku doplatí rozdíl). Funkce je JEN pro Team VYS.
const GIFT_VOUCHER_PREFIX = 'DAREK';

function giftVoucherCode() {
  // Bez 0/O/1/I/5/S — poukaz se přepisuje ručně z papíru.
  const alphabet = 'ABCDEFGHJKLMNPQRTUVWXYZ23469';
  const pick = (n) => Array.from({ length: n }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  return `${GIFT_VOUCHER_PREFIX}-${pick(4)}-${pick(4)}`;
}

/** Claim code dítěte ve tvaru ABCD-EFGH (bez snadno zaměnitelných znaků). */
function participantClaimCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRTUVWXYZ23469';
  const pick = (n) => Array.from({ length: n }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  return `${pick(4)}-${pick(4)}`;
}

/**
 * Uplatnění dárkového poukazu v checkoutu. Vrací pevnou slevu v Kč.
 * Poukaz zůstává `active`, dokud webhook nepotvrdí zaplacení — teprve pak se
 * označí jako použitý (stejně jako kódy z automatu).
 */
async function loadGiftVoucher(code) {
  const normalized = String(code || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!normalized.startsWith(`${GIFT_VOUCHER_PREFIX}-`)) return null;
  const { data, error } = await supabase
    .from('gift_vouchers')
    .select('id,code,entries,amount_czk,status,org_id')
    .eq('code', normalized)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Takový dárkový poukaz neexistuje. Zkontroluj kód z poukazu.', 404);
  if (data.status !== 'active') throw httpError('Tenhle dárkový poukaz už byl uplatněný.', 409);
  return data;
}

/**
 * Poukaz pokrývá CELOU permanentku na daný počet vstupů — nedoplácí se nic.
 * Musí sedět počet vstupů: poukaz na 10 se neuplatní na permanentku na 15.
 */
function assertGiftVoucherFitsProduct(voucher, product) {
  if (String(voucher.org_id) !== String(product.org_id || VYS_ORG_ID)) {
    throw httpError('Tenhle poukaz platí jen u organizace, která ho vydala.', 403);
  }
  if (normalizeActivityType(product.type) !== 'Krouzek' || product.billing_model === 'membership') {
    throw httpError('Dárkový poukaz platí jen na kroužek s permanentkou.', 409);
  }
  const productEntries = Number(product.entries_total) || 0;
  if (productEntries !== Number(voucher.entries)) {
    throw httpError(`Tenhle poukaz je na permanentku s ${voucher.entries} vstupy — vyber u kroužku variantu na ${voucher.entries} vstupů.`, 409);
  }
}

/**
 * Výhra z automatu: unikátní jednorázový kód AUTOMAT-XXXXXX vázaný na
 * organizaci produktu. Platí jen na kroužky; po zaplacení ho webhook označí
 * jako použitý (finalizePaymentIntent). Vrací null = zkusí se obecná pravidla.
 */
async function gameVoucherDiscount(code, orgId, productType, family = {}) {
  const normalized = String(code || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!normalized.startsWith('AUTOMAT-')) return null;
  const { data, error } = await supabase
    .from('game_vouchers')
    .select('id,percent,status,org_id,kind,participant_id')
    .eq('code', normalized)
    .maybeSingle();
  if (error) throw error;
  // Neznámý kód → null = zkusí se obecná pravidla (…-KROUZEK-5 apod.).
  if (!data || data.kind !== 'discount') return null;
  if (normalizeActivityType(productType) !== 'Krouzek') throw new Error('Slevový kód z automatu platí jen na kroužek.');
  if (data.status !== 'active') throw new Error('Tenhle slevový kód už byl použitý.');
  if (String(data.org_id) !== String(orgId || VYS_ORG_ID)) throw new Error('Tenhle slevový kód platí jen u organizace, která ho vydala.');
  // Výhra patří dítěti a jeho sourozencům pod stejným rodičem — cizí rodina ji nepoužije.
  if (family.participantId && data.participant_id !== family.participantId) {
    const { data: owner } = await supabase
      .from('participants')
      .select('parent_profile_id')
      .eq('id', data.participant_id)
      .maybeSingle();
    if (!family.parentProfileId || !owner?.parent_profile_id || owner.parent_profile_id !== family.parentProfileId) {
      throw new Error('Tenhle slevový kód patří jinému dítěti.');
    }
  }
  const percent = Math.max(0, Math.round(Number(data.percent) || 0));
  if (!percent) return null;
  return { percent, voucherId: data.id };
}

/**
 * Sleva u jiného klubu než Team VYS. Obecné kódy (…-KROUZEK-20, …-WORKSHOP-15) zná každý a platí
 * pořád dokola, proto je kluby neberou. Klub dává slevu jen jako odměnu na herní cestě (admin → Hra):
 * kód musí být přesně ten z cesty, klub ho musí mít právě zapnutý a každá vyzvednutá odměna
 * dítěte nebo jeho sourozence platí na jeden zaplacený kroužek.
 */
async function clubRewardDiscount(code, product, family) {
  const normalized = normalizeDiscountCode(code);
  const refused = httpError('Tenhle slevový kód u tohohle klubu neplatí.', 409);
  const percent = Number(/^CESTA-KROUZEK-(\d+)$/.exec(normalized)?.[1]);
  if (!percent || normalizeActivityType(product.type) !== 'Krouzek') throw refused;

  const { reward_path: path } = await orgGameSettings(product.org_id);
  const offered = (Array.isArray(path) ? path : [])
    .some((item) => item?.kind === 'discount' && item.enabled !== false && Number(item.discountPercent ?? 5) === percent);
  if (!offered) throw refused;

  const childIds = [family.participantId];
  if (family.parentProfileId) {
    const { data: siblings, error } = await supabase.from('participants').select('id').eq('parent_profile_id', family.parentProfileId);
    if (error) throw error;
    for (const sibling of siblings || []) if (!childIds.includes(sibling.id)) childIds.push(sibling.id);
  }
  const [claims, purchases] = await Promise.all([
    supabase.from('participant_reward_claims').select('payload').eq('reward_kind', 'discount').in('participant_id', childIds),
    supabase.from('parent_purchases').select('discount_code').eq('org_id', product.org_id).eq('status', 'Zaplaceno').not('discount_code', 'is', null).in('participant_id', childIds),
  ]);
  if (claims.error) throw claims.error;
  if (purchases.error) throw purchases.error;
  const earned = (claims.data || []).filter((row) => normalizeDiscountCode(row.payload?.code) === normalized).length;
  const used = (purchases.data || []).filter((row) => normalizeDiscountCode(row.discount_code) === normalized).length;
  if (!earned) throw refused;
  if (used >= earned) throw httpError('Tenhle slevový kód už byl použitý.', 409);
  return { percent };
}

/** Sleva podle kódu z pokladny. `voucher` = jednorázová výhra z automatu, kterou po zaplacení odepíše webhook. */
async function checkoutDiscount(discountCode, product, family) {
  if (!discountCode) return { voucher: null, discount: null };
  // Dárkový poukaz se neuplatňuje jako sleva — jde vlastní cestou
  // (/api/gift-vouchers/redeem), protože permanentku dává zdarma.
  if (normalizeDiscountCode(discountCode).startsWith(`${GIFT_VOUCHER_PREFIX}-`)) {
    throw httpError('Dárkový poukaz se neplatí kartou — potvrď ho tlačítkem Uplatnit poukaz.', 409);
  }
  // Nejdřív jednorázová výhra z automatu (unikátní kód, org produktu), pak obecná pravidla.
  const voucher = await gameVoucherDiscount(discountCode, product.org_id, product.type, family);
  if (voucher) return { voucher, discount: voucher };
  const isTeamVys = (product.org_id || VYS_ORG_ID) === VYS_ORG_ID;
  const discount = isTeamVys ? rewardDiscountForCode(discountCode, product.type) : await clubRewardDiscount(discountCode, product, family);
  if (!discount) throw new Error('Slevový kód nejde použít pro tento produkt.');
  return { voucher: null, discount };
}

const czechWeekdays = ['Neděle', 'Pondělí', 'Úterý', 'Středa', 'Čtvrtek', 'Pátek', 'Sobota'];

// Aktuální čas v Evropě/Praze v minutách od půlnoci (server běží v UTC).
function pragueNowMinutes() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

// Den v týdnu (česky) v Evropě/Praze.
function pragueWeekday() {
  const en = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Prague', weekday: 'short' }).format(new Date());
  const map = { Sun: 'Neděle', Mon: 'Pondělí', Tue: 'Úterý', Wed: 'Středa', Thu: 'Čtvrtek', Fri: 'Pátek', Sat: 'Sobota' };
  return map[en] ?? czechWeekdays[new Date().getDay()];
}

// Rozparsuje "16:00 - 17:00" (i pomlčka –) na { start, end } v minutách od půlnoci.
function parseSessionTimeRange(timeText) {
  const matches = String(timeText || '').match(/(\d{1,2}):(\d{2})/g);
  if (!matches || matches.length === 0) return null;
  const toMin = (value) => {
    const [h, m] = value.split(':');
    return Number(h) * 60 + Number(m);
  };
  const start = toMin(matches[0]);
  const end = matches.length > 1 ? toMin(matches[1]) : start + 60;
  return { start, end };
}

function formatMinutes(total) {
  const normalized = ((total % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function numericOrFallback(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

// Hodinovka trenéra pro zápis doplněný někým jiným: jeho vlastní (coach_payouts), jinak výchozí sazba klubu.
async function coachHourlyRate(coachId, orgId) {
  const { data: payoutRow, error: payoutError } = await supabase
    .from('coach_payouts')
    .select('hourly_rate')
    .eq('coach_id', coachId)
    .maybeSingle();
  if (payoutError) throw payoutError;
  const own = Number(payoutRow?.hourly_rate);
  if (Number.isFinite(own) && own > 0) return own;
  const { data: orgRow, error: orgError } = await supabase
    .from('organizations')
    .select('default_coach_hourly_rate')
    .eq('id', orgId)
    .maybeSingle();
  if (orgError) throw orgError;
  return Number(orgRow?.default_coach_hourly_rate) || DEFAULT_COURSE_ATTENDANCE_RATE;
}

async function resolveCoachAttendanceRate(coachId, session, requestedHourlyRate) {
  // Dřív tu bylo „solo" pravidlo: trenér sám na místě/dni/čase dostal 750 Kč/h
  // místo 500. Bylo schované v kódu a nikdo o něm nevěděl — Zdiměřice tak
  // tiše platily 750 (David 5. 11. 2026: zrušit, vždy 500). Sazba se teď bere
  // ze session (externí org si ji nastavuje sama), jinak z požadavku, jinak
  // z výchozí sazby.
  return numericOrFallback(
    session?.hourly_rate,
    numericOrFallback(requestedHourlyRate, DEFAULT_COURSE_ATTENDANCE_RATE),
  );
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => d * (Math.PI / 180);
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function slugify(value) {
  return value
    .toString()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72) || 'participant';
}

function normalizePersonNamePart(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function birthNumberSuffix(value) {
  return String(value || '').replace(/\D/g, '').slice(-4);
}

function generateClaimCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[bytes[i] % chars.length];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function asyncRoute(handler) {
  return async (request, response, next) => {
    try {
      await handler(request, response, next);
    } catch (error) {
      next(error);
    }
  };
}

function httpError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function bearerTokenFromRequest(request) {
  const header = request.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1] || null;
}

async function requireAuthenticatedProfile(request) {
  requireServices();

  const token = bearerTokenFromRequest(request);
  if (!token) throw httpError('Přihlášení je vyžadováno.', 401);

  const { data: userResult, error: userError } = await supabase.auth.getUser(token);
  const user = userResult?.user;
  if (userError || !user) throw httpError('Přihlášení vypršelo nebo není platné.', 401);

  const { data: profile, error: profileError } = await supabase
    .from('app_profiles')
    .select('id,role,email,name,phone,org_id')
    .eq('id', user.id)
    .maybeSingle();

  if (profileError) throw profileError;
  if (!profile) throw httpError('Profil účtu nebyl nalezen.', 403);

  return profile;
}

async function requireAdmin(request) {
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role !== 'admin') throw httpError('Tahle operace je pouze pro admina.', 403);
  return profile;
}

// Resolve the organization an admin belongs to. Defaults to the VYS platform org
// for admins without an explicit org_id (legacy/VYS admins).
async function adminOrgId(profile) {
  const { data, error } = await supabase
    .from('app_profiles')
    .select('org_id')
    .eq('id', profile.id)
    .maybeSingle();
  if (error) throw error;
  return data?.org_id || VYS_ORG_ID;
}

async function requireParentOrAdmin(request) {
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role !== 'admin' && profile.role !== 'parent' && profile.role !== 'participant') throw httpError('Tahle operace vyžaduje přihlášení.', 403);
  return profile;
}

// Nákupy produktů smí dělat jen rodič (nebo admin) — účastnický účet ne,
// ať už ho dítě používá samo, nebo ho založil rodič (case Mishkina, 10/2026).
async function requirePurchaser(request) {
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role !== 'admin' && profile.role !== 'parent') {
    throw httpError('Nákupy jdou jen přes rodičovský účet. Přihlas se jako rodič, nebo požádej rodiče o nákup.', 403);
  }
  return profile;
}

function parentProfileIdForActor(actor, requestedParentProfileId) {
  const requested = optionalString(requestedParentProfileId);
  if (actor.role === 'admin') return requested || actor.id;
  if (requested && requested !== actor.id) throw httpError('Rodič může zapisovat jen ke svému účtu.', 403);
  return actor.id;
}

async function assertParticipantAccessible(actor, participantId) {
  if (actor.role === 'admin') return;

  // A participant account may act on its own record. For participant logins the
  // participants row id equals the auth/profile id (see participant profile hook),
  // so allow when the requested participant is the actor itself.
  if (actor.role === 'participant' && participantId === actor.id) return;

  const { data: participant, error } = await supabase
    .from('participants')
    .select('parent_profile_id')
    .eq('id', participantId)
    .maybeSingle();

  if (error) throw error;
  if (participant?.parent_profile_id && participant.parent_profile_id !== actor.id) {
    throw httpError('Účastník patří k jinému rodičovskému účtu.', 403);
  }
}

function assertPaymentIntentAccessible(actor, paymentIntent) {
  if (actor.role === 'admin') return;
  const metadata = paymentIntent.metadata || {};
  if (metadata.parent_profile_id && metadata.parent_profile_id !== actor.id) {
    throw httpError('Platba patří k jinému rodičovskému účtu.', 403);
  }
}

function assertCheckoutSessionAccessible(actor, session) {
  if (actor.role === 'admin') return;
  const metadata = session.metadata || {};
  if (metadata.parent_profile_id && metadata.parent_profile_id !== actor.id) {
    throw httpError('Platba patří k jinému rodičovskému účtu.', 403);
  }
}

// `coordinator: true` pustí i koordinátora. Jen pro endpointy, které si jeho kraj
// hlídají samy přes `requireCoordinator`; trenérské věci mu zůstávají zavřené.
async function requireStaff(request, { coordinator = false } = {}) {
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role === 'admin') return profile;
  if (coordinator && profile.role === 'coordinator') return profile;
  if (profile.role !== 'coach') throw httpError('Tahle operace je pouze pro tým Team VYS.', 403);

  const { data: coach, error } = await supabase
    .from('coach_profiles')
    .select('approval_status')
    .eq('id', profile.id)
    .maybeSingle();

  if (error) throw error;
  if (coach?.approval_status !== 'approved') throw httpError('Trenérský účet ještě není schválený.', 403);
  return profile;
}

async function getProduct(productId) {
  requireServices();

  const { data, error } = await supabase
    .from('products')
    .select('id,type,title,price,price_label,place,primary_meta,event_date,expires_at,entries_total,billing_model,membership_months,membership_valid_until,capacity_total,capacity_current,interest_mode,org_id')
    .eq('id', productId)
    .single();

  if (error || !data) throw new Error('Product was not found.');
  return data;
}

// Stripe, přes který se platí daný produkt.
// Team VYS → platformní Stripe. Cizí klub → jeho připojený účet (přímá platba).
// Hlásí 409, dokud klub nemá u Stripu zapnuté platby kartou.
async function getProductOrgStripe(product) {
  const orgId = product.org_id || VYS_ORG_ID;
  if (orgId === VYS_ORG_ID) return { orgStripe: stripe, orgId, orgName: 'Team VYS', stripeAccount: null };

  let org = await orgConnectRow(orgId, { fresh: true });
  if (!org) throw httpError('Organizace produktu nebyla nalezena.', 404);

  // Onboarding mohl doběhnout před chvílí a webhook ještě nedorazil — zeptáme se Stripu.
  if (org.stripe_connect_account_id && !org.stripe_connect_charges_enabled && stripe) {
    try {
      const account = await stripe.accounts.retrieve(org.stripe_connect_account_id);
      org = (await syncOrgConnectAccount(account)) || org;
    } catch (accountError) {
      console.warn(`Stripe Connect account check failed for org ${org.id}: ${accountError.message}`);
    }
  }

  const orgStripe = org.stripe_connect_charges_enabled ? stripeForAccount(org.stripe_connect_account_id) : null;
  if (!orgStripe) {
    throw httpError(`Klub ${org.name} zatím nemá zapnuté platby kartou. Dej prosím vědět správci klubu.`, 409);
  }
  return { orgStripe, orgId, orgName: org.name, stripeAccount: org.stripe_connect_account_id };
}

// Platba z připojeného účtu klubu smí zapsat jen nákup produktu téhož klubu.
// Klub má plný Stripe dashboard a metadata platby si v něm může napsat sám.
async function assertConnectPaymentOrg(sourceOrgId, { productId, participantId } = {}) {
  if (!sourceOrgId || sourceOrgId === VYS_ORG_ID) return;
  if (productId) {
    const product = await getProduct(productId);
    if ((product.org_id || VYS_ORG_ID) === sourceOrgId) return;
  } else if (participantId) {
    const { data, error } = await supabase.from('participants').select('org_id').eq('id', participantId).maybeSingle();
    if (error) throw error;
    if (data && (data.org_id || VYS_ORG_ID) === sourceOrgId) return;
  }
  throw httpError('Platba nepatří k produktu tohoto klubu.', 403);
}

// Kde platba leží: u Team VYS, nebo na připojeném Stripe účtu klubu. Nové verze
// appky posílají productId; u starších zkusíme Team VYS a pak kluby, kam člověk patří.
async function retrieveFromOwningStripe(actor, productId, retrieve) {
  const orgIds = [];
  if (productId) {
    const product = await getProduct(productId);
    orgIds.push(product.org_id || VYS_ORG_ID);
  } else {
    orgIds.push(VYS_ORG_ID);
    const [{ data: profileRow }, { data: memberRows }] = await Promise.all([
      supabase.from('app_profiles').select('org_id').eq('id', actor.id).maybeSingle(),
      supabase.from('organization_members').select('org_id').eq('profile_id', actor.id),
    ]);
    for (const orgId of [profileRow?.org_id, ...(memberRows || []).map((row) => row.org_id)]) {
      if (orgId && !orgIds.includes(orgId)) orgIds.push(orgId);
    }
  }
  for (const orgId of orgIds) {
    const client = await getOrgStripe(orgId);
    if (!client) continue;
    try {
      return { object: await retrieve(client), orgId };
    } catch (retrieveError) {
      if (retrieveError?.code !== 'resource_missing') throw retrieveError;
    }
  }
  throw httpError('Platbu se nepodařilo dohledat. Zkus prosím obnovit stránku.', 404);
}

function toClientPurchase(row) {
  return {
    id: row.id,
    productId: row.product_id,
    participantId: row.participant_id,
    participantName: row.participant_name,
    type: row.type,
    title: row.title,
    amount: row.amount,
    priceLabel: row.price_label,
    place: row.place,
    status: row.status,
    paidAt: row.paid_at,
    eventDate: row.event_date || undefined,
    expiresAt: row.expires_at || undefined,
    trainingDays: Array.isArray(row.training_days) && row.training_days.length > 0 ? row.training_days : undefined,
  };
}

const SCHEDULE_DAY_NAMES = ['Pondělí', 'Úterý', 'Středa', 'Čtvrtek', 'Pátek', 'Sobota', 'Neděle'];

function normalizeDayName(value) {
  return String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

// "Úterý / Čtvrtek 17:00 - 18:00" → ['Úterý', 'Čtvrtek']
function parseScheduleDays(primaryMeta) {
  const normalizedMeta = normalizeDayName(primaryMeta);
  return SCHEDULE_DAY_NAMES.filter((day) => normalizedMeta.includes(normalizeDayName(day)));
}

function resolveTrainingDaysSelection(product, requestedDays) {
  if (product?.type !== 'Kroužek') return null;

  const scheduleDays = parseScheduleDays(product.primary_meta);
  if (scheduleDays.length < 2) return null;

  const requested = Array.isArray(requestedDays) ? requestedDays.map((day) => String(day)) : [];
  const selected = scheduleDays.filter((day) => requested.some((req) => normalizeDayName(req) === normalizeDayName(day)));
  if (selected.length === 0) {
    throw httpError(`Vyber prosím tréninkové dny (${scheduleDays.join(', ')} nebo oba).`, 400);
  }
  return selected;
}

// Jedna permanentka, víc škol ve stejném městě (např. Vyškov: Purkyňova +
// Nádražní). Rodič si při nákupu vybere, kam všude bude dítě chodit — povolené
// jsou jen publikované kroužky stejného města a stejné organizace.
async function resolveExtraPlacesSelection(product, requestedPlaces) {
  if (product?.type !== 'Kroužek' || !product.place) return null;
  const requested = [...new Set((Array.isArray(requestedPlaces) ? requestedPlaces : []).map((place) => String(place || '').trim()).filter(Boolean))];
  if (requested.length === 0) return null;

  const cityOf = (place) => String(place || '').split(' · ')[0].trim().toLowerCase();
  const primaryCity = cityOf(product.place);
  if (!primaryCity) return null;

  const { data: courses, error } = await supabase
    .from('products')
    .select('place, city, type, org_id, is_published')
    .eq('type', 'Kroužek')
    .eq('is_published', true);
  if (error) throw error;

  const allowed = new Set(
    (courses || [])
      .filter((course) => !product.org_id || course.org_id === product.org_id)
      .filter((course) => String(course.city || '').trim().toLowerCase() === primaryCity || cityOf(course.place) === primaryCity)
      .map((course) => String(course.place || '').trim())
      .filter((place) => place && place !== product.place),
  );

  const selected = requested.filter((place) => allowed.has(place));
  return selected.length > 0 ? selected : null;
}

function nextMonthFirstIso(periodEndIso) {
  const [year, month] = String(periodEndIso).split('-').map(Number);
  if (!year || !month) throw new Error('Invalid payout period end date.');

  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function createdAtText() {
  return new Date().toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

async function profileReceiptEmail(parentProfileId, fallbackEmail) {
  const fallback = normalizedEmail(fallbackEmail);
  if (!parentProfileId) return fallback;

  const { data, error } = await supabase
    .from('app_profiles')
    .select('email')
    .eq('id', parentProfileId)
    .maybeSingle();

  if (error) throw error;
  return normalizedEmail(data?.email) || fallback;
}

function normalizedEmail(value) {
  const email = optionalString(value)?.toLowerCase();
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function paymentEmailer() {
  if (!smtpHost || !smtpFrom) return null;
  if (smtpUser && !smtpPass) return null;
  if (!paymentEmailTransporter) {
    paymentEmailTransporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: smtpUser ? { user: smtpUser, pass: smtpPass } : undefined,
    });
  }
  return paymentEmailTransporter;
}

function ticketToken(purchaseId) {
  return crypto.createHmac('sha256', ticketLinkSecret).update(String(purchaseId)).digest('hex').slice(0, 20);
}

function ticketUrl(purchaseId) {
  return `${serverPublicUrl}/api/ticket/${encodeURIComponent(purchaseId)}?t=${ticketToken(purchaseId)}`;
}

// ─── Značka e-mailů podle organizace ─────────────────────────────────────────
// Team VYS má svou značku natvrdo (výstup se nesmí změnit). Cizí organizace
// dostane v hlavičce, podpisu i patičce svůj název a kontakt z `organizations`,
// jako odesílatel se ukáže její název a odpověď jde na její kontaktní e-mail.
const VYS_EMAIL_BRAND = Object.freeze({ isVys: true, name: 'Team VYS s.r.o.', shortName: 'Team VYS', contactEmail: 'info@teamvys.cz' });
const NEUTRAL_EMAIL_BRAND = Object.freeze({ isVys: false, name: 'Váš klub', shortName: 'klubu', contactEmail: null });
const emailBrandCache = new Map(); // orgId → { brand, at }
const EMAIL_BRAND_TTL_MS = 5 * 60 * 1000;

// Co si klub nastaví v adminu (Nastavení → E-maily): jméno odesílatele, adresa
// pro odpovědi a podpis. Prázdné = název klubu a jeho kontaktní e-mail.
function cleanEmailSenderName(value) {
  return String(value || '').replace(/[<>"\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function parseOrgEmailSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const replyTo = normalizedEmail(source.replyTo);
  return {
    senderName: cleanEmailSenderName(source.senderName),
    replyTo: replyTo && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo) ? replyTo : '',
    signature: String(source.signature || '').replace(/\r/g, '').trim().slice(0, 400),
  };
}

async function emailBrandForOrg(orgId) {
  const id = orgId ? String(orgId) : VYS_ORG_ID;
  if (id === VYS_ORG_ID) return VYS_EMAIL_BRAND;
  const cached = emailBrandCache.get(id);
  if (cached && Date.now() - cached.at < EMAIL_BRAND_TTL_MS) return cached.brand;
  try {
    const { data, error } = await supabase.from('organizations').select('name,contact_email,email_settings').eq('id', id).maybeSingle();
    if (error) throw error;
    const orgName = optionalString(data?.name);
    if (!orgName) return NEUTRAL_EMAIL_BRAND;
    const settings = parseOrgEmailSettings(data?.email_settings);
    const name = settings.senderName || orgName;
    const brand = Object.freeze({
      isVys: false,
      name,
      shortName: name,
      contactEmail: settings.replyTo || normalizedEmail(data?.contact_email),
      signature: settings.signature,
    });
    emailBrandCache.set(id, { brand, at: Date.now() });
    return brand;
  } catch (brandError) {
    // Cizí klub nesmí nikdy dostat e-mail podepsaný Team VYS — radši neutrální.
    console.error(`Email brand lookup failed for org ${id}:`, brandError?.message || brandError);
    return NEUTRAL_EMAIL_BRAND;
  }
}

/** Odesílatel: Team VYS beze změny; cizí klub = jeho název + naše adresa, odpověď na jeho kontakt. */
function emailSenderFor(brand) {
  if (!brand || brand.isVys) return { from: smtpFrom };
  const address = (/<([^>]+)>/.exec(smtpFrom || '')?.[1] || smtpFrom || '').trim();
  const sender = { from: { name: brand.name, address } };
  if (brand.contactEmail) sender.replyTo = brand.contactEmail;
  return sender;
}

// Jednotný profesionální vzhled transakčních e-mailů Team VYS (platby, refundace).
// heading/intro/outro jsou naše texty (ne uživatelský vstup), rows se escapují.
function brandEmailHtml({ heading, intro, rows = [], extraHtml = '', outro = 'Děkujeme, že jste s námi.', brand = VYS_EMAIL_BRAND }) {
  const brandName = escapeHtml(brand.name);
  const footerHtml = brand.isVys
    ? `Team VYS s.r.o. · <a href="mailto:info@teamvys.cz" style="color:#8B86A0">info@teamvys.cz</a> · <a href="https://teamvys.cz" style="color:#8B86A0">teamvys.cz</a>`
    : `${brandName}${brand.contactEmail ? ` · <a href="mailto:${escapeHtml(brand.contactEmail)}" style="color:#8B86A0">${escapeHtml(brand.contactEmail)}</a>` : ''}<br/>Odesláno přes <a href="https://www.aplikacevys.cz" style="color:#8B86A0">aplikacevys.cz</a>`;
  const rowsHtml = rows
    .filter(Boolean)
    .map(([label, value]) => `<tr><td style="padding:6px 16px 6px 0;font-weight:700;color:#140E26;white-space:nowrap;vertical-align:top">${escapeHtml(label)}</td><td style="padding:6px 0;color:#3F3A52">${escapeHtml(String(value))}</td></tr>`)
    .join('');
  return `<!doctype html><html><body style="margin:0;padding:0;background:#F6F4FB;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">
  <div style="max-width:560px;margin:0 auto;padding:32px 16px">
    <div style="background:#140E26;border-radius:18px 18px 0 0;padding:22px 28px">
      <span style="color:#ffffff;font-size:18px;font-weight:800;letter-spacing:0.02em">${brandName}</span>
      <span style="color:#F12BB3;font-size:18px;font-weight:800"> ·</span>
    </div>
    <div style="background:#ffffff;border-radius:0 0 18px 18px;padding:28px;border:1px solid rgba(20,14,38,0.08);border-top:none">
      <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:#140E26">${heading}</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3F3A52">${intro}</p>
      ${rowsHtml ? `<table style="border-collapse:collapse;font-size:14px;margin:4px 0 16px;width:100%">${rowsHtml}</table>` : ''}
      ${extraHtml}
      <p style="margin:16px 0 0;font-size:15px;line-height:1.6;color:#3F3A52">${outro}<br/><b>${brandName}</b>${brand.signature ? `<br/><span style="font-size:14px;color:#6B6680">${escapeHtml(brand.signature).replace(/\n/g, '<br/>')}</span>` : ''}</p>
    </div>
    <p style="text-align:center;color:#8B86A0;font-size:12px;line-height:1.6;margin:16px 0 0">${footerHtml}</p>
  </div></body></html>`;
}

// Dokumenty, které rodič k nákupu doplní až po zaplacení (document_slots.required_after_payment)
// a u tohohle dítěte ještě chybí. Potvrzení platby na ně upozorní, jinak by o nich věděl jen z aplikace.
async function pendingAfterPaymentDocuments(purchase) {
  try {
    const slotProductIds = documentSlotProductIds(purchase.product_id);
    const { data: slots, error } = await supabase
      .from('document_slots')
      .select('id,label,org_id,product_id,activity_type,sort_order')
      .eq('org_id', purchase.org_id || VYS_ORG_ID)
      .eq('active', true)
      .eq('required_after_payment', true)
      .order('sort_order', { ascending: true });
    if (error) throw error;
    const wanted = afterPaymentSlotsFor(purchase, slots);
    if (wanted.length === 0) return [];
    const { data: docs, error: docsError } = await supabase
      .from('course_documents')
      .select('slot_id')
      .eq('participant_id', purchase.participant_id)
      .in('product_id', slotProductIds)
      .eq('status', 'signed')
      .is('superseded_by', null);
    if (docsError) throw docsError;
    const signed = new Set((docs || []).map((doc) => doc.slot_id).filter(Boolean));
    return wanted.filter((slot) => !signed.has(slot.id)).map((slot) => String(slot.label || '').trim()).filter(Boolean);
  } catch (error) {
    console.error(`After-payment documents lookup failed for ${purchase.id}:`, error);
    return [];
  }
}

async function sendPaymentConfirmationEmail(purchase, fallbackEmail) {
  const to = await profileReceiptEmail(purchase.parent_profile_id, fallbackEmail);
  if (!to) return;

  const emailer = paymentEmailer();
  if (!emailer) {
    console.info(`Payment confirmation email skipped for ${purchase.id}: SMTP is not configured.`);
    return;
  }

  const brand = await emailBrandForOrg(purchase.org_id);
  const isWorkshop = normalizeActivityType(purchase.type) === 'Workshop';
  const isCamp = isCampType(purchase.type);
  const subject = isWorkshop
    ? `Vstupenka na workshop — ${purchase.title}`
    : `Potvrzení platby ${brand.shortName} - ${purchase.title}`;
  // Co rodiči ještě zbývá: dokumenty po zaplacení a u tábora kde najde vstupenku.
  const pendingDocuments = await pendingAfterPaymentDocuments(purchase);
  const nextSteps = [
    pendingDocuments.length > 0
      ? `V aplikaci ještě doplňte: ${pendingDocuments.join(', ')}. Najdete je u dítěte v sekci Děti, svítí tam jako chybějící.`
      : null,
    isCamp
      ? `Vstupenku s QR kódem najdete v aplikaci u dítěte${pendingDocuments.length > 0 ? ', zobrazí se po doplnění dokumentů' : ''}. První den tábora ji ukažte trenérovi.`
      : null,
  ].filter(Boolean);
  const nextStepsHtml = nextSteps.length > 0
    ? `<div style="margin:4px 0 16px;padding:16px 18px;border-radius:14px;background:#F6F3FF;border:1px solid rgba(124,58,237,0.18)"><p style="margin:0 0 8px;font-size:15px;font-weight:800;color:#140E26">Co ještě zbývá</p>${nextSteps.map((step) => `<p style="margin:0 0 6px;font-size:14px;line-height:1.55;color:#3F3A52">${escapeHtml(step)}</p>`).join('')}</div>`
    : '';
  const lines = [
    'Dobrý den,',
    '',
    `potvrzujeme přijetí platby v rodičovském portálu ${brand.shortName}.`,
    '',
    `Produkt: ${purchase.title}`,
    `Účastník: ${purchase.participant_name}`,
    `Částka: ${purchase.price_label || `${purchase.amount} Kč`}`,
    `Místo: ${purchase.place}`,
    purchase.event_date ? `Termín: ${purchase.event_date}` : null,
    ...(isWorkshop ? ['', `Vstupenka s QR kódem: ${ticketUrl(purchase.id)}`, 'QR kód z přílohy ukažte u vstupu — po načtení zobrazí jméno, datum narození, stav platby i podepsané dokumenty.'] : []),
    ...(nextSteps.length > 0 ? ['', 'Co ještě zbývá:', ...nextSteps] : []),
    '',
    `Děkujeme, ${brand.name}`,
  ].filter(Boolean);

  let attachments;
  let ticketHtml = '';
  if (isWorkshop) {
    try {
      const qrPng = await QRCode.toBuffer(ticketUrl(purchase.id), { width: 480, margin: 2 });
      attachments = [{ filename: 'vstupenka-qr.png', content: qrPng, cid: 'ticket-qr' }];
      ticketHtml = `<div style="margin:20px 0;padding:20px;border:2px solid #7C3AED;border-radius:16px;text-align:center"><p style="font-weight:800;font-size:16px;margin:0 0 12px">Vaše vstupenka</p><img src="cid:ticket-qr" alt="QR vstupenka" width="220" height="220" style="display:block;margin:0 auto"/><p style="margin:12px 0 0;font-size:13px;color:#555">QR kód ukažte u vstupu. Po načtení zobrazí jméno, datum narození, stav platby i podepsané dokumenty.<br/><a href="${ticketUrl(purchase.id)}">Otevřít vstupenku v prohlížeči</a></p></div>`;
    } catch (error) {
      console.error(`Ticket QR generation failed for ${purchase.id}:`, error);
    }
  }

  await emailer.sendMail({
    ...emailSenderFor(brand),
    to,
    subject,
    text: lines.join('\n'),
    attachments,
    html: brandEmailHtml({
      brand,
      heading: isWorkshop ? 'Vstupenka na workshop 🎟️' : 'Platba přijata ✅',
      intro: `potvrzujeme přijetí platby v rodičovském portálu ${escapeHtml(brand.shortName)}. Níže posíláme rekapitulaci.`,
      rows: [
        ['Produkt', purchase.title],
        ['Účastník', purchase.participant_name],
        ['Částka', purchase.price_label || `${purchase.amount} Kč`],
        ['Místo', purchase.place],
        purchase.event_date ? ['Termín', purchase.event_date] : null,
      ],
      extraHtml: `${ticketHtml}${nextStepsHtml}`,
    }),
  });
}

async function safelySendPaymentConfirmationEmail(purchase, fallbackEmail) {
  try {
    await sendPaymentConfirmationEmail(purchase, fallbackEmail);
  } catch (error) {
    console.error(`Payment confirmation email failed for ${purchase?.id || 'unknown purchase'}:`, error);
  }
}

// Potvrzení o vrácení platby — posílá se jak při samoobslužném stornu v aplikaci,
// tak při ruční refundaci ve Stripe dashboardu (přes webhook charge.refunded).
async function sendRefundConfirmationEmail(purchase, fallbackEmail) {
  const to = await profileReceiptEmail(purchase.parent_profile_id, fallbackEmail);
  if (!to) return;

  const emailer = paymentEmailer();
  if (!emailer) {
    console.info(`Refund confirmation email skipped for ${purchase.id}: SMTP is not configured.`);
    return;
  }

  const brand = await emailBrandForOrg(purchase.org_id);
  const amountLabel = purchase.price_label || (purchase.amount ? `${purchase.amount} Kč` : null);
  const rows = [
    ['Produkt', purchase.title],
    purchase.participant_name ? ['Účastník', purchase.participant_name] : null,
    amountLabel ? ['Vrácená částka', amountLabel] : null,
    purchase.place ? ['Místo', purchase.place] : null,
  ];
  const lines = [
    'Dobrý den,',
    '',
    'potvrzujeme vrácení platby. Peníze odešly zpět na kartu, kterou jste platili — na výpisu se objeví obvykle do 5–10 pracovních dnů.',
    '',
    ...rows.filter(Boolean).map(([label, value]) => `${label}: ${value}`),
    ...(brand.contactEmail ? ['', `Pokud máte jakýkoli dotaz, napište nám na ${brand.contactEmail}.`] : []),
    '',
    `Děkujeme, ${brand.name}`,
  ];

  await emailer.sendMail({
    ...emailSenderFor(brand),
    to,
    subject: `Potvrzení o vrácení platby — ${purchase.title}`,
    text: lines.join('\n'),
    html: brandEmailHtml({
      brand,
      heading: 'Platba vrácena ↩️',
      intro: 'potvrzujeme vrácení platby. Peníze odešly zpět na kartu, kterou jste platili — na výpisu se objeví obvykle do 5–10 pracovních dnů.',
      rows,
      extraHtml: brand.contactEmail
        ? `<p style="margin:0;font-size:14px;line-height:1.6;color:#3F3A52">Pokud máte jakýkoli dotaz, napište nám na <a href="mailto:${escapeHtml(brand.contactEmail)}" style="color:#F12BB3;font-weight:700">${escapeHtml(brand.contactEmail)}</a>.</p>`
        : '',
    }),
  });
}

async function safelySendRefundConfirmationEmail(purchase, fallbackEmail) {
  try {
    await sendRefundConfirmationEmail(purchase, fallbackEmail);
  } catch (error) {
    console.error(`Refund confirmation email failed for ${purchase?.id || 'unknown purchase'}:`, error);
  }
  // Admin chce o každém stornu/refundu vědět hned (přání z 25. 10. 2026) —
  // dřív se o nich dozvěděl až náhodou z přehledů.
  try {
    await notifyAdminsAboutRefund(purchase);
  } catch (error) {
    console.error(`Refund admin notification failed for ${purchase?.id || 'unknown purchase'}:`, error);
  }
}

async function notifyAdminsAboutRefund(purchase) {
  const emailer = paymentEmailer();
  if (!emailer || !purchase) return;
  const orgId = purchase.org_id || VYS_ORG_ID;
  const { data: admins, error } = await supabase
    .from('app_profiles')
    .select('email')
    .eq('role', 'admin')
    .eq('org_id', orgId);
  if (error) throw error;
  const recipients = (admins || []).map((row) => row.email).filter(Boolean);
  if (recipients.length === 0) return;

  const { data: parent } = purchase.parent_profile_id
    ? await supabase.from('app_profiles').select('name,email').eq('id', purchase.parent_profile_id).maybeSingle()
    : { data: null };

  const brand = await emailBrandForOrg(orgId);
  const html = brandEmailHtml({
    brand,
    heading: 'Storno / refundace nákupu ⚠️',
    intro: 'Právě proběhlo storno nákupu a rodiči odešlo potvrzení o vrácení peněz.',
    rows: [
      ['Produkt', purchase.title || '—'],
      ['Dítě', purchase.participant_name || '—'],
      ['Rodič', `${parent?.name || '—'}${parent?.email ? ` · ${parent.email}` : ''}`],
      ['Částka', `${Math.round(Number(purchase.amount || 0)).toLocaleString('cs-CZ')} Kč`],
      ['Nákup', purchase.id],
      ['Kdy', new Date().toLocaleString('cs-CZ')],
    ],
    outro: 'Detail najdeš v adminu v sekci Platby.',
  });
  await emailer.sendMail({
    ...emailSenderFor(brand),
    to: recipients,
    subject: `⚠️ Storno: ${purchase.title || 'nákup'} — ${purchase.participant_name || ''}`,
    html,
  });
}

// Sends a coach an e-mail once their account is approved by an org admin.
async function sendCoachApprovalEmail(to, coachName, orgName, orgId) {
  if (!to) return;
  const emailer = paymentEmailer();
  if (!emailer) {
    console.info(`Coach approval email skipped for ${to}: SMTP is not configured.`);
    return;
  }

  const brand = await emailBrandForOrg(orgId);
  const org = orgName || brand.shortName;
  const appLabel = brand.isVys ? 'aplikaci Team VYS' : 'aplikaci na app.aplikacevys.cz';
  const subject = `Trenérský účet schválen — ${org}`;
  const lines = [
    `Dobrý den${coachName ? ` ${coachName}` : ''},`,
    '',
    `váš trenérský účet u organizace ${org} byl schválen.`,
    'Nyní se můžete přihlásit do aplikace a začít trénovat.',
    '',
    `Přihlášení: otevřete ${appLabel} a přihlaste se svým e-mailem a heslem.`,
    '',
    `Děkujeme, ${org}`,
  ];

  await emailer.sendMail({
    ...emailSenderFor(brand),
    to,
    subject,
    text: lines.join('\n'),
    html: `<p>Dobrý den${coachName ? ` ${escapeHtml(coachName)}` : ''},</p>`
      + `<p>váš trenérský účet u organizace <strong>${escapeHtml(org)}</strong> byl schválen.</p>`
      + `<p>Nyní se můžete přihlásit do aplikace a začít trénovat — otevřete ${appLabel} a přihlaste se svým e-mailem a heslem.</p>`
      + `<p>Děkujeme,<br>${escapeHtml(org)}</p>`,
  });
}

async function safelySendCoachApprovalEmail(to, coachName, orgName, orgId) {
  try {
    await sendCoachApprovalEmail(to, coachName, orgName, orgId);
  } catch (error) {
    console.error(`Coach approval email failed for ${to || 'unknown coach'}:`, error);
  }
}

// Nudges a coach to finish Stripe onboarding. Deliberately does NOT carry the
// account link: those expire in minutes, so the coach starts a fresh one from
// the app instead.
async function sendCoachStripeOnboardingEmail(to, coachName, orgName, orgId) {
  if (!to) return;
  const emailer = paymentEmailer();
  if (!emailer) {
    console.info(`Coach Stripe onboarding email skipped for ${to}: SMTP is not configured.`);
    return;
  }

  const brand = await emailBrandForOrg(orgId);
  const org = orgName || brand.shortName;
  const appLabel = brand.isVys ? 'aplikaci Team VYS' : 'aplikaci na app.aplikacevys.cz';
  const subject = `Nastavte si výplaty — ${org}`;
  const lines = [
    `Dobrý den${coachName ? ` ${coachName}` : ''},`,
    '',
    `abychom vám mohli posílat výplaty, potřebujeme od vás propojení s platební bránou Stripe.`,
    '',
    'Co udělat (zabere to pár minut):',
    `1. Otevřete ${appLabel} a přihlaste se.`,
    '2. Dole vpravo klepněte na Profil.',
    '3. Najděte kartu „Výplaty přes Stripe" a klepněte na „Nastavit výplaty".',
    '4. Otevře se stránka Stripe — vyplňte své údaje a číslo bankovního účtu.',
    '',
    'Připravte si doklad totožnosti, Stripe si ho může vyžádat k ověření.',
    'Nastavení děláte jen jednou, další výplaty už chodí automaticky.',
    '',
    `Děkujeme, ${org}`,
  ];

  await emailer.sendMail({
    ...emailSenderFor(brand),
    to,
    subject,
    text: lines.join('\n'),
    html: `<p>Dobrý den${coachName ? ` ${escapeHtml(coachName)}` : ''},</p>`
      + `<p>abychom vám mohli posílat výplaty, potřebujeme od vás propojení s platební bránou <strong>Stripe</strong>.</p>`
      + `<p><strong>Co udělat</strong> (zabere to pár minut):</p>`
      + `<ol><li>Otevřete ${appLabel} a přihlaste se.</li>`
      + `<li>Dole vpravo klepněte na <strong>Profil</strong>.</li>`
      + `<li>Najděte kartu <strong>„Výplaty přes Stripe"</strong> a klepněte na <strong>„Nastavit výplaty"</strong>.</li>`
      + `<li>Otevře se stránka Stripe — vyplňte své údaje a číslo bankovního účtu.</li></ol>`
      + `<p>Připravte si doklad totožnosti, Stripe si ho může vyžádat k ověření. Nastavení děláte jen jednou, další výplaty už chodí automaticky.</p>`
      + `<p>Děkujeme,<br>${escapeHtml(org)}</p>`,
  });
}

async function safelySendCoachStripeOnboardingEmail(to, coachName, orgName, orgId) {
  try {
    await sendCoachStripeOnboardingEmail(to, coachName, orgName, orgId);
  } catch (error) {
    console.error(`Coach Stripe onboarding email failed for ${to || 'unknown coach'}:`, error);
  }
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isWorkshopProduct(product) {
  return normalizeActivityType(product?.type) === 'Workshop';
}

function parseProductDate(value) {
  const text = String(value || '').trim();
  if (!text) return null;

  const isoMatch = /(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (isoMatch) return new Date(Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3])));

  const czechMatch = /(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/.exec(text);
  if (czechMatch) return new Date(Date.UTC(Number(czechMatch[3]), Number(czechMatch[2]) - 1, Number(czechMatch[1])));

  return null;
}

function workshopEventDate(product) {
  return parseProductDate(product?.event_date) || parseProductDate(product?.primary_meta) || parseProductDate(product?.expires_at);
}

/** Poslední den z textu termínu („14. – 15. 12. 2026 · 10:00 – 13:00" → 2026-12-15). */
function lastDayInText(value) {
  const text = String(value || '');
  const days = [
    ...Array.from(text.matchAll(/\d{4}-\d{2}-\d{2}/g), ([iso]) => iso),
    ...Array.from(text.matchAll(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/g), ([, day, month, year]) => `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`),
  ].sort();
  return days[days.length - 1] || '';
}

// Termín, který si nákup odnese na vstupenku, do e-mailu a do potvrzení. Admin ho
// u workshopu ukládá jen do primary_meta; event_date a expires_at nechává prázdné.
function purchaseTerm(product) {
  const isWorkshop = isWorkshopProduct(product);
  // Tábor založený v adminu má termín („1. turnus · 13. 7. – 17. 7. 2027") taky jen v primary_meta.
  const fromMeta = isWorkshop || (isCampType(product.type) && /\d{1,2}\.\s*\d{1,2}\./.test(String(product.primary_meta || '')));
  return {
    event_date: product.event_date || (fromMeta ? product.primary_meta : '') || '',
    expires_at: product.expires_at || (fromMeta ? lastDayInText(product.event_date || product.primary_meta) : '') || '',
  };
}

function workshopPurchaseGate(product, interestCount) {
  if (!isWorkshopProduct(product)) return { canPurchase: true, interestCount };

  // Vstupenky se prodávají hned po zveřejnění workshopu (rozhodnutí 27. 11. 2026).
  // Dřívější pravidlo „až při 9 zájemcích nebo 2 dny před termínem" je zrušené —
  // workshop s vypsaným datem a místem by jinak dva týdny nešel koupit.
  // Zavřeno je jen při sběru zájmu (interest_mode) a po termínu.
  const eventDate = workshopEventDate(product);
  const isOver = eventDate ? Date.now() > eventDate.getTime() + MS_PER_DAY : false;
  const collectingInterest = product?.interest_mode === true;

  return {
    canPurchase: !collectingInterest && !isOver,
    interestCount,
    threshold: WORKSHOP_INTEREST_THRESHOLD,
    isOver,
    collectingInterest,
    eventDate: eventDate ? eventDate.toISOString().slice(0, 10) : null,
  };
}

async function countWorkshopInterests(productId) {
  const { data, error } = await supabase
    .from('workshop_interests')
    .select('id,parent_profile_id,participant_id,participant_name')
    .eq('product_id', productId);

  if (error) throw error;

  const participants = new Set();
  for (const interest of data || []) {
    if (isDemoAdminRecord(interest.id, interest.parent_profile_id, interest.participant_id, interest.participant_name)) continue;
    participants.add(interest.participant_id || normalizeAdminSeedText(interest.participant_name) || interest.id);
  }

  return participants.size;
}

function purchaseRowFromPaymentIntent(paymentIntent, metadata, status = 'Čeká na platbu') {
  const amount = Number(metadata.amount || Math.round((paymentIntent.amount || 0) / 100));

  return {
    id: `stripe-pi-${paymentIntent.id}`,
    org_id: optionalString(metadata.org_id) || VYS_ORG_ID,
    parent_profile_id: optionalString(metadata.parent_profile_id),
    product_id: requiredString(metadata.product_id, 'product metadata'),
    participant_id: requiredString(metadata.participant_id, 'participant metadata'),
    participant_name: requiredString(metadata.participant_name, 'participantName metadata'),
    type: requiredString(metadata.type, 'type metadata'),
    title: requiredString(metadata.title, 'title metadata'),
    amount,
    original_amount: Number(metadata.original_amount || amount),
    discount_code: optionalString(metadata.discount_code),
    discount_percent: metadata.discount_percent ? Number(metadata.discount_percent) : null,
    discount_amount: metadata.discount_amount ? Number(metadata.discount_amount) : 0,
    price_label: metadata.price_label || `${amount} Kč`,
    place: requiredString(metadata.place, 'place metadata'),
    status,
    paid_at: status === 'Zaplaceno' ? new Date().toLocaleDateString('cs-CZ') : 'Čeká na zaplacení',
    event_date: metadata.event_date || null,
    expires_at: metadata.expires_at || null,
    training_days: metadata.training_days ? String(metadata.training_days).split(',').filter(Boolean) : null,
    stripe_payment_intent_id: paymentIntent.id,
  };
}

// ── Meta Conversions API: server-side Purchase (docs/zadani-meta-pixel-ga4.md).
// event_id = payment intent id — appka posílá browser Purchase se stejným id,
// Meta je dedupuje. Bez tokenu v env je to no-op; chyba nikdy neshodí webhook.
const META_PIXEL_ID = '1729085625407355';
// Jen se souhlasem z cookie lišty webové appky (`ad_consent` v metadatech platby). Platba z telefonu,
// ze starší appky nebo po odmítnutí ho nemá a Metě se neposílá nic — slibují to zásady ochrany údajů.
async function safelySendMetaPurchaseEvent(purchase, receiptEmail, metadata) {
  try {
    if (metadata?.ad_consent !== '1') return;
    const token = process.env.META_CAPI_ACCESS_TOKEN;
    if (!token || !purchase?.stripe_payment_intent_id) return;
    // Pixel patří Team VYS — nákupy rodičů jiných klubů do něj neposíláme.
    if (purchase.org_id && purchase.org_id !== VYS_ORG_ID) return;
    const userData = {};
    const email = String(receiptEmail || '').trim().toLowerCase();
    if (email) userData.em = [crypto.createHash('sha256').update(email).digest('hex')];
    const body = {
      data: [{
        event_name: 'Purchase',
        event_time: Math.floor(Date.now() / 1000),
        event_id: purchase.stripe_payment_intent_id,
        action_source: 'website',
        event_source_url: 'https://app.aplikacevys.cz',
        user_data: userData,
        custom_data: {
          currency: 'CZK',
          value: Number(purchase.amount) || 0,
          content_ids: [purchase.product_id],
          content_type: 'product',
        },
      }],
    };
    const response = await fetch(`https://graph.facebook.com/v21.0/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) console.error('Meta CAPI purchase failed:', response.status, await response.text().catch(() => ''));
  } catch (error) {
    console.error('Meta CAPI purchase error:', error?.message || error);
  }
}

async function finalizePaymentIntent(paymentIntent, { sourceOrgId = null } = {}) {
  requireServices();

  if (paymentIntent.status !== 'succeeded') throw new Error('Stripe payment is not paid yet.');

  const metadata = { ...(paymentIntent.metadata || {}) };
  // Platba z připojeného účtu klubu: organizaci bereme z účtu, ne z metadat,
  // a nákup musí patřit k produktu (dítěti) téhož klubu.
  if (sourceOrgId && sourceOrgId !== VYS_ORG_ID) {
    if (metadata.gift_voucher_purchase === '1' || metadata.sms_credit === '1') throw httpError('Tahle platba nepatří klubu.', 403);
    await assertConnectPaymentOrg(sourceOrgId, metadata.nfc_fee === '1' ? { participantId: metadata.participant_id } : { productId: metadata.product_id });
    metadata.org_id = sourceOrgId;
    paymentIntent = { ...paymentIntent, metadata };
  }
  // NFC card fee has a synthetic product — it must never hit the generic
  // side-effects path (getProduct would throw on 'nfc-card-fee').
  if (metadata.nfc_fee === '1') return finalizeNfcFeePayment(paymentIntent);
  // Nákup dárkového poukazu — není to nákup kroužku, nemá dítě ani produkt.
  if (metadata.gift_voucher_purchase === '1') return finalizeGiftVoucherPurchase(paymentIntent);
  // Klub si dokoupil SMS kredit — není to nákup rodiče, jen připsání do knihy.
  if (metadata.sms_credit === '1') return finalizeSmsCreditPurchase(paymentIntent);

  const row = purchaseRowFromPaymentIntent(paymentIntent, metadata, 'Zaplaceno');
  const { data: existingPurchase, error: existingPurchaseError } = await supabase
    .from('parent_purchases')
    .select('status')
    .eq('id', row.id)
    .maybeSingle();

  if (existingPurchaseError) throw existingPurchaseError;

  const { data, error } = await supabase
    .from('parent_purchases')
    .upsert(row, { onConflict: 'id' })
    .select()
    .single();

  if (error) throw error;
  await syncPaidPurchaseSideEffects(data);
  await applyExtraPlacesFromMetadata(data, metadata);
  // Výhra z automatu: zaplacením se slevový poukaz spotřebuje (jednorázový).
  if (metadata.discount_voucher_id) {
    await supabase
      .from('game_vouchers')
      .update({ status: 'used', used_at: new Date().toISOString(), used_note: `platba ${row.id}` })
      .eq('id', metadata.discount_voucher_id)
      .eq('status', 'active');
  }
  // Dárkový poukaz je taky jednorázový — zaplacením se spotřebuje.
  if (metadata.gift_voucher_id) {
    await supabase
      .from('gift_vouchers')
      .update({
        status: 'redeemed',
        redeemed_at: new Date().toISOString(),
        redeemed_purchase_id: row.id,
        redeemed_by_profile_id: row.parent_profile_id || null,
      })
      .eq('id', metadata.gift_voucher_id)
      .eq('status', 'active');
  }
  if (existingPurchase?.status !== 'Zaplaceno') {
    await safelySendPaymentConfirmationEmail(data, metadata.receipt_email || paymentIntent.receipt_email);
    await safelySendMetaPurchaseEvent(data, metadata.receipt_email || paymentIntent.receipt_email, metadata);
  }
  return data;
}

async function markPaymentIntentFailed(paymentIntent) {
  requireServices();

  const { error } = await supabase
    .from('parent_purchases')
    .update({ status: 'Platba selhala', paid_at: 'Platba se nepovedla' })
    .eq('stripe_payment_intent_id', paymentIntent.id);

  if (error) throw error;
}

// Refundace provedená ručně ve Stripe dashboardu (admin) se musí propsat do DB,
// jinak nákup zůstane "Zaplaceno" a permanentka dál platí. Řeší jen PLNOU
// refundaci — částečnou vratku necháváme na ručním posouzení.
async function handleChargeRefunded(charge) {
  requireServices();

  const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
  if (!paymentIntentId) return;
  const fullyRefunded = Number(charge.amount_refunded || 0) >= Number(charge.amount || 0);
  if (!fullyRefunded) {
    console.info(`charge.refunded ${charge.id}: partial refund (${charge.amount_refunded}/${charge.amount}), leaving purchase untouched.`);
    return;
  }

  const { data: purchase, error } = await supabase
    .from('parent_purchases')
    .select('id,status,parent_profile_id,title,participant_name,amount,price_label,place,type')
    .eq('stripe_payment_intent_id', paymentIntentId)
    .maybeSingle();
  if (error) throw error;
  if (!purchase) {
    console.info(`charge.refunded ${charge.id}: no purchase for ${paymentIntentId}, nothing to sync.`);
    return;
  }
  if (purchase.status === 'Stornováno') return; // už synchronizováno (např. app storno)

  await supabase.from('parent_purchases').update({ status: 'Stornováno', paid_at: 'Stornováno' }).eq('id', purchase.id);
  await supabase.from('digital_passes').delete().eq('purchase_id', purchase.id);
  await supabase.from('parent_payments').update({ status: 'refunded' }).ilike('id', `%${paymentIntentId}%`);
  await safelySendRefundConfirmationEmail(purchase, charge.billing_details?.email || charge.receipt_email || undefined);
  console.info(`charge.refunded ${charge.id}: purchase ${purchase.id} marked Stornováno.`);
}

// --- NFC card deposit ---------------------------------------------------------
// Coach issues an NFC card with the pass; when the pass runs out (10/10 used or
// expired) and no new one is bought, a return countdown starts. After the org's
// deadline the parent can (and must) pay the deposit fee via Stripe. A lost card
// is payable immediately. All state lives on participants.nfc_card_*.

const NFC_FEE_PRODUCT_ID = 'nfc-card-fee';
const NFC_FEE_TITLE = 'Poplatek za nevrácenou NFC kartičku';
const NFC_FEE_TITLE_LOST = 'Poplatek za ztracenou NFC kartičku';

// Pass dates are stored as text in multiple formats (ISO, 'd.m.yyyy'); parse
// defensively and treat unparseable values as "no expiry".
function parseFlexibleDate(value) {
  const text = optionalString(value);
  if (!text) return null;
  const czech = text.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/);
  if (czech) return new Date(Number(czech[3]), Number(czech[2]) - 1, Number(czech[1]), 23, 59, 59);
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Den z data zápisu docházky. Trenérská appka do něj dává úzké nezlomitelné mezery
// („14.\u202f12.\u202f2026“), koordinátor ho píše ručně, takže porovnávat text nejde.
function czechDateParts(value) {
  const match = String(value ?? '').replace(/[\s\u00a0\u202f]+/g, ' ').match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  return match ? { day: Number(match[1]), month: Number(match[2]), year: Number(match[3]) } : null;
}

// Co už má trenér ten den na tom místě zapsané. Datum se porovnává po částech: zápisy z iPhonu
// v něm mají nezlomitelné mezery, takže by je dotaz na přesný text nenašel.
async function coachRecordsOnDay(coachId, place, { day, month, year }) {
  const { data, error } = await supabase
    .from('coach_attendance_records')
    .select('date_text,duration_hours')
    .eq('coach_id', coachId)
    .eq('place', place);
  if (error) throw error;
  return (data || []).filter((record) => {
    const parts = czechDateParts(record.date_text);
    return parts && parts.day === day && parts.month === month && parts.year === year;
  });
}

async function nfcOrgSettings(orgId) {
  const { data, error } = await supabase
    .from('organizations')
    .select('id,name,nfc_deposit_enabled,nfc_return_deadline_days,nfc_deposit_fee,org_type,feature_flags')
    .eq('id', orgId || VYS_ORG_ID)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// Lístek na workshop nebo tábor leží ve stejné tabulce jako permanentky, ale na kroužek s ním jít nejde:
// nepočítá se mezi vstupy a docházka ho neodečítá. V databázi to hlídají i funkce pro docházku.
function isTicketPass(pass) {
  return pass.pass_kind === 'workshop' || pass.pass_kind === 'camp';
}

const ENGLISH_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// Den posledního vstupu na permanentce jako YYYY-MM-DD. Sken i ruční zápis ho v databázi píšou
// anglicky („Tuesday 15. December 2026 17:36“), zpětný zápis česky („15. 12. 2026 (zpětný zápis)“).
function passScanDayKey(value) {
  const text = String(value ?? '').replace(/[\s\u00a0\u202f]+/g, ' ');
  const pad = (number) => String(number).padStart(2, '0');
  const czech = czechDateParts(text);
  if (czech) return `${czech.year}-${pad(czech.month)}-${pad(czech.day)}`;
  const english = text.match(/(\d{1,2})\. ([A-Za-z]+) (\d{4})/);
  const month = english ? ENGLISH_MONTHS.indexOf(english[2].toLowerCase()) : -1;
  return month < 0 ? null : `${english[3]}-${pad(month + 1)}-${pad(english[1])}`;
}

async function participantHasActiveCoursePass(participantId) {
  const { data, error } = await supabase
    .from('digital_passes')
    .select('total_entries,used_entries,expires_at,pass_kind,nfc_chip_id')
    .eq('participant_id', participantId);
  if (error) throw error;

  return (data || []).some((pass) => {
    const expiry = parseFlexibleDate(pass.expires_at);
    const expired = expiry ? expiry.getTime() < Date.now() : false;
    if (pass.pass_kind === 'membership') return !expired;
    const isCoursePass = pass.pass_kind
      ? pass.pass_kind === 'course'
      : String(pass.nfc_chip_id || '').startsWith('NFC');
    if (!isCoursePass) return false;
    const entriesLeft = Number(pass.total_entries || 0) - Number(pass.used_entries || 0) > 0;
    return entriesLeft && !expired;
  });
}

// Computes (and lazily persists) the card + countdown state for a participant.
// The countdown anchor is written the first time the server sees "card issued
// and no active pass" and cleared again when a new active pass shows up, so a
// new purchase automatically resets the countdown.
async function nfcCardStateForParticipant(participantId, { notify = true } = {}) {
  const { data: participant, error } = await supabase
    .from('participants')
    .select('id,org_id,first_name,last_name,parent_profile_id,nfc_card_status,nfc_card_issued_at,nfc_card_returned_at,nfc_fee_paid_at,nfc_return_countdown_started_at')
    .eq('id', participantId)
    .maybeSingle();
  if (error) throw error;
  if (!participant) throw httpError('Účastník nenalezen.', 404);

  const org = await nfcOrgSettings(participant.org_id);
  // Vypnutý modul NFC kartičky = jako vypnutá záloha: žádný odpočet, žádné
  // automatické zprávy rodičům, žádný poplatek a rodič kartičku v appce nevidí
  // (i ve starších buildech). Data kartiček zůstávají beze změny.
  const enabled = Boolean(org?.nfc_deposit_enabled) && orgModuleFlag(org, 'module_nfc');
  const deadlineDays = Math.max(1, Number(org?.nfc_return_deadline_days || 14));
  const fee = Math.max(0, Math.round(Number(org?.nfc_deposit_fee ?? 100)));

  let countdownStartedAt = participant.nfc_return_countdown_started_at;
  let countdown = null;

  if (enabled && participant.nfc_card_status === 'issued') {
    const hasActivePass = await participantHasActiveCoursePass(participantId);

    if (hasActivePass && countdownStartedAt) {
      const { error: clearError } = await supabase
        .from('participants')
        .update({ nfc_return_countdown_started_at: null })
        .eq('id', participantId);
      if (clearError) throw clearError;
      countdownStartedAt = null;
    } else if (!hasActivePass && !countdownStartedAt) {
      countdownStartedAt = new Date().toISOString();
      const { error: startError } = await supabase
        .from('participants')
        .update({ nfc_return_countdown_started_at: countdownStartedAt })
        .eq('id', participantId);
      if (startError) throw startError;
    }

    if (countdownStartedAt) {
      const startedMs = new Date(countdownStartedAt).getTime();
      const dueMs = startedMs + deadlineDays * 24 * 60 * 60 * 1000;
      const msLeft = dueMs - Date.now();
      countdown = {
        startedAt: new Date(startedMs).toISOString(),
        dueAt: new Date(dueMs).toISOString(),
        daysLeft: Math.max(0, Math.ceil(msLeft / (24 * 60 * 60 * 1000))),
        overdue: msLeft <= 0,
      };

      if (notify) {
        const dueDateText = new Date(dueMs).toLocaleDateString('cs-CZ', { timeZone: 'Europe/Prague' });
        const firstName = String(participant.first_name || '').trim() || 'Dítě';
        // Jen čerstvé události (do 7 dní) — staré cykly z doby, kdy zprávy kvůli
        // chybě vůbec neodcházely, rodičům dodatečně nesypeme.
        if (Date.now() - startedMs <= NFC_AUTO_MESSAGE_MAX_AGE_MS) {
          await sendNfcAutoMessage(
            participant, org, 'auto-countdown', countdownStartedAt,
            `Permanentka skončila – ${firstName}`,
            `Vraťte prosím NFC kartičku trenérovi na tréninku do ${dueDateText}, nebo kupte novou permanentku. Jinak se platí poplatek ${fee} Kč.`,
          );
        }
        if (countdown.overdue && Date.now() - dueMs <= NFC_AUTO_MESSAGE_MAX_AGE_MS) {
          await sendNfcAutoMessage(
            participant, org, 'auto-overdue', countdownStartedAt,
            `Nevrácená NFC kartička – ${firstName}`,
            `Lhůta na vrácení kartičky vypršela ${dueDateText}. Vraťte ji prosím trenérovi na nejbližším tréninku, nebo v aplikaci v sekci Děti zaplaťte poplatek ${fee} Kč kartou.`,
          );
        }
      }
    }
  }

  const canPayFee = enabled && fee > 0 && (
    participant.nfc_card_status === 'lost'
    || (participant.nfc_card_status === 'issued' && Boolean(countdown?.overdue))
  );

  return { participant, org, enabled, deadlineDays, fee, countdown, canPayFee, status: participant.nfc_card_status };
}

const NFC_AUTO_MESSAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Podpis zpráv rodičům: „Team VYS s.r.o." → „Team VYS" (právní forma do zprávy nepatří).
function orgSignatureName(name) {
  const cleaned = String(name || '').replace(/,?\s+(spol\.\s*s\s*r\.\s*o\.|s\.\s*r\.\s*o\.|z\.\s*s\.|z\.\s*ú\.|a\.\s*s\.|o\.\s*p\.\s*s\.)\s*$/i, '').trim();
  return cleaned || 'Team VYS';
}

// Zpráva jednomu rodiči do zvonečku v aplikaci (stejné tabulky jako hromadné
// zprávy z adminu, takže je vidět i v historii Zpráv). Vrací id broadcastu.
async function deliverParentInboxMessage({ orgId, parentProfileId, senderId = null, senderName, title, body }) {
  const nowIso = new Date().toISOString();
  const { data: broadcast, error } = await supabase
    .from('parent_broadcasts')
    .insert({
      org_id: orgId,
      sender_id: senderId,
      sender_name: senderName,
      title,
      body,
      audience: 'selected',
      recipient_count: 1,
      created_at: nowIso,
    })
    .select('id')
    .single();
  if (error) throw error;

  const { error: recipientError } = await supabase.from('parent_broadcast_recipients').insert({
    broadcast_id: broadcast.id,
    org_id: orgId,
    parent_profile_id: parentProfileId,
    title,
    body,
    sender_name: senderName,
    created_at: nowIso,
  });
  if (recipientError) {
    await supabase.from('parent_broadcasts').delete().eq('id', broadcast.id);
    throw recipientError;
  }
  return broadcast.id;
}

// Automatická zpráva rodiči o kartičce (začátek odpočtu / vypršení lhůty) do
// zvonečku v aplikaci. Záznam v nfc_fee_reminders má deterministické id na cyklus
// odpočtu a zakládá se PŘED odesláním → každá zpráva odejde jen jednou; když
// odeslání selže, záznam se smaže a zkusí se to při dalším otevření appky.
// Push ne: sem server jde jen ve chvíli, kdy má rodič appku otevřenou.
// (Do 4. 12. 2026 se to zapisovalo do parent_notifications s method 'NFC kartička',
// které check constraint odmítal — rodičům nepřišla ani jedna zpráva.)
async function sendNfcAutoMessage(participant, org, kind, countdownStartedAt, title, body) {
  if (!participant.parent_profile_id) return;
  const orgId = participant.org_id || VYS_ORG_ID;
  const cycleKey = String(countdownStartedAt || '').slice(0, 10) || 'cycle';
  const id = `${kind}-${participant.id}-${cycleKey}`;
  try {
    const { data: claimed, error: claimError } = await supabase
      .from('nfc_fee_reminders')
      .upsert({
        id,
        org_id: orgId,
        participant_id: participant.id,
        parent_profile_id: participant.parent_profile_id,
        kind,
      }, { onConflict: 'id', ignoreDuplicates: true })
      .select('id');
    if (claimError) throw claimError;
    if (!claimed || claimed.length === 0) return;

    try {
      const broadcastId = await deliverParentInboxMessage({
        orgId,
        parentProfileId: participant.parent_profile_id,
        senderName: orgSignatureName(org?.name),
        title,
        body,
      });
      await supabase.from('nfc_fee_reminders').update({ broadcast_id: broadcastId }).eq('id', id);
    } catch (deliveryError) {
      await supabase.from('nfc_fee_reminders').delete().eq('id', id);
      throw deliveryError;
    }
  } catch (error) {
    console.error('NFC auto message failed:', error);
  }
}

// Webhook path for the NFC deposit fee. Skips the generic purchase side effects
// (synthetic product), records the purchase + payment history row, and flips
// the participant's card state to fee_paid.
/** PDF poukazu: Davidova grafika přes celou stránku + dotištěný kód do pole „zadej:". */
async function giftVoucherPdf({ code, entries, recipientName, giftMessage }) {
  const PDFDocument = require('pdfkit');
  const path = require('path');
  const fontRegular = path.join(__dirname, 'assets/fonts/Inter-Regular.ttf');
  const fontBold = path.join(__dirname, 'assets/fonts/Inter-Bold.ttf');
  const artwork = path.join(__dirname, 'assets/poukaz-pozadi.png');

  // A5 na šířku — poukaz má poměr 3:2, vytiskne se na A4 bez ztráty.
  const doc = new PDFDocument({ size: [595.28, 419.53], margin: 0, font: fontRegular, info: { Title: 'Dárkový poukaz Team VYS' } });
  doc.registerFont('regular', fontRegular);
  doc.registerFont('bold', fontBold);

  const W = 595.28;
  const H = 419.53;
  doc.image(artwork, 0, 0, { width: W, height: H });

  // Pole „zadej:" je v grafice zhruba v 82 % výšky, vpravo od popisku.
  doc.font('bold').fontSize(21).fillColor('#2A0A52');
  doc.text(code, W * 0.315, H * 0.805, { width: W * 0.55, align: 'center' });

  // Druhá strana: komu, vzkaz a návod k uplatnění.
  doc.addPage({ size: [595.28, 419.53], margin: 44 });
  doc.font('bold').fontSize(19).fillColor('#140E26').text('Dárkový poukaz Team VYS', { align: 'left' });
  doc.moveDown(0.3);
  doc.font('regular').fontSize(12).fillColor('#3F3A52')
    .text(`Permanentka na ${entries} vstupů do parkour kroužku — platí v kterémkoliv našem městě.`);
  doc.moveDown(0.8);
  if (recipientName) {
    doc.font('bold').fontSize(13).fillColor('#140E26').text(`Pro: ${recipientName}`);
    doc.moveDown(0.3);
  }
  if (giftMessage) {
    doc.font('regular').fontSize(12).fillColor('#3F3A52').text(`„${giftMessage}"`, { width: 500 });
    doc.moveDown(0.8);
  }
  doc.font('bold').fontSize(13).fillColor('#140E26').text('Jak poukaz uplatnit');
  doc.moveDown(0.3);
  doc.font('regular').fontSize(12).fillColor('#3F3A52').list([
    'Stáhněte si aplikaci Team VYS nebo otevřete app.aplikacevys.cz',
    'Vyberte kroužek ve svém městě a dítě, které bude chodit',
    `U platby zadejte kód ${code} a potvrďte`,
    'Permanentka se připíše, poukaz tím je vyčerpaný',
  ], { bulletRadius: 2, textIndent: 12 });
  doc.moveDown(0.8);
  doc.font('regular').fontSize(10).fillColor('#8B86A0')
    .text('Poukaz lze uplatnit jednou. Team VYS s.r.o. · info@teamvys.cz · teamvys.cz');

  doc.end();
  const chunks = [];
  for await (const chunk of doc) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Po zaplacení poukazu: vygeneruj kód, ulož a pošli kupujícímu PDF e-mailem. */
async function finalizeGiftVoucherPurchase(paymentIntent) {
  requireServices();
  const metadata = paymentIntent.metadata || {};
  const entries = Number(metadata.gift_entries) === 15 ? 15 : 10;
  const amount = Math.round(Number(metadata.amount) || 0);
  const buyerEmail = optionalString(metadata.buyer_email) || paymentIntent.receipt_email || null;

  // Idempotence: stejný payment intent nesmí vyrobit druhý poukaz.
  const { data: existing } = await supabase
    .from('gift_vouchers')
    .select('id,code,delivered_at')
    .eq('stripe_payment_intent_id', paymentIntent.id)
    .maybeSingle();
  let voucher = existing;

  if (!voucher) {
    let code = giftVoucherCode();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { data: clash } = await supabase.from('gift_vouchers').select('id').eq('code', code).maybeSingle();
      if (!clash) break;
      code = giftVoucherCode();
    }
    const { data: inserted, error } = await supabase
      .from('gift_vouchers')
      .insert({
        code,
        org_id: VYS_ORG_ID,
        entries,
        amount_czk: amount,
        status: 'active',
        buyer_email: buyerEmail,
        buyer_name: optionalString(metadata.buyer_name) || null,
        recipient_name: optionalString(metadata.recipient_name) || null,
        gift_message: optionalString(metadata.gift_message) || null,
        stripe_payment_intent_id: paymentIntent.id,
      })
      .select('id,code,delivered_at')
      .single();
    if (error) throw error;
    voucher = inserted;
  }

  if (voucher.delivered_at || !buyerEmail) return voucher;

  await sendGiftVoucherEmail(voucher.id, {
    code: voucher.code,
    entries,
    amount,
    email: buyerEmail,
    recipientName: optionalString(metadata.recipient_name),
    giftMessage: optionalString(metadata.gift_message),
  });
  return voucher;
}

/** Pošle poukaz e-mailem s PDF přílohou a označí ho jako doručený. */
async function sendGiftVoucherEmail(voucherId, { code, entries, amount, email, recipientName, giftMessage }) {
  const emailer = paymentEmailer();
  if (!emailer) {
    console.error('Gift voucher: SMTP není nakonfigurované, poukaz', code);
    return false;
  }

  const pdf = await giftVoucherPdf({ code, entries, recipientName, giftMessage });
  const html = brandEmailHtml({
    heading: 'Dárkový poukaz je připravený 🎁',
    intro: `V příloze najdete poukaz na permanentku (${entries} vstupů) k vytištění nebo přeposlání.`,
    rows: [
      ['Kód poukazu', code],
      ['Hodnota', `${entries} vstupů · ${Number(amount || 0).toLocaleString('cs-CZ')} Kč`],
      ['Platnost', 'bez omezení, uplatnit lze jednou'],
    ],
    outro: 'Obdarovaný zadá kód v aplikaci, vybere si město i dítě a permanentka mu naskočí zdarma.',
  });

  try {
    await emailer.sendMail({
      from: smtpFrom,
      to: email,
      subject: `Dárkový poukaz Team VYS — kód ${code}`,
      html,
      attachments: [{ filename: `darkovy-poukaz-${code}.pdf`, content: pdf }],
    });
    await supabase.from('gift_vouchers').update({ delivered_at: new Date().toISOString() }).eq('id', voucherId);
    return true;
  } catch (mailError) {
    console.error('Gift voucher e-mail selhal:', mailError?.message || mailError);
    return false;
  }
}

async function finalizeNfcFeePayment(paymentIntent) {
  const metadata = paymentIntent.metadata || {};
  const row = purchaseRowFromPaymentIntent(paymentIntent, metadata, 'Zaplaceno');

  const { data: existingPurchase, error: existingPurchaseError } = await supabase
    .from('parent_purchases')
    .select('status')
    .eq('id', row.id)
    .maybeSingle();
  if (existingPurchaseError) throw existingPurchaseError;

  const { data, error } = await supabase
    .from('parent_purchases')
    .upsert(row, { onConflict: 'id' })
    .select()
    .single();
  if (error) throw error;

  const { error: participantError } = await supabase
    .from('participants')
    .update({
      nfc_card_status: 'fee_paid',
      nfc_fee_paid_at: new Date().toISOString(),
      nfc_fee_payment_intent_id: paymentIntent.id,
      nfc_return_countdown_started_at: null,
    })
    .eq('id', row.participant_id);
  if (participantError) throw participantError;

  await syncParentPaymentForPurchase(data);

  if (existingPurchase?.status !== 'Zaplaceno') {
    await safelySendPaymentConfirmationEmail(data, metadata.receipt_email || paymentIntent.receipt_email);
  }
  return data;
}

async function createDigitalPassForPurchase(purchase, productOverride) {
  if (!purchase || !purchase.participant_id || !purchase.product_id) return;
  // Camps use name-based check-in via coach list — no QR pass needed
  if (purchase.type === 'Tábor' || purchase.type === 'Tabor') return;

  const product = productOverride || await getProduct(purchase.product_id);

  const isMembership = product?.billing_model === 'membership';
  const totalEntries = isMembership ? 0 : Number(product?.entries_total || (purchase.type === 'Kroužek' ? 10 : 1));
  const passId = `pass-${purchase.id}`;
  const passTitle = purchase.type === 'Kroužek' ? purchase.title : `${purchase.title} · ticket`;
  const chipPrefix = purchase.type === 'Kroužek' ? 'NFC' : 'QR';
  // Členství platí do pevného data (pololetí) nebo N měsíců od zaplacení — ISO, ať to SQL porovná.
  let membershipUntil = null;
  if (isMembership) {
    const fixed = parseFlexibleDate(product?.membership_valid_until);
    if (fixed) {
      membershipUntil = fixed;
    } else {
      const from = parseFlexibleDate(purchase.paid_at) || new Date();
      membershipUntil = new Date(from.getFullYear(), from.getMonth() + Math.max(1, Number(product?.membership_months) || 1), from.getDate());
    }
  }
  const membershipUntilIso = membershipUntil
    ? `${membershipUntil.getFullYear()}-${String(membershipUntil.getMonth() + 1).padStart(2, '0')}-${String(membershipUntil.getDate()).padStart(2, '0')}`
    : null;

  const { data: existingPass, error: existingPassError } = await supabase
    .from('digital_passes')
    .select('used_entries,last_scan_at,last_scan_place,nfc_chip_id')
    .eq('id', passId)
    .maybeSingle();

  if (existingPassError) throw existingPassError;

  // Opakované zpracování téže platby (retry webhooku) nesmí přepsat už spárovanou
  // kartičku zpět na zástupné ID — dítě by ji muselo párovat znovu.
  const placeholderChip = `${chipPrefix}-${purchase.participant_id.slice(0, 8).toUpperCase()}-${purchase.product_id.slice(0, 8).toUpperCase()}`;

  const { error } = await supabase
    .from('digital_passes')
    .upsert({
      id: passId,
      // DB trigger řádek založí bez klubu (výchozí = Team VYS) — tady se opraví na klub z nákupu.
      org_id: purchase.org_id || product?.org_id || VYS_ORG_ID,
      participant_id: purchase.participant_id,
      holder_name: purchase.participant_name,
      title: passTitle,
      location: purchase.place,
      nfc_chip_id: optionalString(existingPass?.nfc_chip_id) || placeholderChip,
      total_entries: totalEntries,
      used_entries: Number(existingPass?.used_entries || 0),
      last_scan_at: existingPass?.last_scan_at ?? null,
      last_scan_place: existingPass?.last_scan_place ?? purchase.place,
      ...(isMembership ? { pass_kind: 'membership', expires_at: membershipUntilIso } : {}),
    }, { onConflict: 'id' });

  if (error) throw error;
}

async function ensureProductCapacity(productId, participantId = null) {
  const product = await getProduct(productId);

  if (product.interest_mode) {
    throw httpError('Tento kroužek zatím jen sbírá zájemce — platby se spustí, až ho publikujeme.', 409);
  }

  if (isWorkshopProduct(product)) {
    const interestCount = await countWorkshopInterests(product.id);
    const gate = workshopPurchaseGate(product, interestCount);
    if (!gate.canPurchase) {
      throw httpError(gate.isOver ? 'Tenhle workshop už proběhl, vstupenku na něj koupit nejde.' : 'Tenhle workshop zatím jen sbírá zájemce — prodej vstupenek spustíme později.', 409);
    }
  }

  if (!product.capacity_total) return product;

  const used = await countPaidProductParticipants(product);
  if (used >= Number(product.capacity_total) && !(await participantAlreadyInCourse(product, participantId))) {
    throw httpError(product.type === 'Kroužek'
      ? 'Kroužek je plně obsazený. Další permanentku si tu koupí jen děti, které do něj už chodí.'
      : 'Tohle je už plně obsazené, volné místo tu není.', 409);
  }

  return { ...product, capacity_current: used };
}

// Dítě, které do kroužku už chodí, si kupuje další permanentku. Nové místo nezabírá, takže ho plný
// kroužek pustit musí. Dřív se počítalo i ono a plný kroužek by obnovu zablokoval (17. 12. 2026).
// Chodí sem, když má zaplacený nákup téhož kroužku (10 i 15 vstupů) nebo jeho permanentku:
// převedená papírová permanentka žádný nákup nemá. Jen u kroužku, druhý lístek na tentýž
// workshop nebo tábor smysl nemá.
async function participantAlreadyInCourse(product, participantId) {
  if (!participantId || product?.type !== 'Kroužek') return false;
  const productIds = capacityProductIds(product);
  const [purchases, passes] = await Promise.all([
    supabase.from('parent_purchases').select('id').in('product_id', productIds).eq('participant_id', participantId).eq('status', 'Zaplaceno').limit(1),
    supabase.from('digital_passes').select('id,pass_kind').in('product_id', productIds).eq('participant_id', participantId),
  ]);
  if (purchases.error) throw purchases.error;
  if (passes.error) throw passes.error;
  return (purchases.data || []).length > 0 || (passes.data || []).some((pass) => !isTicketPass(pass));
}

async function syncProductCapacity(product) {
  const used = await countPaidProductParticipants(product);
  const productIds = capacityProductIds(product);

  const { error: updateError } = await supabase
    .from('products')
    .update({ capacity_current: used })
    .in('id', productIds);

  if (updateError) throw updateError;
}

function capacityProductIds(product) {
  const productId = String(product?.id || '');
  if (product?.type !== 'Kroužek') return [productId];

  const baseId = productId.endsWith('-15') ? productId.slice(0, -3) : productId;
  return [baseId, `${baseId}-15`];
}

async function countPaidProductParticipants(product) {
  const productIds = capacityProductIds(product);
  const { data, error } = await supabase
    .from('parent_purchases')
    .select('id,parent_profile_id,participant_id,participant_name')
    .in('product_id', productIds)
    .eq('status', 'Zaplaceno');

  if (error) throw error;

  const participants = new Set();
  for (const purchase of data || []) {
    if (isDemoAdminRecord(purchase.id, purchase.parent_profile_id, purchase.participant_id, purchase.participant_name)) continue;
    participants.add(purchase.participant_id || normalizeAdminSeedText(purchase.participant_name) || purchase.id);
  }

  return participants.size;
}

async function applyLiveProductCapacities(products) {
  const productList = products || [];
  const capacityProducts = productList.filter((product) => product.capacity_total);
  const workshopProducts = productList.filter(isWorkshopProduct);
  if (capacityProducts.length === 0 && workshopProducts.length === 0) return productList;

  const allProductIds = Array.from(new Set(capacityProducts.flatMap(capacityProductIds).filter(Boolean)));
  const workshopProductIds = Array.from(new Set(workshopProducts.map((product) => product.id).filter(Boolean)));
  const [purchaseResult, interestResult] = await Promise.all([
    allProductIds.length > 0
      ? supabase
        .from('parent_purchases')
        .select('id,parent_profile_id,participant_id,participant_name,product_id')
        .in('product_id', allProductIds)
        .eq('status', 'Zaplaceno')
      : Promise.resolve({ data: [], error: null }),
    workshopProductIds.length > 0
      ? supabase
        .from('workshop_interests')
        .select('id,parent_profile_id,participant_id,participant_name,product_id')
        .in('product_id', workshopProductIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (purchaseResult.error) throw purchaseResult.error;
  if (interestResult.error) throw interestResult.error;

  const participantsByProductId = new Map();
  for (const purchase of purchaseResult.data || []) {
    if (isDemoAdminRecord(purchase.id, purchase.parent_profile_id, purchase.participant_id, purchase.participant_name)) continue;
    const participantKey = purchase.participant_id || normalizeAdminSeedText(purchase.participant_name) || purchase.id;
    if (!participantsByProductId.has(purchase.product_id)) participantsByProductId.set(purchase.product_id, new Set());
    participantsByProductId.get(purchase.product_id).add(participantKey);
  }

  const interestsByProductId = new Map();
  for (const interest of interestResult.data || []) {
    if (isDemoAdminRecord(interest.id, interest.parent_profile_id, interest.participant_id, interest.participant_name)) continue;
    const participantKey = interest.participant_id || normalizeAdminSeedText(interest.participant_name) || interest.id;
    if (!interestsByProductId.has(interest.product_id)) interestsByProductId.set(interest.product_id, new Set());
    interestsByProductId.get(interest.product_id).add(participantKey);
  }

  return productList.map((product) => {
    const participants = new Set();
    if (product.capacity_total) {
      for (const productId of capacityProductIds(product)) {
        for (const participantKey of participantsByProductId.get(productId) || []) participants.add(participantKey);
      }
    }
    const interestCount = interestsByProductId.get(product.id)?.size ?? 0;
    return {
      ...product,
      capacity_current: product.capacity_total ? participants.size : product.capacity_current,
      interest_count: isWorkshopProduct(product) ? interestCount : 0,
      can_purchase: workshopPurchaseGate(product, interestCount).canPurchase,
    };
  });
}

async function syncParticipantPaidPurchases(participantId, product) {
  const { data: purchases, error } = await supabase
    .from('parent_purchases')
    .select('id,product_id,type,title,status,place,paid_at,created_at')
    .eq('participant_id', participantId)
    .eq('status', 'Zaplaceno')
    .order('created_at', { ascending: false });

  if (error) throw error;

  const activePurchases = (purchases || []).map((purchase) => ({
    purchaseId: purchase.id,
    productId: purchase.product_id,
    type: purchase.type,
    title: purchase.title,
    status: 'Aktivní',
    place: purchase.place,
    paidAt: purchase.paid_at,
  }));

  // Zaplacená vstupenka na workshop z dítěte nedělá platící dítě kroužku: jinak by u něj zmizela
  // první lekce zdarma a v přehledech svítilo „Zaplaceno", i když do kroužku nechodí.
  const hasCoursePurchase = (purchases || []).some((purchase) => normalizeActivityType(purchase.type) !== 'Workshop');
  const update = {
    active_purchases: activePurchases,
  };
  if (hasCoursePurchase) update.paid_status = 'paid';

  if (product) {
    if (product.type === 'Kroužek') update.active_course = product.place;
    const nextTraining = product.event_date || product.expires_at;
    if (nextTraining) update.next_training = nextTraining;
  }

  const { error: participantError } = await supabase
    .from('participants')
    .update(update)
    .eq('id', participantId);

  if (participantError) throw participantError;
}

async function syncParentPaymentForPurchase(purchase) {
  const { error } = await supabase
    .from('parent_payments')
    .upsert({
      id: `payment-${purchase.id}`,
      org_id: purchase.org_id || VYS_ORG_ID,
      participant_id: purchase.participant_id,
      participant_name: purchase.participant_name,
      title: purchase.title,
      amount: purchase.amount,
      due_date: purchase.paid_at,
      status: 'paid',
      stripe_ready: true,
    }, { onConflict: 'id' });

  if (error) throw error;
}

// Drží coach_sessions.enrolled v souladu s nákupy: u kroužků s více tréninkovými
// dny (Út/Čt) se dítě počítá jen do dnů, které si rodič vybral při platbě.
async function syncCoachSessionEnrollment(product) {
  if (product?.type !== 'Kroužek' || !product.city || !product.venue) return;

  const { data: sessions, error: sessionsError } = await supabase
    .from('coach_sessions')
    .select('id,day,enrolled')
    .eq('city', product.city)
    .eq('venue', product.venue);

  if (sessionsError) throw sessionsError;
  if (!sessions || sessions.length === 0) return;

  const { data: purchases, error: purchasesError } = await supabase
    .from('parent_purchases')
    .select('id,parent_profile_id,participant_id,participant_name,training_days')
    .in('product_id', capacityProductIds(product))
    .eq('status', 'Zaplaceno');

  if (purchasesError) throw purchasesError;

  for (const session of sessions) {
    const sessionDay = normalizeDayName(session.day);
    if (!sessionDay) continue;

    const participants = new Set();
    for (const purchase of purchases || []) {
      if (isDemoAdminRecord(purchase.id, purchase.parent_profile_id, purchase.participant_id, purchase.participant_name)) continue;
      const days = Array.isArray(purchase.training_days) ? purchase.training_days : null;
      if (days && days.length > 0 && !days.some((day) => normalizeDayName(day) === sessionDay)) continue;
      participants.add(purchase.participant_id || normalizeAdminSeedText(purchase.participant_name) || purchase.id);
    }

    if (Number(session.enrolled) === participants.size) continue;

    const { error: updateError } = await supabase
      .from('coach_sessions')
      .update({ enrolled: participants.size })
      .eq('id', session.id);

    if (updateError) throw updateError;
  }
}

async function syncPaidPurchaseSideEffects(purchase) {
  if (!purchase || purchase.status !== 'Zaplaceno') return;

  const product = await getProduct(purchase.product_id);
  await Promise.all([
    syncProductCapacity(product),
    syncCoachSessionEnrollment(product),
    syncParticipantPaidPurchases(purchase.participant_id, product),
    syncParentPaymentForPurchase(purchase),
    createDigitalPassForPurchase(purchase, product),
  ]);

  // New course pass resets the NFC-card return countdown immediately (don't
  // wait for the next lazy recompute on status fetch).
  if (purchase.type === 'Kroužek' && purchase.participant_id) {
    const { error: nfcResetError } = await supabase
      .from('participants')
      .update({ nfc_return_countdown_started_at: null })
      .eq('id', purchase.participant_id)
      .eq('nfc_card_status', 'issued');
    if (nfcResetError) console.error('NFC countdown reset failed:', nfcResetError);
  }
}

// Rodič si při nákupu permanentky vybral další školy ve městě — zapsat je do
// participants.extra_courses, ať jedna permanentka (a docházka) platí i tam.
// Merge, ne replace: ruční úpravy ze sekce Platby se nesmí ztratit. Hodnoty už
// prošly validací v resolveExtraPlacesSelection při vytvoření payment intentu.
async function applyExtraPlacesFromMetadata(purchase, metadata) {
  const raw = optionalString(metadata?.extra_places);
  if (!raw || purchase?.type !== 'Kroužek' || !purchase.participant_id) return;
  const places = raw.split('|').map((place) => place.trim()).filter((place) => place && place !== purchase.place);
  if (places.length === 0) return;

  try {
    const { data: participant, error } = await supabase
      .from('participants')
      .select('id, extra_courses')
      .eq('id', purchase.participant_id)
      .maybeSingle();
    if (error) throw error;
    if (!participant) return;

    const merged = [...new Set([...(participant.extra_courses || []), ...places])];
    const { error: updateError } = await supabase
      .from('participants')
      .update({ extra_courses: merged })
      .eq('id', participant.id);
    if (updateError) throw updateError;
  } catch (error) {
    // Nákup nesmí spadnout kvůli extra školám — rodič je doplní v Platbách.
    console.error('applyExtraPlacesFromMetadata failed:', error);
  }
}

// ─── Žebříček trenérů podle načtených dětí ──────────────────────────────────
// Počítá se každé dítě zapsané na tréninku (čip i ruční zápis) ze
// child_attendance_records; trenér se pozná z id session v záznamu
// (coach-session-<uuid>-…). Nejlepší trenér měsíce dostane k výplatě bonus,
// při shodě ho dostanou všichni se stejným počtem.
const ATTENDANCE_LEADERBOARD_BONUS_CZK = 300; // default, org může změnit (coach_attendance_bonus_czk)

async function orgFeatureFlags(orgId) {
  const { data, error } = await supabase
    .from('organizations')
    .select('feature_flags')
    .eq('id', orgId)
    .maybeSingle();
  if (error) throw error;
  return data?.feature_flags && typeof data.feature_flags === 'object' ? data.feature_flags : {};
}

// ── Moduly klubu (admin → Nastavení → Moduly) ──────────────────────────────
// Zrcadlo shared/feature-flags.ts (server TS neimportuje, Vercel root je server/).
// Vypnutý modul jen schová UI v adminu a v appce; data v DB zůstávají. Server
// u vypnutého modulu jen neposílá jeho notifikace (NFC upomínky, zprávy
// koordinátorů). Chybějící klíč = výchozí podle typu organizace: Team VYS má
// všechno zapnuté, nový cizí klub začíná s minimem.
const CHILD_PROFILE_FLAGS = {
  simple: { shared_mascots: false, shared_leaderboard: false, shared_game: false, shared_arenas: false, shared_attendance_quest_map: false },
  rewards: { shared_mascots: true, shared_leaderboard: true, shared_game: false, shared_arenas: false, shared_attendance_quest_map: false },
  game: { shared_mascots: true, shared_leaderboard: true, shared_game: true, shared_arenas: true, shared_attendance_quest_map: true },
};
const DEFAULT_NEW_CLUB_MODULES = { coordinators: false, nfc: false, childProfile: 'simple', camps: true, workshops: false, chat: true, freeLesson: true };

function orgModuleFlag(org, key) {
  const flags = org?.feature_flags && typeof org.feature_flags === 'object' ? org.feature_flags : {};
  if (typeof flags[key] === 'boolean') return flags[key];
  return org?.org_type !== 'external';
}

async function orgModuleEnabled(orgId, key) {
  const { data, error } = await supabase
    .from('organizations')
    .select('org_type,feature_flags')
    .eq('id', orgId || VYS_ORG_ID)
    .maybeSingle();
  if (error) throw error;
  return orgModuleFlag(data, key);
}

// Vstup z adminu nebo z registrace → očištěné moduly (neznámé hodnoty zahodí).
function parseOrgModulesInput(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const modules = {};
  for (const key of ['coordinators', 'nfc', 'camps', 'workshops', 'chat', 'freeLesson']) {
    if (typeof source[key] === 'boolean') modules[key] = source[key];
  }
  if (typeof source.childProfile === 'string' && CHILD_PROFILE_FLAGS[source.childProfile]) modules.childProfile = source.childProfile;
  return modules;
}

// Moduly → klíče feature_flags. Parkourový obsah Team VYS (participant_*,
// trainer_qr_codes, trainer_spots, trainer_leaderboard_qr_xp) tu záměrně není.
function moduleFeatureFlags(modules) {
  const patch = {};
  if (typeof modules.coordinators === 'boolean') patch.module_coordinators = modules.coordinators;
  if (typeof modules.nfc === 'boolean') patch.module_nfc = modules.nfc;
  if (modules.childProfile && CHILD_PROFILE_FLAGS[modules.childProfile]) Object.assign(patch, CHILD_PROFILE_FLAGS[modules.childProfile]);
  if (typeof modules.camps === 'boolean') patch.trainer_camps = modules.camps;
  if (typeof modules.workshops === 'boolean') patch.trainer_workshop_registration = modules.workshops;
  if (typeof modules.chat === 'boolean') patch.module_chat = modules.chat;
  if (typeof modules.freeLesson === 'boolean') patch.module_free_lesson = modules.freeLesson;
  return patch;
}

async function orgAttendanceBonusCzk(orgId) {
  const flags = await orgFeatureFlags(orgId);
  const raw = Number(flags.coach_attendance_bonus_czk);
  return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : ATTENDANCE_LEADERBOARD_BONUS_CZK;
}

function coachIdFromSessionId(sessionId) {
  const match = /^coach-session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/i.exec(String(sessionId || ''));
  return match ? match[1].toLowerCase() : null;
}

function monthBounds(monthKey) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || ''));
  const now = new Date();
  const year = match ? Number(match[1]) : now.getUTCFullYear();
  const month = match ? Number(match[2]) : now.getUTCMonth() + 1;
  const pad = (n) => String(n).padStart(2, '0');
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { key: `${year}-${pad(month)}`, periodStart: `${year}-${pad(month)}-01`, periodEnd: `${year}-${pad(month)}-${pad(lastDay)}` };
}

async function coachAttendanceLeaderboard(orgId, periodStart, periodEnd) {
  const bonusCzk = await orgAttendanceBonusCzk(orgId);
  const { data: rows, error } = await supabase
    .from('child_attendance_records')
    .select('id,session_id,attendees,created_at')
    .eq('org_id', orgId)
    .gte('created_at', `${periodStart}T00:00:00.000Z`)
    .lte('created_at', `${periodEnd}T23:59:59.999Z`);
  if (error) throw error;

  const counts = new Map();
  const lessons = new Map();
  for (const row of rows || []) {
    const coachId = coachIdFromSessionId(row.session_id);
    if (!coachId) continue;
    const children = Array.isArray(row.attendees) ? row.attendees.filter((item) => item && item.name).length : 0;
    counts.set(coachId, (counts.get(coachId) || 0) + children);
    lessons.set(coachId, (lessons.get(coachId) || 0) + 1);
  }

  const coachIds = Array.from(counts.keys());
  let profiles = [];
  let coachRows = [];
  if (coachIds.length > 0) {
    const [profilesResult, coachResult] = await Promise.all([
      supabase.from('app_profiles').select('id,name').in('id', coachIds),
      supabase.from('coach_profiles').select('id,profile_photo_url').in('id', coachIds),
    ]);
    if (profilesResult.error) throw profilesResult.error;
    if (coachResult.error) throw coachResult.error;
    profiles = profilesResult.data || [];
    coachRows = coachResult.data || [];
  }
  const nameById = new Map(profiles.map((row) => [String(row.id).toLowerCase(), row.name]));
  const photoById = new Map(coachRows.map((row) => [String(row.id).toLowerCase(), row.profile_photo_url]));

  const sorted = coachIds
    .map((coachId) => ({ coachId, name: nameById.get(coachId) || 'Trenér', photoUrl: photoById.get(coachId) || null, children: counts.get(coachId) || 0, lessons: lessons.get(coachId) || 0 }))
    .sort((a, b) => b.children - a.children || a.name.localeCompare(b.name, 'cs'));
  const top = sorted.length > 0 ? sorted[0].children : 0;

  let rank = 0;
  let previous = null;
  const entries = sorted.map((entry, index) => {
    if (entry.children !== previous) { rank = index + 1; previous = entry.children; }
    const isWinner = top > 0 && entry.children === top;
    return { ...entry, rank, isWinner, bonus: isWinner ? bonusCzk : 0 };
  });
  return { entries, bonus: bonusCzk, topCount: top };
}

async function attendanceLeaderboardBonusForCoach(coachId, periodStart, periodEnd) {
  const { data: coachProfile } = await supabase
    .from('coach_profiles')
    .select('org_id')
    .eq('id', coachId)
    .maybeSingle();
  const orgId = coachProfile?.org_id || VYS_ORG_ID;
  const { entries } = await coachAttendanceLeaderboard(orgId, periodStart, periodEnd);
  const me = entries.find((entry) => entry.coachId === String(coachId).toLowerCase());
  return me && me.isWinner ? me.bonus : 0;
}

// Veřejný žebříček (kdokoliv přihlášený v organizaci: rodič, dítě, trenér, koordinátor, admin).
app.get('/api/leaderboard/coach-attendance', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAuthenticatedProfile(request);
  const orgId = profile.org_id || VYS_ORG_ID;
  const period = monthBounds(optionalString(request.query.month));
  const board = await coachAttendanceLeaderboard(orgId, period.periodStart, period.periodEnd);
  response.json({ period, ...board });
}));

// Měsíc tréninku („YYYY-MM") z date_text („13. 11. 2026", i s úzkými mezerami
// z iPhonu); bez data v textu rozhoduje created_at.
function trainingMonthKey(dateText, createdAt) {
  const match = String(dateText || '').replace(/[\s  ]+/g, ' ').match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  if (match) return `${match[3]}-${match[2].padStart(2, '0')}`;
  return createdAt ? String(createdAt).slice(0, 7) : null;
}

// Co se trenérovi pošle za měsíc `periodKey` (4. 12. 2026). Každý záznam docházky
// si po výplatě pamatuje měsíc, ve kterém odešel (`paid_period_key`), takže:
//  • počítá se měsíc TRÉNINKU (date_text), ne den zápisu — stejně jako v adminu;
//  • záznam dopsaný zpětně do už vyplaceného měsíce odejde jako doplatek s nejbližší výplatou;
//  • nic se nezaplatí dvakrát (dřív se bralo created_at v měsíci → zpětný zápis
//    z října zapsaný v listopadu by se zaplatil znovu, případ Karolína).
// Schválené bonusy (coach_payouts.approved_bonuses) jsou celoživotní součet — k výplatě
// jde jen to, co ještě neodešlo v dřívějších výplatách (`bonus_amount`). Dřív se celý
// součet přičítal ke KAŽDÉ měsíční výplatě znovu.
async function calculateTrainerPayout(coachId, periodKey, periodStart, periodEnd) {
  const [attendanceResult, adjustmentsResult, payoutResult, transfersResult] = await Promise.all([
    supabase
      .from('coach_attendance_records')
      .select('id,amount,date_text,created_at')
      .eq('coach_id', coachId)
      .is('paid_period_key', null),
    supabase
      .from('admin_attendance_adjustments')
      .select('id,amount,date_text,created_at')
      .eq('coach_id', coachId)
      .is('paid_period_key', null),
    supabase
      .from('coach_payouts')
      .select('approved_bonuses')
      .eq('coach_id', coachId)
      .limit(1)
      .maybeSingle(),
    supabase
      .from('admin_coach_payout_transfers')
      .select('period_key,bonus_amount')
      .eq('coach_id', coachId)
      .in('status', ['paid', 'pending']),
  ]);

  if (attendanceResult.error) throw attendanceResult.error;
  if (adjustmentsResult.error) throw adjustmentsResult.error;
  if (payoutResult.error) throw payoutResult.error;
  if (transfersResult.error) throw transfersResult.error;

  const paidMonths = new Set((transfersResult.data || []).map((row) => row.period_key));
  const belongsToPayout = (row) => {
    const month = trainingMonthKey(row.date_text, row.created_at);
    if (!month) return false;
    return month === periodKey || (month < periodKey && paidMonths.has(month));
  };
  const attendance = (attendanceResult.data || []).filter(belongsToPayout);
  const adjustments = (adjustmentsResult.data || []).filter(belongsToPayout);

  const attendanceAmount = attendance.reduce((sum, record) => sum + Number(record.amount || 0), 0);
  const adjustmentAmount = adjustments.reduce((sum, record) => sum + Number(record.amount || 0), 0);
  const approvedBonuses = Number(payoutResult.data?.approved_bonuses || 0);
  const paidBonuses = (transfersResult.data || []).reduce((sum, row) => sum + Number(row.bonus_amount || 0), 0);
  const bonusAmount = Math.max(0, approvedBonuses - paidBonuses);
  // Bonus za nejvíc načtených dětí v období — přičte se automaticky, admin nic neklikne.
  const leaderboardBonus = await attendanceLeaderboardBonusForCoach(coachId, periodStart, periodEnd);

  return {
    amount: Math.round(attendanceAmount + adjustmentAmount + bonusAmount + leaderboardBonus),
    attendanceIds: attendance.map((record) => record.id),
    adjustmentIds: adjustments.map((record) => record.id),
    bonusAmount,
    leaderboardBonus,
  };
}

// Zaplacené záznamy označit měsícem výplaty — příští výplata je už nezapočte.
// Vrací tabulky, u kterých se to nepovedlo (prázdné pole = vše označené).
async function markPayoutRecordsPaid(coachId, periodKey, payout) {
  const failures = [];
  for (const [table, ids] of [['coach_attendance_records', payout.attendanceIds], ['admin_attendance_adjustments', payout.adjustmentIds]]) {
    if (ids.length === 0) continue;
    const { error } = await supabase
      .from(table)
      .update({ paid_period_key: periodKey })
      .in('id', ids)
      .is('paid_period_key', null);
    if (error) {
      console.error(`[trainer-payout] ${coachId} ${periodKey}: nepodařilo se označit ${table}`, error);
      failures.push(table);
    }
  }
  return failures;
}

app.get('/health', (_request, response) => {
  response.json({ ok: true, service: 'teamvys-api' });
});

// GET /api/parent/products — published products for the authenticated parent's orgs.
// Falls back to VYS-only when unauthenticated.
app.get('/api/parent/products', asyncRoute(async (request, response) => {
  requireServices();

  let orgIds = [VYS_ORG_ID];
  try {
    const actor = await requireParent(request);
    const { data: memberRows } = await supabase
      .from('organization_members')
      .select('org_id')
      .eq('profile_id', actor.id);
    if (Array.isArray(memberRows) && memberRows.length > 0) {
      orgIds = memberRows.map((row) => row.org_id).filter(Boolean);
    }
  } catch {
    // unauthenticated — fall back to VYS only
  }

  const { data, error } = await supabase
    .from('products')
    .select('id,type,title,city,place,venue,price,price_label,original_price,entries_total,billing_model,membership_months,membership_valid_until,primary_meta,secondary_meta,description,important_info,badge,event_date,expires_at,capacity_total,capacity_current,hero_image,gallery,coach_ids,training_focus,is_published,skill_category,interest_mode,included_items,bring_items,age_from,age_to,org_id,workshop_details')
    .eq('is_published', true)
    .in('org_id', orgIds)
    .order('created_at', { ascending: false });

  if (error) throw error;
  const products = await applyLiveProductCapacities(data || []);
  response.json({ products });
}));

// Veřejné katalogové odpovědi: 30 s na CDN, dalších 5 min smí CDN vrátit starší
// verzi a na pozadí si ji obnovit.
const PUBLIC_CATALOG_CACHE = 'public, max-age=0, s-maxage=30, stale-while-revalidate=300';

// Obrázek poslaný jako data: URL nahraje do veřejného úložiště a vrátí odkaz.
// Cesta je odvozená z obsahu, takže stejná fotka u obou variant permanentky
// (10 / 15 vstupů) se uloží jen jednou. Jiné hodnoty (odkaz, cesta) vrací beze změny.
const PRODUCT_IMAGES_BUCKET = 'org-assets';
async function externalizeInlineImage(value) {
  if (typeof value !== 'string') return value;
  const match = /^data:(image\/(jpeg|jpg|png|webp|gif));base64,(.+)$/is.exec(value.trim());
  if (!match) return value;
  const buffer = Buffer.from(match[3], 'base64');
  if (buffer.length === 0) throw httpError('Fotku se nepodařilo přečíst, nahraj ji prosím znovu.', 400);
  const kind = match[2].toLowerCase();
  const extension = kind === 'jpeg' ? 'jpg' : kind;
  const hash = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 20);
  const path = `courses/${hash}.${extension}`;
  const { error } = await supabase.storage.from(PRODUCT_IMAGES_BUCKET).upload(path, buffer, {
    contentType: `image/${kind === 'jpg' ? 'jpeg' : kind}`,
    cacheControl: '31536000',
    upsert: true,
  });
  if (error) throw httpError(`Fotku se nepodařilo uložit: ${error.message}`, 500);
  return supabase.storage.from(PRODUCT_IMAGES_BUCKET).getPublicUrl(path).data.publicUrl;
}

app.get('/api/public/products', asyncRoute(async (_request, response) => {
  requireServices();

  const { data, error } = await supabase
    .from('products')
    .select('id,type,title,city,place,venue,price,price_label,original_price,entries_total,billing_model,membership_months,membership_valid_until,primary_meta,secondary_meta,description,important_info,badge,event_date,expires_at,capacity_total,capacity_current,hero_image,gallery,coach_ids,training_focus,is_published,skill_category,interest_mode,included_items,bring_items,age_from,age_to,org_id,map_query,latitude,longitude,workshop_details')
    .eq('is_published', true)
    .eq('org_id', VYS_ORG_ID)
    .order('created_at', { ascending: false });

  if (error) throw error;
  const products = await applyLiveProductCapacities(data || []);
  // Seznam stahuje každá stránka webu — CDN ho drží 30 s a mezitím vrací
  // poslední verzi, takže návštěvník nečeká na funkci ani na databázi.
  response.set('Cache-Control', PUBLIC_CATALOG_CACHE);
  response.json({ products });
}));

// Sběr zájmu o kroužek v testovacím režimu. Veřejné (bez přihlášení) — na webu
// stačí vyplnit formulář, z appky se pošlou údaje z profilu + parentProfileId.
app.post('/api/public/product-interest', asyncRoute(async (request, response) => {
  requireServices();
  const productId = requiredString(request.body.productId, 'productId');
  const firstName = requiredString(request.body.firstName, 'jméno').slice(0, 80);
  const lastName = requiredString(request.body.lastName, 'příjmení').slice(0, 80);
  const email = requiredString(request.body.email, 'e-mail').toLowerCase().slice(0, 160);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError('Zadej platný e-mail.', 400);
  const phone = requiredString(request.body.phone, 'telefon').slice(0, 40);
  const parentProfileId = optionalString(request.body.parentProfileId);
  const source = request.body.source === 'app' ? 'app' : 'web';

  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id,title,interest_mode,org_id')
    .eq('id', productId)
    .maybeSingle();
  if (productError) throw productError;
  if (!product || !product.interest_mode) throw httpError('Tento kroužek už zájemce nesbírá.', 404);

  const { error } = await supabase
    .from('product_interests')
    .upsert({
      product_id: product.id,
      first_name: firstName,
      last_name: lastName,
      email,
      phone,
      parent_profile_id: parentProfileId || null,
      source,
      org_id: product.org_id || VYS_ORG_ID,
    }, { onConflict: 'product_id,email', ignoreDuplicates: true });
  if (error) throw error;
  response.status(201).json({ ok: true });
}));

app.post('/api/workshop-interests', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);

  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const productId = requiredString(request.body.productId, 'productId');
  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);

  const participantName = requiredString(request.body.participantName, 'participantName');
  const product = await getProduct(productId);
  if (!isWorkshopProduct(product)) throw httpError('Zájem lze zapsat jen u workshopu.', 400);

  const row = {
    id: `workshop-interest-${product.id}-${participantId}`,
    // Bez klubu by sloupec doplnil výchozí Team VYS.
    org_id: product.org_id || VYS_ORG_ID,
    parent_profile_id: parentProfileId,
    product_id: product.id,
    participant_id: participantId,
    participant_name: participantName,
  };

  // Zájem téhož dítěte se počítá jednou — zpráva s návodem jde jen napoprvé.
  const { data: existingInterest } = await supabase
    .from('workshop_interests')
    .select('id')
    .eq('product_id', product.id)
    .eq('participant_id', participantId)
    .maybeSingle();

  const { data, error } = await supabase
    .from('workshop_interests')
    .upsert(row, { onConflict: 'product_id,participant_id' })
    .select()
    .single();

  if (error) throw error;

  const interestCount = await countWorkshopInterests(product.id);
  const gate = workshopPurchaseGate(product, interestCount);

  // Starší verze aplikace u workshopu nemá tlačítko Koupit, jen „Mám zájem".
  // Kdo ho zmáčkne u workshopu, který se už prodává, dostane hned zprávu,
  // kde vstupenku koupí — jinak by čekal na něco, co nepřijde.
  if (gate.canPurchase && !existingInterest) {
    const title = `Vstupenka na ${product.title}`;
    const body = `Díky za zájem! Vstupenku koupíš v aplikaci v záložce Platby → Workshopy tlačítkem Koupit. Pokud ho tam nevidíš, máš starší verzi aplikace: aktualizuj ji, nebo kup vstupenku ve webové verzi ${PARENT_APP_URL} (stejné přihlášení).`;
    const brand = await emailBrandForOrg(product.org_id);
    // Čeká se na dokončení — po odeslání odpovědi už serverless funkce nemusí doběhnout.
    await deliverPassReminderInApp({
      orgId: product.org_id || VYS_ORG_ID,
      orgName: brand.isVys ? brand.shortName : brand.name,
      parentProfileId,
      title,
      body,
    }).catch((error) => console.warn('[workshop-interest] zpráva se neodeslala', error?.message || error));
  }

  response.status(201).json({ interest: data, interestCount, canPurchase: gate.canPurchase, threshold: WORKSHOP_INTEREST_THRESHOLD });
}));

// ─── Weekly trick voting ─────────────────────────────────────────────────────
// Parents and participants pick up to 2 tricks per week they'd like to see at a
// future workshop. Admin sees the aggregated tally. Resets weekly (by week_start).
const MAX_TRICK_VOTES_PER_WEEK = 2;

function currentTrickVoteWeek() {
  const now = new Date();
  const monday = (now.getUTCDay() + 6) % 7; // Monday = 0
  now.setUTCDate(now.getUTCDate() - monday);
  return now.toISOString().slice(0, 10);
}

async function profileOrgId(profileId) {
  const { data, error } = await supabase.from('app_profiles').select('org_id').eq('id', profileId).maybeSingle();
  if (error) throw error;
  return data?.org_id || VYS_ORG_ID;
}

app.get('/api/trick-votes/me', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const participantId = optionalString(request.query.participantId);
  if (participantId) await assertParticipantAccessible(actor, participantId);
  const week = currentTrickVoteWeek();

  let query = supabase
    .from('trick_votes')
    .select('trick_name')
    .eq('voter_profile_id', actor.id)
    .eq('week_start', week);
  query = participantId ? query.eq('participant_id', participantId) : query.is('participant_id', null);

  const { data, error } = await query;
  if (error) throw error;
  response.json({ week, tricks: (data || []).map((row) => row.trick_name) });
}));

app.post('/api/trick-votes', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const participantId = optionalString(request.body.participantId);
  if (participantId) await assertParticipantAccessible(actor, participantId);

  const tricksInput = Array.isArray(request.body.tricks) ? request.body.tricks : [];
  const tricks = Array.from(
    new Set(tricksInput.filter((t) => typeof t === 'string').map((t) => t.trim()).filter(Boolean)),
  ).slice(0, MAX_TRICK_VOTES_PER_WEEK).map((t) => t.slice(0, 120));

  const week = currentTrickVoteWeek();
  const orgId = await profileOrgId(actor.id);

  // Voting is one-shot per week: once a pick exists for this voter + week +
  // participant scope, block any further changes (server-side, not just a UI
  // hint) until next Monday's reset — a client-side lock alone could be
  // bypassed with a direct API call.
  let existingQuery = supabase
    .from('trick_votes')
    .select('id', { count: 'exact', head: true })
    .eq('voter_profile_id', actor.id)
    .eq('week_start', week);
  existingQuery = participantId ? existingQuery.eq('participant_id', participantId) : existingQuery.is('participant_id', null);
  const { count: existingCount, error: existingError } = await existingQuery;
  if (existingError) throw existingError;
  if ((existingCount || 0) > 0) {
    throw httpError('Tento týden jsi už hlasoval/a. Další hlasování je až po pondělním resetu.', 409);
  }

  if (tricks.length > 0) {
    const rows = tricks.map((name) => ({
      org_id: orgId,
      voter_profile_id: actor.id,
      participant_id: participantId || null,
      trick_name: name,
      week_start: week,
    }));
    const { error: insError } = await supabase.from('trick_votes').insert(rows);
    if (insError) throw insError;
  }

  response.status(201).json({ week, tricks });
}));

app.get('/api/admin/trick-votes', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const week = currentTrickVoteWeek();

  const { data, error } = await supabase
    .from('trick_votes')
    .select('trick_name,voter_profile_id')
    .eq('org_id', orgId)
    .eq('week_start', week);
  if (error) throw error;

  const counts = new Map();
  const voters = new Set();
  for (const row of data || []) {
    counts.set(row.trick_name, (counts.get(row.trick_name) || 0) + 1);
    voters.add(row.voter_profile_id);
  }
  const results = Array.from(counts.entries())
    .map(([trickName, votes]) => ({ trickName, votes }))
    .sort((a, b) => b.votes - a.votes || a.trickName.localeCompare(b.trickName));

  response.json({ week, results, totalVotes: (data || []).length, totalVoters: voters.size });
}));

// ─── Parent organization membership ─────────────────────────────────────────
// A parent can belong to several organizations. They see only the products of
// the organizations they have joined (enforced by RLS via organization_members).
const JOINABLE_ORG_STATUSES = ['exempt', 'active', 'trialing'];

// List the parent's joined organizations (with product counts) + organizations
// that are still available to join.
app.get('/api/parent/organizations', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const parentProfileId = parentProfileIdForActor(actor, request.query.parentProfileId);

  const { data: memberRows, error: memberError } = await supabase
    .from('organization_members')
    .select('org_id, organizations(id,name,org_type,subscription_status)')
    .eq('profile_id', parentProfileId);
  if (memberError) throw memberError;

  const joinedIds = (memberRows || []).map((row) => row.org_id);

  // Per-org product counts (published products only).
  const productCounts = new Map();
  if (joinedIds.length > 0) {
    const { data: productRows, error: productError } = await supabase
      .from('products')
      .select('org_id')
      .eq('is_published', true)
      .in('org_id', joinedIds);
    if (productError) throw productError;
    for (const row of productRows || []) {
      productCounts.set(row.org_id, (productCounts.get(row.org_id) || 0) + 1);
    }
  }

  const joined = (memberRows || [])
    .map((row) => {
      const org = row.organizations || {};
      return {
        id: org.id || row.org_id,
        name: org.name || 'Organizace',
        orgType: org.org_type || 'external',
        productCount: productCounts.get(row.org_id) || 0,
      };
    })
    // VYS first, then alphabetical.
    .sort((a, b) => (a.orgType === 'vys' ? -1 : b.orgType === 'vys' ? 1 : a.name.localeCompare(b.name)));

  // Available = publicly joinable orgs the parent is not already in.
  const { data: publicOrgs, error: publicError } = await supabase.rpc('teamvys_public_organizations');
  if (publicError) throw publicError;
  const joinedSet = new Set(joinedIds);
  const available = (publicOrgs || [])
    .filter((org) => !joinedSet.has(org.id))
    .map((org) => ({ id: org.id, name: org.name, orgType: org.org_type }));

  response.json({ joined, available });
}));

// Join an organization — adds a parent membership row so its products appear.
app.post('/api/parent/organizations', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const orgId = requiredString(request.body.orgId, 'orgId');

  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .select('id,name,subscription_status')
    .eq('id', orgId)
    .maybeSingle();
  if (orgError) throw orgError;
  if (!org) throw httpError('Organizace nebyla nalezena.', 404);
  if (!JOINABLE_ORG_STATUSES.includes(org.subscription_status)) {
    throw httpError('Tahle organizace momentálně nepřijímá nové členy.', 409);
  }

  const { error: insertError } = await supabase
    .from('organization_members')
    .upsert({ org_id: orgId, profile_id: parentProfileId, role: 'parent' }, { onConflict: 'org_id,profile_id' });
  if (insertError) throw insertError;

  response.status(201).json({ ok: true, orgId, name: org.name });
}));

// Leave an organization — removes the parent membership (cannot leave the last one).
app.delete('/api/parent/organizations/:orgId', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const parentProfileId = parentProfileIdForActor(actor, request.query.parentProfileId);
  const orgId = requiredString(request.params.orgId, 'orgId');

  const { data: memberRows, error: memberError } = await supabase
    .from('organization_members')
    .select('org_id')
    .eq('profile_id', parentProfileId);
  if (memberError) throw memberError;

  const memberIds = (memberRows || []).map((row) => row.org_id);
  if (!memberIds.includes(orgId)) throw httpError('Tahle organizace není mezi tvými.', 404);
  if (memberIds.length <= 1) throw httpError('Musíš zůstat alespoň v jedné organizaci.', 409);

  const { error: deleteError } = await supabase
    .from('organization_members')
    .delete()
    .eq('profile_id', parentProfileId)
    .eq('org_id', orgId);
  if (deleteError) throw deleteError;

  response.json({ ok: true, orgId });
}));

// GET /api/parent/coaches — only coaches teaching a product the parent actually
// paid for, each labeled with where/what they coach so parents don't rate
// random unrelated coaches.
app.get('/api/parent/coaches', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const parentProfileId = parentProfileIdForActor(actor, request.query.parentProfileId);

  const { data: purchaseRows, error: purchaseError } = await supabase
    .from('parent_purchases')
    .select('product_id')
    .eq('parent_profile_id', parentProfileId)
    .eq('status', 'Zaplaceno');
  if (purchaseError) throw purchaseError;

  const productIds = Array.from(new Set((purchaseRows || []).map((row) => row.product_id).filter(Boolean)));
  if (productIds.length === 0) { response.json({ coaches: [] }); return; }

  const { data: productRows, error: productError } = await supabase
    .from('products')
    .select('id,title,place,coach_ids')
    .in('id', productIds);
  if (productError) throw productError;

  const coachIds = Array.from(new Set((productRows || []).flatMap((p) => p.coach_ids || []).filter(Boolean)));
  if (coachIds.length === 0) { response.json({ coaches: [] }); return; }

  // Zamítnutý nebo pozastavený trenér může u kroužku zůstat přiřazený, rodič ho ale nevidí (stejně jako na webu).
  const { data: approvedRows, error: approvedError } = await supabase
    .from('coach_profiles')
    .select('id')
    .eq('approval_status', 'approved')
    .in('id', coachIds);
  if (approvedError) throw approvedError;
  const approvedIds = (approvedRows || []).map((row) => row.id);

  const { data: profileRows, error: profileError } = await supabase
    .from('app_profiles')
    .select('id,name')
    .in('id', approvedIds);
  if (profileError) throw profileError;

  const namesById = new Map((profileRows || []).map((p) => [p.id, p.name]));
  const placesByCoachId = new Map();
  for (const product of productRows || []) {
    for (const coachId of product.coach_ids || []) {
      const label = `${product.title} · ${product.place}`;
      const existing = placesByCoachId.get(coachId);
      if (existing) { if (!existing.includes(label)) existing.push(label); } else { placesByCoachId.set(coachId, [label]); }
    }
  }

  const coaches = coachIds
    .filter((id) => namesById.has(id))
    .map((id) => ({ id, name: namesById.get(id), places: placesByCoachId.get(id) || [] }));

  response.json({ coaches });
}));

// Fotka jednoho schváleného trenéra jako obrázek. Fotky jsou v DB uložené jako
// base64 (data: URL) — v seznamu trenérů dělaly z odpovědi 5,5 MB (6 s, těsně nad
// limitem Vercelu), takže se v appce trenéři u kroužku ukazovali pozdě nebo vůbec.
// Odlehčený seznam (`?lite=1`) proto vrací jen odkaz sem a prohlížeč si fotku
// stáhne zvlášť a podrží v cache.
app.get('/api/public/coaches/:id/photo', asyncRoute(async (request, response) => {
  requireServices();

  const { data, error } = await supabase
    .from('coach_profiles')
    .select('profile_photo_url, approval_status')
    .eq('id', String(request.params.id || ''))
    .maybeSingle();
  if (error) throw error;

  const url = data?.approval_status === 'approved' ? String(data.profile_photo_url || '') : '';
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(url);
  if (match) {
    response.set('Content-Type', match[1].toLowerCase());
    response.set('Cache-Control', 'public, max-age=86400, s-maxage=604800');
    response.send(Buffer.from(match[2], 'base64'));
    return;
  }
  if (/^https?:\/\//i.test(url)) {
    response.redirect(302, url);
    return;
  }
  response.status(404).json({ error: 'Fotka nenalezena.' });
}));

app.get('/api/public/coaches', asyncRoute(async (request, response) => {
  requireServices();

  // `?lite=1` (appka): bez base64 fotek v odpovědi — jen jména a odkaz na fotku.
  const lite = String(request.query.lite || '') === '1';
  const { data: coachRows, error } = await supabase
    .from('coach_profiles')
    .select(lite ? 'id, assigned_courses' : 'id, profile_photo_url, assigned_courses')
    .eq('approval_status', 'approved');

  if (error) throw error;

  let withPhoto = new Set();
  if (lite) {
    const { data: photoRows } = await supabase
      .from('coach_profiles')
      .select('id')
      .eq('approval_status', 'approved')
      .not('profile_photo_url', 'is', null);
    withPhoto = new Set((photoRows || []).map((row) => row.id));
  }

  const ids = (coachRows || []).map((r) => r.id).filter((id) => !isDemoAdminRecord(id));
  if (ids.length === 0) {
    response.json({ coaches: [] });
    return;
  }

  const { data: profiles } = await supabase
    .from('app_profiles')
    .select('id, name')
    .in('id', ids);

  const profileMap = new Map((profiles || []).map((p) => [p.id, p.name]));
  const coaches = (coachRows || [])
    .filter((r) => !isDemoAdminRecord(r.id))
    .map((r) => ({
      id: r.id,
      name: profileMap.get(r.id) || 'Trenér Team VYS',
      photoUrl: lite
        ? (withPhoto.has(r.id) ? `/api/public/coaches/${r.id}/photo` : '/vys-logo-mark.png')
        : (r.profile_photo_url || '/vys-logo-mark.png'),
      locations: Array.isArray(r.assigned_courses) ? r.assigned_courses : [],
    }));

  if (lite) response.set('Cache-Control', PUBLIC_CATALOG_CACHE);
  response.json({ coaches });
}));

app.get('/api/camps', asyncRoute(async (_request, response) => {
  requireServices();

  const { data, error } = await supabase
    .from('products')
    .select('id,type,title,city,place,venue,price,price_label,primary_meta,secondary_meta,description,important_info,capacity_total,capacity_current,coach_ids,badge,event_date,expires_at')
    .eq('type', 'Tábor')
    .eq('org_id', VYS_ORG_ID)
    .eq('is_published', true)
    .order('created_at', { ascending: true });

  if (error) throw error;
  const camps = await applyLiveProductCapacities(data || []);
  response.json({ camps });
}));

app.get('/api/courses', asyncRoute(async (_request, response) => {
  requireServices();

  const { data, error } = await supabase
    .from('products')
    .select('id,type,title,city,place,venue,price,price_label,entries_total,billing_model,membership_months,membership_valid_until,primary_meta,secondary_meta,description,important_info,capacity_total,capacity_current,coach_ids,badge')
    .eq('type', 'Kroužek')
    .eq('org_id', VYS_ORG_ID)
    .order('city', { ascending: true });

  if (error) throw error;
  const courses = await applyLiveProductCapacities(data || []);
  response.json({ courses });
}));

app.get('/api/coach/sessions', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireStaff(request);

  const requestedCoachId = typeof request.query.coachId === 'string' ? request.query.coachId : actor.id;
  if (actor.role !== 'admin' && actor.id !== requestedCoachId) {
    throw httpError('Trenér může zobrazit jen vlastní sessions.', 403);
  }

  const { data, error } = await supabase
    .from('coach_sessions')
    .select('*')
    .eq('coach_id', requestedCoachId)
    .order('day', { ascending: true });

  if (error) throw error;
  response.json({ sessions: data });
}));

// Sends a real native push notification to a parent's phone when their child
// taps NFC at a training. The parent_notifications row already has
// parent_profile_id resolved by a DB trigger; the coach client reads it back
// and passes it here. Service role reads the parent's Expo push tokens and
// forwards the message to Expo's push service.
// Send an Expo push notification to a set of profile ids. Never throws — push
// is best-effort (Expo may be briefly unreachable). Returns the number sent.
async function sendExpoPushToProfiles(profileIds, title, body, data = null) {
  const ids = Array.from(new Set((profileIds || []).filter(Boolean)));
  if (ids.length === 0) return 0;

  const { data: tokenRows, error } = await supabase
    .from('push_tokens')
    .select('token')
    .in('profile_id', ids);
  if (error) return 0;

  const tokens = (tokenRows || [])
    .map((row) => row.token)
    .filter((token) => typeof token === 'string' && token.startsWith('ExponentPushToken'));
  if (tokens.length === 0) return 0;

  const messages = tokens.map((to) => ({ to, sound: 'default', title, body, priority: 'high', channelId: 'default', ...(data ? { data } : {}) }));
  // Expo vezme v jednom požadavku nejvýš 100 oznámení, delší seznam odmítne celý.
  for (let index = 0; index < messages.length; index += 100) {
    try {
      await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(messages.slice(index, index + 100)),
      });
    } catch {
      // best-effort
    }
  }
  return tokens.length;
}

app.post('/api/notifications/attendance-push', asyncRoute(async (request, response) => {
  requireServices();
  await requireStaff(request);

  const parentProfileId = requiredString(request.body.parentProfileId, 'parentProfileId');
  const participantName = optionalString(request.body.participantName) || 'Dítě';
  const location = optionalString(request.body.location) || '';

  const { data: tokenRows, error } = await supabase
    .from('push_tokens')
    .select('token')
    .eq('profile_id', parentProfileId);
  if (error) throw error;

  const pushTokens = (tokenRows || [])
    .map((row) => row.token)
    .filter((token) => typeof token === 'string' && token.startsWith('ExponentPushToken'));

  if (pushTokens.length === 0) {
    response.json({ ok: true, sent: 0 });
    return;
  }

  const messages = pushTokens.map((to) => ({
    to,
    sound: 'default',
    title: `${participantName} dorazil/a na trénink`,
    body: location ? `${location} · zapsáno v pořádku` : 'Zapsáno v pořádku',
    priority: 'high',
    channelId: 'default',
  }));

  try {
    await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(messages),
    });
  } catch {
    // Never fail the request if Expo is briefly unreachable — the in-app
    // realtime notification still delivers.
  }

  response.json({ ok: true, sent: pushTokens.length });
}));

app.post('/api/coach/attendance', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireStaff(request);

  const coachId = requiredString(request.body.coachId, 'coachId');
  if (actor.role !== 'admin' && actor.id !== coachId) throw httpError('Trenér může zapisovat jen vlastní docházku.', 403);

  const sessionId = requiredString(request.body.sessionId, 'sessionId');
  const place = requiredString(request.body.place, 'place');
  const present = requiredString(request.body.present, 'present');
  const requestedHourlyRate = Number(request.body.hourlyRate || DEFAULT_COURSE_ATTENDANCE_RATE);

  const { data: session, error: sessionError } = await supabase
    .from('coach_sessions')
    .select('id, coach_id, org_id, city, venue, day, time, group_name, duration_hours, hourly_rate, latitude, longitude, check_in_radius_meters')
    .eq('id', sessionId)
    .maybeSingle();
  if (sessionError) throw sessionError;
  if (!session && actor.role !== 'admin') throw new Error('Session nebyla nalezena.');
  if (session && actor.role !== 'admin' && session.coach_id !== coachId) throw httpError('Trenér může zapisovat jen trénink, na který je přiřazený.', 403);

  const durationHours = numericOrFallback(request.body.durationHours, numericOrFallback(session?.duration_hours, 1));
  const hourlyRate = session ? await resolveCoachAttendanceRate(coachId, session, requestedHourlyRate) : numericOrFallback(requestedHourlyRate, DEFAULT_COURSE_ATTENDANCE_RATE);

  // GPS + den + časové okno validace (admin bypasses)
  if (actor.role !== 'admin') {
    const todayName = pragueWeekday();
    if (session.day && session.day !== todayName) {
      throw httpError(`Tato session je na ${session.day}, ale dnes je ${todayName}.`, 403);
    }

    // Časové okno: docházku lze zapsat od 1 hodiny před začátkem tréninku
    // do 1 hodiny po jeho konci (čas na zapsání před i po).
    const range = parseSessionTimeRange(session.time);
    if (range) {
      const nowMin = pragueNowMinutes();
      const windowStart = range.start - 60;
      const windowEnd = range.end + 60;
      if (nowMin < windowStart || nowMin > windowEnd) {
        throw httpError(`Docházku lze zapsat jen v čase tréninku — od ${formatMinutes(windowStart)} do ${formatMinutes(windowEnd)}. Teď je ${formatMinutes(nowMin)}.`, 403);
      }
    }

    if (session.latitude != null && session.longitude != null) {
      const reqLat = Number(request.body.latitude);
      const reqLon = Number(request.body.longitude);
      if (isNaN(reqLat) || isNaN(reqLon) || request.body.latitude === undefined) {
        throw httpError('Pro zápis docházky je vyžadována GPS poloha (latitude, longitude).', 400);
      }
      const distanceMeters = Math.round(haversineMeters(reqLat, reqLon, session.latitude, session.longitude));
      const radiusMeters = session.check_in_radius_meters ?? 300;
      if (distanceMeters > radiusMeters) {
        throw httpError(`Jsi ${distanceMeters} m od tréninku (povoleno ${radiusMeters} m). Přesuň se blíž ke škole.`, 403);
      }
    }
  }
  // Datum záznamu: admin může doplnit i starší den („20. 11. 2026"), jinak dnešek. Nečitelné datum se
  // odmítne, dřív se místo něj tiše zapsal dnešek (a ze zkráceného „3.10." rok 2001).
  let recordDate = new Date();
  if (actor.role === 'admin' && optionalString(request.body.dateText)) {
    const requested = czechDateParts(request.body.dateText);
    const day = requested && new Date(requested.year, requested.month - 1, requested.day);
    if (!day || day.getMonth() !== requested.month - 1 || day.getDate() !== requested.day) throw httpError('Datum napiš ve tvaru 20. 11. 2026.', 400);
    if (day.getTime() > Date.now()) throw httpError('Trénink v budoucnu zapsat nejde.', 400);
    recordDate = day;
  }
  const dateText = `${recordDate.getDate()}. ${recordDate.getMonth() + 1}. ${recordDate.getFullYear()}`;
  const recordIsoDay = `${recordDate.getFullYear()}-${String(recordDate.getMonth() + 1).padStart(2, '0')}-${String(recordDate.getDate()).padStart(2, '0')}`;

  // org_id: ze session, jinak z profilu trenéra, jinak z profilu aktéra, jinak výchozí org.
  let attendanceOrgId = session?.org_id ?? null;
  if (!attendanceOrgId) {
    const { data: coachProfile } = await supabase
      .from('coach_profiles')
      .select('org_id')
      .eq('id', coachId)
      .maybeSingle();
    attendanceOrgId = coachProfile?.org_id ?? null;
  }
  if (!attendanceOrgId) {
    const { data: actorProfile } = await supabase
      .from('app_profiles')
      .select('org_id')
      .eq('id', actor.id)
      .maybeSingle();
    attendanceOrgId = actorProfile?.org_id ?? null;
  }

  if (actor.role === 'admin' && (attendanceOrgId || VYS_ORG_ID) !== await adminOrgId(actor)) {
    throw httpError('Můžete spravovat pouze trenéry vlastní organizace.', 403);
  }

  // Ruční zápis z adminu nezná trénink, jen místo a den. Je to vždycky nový řádek: do 17. 12. 2026
  // druhá hodina ve stejný den přepsala první (i vyplacenou) a trenér o ni přišel. Co už zapsané má,
  // se proto hlásí a další trénink navíc admin potvrdí (`extra`), stejně jako koordinátor.
  const manual = !session;
  if (manual && request.body.extra !== true) {
    const sameDay = await coachRecordsOnDay(coachId, place, { day: recordDate.getDate(), month: recordDate.getMonth() + 1, year: recordDate.getFullYear() });
    if (sameDay.length > 0) {
      const loggedHours = sameDay.reduce((sum, record) => sum + numericOrFallback(record.duration_hours, 1), 0);
      throw httpError(`Trenér už má ${dateText} na tomhle místě zapsáno ${forgottenHours(loggedHours)}. Jestli jde o další trénink navíc, potvrď zápis znovu.`, 409);
    }
  }

  const row = {
    // Den musí být na konci id: podle něj trénink pozná hodnocení tréninku (teploměr).
    id: manual ? `admin-att-${coachId}-${Date.now()}-${recordIsoDay}` : `coach-att-${sessionId}-${recordIsoDay}`,
    coach_id: coachId,
    session_id: session?.id ?? null,
    date_text: dateText,
    place,
    status: manual ? 'Zapsáno adminem' : 'Zapsáno',
    present,
    duration_hours: durationHours,
    hourly_rate: hourlyRate,
    amount: Math.round(durationHours * hourlyRate),
    org_id: attendanceOrgId || VYS_ORG_ID,
  };

  const records = supabase.from('coach_attendance_records');
  const { data, error } = await (manual ? records.insert(row) : records.upsert(row, { onConflict: 'id' })).select().single();

  if (error) throw error;
  response.status(201).json({ attendance: data });
}));

// ─── Hodnocení tréninku trenérem (teploměr 1–10) ────────────────────────────
// Trenér smí hodnotit jen trénink, ke kterému má ten den zapsanou vlastní
// docházku, a každý trénink jen jednou denně. Unikát (session_id, den, trenér)
// řeší i víc tréninků v jeden den — hodnotí se konkrétní session, ne místo.

function todayIsoDay() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

app.post('/api/coach/training-rating', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireStaff(request);

  const coachId = requiredString(request.body.coachId, 'coachId');
  if (actor.role !== 'admin' && actor.id !== coachId) throw httpError('Trenér může hodnotit jen vlastní trénink.', 403);

  const sessionId = requiredString(request.body.sessionId, 'sessionId');
  const rating = Math.round(Number(request.body.rating));
  if (!Number.isFinite(rating) || rating < 1 || rating > 10) throw httpError('Hodnocení musí být 1 až 10.', 400);

  // Hodnotit šlo původně JEN v den tréninku. Trenér, který si vzpomněl večer
  // doma nebo druhý den, neměl šanci — a odměna za 10 hodnocení tím ztrácela
  // smysl. Nově se hodnotí trénink k vybranému dni, max 7 dní zpět; pořád jen
  // tam, kde má trenér zapsanou vlastní docházku, a pořád jen jednou za den
  // (unikát session_id + rating_date + coach_id).
  const requestedDay = optionalString(request.body.date);
  const isoDay = requestedDay && /^\d{4}-\d{2}-\d{2}$/.test(requestedDay) ? requestedDay : todayIsoDay();
  if (isoDay > todayIsoDay()) throw httpError('Trénink v budoucnu hodnotit nejde.', 400);
  const ageDays = Math.round((Date.parse(`${todayIsoDay()}T00:00:00Z`) - Date.parse(`${isoDay}T00:00:00Z`)) / 86400000);
  if (ageDays > 7) throw httpError('Hodnotit jde trénink max 7 dní zpětně.', 400);

  const [year, month, day] = isoDay.split('-').map(Number);
  const todayText = `${day}. ${month}. ${year}`;

  // Podmínka: dnes zapsaná docházka tohoto trenéra na tuhle session.
  // POZOR: `coach_attendance_records.session_id` má FK na `coach_sessions`,
  // jenže tréninky generované z produktů (`coach-session-<coachId>-<productId>`)
  // v té tabulce neexistují — appka proto session_id u reálných tréninků NEUKLÁDÁ
  // (zůstane NULL) a hledání podle session_id nikdy nic nenašlo. Trenér tak měl
  // docházku zapsanou, ale hodnocení ho odmítalo (hlášeno 3. 11. 2026).
  // Id docházky je ale z session id odvoditelné:
  //   session  `coach-session-<coachId>-<productId>`
  //   docházka `coach-att-<coachId>-<productId>-<YYYY-MM-DD>`
  const sessionKey = sessionId.replace(/^coach-session-/, '');
  const derivedAttendanceId = `coach-att-${sessionKey}-${isoDay}`;
  // „Dnešní tréninky" na Přehledu jedou ze sdíleného kalendáře, kde má lekce
  // id PRODUKTU (`course-…`) bez coachId — docházka je ale uložená jako
  // `coach-att-<coachId>-<productId>-<YYYY-MM-DD>` (hlášeno 10. 11. 2026, Tiller).
  const derivedCoachAttendanceId = `coach-att-${coachId}-${sessionKey}-${isoDay}`;
  // Trenéři mívají na jedno místo DVOJE lekce (stará z katalogu + ručně
  // přidaná s timestamp id) — docházka je zapsaná pod jednou a teploměr se
  // hodnotí z druhé, takže přesná shoda id selhávala (Vršovice 7. 11. 2026).
  // A date_text z telefonu obsahuje úzké mezery (\u202f z toLocaleDateString),
  // takže ani porovnání dat nesedělo. Nově: docházka trenéra v DANÝ DEN na
  // MÍSTĚ hodnocené lekce stačí.
  let { data: ratedSession } = await supabase
    .from('coach_sessions')
    .select('city,venue')
    .eq('id', sessionId)
    .maybeSingle();
  if (!ratedSession) {
    // Id ze sdíleného kalendáře je produkt — místo lekce vezmi z products.
    const { data: ratedProduct } = await supabase
      .from('products')
      .select('city,venue')
      .eq('id', sessionId)
      .maybeSingle();
    ratedSession = ratedProduct || null;
  }
  const normalizePlace = (value) => String(value || '').replace(/[\s\u202f\u00a0]+/g, ' ').trim().toLowerCase();
  const sessionPlace = ratedSession ? normalizePlace(`${ratedSession.city} · ${ratedSession.venue}`) : null;
  const normalizeDate = (value) => String(value || '').replace(/[\s\u202f\u00a0]+/g, ' ').trim();
  const { data: attendanceRows, error: attendanceError } = await supabase
    .from('coach_attendance_records')
    .select('id,place,org_id,session_id,date_text')
    .eq('coach_id', coachId)
    .or(`session_id.eq.${sessionId},id.eq.${derivedAttendanceId},id.eq.${derivedCoachAttendanceId},id.like.%-${isoDay}`);
  if (attendanceError) throw attendanceError;
  const attendance = (attendanceRows || []).find((row) => {
    if (row.id === derivedAttendanceId || row.id === derivedCoachAttendanceId || row.session_id === sessionId) return true;
    const sameDay = row.id.endsWith(`-${isoDay}`) || normalizeDate(row.date_text) === todayText;
    return sameDay && sessionPlace !== null && normalizePlace(row.place) === sessionPlace;
  }) || null;
  if (!attendance) throw httpError('K tomuhle tréninku nemáš zapsanou docházku — nejdřív ji zapiš, pak ho můžeš ohodnotit.', 403);

  const row = {
    id: `trenink-rating-${sessionId}-${isoDay}-${coachId.slice(0, 8)}`,
    org_id: attendance.org_id || VYS_ORG_ID,
    coach_id: coachId,
    coach_name: actor.name || null,
    session_id: sessionId,
    place: attendance.place,
    rating_date: isoDay,
    rating,
  };

  const { data, error } = await supabase.from('training_ratings').insert(row).select().single();
  if (error) {
    if (error.code === '23505') throw httpError('Dnešní trénink už jsi ohodnotil — hodnotí se jen jednou denně.', 409);
    throw error;
  }
  response.status(201).json({ rating: data });
}));

// Dnešní hodnocení trenéra — aby appka věděla, co už je ohodnocené.
app.get('/api/coach/training-ratings', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireStaff(request);
  const coachId = optionalString(request.query.coachId) || actor.id;
  if (actor.role !== 'admin' && actor.id !== coachId) throw httpError('Trenér vidí jen svoje hodnocení.', 403);

  // Posledních 7 dní, ne jen dnešek — appka podle toho pozná, které starší
  // tréninky ještě nemá ohodnocené, a nabídne je k doplnění.
  const since = new Date(Date.parse(`${todayIsoDay()}T00:00:00Z`) - 7 * 86400000)
    .toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from('training_ratings')
    .select('id,session_id,place,rating,rating_date')
    .eq('coach_id', coachId)
    .gte('rating_date', since);
  if (error) throw error;
  response.json({ ratings: data || [] });
}));

// Admin: hodnocení tréninků za posledních 90 dní (graf v admin webu).
// ─── Odměna za hodnocení tréninků (osobní teploměr trenéra) ──────────────────
// Za každých 10 ohodnocených tréninků si trenér vyzvedne bonus; částku řídí
// org (feature_flags.coach_rating_reward_czk, 0 = jen počítadlo). Vyzvednutí
// přičte částku do coach_payouts.approved_bonuses → výplata ji započte sama.
async function coachRatingRewardState(coachId, orgId) {
  const flags = await orgFeatureFlags(orgId);
  const raw = Number(flags.coach_rating_reward_czk);
  const rewardCzk = Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 0;

  const [{ count: totalRatings, error: ratingsError }, { data: claims, error: claimsError }] = await Promise.all([
    supabase.from('training_ratings').select('id', { count: 'exact', head: true }).eq('coach_id', coachId),
    supabase.from('coach_rating_rewards').select('id,amount').eq('coach_id', coachId),
  ]);
  if (ratingsError) throw ratingsError;
  if (claimsError) throw claimsError;

  const total = totalRatings || 0;
  const claimedBundles = (claims || []).length;
  const claimedAmount = (claims || []).reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const claimableBundles = Math.max(0, Math.floor(total / 10) - claimedBundles);
  return {
    rewardCzk,
    totalRatings: total,
    progress: total % 10,
    claimedBundles,
    claimedAmount,
    claimableBundles,
  };
}

app.get('/api/coach/rating-reward', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireCoach(request);
  const state = await coachRatingRewardState(profile.id, profile.org_id || VYS_ORG_ID);
  response.json(state);
}));

app.post('/api/coach/rating-reward/claim', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireCoach(request);
  const orgId = profile.org_id || VYS_ORG_ID;
  const state = await coachRatingRewardState(profile.id, orgId);
  if (state.rewardCzk <= 0) throw httpError('Odměna za hodnocení není pro tvou organizaci zapnutá.', 403);
  if (state.claimableBundles < 1) throw httpError('Zatím nemáš plný teploměr — ohodnoť dalších pár tréninků.', 400);

  // Claim + přičtení do výplaty atomicky v jedné transakci (DB funkce) —
  // bez ní uměl spadlý zápis výplaty nechat claim bez peněz.
  const { data: claimResult, error: claimError } = await supabase.rpc('teamvys_claim_rating_reward', {
    p_coach_id: profile.id,
    p_org_id: orgId,
    p_amount: state.rewardCzk,
  });
  if (claimError) throw claimError;
  const claimRow = Array.isArray(claimResult) ? claimResult[0] : claimResult;
  if (!claimRow?.ok) throw httpError('Zatím nemáš plný teploměr — ohodnoť dalších pár tréninků.', 400);

  const next = await coachRatingRewardState(profile.id, orgId);
  response.status(201).json({ ok: true, claimedCzk: state.rewardCzk, ...next });
}));

// Počty hodnocení a vyzvednuté odměny per trenér — pro admin a koordinátorské panely.
async function ratingRewardSummary(orgId, coachIds = null) {
  let ratingsQuery = supabase.from('training_ratings').select('coach_id').eq('org_id', orgId);
  let claimsQuery = supabase.from('coach_rating_rewards').select('coach_id,amount').eq('org_id', orgId);
  if (coachIds && coachIds.length > 0) {
    ratingsQuery = ratingsQuery.in('coach_id', coachIds);
    claimsQuery = claimsQuery.in('coach_id', coachIds);
  }
  const [ratingsRes, claimsRes] = await Promise.all([ratingsQuery, claimsQuery]);
  if (ratingsRes.error) throw ratingsRes.error;
  if (claimsRes.error) throw claimsRes.error;
  const byCoach = new Map();
  for (const row of ratingsRes.data || []) {
    const entry = byCoach.get(row.coach_id) || { coach_id: row.coach_id, total_ratings: 0, claimed_bundles: 0, claimed_amount: 0 };
    entry.total_ratings += 1;
    byCoach.set(row.coach_id, entry);
  }
  for (const row of claimsRes.data || []) {
    const entry = byCoach.get(row.coach_id) || { coach_id: row.coach_id, total_ratings: 0, claimed_bundles: 0, claimed_amount: 0 };
    entry.claimed_bundles += 1;
    entry.claimed_amount += Number(row.amount || 0);
    byCoach.set(row.coach_id, entry);
  }
  return Array.from(byCoach.values());
}

app.get('/api/admin/training-ratings', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const since = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from('training_ratings')
    .select('id,coach_id,coach_name,session_id,place,rating,rating_date,created_at')
    .eq('org_id', orgId)
    .gte('rating_date', since)
    .order('rating_date', { ascending: true });
  if (error) throw error;
  const rewards = await ratingRewardSummary(orgId);
  response.json({ ratings: data || [], rewards });
}));

// Koordinátor: hodnocení jen z míst jeho kraje. Admin funkci vypíná
// per-koordinátor v jeho oprávněních (coordinator_profiles.permissions).
app.get('/api/coordinator/training-ratings', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  if (coordinator.permissions.training_ratings === false) {
    response.json({ ratings: [], disabled: true });
    return;
  }

  const { data: regionProducts, error: regionProductsError } = await supabase
    .from('products')
    .select('place')
    .eq('org_id', coordinator.orgId)
    .eq('region', coordinator.region);
  if (regionProductsError) throw regionProductsError;
  const regionPlaces = Array.from(new Set((regionProducts || []).map((p) => p.place).filter(Boolean)));
  if (regionPlaces.length === 0) {
    response.json({ ratings: [] });
    return;
  }

  const since = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from('training_ratings')
    .select('id,coach_id,coach_name,session_id,place,rating,rating_date')
    .eq('org_id', coordinator.orgId)
    .gte('rating_date', since)
    .in('place', regionPlaces)
    .order('rating_date', { ascending: true });
  if (error) throw error;
  const coachIds = Array.from(new Set((data || []).map((row) => row.coach_id).filter(Boolean)));
  const rewards = coachIds.length > 0 ? await ratingRewardSummary(coordinator.orgId, coachIds) : [];
  response.json({ ratings: data || [], rewards });
}));

// ─── První lekce zdarma (QR) ────────────────────────────────────────────────
// Každý účastník má v profilu PRÁVĚ JEDNU první lekci zdarma. Aktivací vznikne
// QR kód TRIAL-…; trenér ho na tréninku načte, uvidí údaje dítěte a potvrdí
// příchod — kód tím shoří (active → used, atomicky). Admin, koordinátor i
// trenér pak u místa vidí, kdo tam byl poprvé, jestli potom zaplatil (živě proti
// parent_purchases) a jak lekci ohodnotil. Smysl: zavolat rodině, která po první
// lekci nezaplatila, a zeptat se proč.

function freeLessonCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRTUVWXYZ23469';
  const pick = (n) => Array.from({ length: n }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  return `TRIAL-${pick(4)}-${pick(4)}`;
}

async function participantHasPaidPurchase(participantIds) {
  const ids = (Array.isArray(participantIds) ? participantIds : [participantIds]).filter(Boolean);
  if (ids.length === 0) return false;
  const { count, error } = await supabase
    .from('parent_purchases')
    .select('id', { count: 'exact', head: true })
    .in('participant_id', ids)
    .in('status', ['Zaplaceno', 'Placeno'])
    // Vstupenka na workshop není permanentka — nárok na první lekci zdarma nebere.
    .neq('type', 'Workshop');
  if (error) throw error;
  return (count || 0) > 0;
}

// Totožnost dítěte nezávislá na záznamu: jméno + datum narození. Stejné dítě
// mívá dva záznamy (rodič ho přidá a ono si pak založí vlastní účet, nebo ho
// rodič smaže a přidá znovu) — první lekce zdarma patří dítěti, ne záznamu.
function freeLessonIdentityKey(participant) {
  const name = `${participant?.first_name || ''} ${participant?.last_name || ''}`
    .toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
  const born = parseFlexibleDate(participant?.date_of_birth);
  if (!name || !born) return null;
  const pad = (value) => String(value).padStart(2, '0');
  return `${name}|${born.getFullYear()}-${pad(born.getMonth() + 1)}-${pad(born.getDate())}`;
}

// Všechny záznamy téhož dítěte v organizaci (včetně zadaného).
async function freeLessonSameChildIds(participant, identityKey) {
  if (!identityKey || !participant.last_name) return [participant.id];
  const lastName = String(participant.last_name).trim().replace(/[\\%_]/g, (char) => `\\${char}`);
  const { data, error } = await supabase
    .from('participants')
    .select('id,first_name,last_name,date_of_birth')
    .eq('org_id', participant.org_id || VYS_ORG_ID)
    .ilike('last_name', lastName);
  if (error) throw error;
  const ids = (data || []).filter((row) => freeLessonIdentityKey(row) === identityKey).map((row) => row.id);
  return ids.includes(participant.id) ? ids : [participant.id, ...ids];
}

// Najde vstupenku dítěte: nejdřív podle záznamu, pak podle totožnosti. Využitá
// má přednost — jakmile dítě jednou přišlo, další QR už nedostane.
async function findFreeLessonClaim(participant, identityKey) {
  const columns = 'id,code,status,used_at,participant_id,identity_key,rating';
  const { data: own, error: ownError } = await supabase
    .from('free_lesson_claims').select(columns).eq('participant_id', participant.id).maybeSingle();
  if (ownError) throw ownError;
  let related = [];
  if (identityKey) {
    const { data, error } = await supabase
      .from('free_lesson_claims').select(columns)
      .eq('org_id', participant.org_id || VYS_ORG_ID).eq('identity_key', identityKey);
    if (error) throw error;
    related = data || [];
  }
  if (own && identityKey && !own.identity_key) {
    await supabase.from('free_lesson_claims').update({ identity_key: identityKey }).eq('id', own.id);
  }
  const all = [...(own ? [own] : []), ...related.filter((row) => row.id !== own?.id)];
  return all.find((row) => row.status === 'used') || own || all[0] || null;
}

async function loadFreeLessonParticipant(participantId) {
  const { data: participant, error } = await supabase
    .from('participants')
    .select('id,first_name,last_name,date_of_birth,org_id,parent_profile_id')
    .eq('id', participantId)
    .maybeSingle();
  if (error) throw error;
  if (!participant) throw httpError('Účastník nenalezen.', 404);
  return participant;
}

// ── Hodnocení první lekce od rodiče nebo účastníka ──────────────────────────
// David 15. 12. 2026: kdo přijde na první lekci zdarma, má celý den na to dát jí 1–10 bodů a dobrovolný komentář.
// Den se počítá jako 24 hodin od chvíle, kdy trenér načetl QR. Hodnocení leží přímo u vstupenky
// (free_lesson_claims.rating…), takže jedna lekce = jedno hodnocení. S teploměrem trenérů (training_ratings)
// se nemíchá: tam trenér hodnotí vlastní trénink a má za to odměnu.
// Kdo ho vidí: správce, koordinátor kraje s oprávněním training_ratings, trenér, který QR načetl, a všichni, kdo na
// tom místě učí. QR totiž ke kroužku přiřazené není, místo je to, které měl trenér při načtení vybrané.
const FREE_LESSON_RATING_HOURS = 24;
const FREE_LESSON_COMMENT_MAX = 500;

function freeLessonRatingState(claim) {
  const usedAt = claim?.status === 'used' ? Date.parse(claim.used_at || '') : NaN;
  if (Number.isNaN(usedAt)) return null;
  const until = usedAt + FREE_LESSON_RATING_HOURS * 3600 * 1000;
  return { open: !claim.rating && until > Date.now(), until: new Date(until).toISOString(), value: claim.rating || null };
}

// Trenérovi, který QR načetl, a všem schváleným trenérům toho místa cinkne telefon. Hodnocení už je uložené,
// takže výpadek oznámení nesmí rodiči vrátit chybu.
async function notifyCoachesAboutFreeLessonRating(claim, participant) {
  try {
    const recipients = new Set(claim.used_by_coach_id ? [claim.used_by_coach_id] : []);
    if (claim.used_location) {
      for (const [coachId, places] of await chatCoachPlaceMap(claim.org_id)) {
        if (places.has(claim.used_location)) recipients.add(coachId);
      }
    }
    const who = [String(participant.first_name || '').trim(), claim.used_location ? chatPlaceTitle(claim.used_location) : ''].filter(Boolean).join(', ');
    const comment = claim.rating_comment ? `: ${chatPushPreview(claim.rating_comment)}` : '';
    await sendExpoPushToProfiles(Array.from(recipients), `První lekce: ${claim.rating} z 10`, `${who}${comment}`, { type: 'free-lesson-rating' });
  } catch (error) {
    console.error('Free lesson rating push failed:', error instanceof Error ? error.message : error);
  }
}

// Klub, který první lekci zdarma nechce, ji vypne v adminu (Nastavení → Moduly). Nové QR pak nevznikne a appka
// lístek nenabídne, už vydané QR platí dál: rodič ho má v ruce. Chybějící klíč = zapnuto, jako u chatu.
async function freeLessonOffered(participant) {
  return (await orgFeatureFlags(participant.org_id || VYS_ORG_ID)).module_free_lesson !== false;
}

// Stav vstupenky bez vedlejších účinků — appka podle něj vstupenku ukáže,
// nebo schová (využitá / dítě už má zaplaceno / klub ji nenabízí), a hlídá potvrzení trenérem.
app.get('/api/participant/free-lesson/status', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireAuthenticatedProfile(request);
  const participantId = requiredString(request.query.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);

  const participant = await loadFreeLessonParticipant(participantId);
  const identityKey = freeLessonIdentityKey(participant);
  const claim = await findFreeLessonClaim(participant, identityKey);
  if (claim?.status === 'used') {
    response.json({ claim: { code: claim.code, status: 'used', usedAt: claim.used_at }, eligible: false, rating: freeLessonRatingState(claim) });
    return;
  }
  if (!claim && !(await freeLessonOffered(participant))) {
    response.json({ claim: null, eligible: false });
    return;
  }
  const paid = await participantHasPaidPurchase(await freeLessonSameChildIds(participant, identityKey));
  response.json({
    claim: claim ? { code: claim.code, status: claim.status, usedAt: claim.used_at } : null,
    eligible: !paid,
  });
}));

// Aktivace v profilu účastníka / u dítěte rodiče. Idempotentní: druhé volání
// vrátí tentýž kód (unique participant_id), nikdy nevznikne druhý — ani když
// má totéž dítě v systému druhý záznam.
app.post('/api/participant/free-lesson/claim', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireAuthenticatedProfile(request);
  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);

  const participant = await loadFreeLessonParticipant(participantId);
  const identityKey = freeLessonIdentityKey(participant);

  const existing = await findFreeLessonClaim(participant, identityKey);
  if (existing) {
    response.json({ code: existing.code, status: existing.status, usedAt: existing.used_at });
    return;
  }

  if (!(await freeLessonOffered(participant))) throw httpError('Klub teď první lekci zdarma nenabízí.', 409);
  if (await participantHasPaidPurchase(await freeLessonSameChildIds(participant, identityKey))) {
    throw httpError('První lekce zdarma je pro nové účastníky — tenhle už má zaplacenou permanentku.', 409);
  }

  let code = freeLessonCode();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: clash } = await supabase.from('free_lesson_claims').select('id').eq('code', code).maybeSingle();
    if (!clash) break;
    code = freeLessonCode();
  }
  const { data: inserted, error: insertError } = await supabase
    .from('free_lesson_claims')
    .insert({ participant_id: participantId, org_id: participant.org_id || VYS_ORG_ID, code, identity_key: identityKey })
    .select('code,status')
    .single();
  if (insertError) {
    // Souběžná aktivace: unique(participant_id) → vrať existující kód.
    const { data: raced } = await supabase.from('free_lesson_claims').select('code,status,used_at').eq('participant_id', participantId).maybeSingle();
    if (raced) { response.json({ code: raced.code, status: raced.status, usedAt: raced.used_at }); return; }
    throw insertError;
  }
  response.status(201).json({ code: inserted.code, status: inserted.status });
}));

// Hodnocení první lekce: 1–10 bodů a dobrovolný komentář, jednou a do 24 hodin od načtení QR. Smí jen rodič dítěte
// nebo účastník sám za sebe (assertParticipantAccessible tu nestačí, pustí i správce a dítě bez rodiče komukoli).
app.post('/api/participant/free-lesson/rating', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireAuthenticatedProfile(request);
  const participantId = requiredString(request.body.participantId, 'participantId');
  const rating = Number(request.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 10) throw httpError('Vyber 1 až 10 bodů.', 400);
  const comment = optionalString(request.body.comment);
  if (comment && comment.length > FREE_LESSON_COMMENT_MAX) throw httpError(`Komentář může mít nejvýš ${FREE_LESSON_COMMENT_MAX} znaků.`, 400);

  const participant = await loadFreeLessonParticipant(participantId);
  if (participant.id !== actor.id && participant.parent_profile_id !== actor.id) {
    throw httpError('Hodnotit může jen rodič dítěte nebo účastník sám.', 403);
  }

  const claim = await findFreeLessonClaim(participant, freeLessonIdentityKey(participant));
  const state = freeLessonRatingState(claim);
  if (!state) throw httpError('Hodnotit půjde, až trenér na tréninku načte QR první lekce.', 409);
  if (state.value) throw httpError('Tahle lekce už hodnocení má. Děkujeme!', 409);
  if (!state.open) throw httpError('Hodnotit šlo jeden den po lekci a ten už uplynul.', 409);

  const { data: saved, error } = await supabase
    .from('free_lesson_claims')
    .update({ rating, rating_comment: comment, rated_at: new Date().toISOString(), rated_by: actor.id })
    .eq('id', claim.id)
    .eq('status', 'used')
    .is('rating', null)
    .select('id,org_id,used_location,used_by_coach_id,rating,rating_comment')
    .maybeSingle();
  if (error) throw error;
  if (!saved) throw httpError('Tahle lekce už hodnocení má. Děkujeme!', 409);

  await notifyCoachesAboutFreeLessonRating(saved, participant);
  response.status(201).json({ rating: { open: false, until: state.until, value: saved.rating } });
}));

async function loadFreeLessonClaim(code) {
  const normalized = String(code || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!normalized.startsWith('TRIAL-')) return null;
  const { data, error } = await supabase
    .from('free_lesson_claims')
    .select('id,code,status,participant_id,org_id,used_at,used_location')
    .eq('code', normalized)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Takový kód první lekce neexistuje. Zkontroluj QR.', 404);
  return data;
}

// Trenér načetl QR — vrátí údaje dítěte, ať ví, koho vítá. Nic nezapisuje.
app.post('/api/coach/free-lesson/scan', asyncRoute(async (request, response) => {
  requireServices();
  await requireStaff(request);
  const claim = await loadFreeLessonClaim(requiredString(request.body.code, 'code'));
  if (!claim) throw httpError('Tohle není kód první lekce zdarma.', 400);

  const { data: participant, error } = await supabase
    .from('participants')
    .select('id,first_name,last_name,date_of_birth,parent_phone,parent_name,health_limits,allergies,parent_profile_id')
    .eq('id', claim.participant_id)
    .maybeSingle();
  if (error) throw error;
  let parentEmail = null;
  if (participant?.parent_profile_id) {
    const { data: parent } = await supabase.from('app_profiles').select('email,name').eq('id', participant.parent_profile_id).maybeSingle();
    parentEmail = parent?.email || null;
    if (!participant.parent_name && parent?.name) participant.parent_name = parent.name;
  }
  response.json({
    code: claim.code,
    status: claim.status,
    usedAt: claim.used_at,
    usedLocation: claim.used_location,
    participant: participant ? {
      id: participant.id,
      name: `${participant.first_name || ''} ${participant.last_name || ''}`.trim(),
      dateOfBirth: participant.date_of_birth,
      parentName: participant.parent_name,
      parentPhone: participant.parent_phone,
      parentEmail,
      healthLimits: participant.health_limits,
      allergies: participant.allergies,
    } : null,
  });
}));

// Trenér potvrdil, že dítě dorazilo — kód shoří. Atomicky: projde jen jednou.
app.post('/api/coach/free-lesson/confirm', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireStaff(request);
  const claim = await loadFreeLessonClaim(requiredString(request.body.code, 'code'));
  if (!claim) throw httpError('Tohle není kód první lekce zdarma.', 400);
  const location = optionalString(request.body.location) || null;

  const { data: locked, error } = await supabase
    .from('free_lesson_claims')
    .update({ status: 'used', used_at: new Date().toISOString(), used_location: location, used_by_coach_id: actor.id })
    .eq('id', claim.id)
    .eq('status', 'active')
    .select('id')
    .maybeSingle();
  if (error) throw error;
  if (!locked) throw httpError('Tahle první lekce už byla využitá — QR platí jen jednou.', 409);
  response.json({ ok: true });
}));

// Kdo přišel na první lekci zdarma: správce všechny, koordinátor svůj kraj, trenér ty, které načetl, a všechny z míst,
// kde učí. Bez parametru jen ti, kdo zatím nezaplatili (tak to čte appka do verze 1.0.15), s `?all=1` i zaplacení.
// Zaplaceno se počítá živě z nákupů. K lekci patří i hodnocení od rodiče (body, komentář) a kdo QR načetl.
app.get('/api/staff/free-lessons', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireStaff(request, { coordinator: true });

  let orgId;
  let visible = () => true;
  let contactsVisible = true; // koordinátor bez oprávnění „údaje dětí" vidí jen jméno
  let ratingsVisible = true; // a bez oprávnění „hodnocení tréninků" nevidí body ani komentář
  if (actor.role === 'admin') {
    orgId = await adminOrgId(actor);
  } else if (actor.role === 'coordinator') {
    const coordinator = await requireCoordinator(request);
    orgId = coordinator.orgId;
    contactsVisible = coordinator.permissions.children_data;
    ratingsVisible = coordinator.permissions.training_ratings;
    // Lekci bez zapsaného místa koordinátor nedostane: nejde poznat, jestli je z jeho kraje.
    const regionPlaces = await coordinatorRegionPlaces(coordinator);
    visible = (claim) => regionPlaces.has(claim.used_location);
  } else {
    const { data: coach, error } = await supabase.from('coach_profiles').select('org_id').eq('id', actor.id).maybeSingle();
    if (error) throw error;
    orgId = coach?.org_id || actor.org_id || VYS_ORG_ID;
    const places = (await chatCoachPlaceMap(orgId)).get(actor.id) || new Set();
    visible = (claim) => claim.used_by_coach_id === actor.id || places.has(claim.used_location);
  }

  const { data, error } = await supabase
    .from('free_lesson_claims')
    .select('id,participant_id,used_at,used_location,used_by_coach_id,rating,rating_comment')
    .eq('org_id', orgId)
    .eq('status', 'used')
    .order('used_at', { ascending: false })
    .limit(300);
  if (error) throw error;
  const claims = (data || []).filter(visible);
  if (claims.length === 0) { response.json({ freeLessons: [] }); return; }

  const participants = await chatSelectIn('participants', 'id,first_name,last_name,date_of_birth,parent_phone,parent_name,parent_profile_id', 'id', claims.map((claim) => claim.participant_id));
  const participantById = new Map(participants.map((row) => [row.id, row]));
  // Dítě mohlo přijít na zkoušku pod jedním záznamem a zaplatit pod druhým
  // (rodič ho přidal znovu) — zaplaceno se proto hledá přes všechny jeho záznamy.
  const sameNameRows = await chatSelectIn('participants', 'id,first_name,last_name,date_of_birth', 'last_name', participants.map((row) => String(row.last_name || '').trim()), (query) => query.eq('org_id', orgId));
  const idsByKey = new Map();
  for (const row of sameNameRows) {
    const key = freeLessonIdentityKey(row);
    if (key) idsByKey.set(key, [...(idsByKey.get(key) || []), row.id]);
  }
  const relatedIds = (participantId) => [participantId, ...(idsByKey.get(freeLessonIdentityKey(participantById.get(participantId))) || [])];
  const [paidRows, parents, coaches] = await Promise.all([
    chatSelectIn('parent_purchases', 'participant_id', 'participant_id', claims.flatMap((claim) => relatedIds(claim.participant_id)), (query) => query.in('status', ['Zaplaceno', 'Placeno']).neq('type', 'Workshop')),
    chatSelectIn('app_profiles', 'id,email,name', 'id', participants.map((row) => row.parent_profile_id)),
    chatSelectIn('app_profiles', 'id,name', 'id', claims.map((claim) => claim.used_by_coach_id)),
  ]);
  const paidIds = new Set(paidRows.map((row) => row.participant_id));
  const parentById = new Map(parents.map((row) => [row.id, row]));
  const coachNames = new Map(coaches.map((row) => [row.id, row.name]));

  const includePaid = String(request.query.all || '') === '1';
  const freeLessons = claims
    .map((claim) => {
      const participant = participantById.get(claim.participant_id);
      const parent = parentById.get(participant?.parent_profile_id);
      return {
        id: claim.id,
        participantId: claim.participant_id,
        name: participant ? chatChildName(participant) : 'Odebrané dítě',
        dateOfBirth: (contactsVisible && participant?.date_of_birth) || null,
        parentName: (contactsVisible && (participant?.parent_name || parent?.name)) || null,
        parentPhone: (contactsVisible && participant?.parent_phone) || null,
        parentEmail: (contactsVisible && parent?.email) || null,
        usedAt: claim.used_at,
        usedLocation: claim.used_location,
        paid: relatedIds(claim.participant_id).some((id) => paidIds.has(id)),
        rating: (ratingsVisible && claim.rating) || null,
        ratingComment: (ratingsVisible && claim.rating_comment) || null,
        // Trenér u lekcí, které načetl, vlastní jméno číst nepotřebuje.
        coachName: (!(actor.role === 'coach' && claim.used_by_coach_id === actor.id) && coachNames.get(claim.used_by_coach_id)) || null,
      };
    })
    .filter((row) => includePaid || !row.paid);

  response.json({ freeLessons });
}));

// ── Přihlášení přes Google / Apple: ochrana před druhým, prázdným účtem ─────
// Rodič se zaregistruje e-mailem a příště klepne na „Přihlásit přes Google".
// Google účet má jiný e-mail → vznikne nový prázdný účet a dítě v něm není
// (case Mandys a Veselá 10/2026, Bláha 1. 12. 2026). Appka se proto po návratu
// z Googlu/Applu zeptá sem, jestli na stejné jméno už účet neexistuje.

// Přihlášený uživatel i BEZ profilu (nově vzniklý OAuth účet profil ještě nemá).
async function requireAuthUser(request) {
  requireServices();
  const token = bearerTokenFromRequest(request);
  if (!token) throw httpError('Přihlášení je vyžadováno.', 401);
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) throw httpError('Přihlášení vypršelo nebo není platné.', 401);
  return data.user;
}

// m•••l@seznam.cz — dost na to, aby člověk svůj účet poznal, málo na zneužití.
function maskEmailForHint(email) {
  const match = /^([^@]+)@(.+)$/.exec(String(email || '').trim());
  if (!match) return null;
  const local = match[1];
  if (local.length <= 2) return `${local[0]}•••@${match[2]}`;
  return `${local[0]}•••${local[local.length - 1]}@${match[2]}`;
}

function personNameKey(value) {
  // Pořadí slov nehraje roli („Bláha Michal" = „Michal Blaha").
  return normalizePersonNamePart(value).split(' ').filter(Boolean).sort().join(' ');
}

function authUserLoginMethods(user) {
  const providers = new Set();
  for (const identity of user?.identities || []) if (identity?.provider) providers.add(identity.provider);
  for (const provider of user?.app_metadata?.providers || []) providers.add(provider);
  if (user?.app_metadata?.provider) providers.add(user.app_metadata.provider);
  return Array.from(providers).filter((provider) => ['email', 'google', 'apple', 'phone'].includes(provider));
}

app.post('/api/account/oauth-precheck', asyncRoute(async (request, response) => {
  const user = await requireAuthUser(request);

  const { data: ownProfile, error: ownError } = await supabase
    .from('app_profiles')
    .select('id,role')
    .eq('id', user.id)
    .maybeSingle();
  if (ownError) throw ownError;

  const meta = user.user_metadata || {};
  const fullName = String(meta.full_name || meta.name || '').trim();
  const nameKey = personNameKey(fullName);
  // Propojení účtu s Googlem/Applem funguje jen se zapnutým ručním propojováním
  // identit v Supabase Auth — appka nabídku ukáže jen tehdy, když je to povolené.
  const linkingEnabled = process.env.ACCOUNT_LINKING_ENABLED === '1';

  // Jedno slovo (jen křestní jméno) nebo prázdné jméno nic neříká — bez nápovědy.
  if (ownProfile || nameKey.split(' ').length < 2) {
    response.json({ hasProfile: Boolean(ownProfile), matches: [], linkingEnabled });
    return;
  }

  const firstToken = normalizePersonNamePart(fullName).split(' ')[0];
  const { data: candidates, error: candidatesError } = await supabase
    .from('app_profiles')
    .select('id,name,email,role')
    .neq('id', user.id)
    .limit(10000);
  if (candidatesError) throw candidatesError;

  const sameName = (candidates || [])
    .filter((profile) => firstToken && personNameKey(profile.name) === nameKey)
    .slice(0, 3);

  const matches = [];
  for (const profile of sameName) {
    let methods = [];
    let email = profile.email;
    try {
      const { data } = await supabase.auth.admin.getUserById(profile.id);
      methods = authUserLoginMethods(data?.user);
      email = data?.user?.email || email;
    } catch {
      methods = [];
    }
    // Skrytá adresa Applu (…@privaterelay.appleid.com) člověku nic neřekne.
    const hiddenEmail = /@privaterelay\.appleid\.com$/i.test(String(email || ''));
    matches.push({
      maskedEmail: hiddenEmail ? null : maskEmailForHint(email),
      methods: methods.length > 0 ? methods : ['email'],
      role: profile.role,
    });
  }

  response.json({ hasProfile: false, matches, linkingEnabled });
}));

// Zahodí PRÁZDNÝ účet, ze kterého se člověk vrací ke svému původnímu. Smaže
// jen účet bez profilu a bez jakýchkoli dat — jinak 409 a nic se neděje.
app.post('/api/account/discard-empty', asyncRoute(async (request, response) => {
  const user = await requireAuthUser(request);
  const id = user.id;

  const checks = await Promise.all([
    supabase.from('app_profiles').select('id', { count: 'exact', head: true }).eq('id', id),
    supabase.from('participants').select('id', { count: 'exact', head: true }).or(`id.eq.${id},parent_profile_id.eq.${id}`),
    supabase.from('parent_purchases').select('id', { count: 'exact', head: true }).eq('parent_profile_id', id),
    supabase.from('coach_profiles').select('id', { count: 'exact', head: true }).eq('id', id),
    supabase.from('coordinator_profiles').select('id', { count: 'exact', head: true }).eq('id', id),
    supabase.from('organization_members').select('profile_id', { count: 'exact', head: true }).eq('profile_id', id),
  ]);
  for (const check of checks) if (check.error) throw check.error;
  if (checks.some((check) => (check.count || 0) > 0)) {
    throw httpError('Tenhle účet není prázdný, nemažu ho.', 409);
  }

  const { error } = await supabase.auth.admin.deleteUser(id);
  if (error) throw error;
  response.json({ deleted: true });
}));

// ─── Záchranná brzda: účet účastníka patří ve skutečnosti rodiči ────────────
// Při registraci si rodiče občas vyberou roli „Účastník" a vyplní jméno dítěte.
// Takový účet nesmí nakupovat (requirePurchaser), takže rodič nemůže koupit
// permanentku a často to vzdá (case Fedorová, 4. 11. 2026). Tenhle endpoint
// účet převede na rodičovský a dítě z něj udělá samostatný záznam pod rodičem.
//
// Bezpečnostní pojistka: převést jde JEN účet, na kterém ještě nic není —
// žádný nákup, žádná docházka, žádný herní postup. Dítě, které appku používá,
// o nic přijít nemůže.
app.post('/api/account/switch-to-parent', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAuthenticatedProfile(request);

  if (profile.role === 'parent') {
    response.json({ ok: true, alreadyParent: true });
    return;
  }
  if (profile.role !== 'participant') {
    throw httpError('Přepnout na rodičovský účet jde jen z účtu účastníka.', 403);
  }

  const { data: self, error: selfError } = await supabase
    .from('participants')
    .select('id,first_name,last_name,date_of_birth,parent_phone,org_id,xp,attendance_done,active_course,extra_courses')
    .eq('id', profile.id)
    .maybeSingle();
  if (selfError) throw selfError;

  // Má na účtu něco viset? Pak ruce pryč — ať to vyřeší admin ručně.
  const [{ count: purchaseCount }, { data: passes }] = await Promise.all([
    supabase.from('parent_purchases').select('id', { count: 'exact', head: true }).eq('parent_profile_id', profile.id),
    supabase.from('digital_passes').select('id').eq('participant_id', profile.id).limit(1),
  ]);
  const hasProgress = Boolean(self && ((Number(self.xp) || 0) > 0 || (Number(self.attendance_done) || 0) > 0));
  if ((purchaseCount || 0) > 0 || (passes || []).length > 0 || hasProgress) {
    throw httpError('Na tomhle účtu už je nákup nebo postup ve hře. Napiš nám a převedeme ho ručně, ať o nic nepřijdeš.', 409);
  }

  const orgId = self?.org_id || profile.org_id || VYS_ORG_ID;
  const parentName = optionalString(request.body.parentName);

  const updates = { role: 'parent' };
  if (parentName) updates.name = parentName;
  const { error: profileError } = await supabase.from('app_profiles').update(updates).eq('id', profile.id);
  if (profileError) throw profileError;

  await supabase.from('organization_members').update({ role: 'parent' }).eq('profile_id', profile.id);

  // Dítě z původního „self" záznamu přepojíme pod rodiče jako samostatné.
  let childId = null;
  if (self && (self.first_name || self.last_name)) {
    childId = crypto.randomUUID();
    const { error: childError } = await supabase.from('participants').insert({
      id: childId,
      first_name: self.first_name,
      last_name: self.last_name,
      date_of_birth: self.date_of_birth,
      parent_phone: self.parent_phone,
      parent_profile_id: profile.id,
      org_id: orgId,
      active_course: self.active_course,
      extra_courses: self.extra_courses,
      paid_status: 'due',
      claim_code: participantClaimCode(),
    });
    if (childError) throw childError;
    await supabase.from('participants').delete().eq('id', profile.id);
  }

  response.json({ ok: true, childId });
}));

// ─── Zpětný zápis docházky dítěte ───────────────────────────────────────────
// Dítě přišlo na trénink, ale nikdo ho nezapsal (zapomenutá kartička, vybitý
// telefon, trenér zapomněl). Admin — a koordinátor, pokud mu to admin povolí
// oprávněním `backdated_child_attendance` — může docházku doplnit zpětně
// k danému datu. Koordinátor jen dětem a na místa ze svého kraje.
// Logika kopíruje `teamvys_record_manual_attendance`, jen s vybraným dnem
// místo dneška a s dítětem vybraným podle id.

function czechDayText(isoDay) {
  const [year, month, day] = isoDay.split('-');
  return `${day}. ${month}. ${year}`;
}

function locationSlug(place) {
  const slug = String(place || 'bez-lokality')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'bez-lokality';
}

// Kdo smí docházku dětí zapsat zpětně nebo smazat: admin ve svém klubu kdekoli,
// koordinátor s povolením jen na místech svého kraje (`regionPlaces`).
async function requireChildAttendanceEditor(request) {
  const actor = await requireStaff(request, { coordinator: true });
  if (actor.role === 'admin') {
    return { actor, orgId: await adminOrgId(actor), regionPlaces: null };
  }
  if (actor.role !== 'coordinator') {
    throw httpError('Docházku dětí může zpětně zapsat nebo smazat jen admin nebo koordinátor.', 403);
  }
  const coordinator = await requireCoordinator(request);
  if (coordinator.permissions.backdated_child_attendance === false) {
    throw httpError('Zpětné úpravy docházky dětí ti admin vypnul.', 403);
  }
  return { actor, orgId: coordinator.orgId, regionPlaces: await coordinatorRegionPlaces(coordinator) };
}

app.post('/api/staff/child-attendance/backdated', asyncRoute(async (request, response) => {
  requireServices();
  const { actor, orgId: actorOrgId, regionPlaces } = await requireChildAttendanceEditor(request);

  const participantId = requiredString(request.body.participantId, 'participantId');
  const location = requiredString(request.body.location, 'lokalita');
  const isoDay = requiredString(request.body.date, 'datum');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDay)) throw httpError('Datum musí být ve tvaru YYYY-MM-DD.', 400);
  if (regionPlaces && !regionPlaces.has(location)) throw httpError('Tohle místo nepatří do tvého kraje.', 403);

  const today = todayIsoDate();
  if (isoDay > today) throw httpError('Docházku nejde zapsat dopředu — vyber dnešek nebo starší den.', 400);

  const { data: participant, error: participantError } = await supabase
    .from('participants')
    .select('id,first_name,last_name,org_id,active_course,extra_courses,attendance_done,attendance_total')
    .eq('id', participantId)
    .maybeSingle();
  if (participantError) throw participantError;
  if (!participant) throw httpError('Dítě nenalezeno.', 404);
  if ((participant.org_id || VYS_ORG_ID) !== actorOrgId) {
    throw httpError('Dítě nepatří k tvé organizaci.', 403);
  }

  const childName = `${participant.first_name || ''} ${participant.last_name || ''}`.replace(/\s+/g, ' ').trim();
  const dateText = czechDayText(isoDay);
  const recordId = `children-manual-${locationSlug(location)}-${isoDay}`;

  // Dítě se dvěma místy (permanentka na jedno, chodí i na druhé): zápis pod
  // místo, kde se ten den netrénuje, vytvořil v adminu „lekci" s jedním dítětem
  // a bez trenéra. Když se ten den trénuje na jeho druhém místě, pošleme tam.
  const weekdayName = SCHEDULE_DAY_NAMES[(new Date(`${isoDay}T12:00:00Z`).getUTCDay() + 6) % 7];
  const childLocations = Array.from(new Set([
    participant.active_course,
    ...(Array.isArray(participant.extra_courses) ? participant.extra_courses : []),
  ].filter(Boolean)));
  if (regionPlaces && !childLocations.some((place) => regionPlaces.has(place))) {
    throw httpError('Tohle dítě nepatří do tvého kraje.', 403);
  }
  const { data: scheduleRows, error: scheduleError } = await supabase
    .from('products')
    .select('place,primary_meta')
    .eq('org_id', actorOrgId)
    .in('place', Array.from(new Set([location, ...childLocations])));
  if (scheduleError) throw scheduleError;
  const trainsOn = (place, dayName) => (scheduleRows || []).some((row) =>
    row.place === place && normalizeDayName(row.primary_meta).startsWith(normalizeDayName(dayName)));
  const hasSchedule = SCHEDULE_DAY_NAMES.some((dayName) => trainsOn(location, dayName));
  if (hasSchedule && !trainsOn(location, weekdayName)) {
    const otherPlace = childLocations.find((place) => place !== location && trainsOn(place, weekdayName));
    if (otherPlace) {
      throw httpError(`${dateText} je ${weekdayName.toLowerCase()} a na místě „${location}" se ten den netrénuje. ${childName} chodí ten den na „${otherPlace}" — vyber prosím tohle místo.`, 409);
    }
  }

  // Idempotence: dvakrát za stejný den na stejném místě se dítě nezapíše.
  const { data: existing, error: existingError } = await supabase
    .from('child_attendance_records')
    .select('id,attendees')
    .eq('date_text', dateText)
    .eq('location', location);
  if (existingError) throw existingError;
  const alreadyThere = (existing || []).some((row) =>
    Array.isArray(row.attendees) && row.attendees.some((item) => item?.name === childName));
  if (alreadyThere) {
    throw httpError(`${childName} už má na ${dateText} docházku zapsanou.`, 409);
  }

  const flags = await orgFeatureFlags(participant.org_id || VYS_ORG_ID);
  const coinsNfcOnly = flags.attendance_coins_nfc_only === true;

  if (!coinsNfcOnly) {
    await supabase
      .from('participants')
      .update({ attendance_done: (Number(participant.attendance_done) || 0) + 1 })
      .eq('id', participant.id);
  }

  const attendee = { name: childName, time: '—', method: actor.role === 'coordinator' ? 'Zpětně koordinátorem' : 'Zpětně adminem' };
  const row = (existing || []).find((item) => item.id === recordId);
  const attendees = Array.isArray(row?.attendees)
    ? [...row.attendees.filter((item) => item?.name !== childName), attendee]
    : [attendee];

  const { error: upsertError } = await supabase
    .from('child_attendance_records')
    .upsert({
      id: recordId,
      session_id: optionalString(request.body.sessionId) || null,
      date_text: dateText,
      location,
      attendees,
      org_id: participant.org_id || VYS_ORG_ID,
    }, { onConflict: 'id' });
  if (upsertError) throw upsertError;

  // Odečtení vstupu z permanentky (nebo tiknutí členství), stejně jako u skenu.
  const { data: passes, error: passError } = await supabase
    .from('digital_passes')
    .select('id,pass_kind,expires_at,used_entries,total_entries,manual_entries,holder_name,location')
    .eq('participant_id', participant.id);
  if (passError) throw passError;

  const extraCourses = Array.isArray(participant.extra_courses) ? participant.extra_courses : [];
  const usable = (passes || [])
    .filter((pass) => !isTicketPass(pass))
    .filter((pass) => pass.location === location || extraCourses.includes(location))
    .filter((pass) => (pass.pass_kind === 'membership'
      ? String(pass.expires_at || '') >= isoDay
      : Number(pass.used_entries) < Number(pass.total_entries)))
    .sort((a, b) => (a.location === location ? 0 : 1) - (b.location === location ? 0 : 1));

  const pass = usable[0] || null;
  let entriesLeft = null;
  if (pass) {
    const isMembership = pass.pass_kind === 'membership';
    const usedEntries = isMembership
      ? Number(pass.used_entries) + 1
      : Math.min(Number(pass.used_entries) + 1, Number(pass.total_entries));
    await supabase
      .from('digital_passes')
      .update({
        used_entries: usedEntries,
        manual_entries: (Number(pass.manual_entries) || 0) + 1,
        last_scan_at: `${dateText} (zpětný zápis)`,
        last_scan_place: location,
      })
      .eq('id', pass.id);
    if (!isMembership) {
      entriesLeft = Math.max(Number(pass.total_entries) - usedEntries, 0);
      await supabase
        .from('coach_wards')
        .update({ entries_left: entriesLeft, last_attendance: dateText })
        .eq('name', pass.holder_name)
        .contains('locations', [location]);
    } else {
      await supabase
        .from('coach_wards')
        .update({ last_attendance: dateText })
        .eq('name', pass.holder_name)
        .contains('locations', [location]);
    }
  }

  response.status(201).json({
    ok: true,
    participantId: participant.id,
    childName,
    dateText,
    location,
    passFound: Boolean(pass),
    entriesLeft,
  });
}));

// Smazání špatného zápisu (dítě na tréninku nebylo, nebo se zapsalo jiné). Všechno, co zápis
// udělal — vstup, docházku i oznámení rodiči — vrací najednou `teamvys_remove_child_attendance`.
app.post('/api/staff/child-attendance/remove', asyncRoute(async (request, response) => {
  requireServices();
  const { actor, orgId, regionPlaces } = await requireChildAttendanceEditor(request);
  const recordId = requiredString(request.body.recordId, 'recordId');
  const childName = requiredString(request.body.childName, 'childName');

  const { data: record, error: recordError } = await supabase
    .from('child_attendance_records')
    .select('location')
    .eq('id', recordId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (recordError) throw recordError;
  if (!record) throw httpError('Tenhle zápis už tu není.', 404);
  if (regionPlaces && !regionPlaces.has(record.location)) throw httpError('Tohle místo nepatří do tvého kraje.', 403);

  const { data: result, error } = await supabase.rpc('teamvys_remove_child_attendance', {
    p_record_id: recordId,
    p_child_name: childName,
    p_org_id: orgId,
    p_actor_id: actor.id,
    p_actor_label: actor.role === 'coordinator' ? 'koordinátor' : 'admin',
  });
  if (error) throw error;
  if (result?.status !== 'removed') throw httpError('Tenhle zápis už tu není.', 404);

  response.json({ ok: true, entryReturned: result.entryReturned, entriesLeft: result.entriesLeft });
}));

// ─── E-mail rodiči po naskenování zvládnutého triku ──────────────────────────
// Appka to volá best-effort po úspěšném claimu. Idempotence přes deterministické
// id v parent_notifications (trik + dítě) — e-mail odejde jen při prvním zápisu.
// ─── Zapomenutá NFC kartička → e-mail rodiči ─────────────────────────────────
// Trenér dítě zapsal ručně. Pokud má dítě spárovanou fyzickou kartičku a org
// má funkci zapnutou, rodiči odejde e-mail „doneste ji příště" (max 1× denně).
app.post('/api/notifications/forgot-card', asyncRoute(async (request, response) => {
  requireServices();
  await requireStaff(request);

  const participantId = requiredString(request.body.participantId, 'participantId');
  const place = optionalString(request.body.location);
  const location = place || 'Trénink';

  const { data: participant, error: participantError } = await supabase
    .from('participants')
    .select('id,first_name,last_name,parent_profile_id,org_id,active_course')
    .eq('id', participantId)
    .maybeSingle();
  if (participantError) throw participantError;
  if (!participant) throw httpError('Účastník nenalezen.', 404);

  const orgId = participant.org_id || VYS_ORG_ID;
  const flags = await orgFeatureFlags(orgId);
  if (flags.attendance_forgot_card_email !== true) {
    response.json({ ok: true, sent: false, reason: 'disabled' });
    return;
  }
  // Vypnutý modul NFC kartičky → žádné e-maily o kartičce (staré buildy to volají dál).
  if (!(await orgModuleEnabled(orgId, 'module_nfc'))) {
    response.json({ ok: true, sent: false, reason: 'module-off' });
    return;
  }

  // Jen děti se spárovanou fyzickou kartičkou — dítě s převedenou papírovou
  // permanentkou (NFC-MANUAL-*) žádnou kartu nemá, nemá co zapomenout.
  const { data: passes, error: passError } = await supabase
    .from('digital_passes')
    .select('id,nfc_chip_id,pass_kind,last_scan_at,last_scan_place')
    .eq('participant_id', participant.id);
  if (passError) throw passError;
  const hasPhysicalChip = (passes || []).some((pass) => pass.nfc_chip_id && !/^(NFC|QR)-/i.test(String(pass.nfc_chip_id).trim()));
  if (!hasPhysicalChip) {
    response.json({ ok: true, sent: false, reason: 'no-physical-card' });
    return;
  }

  // Kartičku zapomnělo jen dítě, kterému ruční zápis právě odečetl zaplacený vstup. Když neodečetl
  // nic (permanentka je vyčerpaná nebo patří jinam), čtečka kartičku přečetla a vstup odmítla
  // a trenér pak dítě zapsal ručně. Rodiči by jinak přišlo, že ji dítě nemělo (17. 12. 2026).
  const today = pragueDayKey();
  const paidEntryNow = (passes || []).some((pass) => !isTicketPass(pass)
    && (!place || pass.last_scan_place === place)
    && passScanDayKey(pass.last_scan_at) === today);
  if (!paidEntryNow) {
    response.json({ ok: true, sent: false, reason: 'no-paid-entry' });
    return;
  }

  const participantName = `${participant.first_name || ''} ${participant.last_name || ''}`.trim() || 'Dítě';
  const now = new Date();
  const dayKey = now.toISOString().slice(0, 10);
  const createdAtText = `${now.toLocaleDateString('cs-CZ')} ${now.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}`;

  // Idempotence: 1 upozornění na dítě a den (řádek v centru oznámení = zámek).
  const { data: inserted, error: notifError } = await supabase
    .from('parent_notifications')
    .upsert({
      id: `forgot-card-${participant.id}-${dayKey}`,
      participant_name: participantName,
      participant_id: participant.id,
      parent_profile_id: participant.parent_profile_id || null,
      org_id: orgId,
      location,
      method: 'Kartička',
      text: `${participantName} dnes neměl(a) NFC kartičku — zapsali jsme docházku ručně. Příště ji prosím přibalte.`,
      created_at_text: createdAtText,
      created_at: now.toISOString(),
    }, { onConflict: 'id', ignoreDuplicates: true })
    .select('id');
  if (notifError) throw notifError;
  if (!inserted || inserted.length === 0) {
    response.json({ ok: true, sent: false, reason: 'already-notified' });
    return;
  }

  const to = await profileReceiptEmail(participant.parent_profile_id, null);
  const emailer = paymentEmailer();
  if (!to || !emailer) {
    response.json({ ok: true, sent: false, reason: to ? 'smtp-not-configured' : 'no-parent-email' });
    return;
  }

  const coinsOn = flags.attendance_coins_nfc_only === true;
  const bonusOn = flags.attendance_nfc_bonus_entry === true;
  const motivationBits = [];
  if (coinsOn) motivationBits.push('za vstup načtený kartičkou sbírá v aplikaci klubíčka na maskoty');
  if (bonusOn) motivationBits.push('permanentka odchozená celá přes kartičku dostane jeden vstup navíc zdarma');
  const motivationHtml = motivationBits.length > 0
    ? `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3F3A52">A vyplatí se to i ${escapeHtml(participantName)}: ${escapeHtml(motivationBits.join(' a '))}.</p>`
    : '';

  const brand = await emailBrandForOrg(orgId);
  const html = brandEmailHtml({
    brand,
    heading: 'NFC kartička zůstala doma 🪪',
    intro: `<b>${escapeHtml(participantName)}</b> dnes přišel/přišla na trénink bez NFC kartičky, docházku jsme proto zapsali ručně. Prosíme, přibalte ji příště s sebou — pípnutí na začátku tréninku nám docházku hodně urychlí.`,
    rows: [
      ['Trénink', location],
      ['Kdy', createdAtText],
    ],
    extraHtml: motivationHtml,
    outro: 'Děkujeme, že na kartičku myslíte.',
  });

  try {
    await emailer.sendMail({ ...emailSenderFor(brand), to, subject: `${participantName} dnes zapomněl(a) NFC kartičku`, html });
    response.json({ ok: true, sent: true });
  } catch (mailError) {
    console.error('Forgot-card email failed:', mailError?.message || mailError);
    response.json({ ok: true, sent: false, reason: 'smtp-error' });
  }
}));

// ─── Bonusový vstup za permanentku odchozenou celou přes NFC ─────────────────
// Bonus přidělila scan RPC (bonus_entry_granted); tady se jen oznamuje rodiči.
// Údaje se berou z DB, ne z klienta — passId jen ukazuje, o kterou kartu jde.
app.post('/api/notifications/nfc-bonus-entry', asyncRoute(async (request, response) => {
  requireServices();
  await requireStaff(request);

  const passId = requiredString(request.body.passId, 'passId');
  const { data: pass, error: passError } = await supabase
    .from('digital_passes')
    .select('id,participant_id,holder_name,title,location,total_entries,used_entries,org_id,bonus_entry_granted,manual_entries')
    .eq('id', passId)
    .maybeSingle();
  if (passError) throw passError;
  if (!pass || !pass.bonus_entry_granted) {
    response.json({ ok: true, sent: false, reason: 'no-bonus' });
    return;
  }

  const { data: participant } = await supabase
    .from('participants')
    .select('id,first_name,last_name,parent_profile_id,org_id')
    .eq('id', pass.participant_id)
    .maybeSingle();
  const participantName = `${participant?.first_name || ''} ${participant?.last_name || ''}`.trim() || pass.holder_name || 'Dítě';
  const orgId = pass.org_id || participant?.org_id || VYS_ORG_ID;
  if (!(await orgModuleEnabled(orgId, 'module_nfc'))) {
    response.json({ ok: true, sent: false, reason: 'module-off' });
    return;
  }
  const now = new Date();
  const createdAtText = `${now.toLocaleDateString('cs-CZ')} ${now.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}`;

  const { data: inserted, error: notifError } = await supabase
    .from('parent_notifications')
    .upsert({
      id: `nfc-bonus-${pass.id}`,
      participant_name: participantName,
      participant_id: pass.participant_id,
      parent_profile_id: participant?.parent_profile_id || null,
      org_id: orgId,
      location: pass.location || 'Trénink',
      method: 'Bonus',
      text: `🎉 ${participantName} odchodil(a) celou permanentku s NFC kartičkou — přidali jsme jeden vstup zdarma!`,
      created_at_text: createdAtText,
      created_at: now.toISOString(),
    }, { onConflict: 'id', ignoreDuplicates: true })
    .select('id');
  if (notifError) throw notifError;
  if (!inserted || inserted.length === 0) {
    response.json({ ok: true, sent: false, reason: 'already-notified' });
    return;
  }

  if (participant?.parent_profile_id) {
    void sendExpoPushToProfiles([participant.parent_profile_id], 'Vstup zdarma! 🎉', `${participantName} nezapomněl(a) NFC kartičku ani jednou — permanentka má teď jeden vstup navíc.`);
  }

  const to = await profileReceiptEmail(participant?.parent_profile_id, null);
  const emailer = paymentEmailer();
  if (!to || !emailer) {
    response.json({ ok: true, sent: false, reason: to ? 'smtp-not-configured' : 'no-parent-email' });
    return;
  }

  const brand = await emailBrandForOrg(orgId);
  const html = brandEmailHtml({
    brand,
    heading: 'Vstup zdarma za vzornou kartičku 🎉',
    intro: `<b>${escapeHtml(participantName)}</b> odchodil(a) celou permanentku a pokaždé měl(a) s sebou NFC kartičku. Jako poděkování jsme na permanentku přidali <b>jeden vstup zdarma</b>.`,
    rows: [
      ['Permanentka', pass.title || 'Permanentka'],
      ['Kroužek', pass.location || '—'],
      ['Vstupů teď', `${pass.used_entries}/${pass.total_entries} (bonus započten)`],
    ],
    outro: 'Jen tak dál! 💪',
  });

  try {
    await emailer.sendMail({ ...emailSenderFor(brand), to, subject: `🎉 ${participantName} má vstup zdarma za NFC kartičku`, html });
    response.json({ ok: true, sent: true });
  } catch (mailError) {
    console.error('NFC bonus email failed:', mailError?.message || mailError);
    response.json({ ok: true, sent: false, reason: 'smtp-error' });
  }
}));

app.post('/api/notifications/trick-learned', asyncRoute(async (request, response) => {
  requireServices();
  await requireAuthenticatedProfile(request);

  const participantId = requiredString(request.body.participantId, 'participantId');
  const trickId = requiredString(request.body.trickId, 'trickId');
  const trickTitle = optionalString(request.body.trickTitle) || 'nový trik';

  const { data: participant, error: participantError } = await supabase
    .from('participants')
    .select('id,first_name,last_name,parent_profile_id,org_id,active_course')
    .eq('id', participantId)
    .maybeSingle();
  if (participantError) throw participantError;
  if (!participant) throw httpError('Účastník nenalezen.', 404);

  const participantName = `${participant.first_name || ''} ${participant.last_name || ''}`.trim() || 'Dítě';
  const now = new Date();
  const createdAtText = `${now.toLocaleDateString('cs-CZ')} ${now.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}`;
  const safeTrickKey = trickId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) || 'trik';

  const { data: inserted, error: notifError } = await supabase
    .from('parent_notifications')
    .upsert({
      id: `trick-${participant.id}-${safeTrickKey}`,
      participant_name: participantName,
      participant_id: participant.id,
      parent_profile_id: participant.parent_profile_id || null,
      org_id: participant.org_id || VYS_ORG_ID,
      location: participant.active_course || 'Trénink',
      method: 'Trik',
      text: `🎉 ${participantName} právě zvládl(a) nový trik: ${trickTitle}!`,
      created_at_text: createdAtText,
      created_at: now.toISOString(),
    }, { onConflict: 'id', ignoreDuplicates: true })
    .select('id');
  if (notifError) throw notifError;

  // Duplicitní claim (upsert nic nevložil) → e-mail už jednou odešel.
  if (!inserted || inserted.length === 0) {
    response.json({ ok: true, sent: false, reason: 'already-notified' });
    return;
  }

  // Push rodiči (best-effort, bez čekání).
  if (participant.parent_profile_id) {
    void sendExpoPushToProfiles([participant.parent_profile_id], 'Nový trik! 🎉', `${participantName} právě zvládl(a) trik ${trickTitle}. Mrkni do aplikace!`);
  }

  const to = await profileReceiptEmail(participant.parent_profile_id, null);
  const emailer = paymentEmailer();
  if (!to || !emailer) {
    response.json({ ok: true, sent: false, reason: to ? 'smtp-not-configured' : 'no-parent-email' });
    return;
  }

  const brand = await emailBrandForOrg(participant.org_id);
  const html = brandEmailHtml({
    brand,
    heading: `${participantName} zvládl(a) nový trik! 🎉`,
    intro: `Máme radost — <b>${participantName}</b> dnes na tréninku předvedl(a) trenérovi nový trik a ten mu ho oficiálně uznal.`,
    rows: [
      ['Trik', trickTitle],
      ['Kde', participant.active_course || `Trénink ${brand.shortName}`],
      ['Kdy', createdAtText],
    ],
    extraHtml: '<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3F3A52">Celý skill tree, nasbírané XP a pokrok najdete v aplikaci v sekci <b>Triky</b>.</p>',
    outro: 'Pochvalte doma! 💪',
  });

  try {
    await emailer.sendMail({
      ...emailSenderFor(brand),
      to,
      subject: `🎉 ${participantName} se naučil(a) nový trik — ${trickTitle}`,
      html,
    });
    response.json({ ok: true, sent: true });
  } catch (mailError) {
    console.error('Trick email failed:', mailError?.message || mailError);
    response.json({ ok: true, sent: false, reason: 'smtp-error' });
  }
}));

// Sourozenecká sleva na permanentku: DRUHÉ a TŘETÍ dítě v rodině má −250 Kč,
// první a čtvrté+ platí plnou cenu. Pořadí dětí určuje datum prvního
// zaplaceného nákupu permanentky; dítě bez nákupní historie se řadí za
// sourozence, kteří už permanentku mají. Sleva platí i při obnově permanentky
// (dítě zůstává „druhé/třetí" trvale).
const SIBLING_DISCOUNT_CZK = 250;

async function siblingDiscountForPurchase(parentProfileId, participantId, productType) {
  if (productType !== 'Kroužek' || !parentProfileId) return 0;
  const { data: rows, error } = await supabase
    .from('parent_purchases')
    .select('participant_id, created_at')
    .eq('parent_profile_id', parentProfileId)
    .eq('type', 'Kroužek')
    .eq('status', 'Zaplaceno')
    .order('created_at', { ascending: true });
  if (error) throw error;

  const siblingOrder = [];
  for (const row of rows || []) {
    if (row.participant_id && !siblingOrder.includes(row.participant_id)) siblingOrder.push(row.participant_id);
  }
  let rank = siblingOrder.indexOf(participantId);
  if (rank === -1) rank = siblingOrder.length;
  // rank 0 = první dítě (plná cena), 1–2 = druhé a třetí (sleva), 3+ = plná cena
  if (rank !== 1 && rank !== 2) return 0;

  // Sleva patří SOUROZENCI, ne každé jeho permanentce: druhé a třetí dítě ji
  // dostane jen na svůj první kroužek. Dřív měl sourozenec slevu na všechny
  // své permanentky (Aneta Moravcová 2× 250 Kč, 5. 11. 2026) — rodina se
  // dvěma dětmi na dvou kroužcích tak dostala dvojnásobek.
  const childAlreadyHasCourse = (rows || []).some((row) => row.participant_id === participantId);
  return childAlreadyHasCourse ? 0 : SIBLING_DISCOUNT_CZK;
}

// ─── Členství s automatickou obnovou: Stripe Subscription přes hosted Checkout ───
// Jedno předplatné = jedno dítě × jeden kroužek. Každá zaplacená faktura
// (invoice.paid) prodlouží členskou permanentku do konce období.
function isoDayFromUnix(seconds) {
  if (!seconds) return null;
  const d = new Date(Number(seconds) * 1000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

app.post('/api/payments/membership-subscription', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requirePurchaser(request);

  const productId = requiredString(request.body.productId, 'productId');
  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);
  const participantName = requiredString(request.body.participantName, 'participantName');
  const successUrl = requiredString(request.body.successUrl, 'successUrl');
  const cancelUrl = requiredString(request.body.cancelUrl, 'cancelUrl');
  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const receiptEmail = await profileReceiptEmail(parentProfileId, request.body.receiptEmail || actor.email);

  const product = await ensureProductCapacity(productId, participantId);
  await assertOrgHasRoomForChild(product.org_id, participantId);
  if (product.billing_model !== 'membership') throw httpError('Automatická obnova jde jen u členství na období.', 409);
  const months = Math.max(1, Number(product.membership_months) || 0);
  if (!months || product.membership_valid_until) throw httpError('Tohle členství má pevné datum konce — kupuje se jednorázově.', 409);
  await assertRequiredDocumentsSigned(product, participantId, participantName);

  const amount = Math.round(Number(product.price));
  if (!(amount > 0)) throw httpError('Produkt nemá cenu.', 409);
  const { orgStripe, orgId } = await getProductOrgStripe(product);

  const metadata = {
    membership_subscription: '1',
    parent_profile_id: parentProfileId,
    product_id: product.id,
    participant_id: participantId,
    participant_name: participantName,
    type: product.type,
    title: product.title,
    place: product.place,
    price_label: product.price_label || `${amount} Kč`,
    org_id: orgId,
    receipt_email: receiptEmail || '',
    ad_consent: request.body.adConsent === true ? '1' : '',
  };

  const session = await orgStripe.checkout.sessions.create({
    mode: 'subscription',
    locale: 'cs',
    success_url: successUrl,
    cancel_url: cancelUrl,
    customer_email: receiptEmail || undefined,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'czk',
        unit_amount: amount * 100,
        recurring: { interval: 'month', interval_count: months },
        product_data: { name: product.title, description: `${product.place} · ${participantName} · automatická obnova` },
      },
    }],
    subscription_data: { metadata },
    metadata,
  });

  response.status(201).json({ id: session.id, url: session.url });
}));

// Rodič: seznam svých předplatných (k zobrazení + zrušení).
app.get('/api/payments/membership-subscriptions', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const { data, error } = await supabase
    .from('membership_subscriptions')
    .select('id,product_id,participant_id,participant_name,pass_id,status,cancel_at_period_end,current_period_end,created_at,org_id')
    .eq('parent_profile_id', actor.id)
    .order('created_at', { ascending: false });
  if (error) throw error;
  const productIds = Array.from(new Set((data || []).map((row) => row.product_id)));
  const { data: products } = productIds.length > 0
    ? await supabase.from('products').select('id,title,place,price,price_label,membership_months').in('id', productIds)
    : { data: [] };
  const productById = new Map((products || []).map((p) => [p.id, p]));
  response.json({
    subscriptions: (data || []).map((row) => ({
      id: row.id,
      productId: row.product_id,
      participantId: row.participant_id,
      participantName: row.participant_name,
      status: row.status,
      cancelAtPeriodEnd: row.cancel_at_period_end,
      currentPeriodEnd: row.current_period_end,
      title: productById.get(row.product_id)?.title || '',
      place: productById.get(row.product_id)?.place || '',
      price: productById.get(row.product_id)?.price || null,
      months: productById.get(row.product_id)?.membership_months || null,
    })),
  });
}));

// Rodič ruší automatickou obnovu — členství doběhne do konce zaplaceného období.
app.post('/api/payments/membership-subscriptions/:id/cancel', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const id = requiredString(request.params.id, 'id');
  const { data: row, error } = await supabase.from('membership_subscriptions').select('id,org_id,parent_profile_id,status').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!row || (actor.role !== 'admin' && row.parent_profile_id !== actor.id)) throw httpError('Předplatné nenalezeno.', 404);
  const orgStripe = await requireOrgStripe(row.org_id);
  const updated = await orgStripe.subscriptions.update(id, { cancel_at_period_end: true });
  await supabase.from('membership_subscriptions').update({ cancel_at_period_end: true, current_period_end: isoDayFromUnix(updated.current_period_end), updated_at: new Date().toISOString() }).eq('id', id);
  response.json({ ok: true, currentPeriodEnd: isoDayFromUnix(updated.current_period_end) });
}));

// Webhook: založení předplatného (checkout dokončen).
async function handleMembershipCheckoutCompleted(session, stripeClient, sourceOrgId = null) {
  const metadata = session.metadata || {};
  if (metadata.membership_subscription !== '1' || !session.subscription) return;
  await assertConnectPaymentOrg(sourceOrgId, { productId: metadata.product_id });
  const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
  let periodEnd = null;
  try {
    const sub = await stripeClient.subscriptions.retrieve(subscriptionId);
    periodEnd = isoDayFromUnix(sub.current_period_end);
  } catch (error) {
    console.error('membership subscription retrieve failed:', error?.message || error);
  }
  const { error } = await supabase.from('membership_subscriptions').upsert({
    id: subscriptionId,
    org_id: sourceOrgId || metadata.org_id || VYS_ORG_ID,
    product_id: metadata.product_id,
    participant_id: metadata.participant_id,
    participant_name: metadata.participant_name,
    parent_profile_id: metadata.parent_profile_id || null,
    stripe_customer_id: typeof session.customer === 'string' ? session.customer : session.customer?.id || null,
    status: 'active',
    current_period_end: periodEnd,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'id' });
  if (error) throw error;
}

// Webhook: zaplacená faktura předplatného → nákup + prodloužení členské permanentky.
async function handleMembershipInvoicePaid(invoice, stripeClient, sourceOrgId = null) {
  const subscriptionId = typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription?.id || invoice.parent?.subscription_details?.subscription || null;
  if (!subscriptionId) return false;
  let sub;
  try {
    sub = await stripeClient.subscriptions.retrieve(subscriptionId);
  } catch {
    return false;
  }
  const metadata = sub?.metadata || {};
  if (metadata.membership_subscription !== '1') return false;

  const product = await getProduct(metadata.product_id);
  // Z připojeného účtu klubu smí přijít jen členství téhož klubu.
  if (sourceOrgId && sourceOrgId !== VYS_ORG_ID && (product.org_id || VYS_ORG_ID) !== sourceOrgId) return false;
  const line = invoice.lines?.data?.[0];
  const periodEnd = isoDayFromUnix(line?.period?.end || sub.current_period_end);
  const amount = Math.round(Number(invoice.amount_paid || 0) / 100);
  const purchaseId = `stripe-inv-${invoice.id}`;
  const paymentIntentId = typeof invoice.payment_intent === 'string' ? invoice.payment_intent : invoice.payment_intent?.id || null;

  const { data: existing } = await supabase.from('parent_purchases').select('id,status').eq('id', purchaseId).maybeSingle();
  const purchaseRow = {
    id: purchaseId,
    org_id: metadata.org_id || product.org_id || VYS_ORG_ID,
    parent_profile_id: metadata.parent_profile_id || null,
    product_id: product.id,
    participant_id: metadata.participant_id,
    participant_name: metadata.participant_name,
    type: product.type,
    title: product.title,
    amount,
    original_amount: amount,
    discount_amount: 0,
    price_label: `${product.price_label || `${amount} Kč`} · automatická obnova`,
    place: product.place,
    status: 'Zaplaceno',
    paid_at: new Date().toLocaleDateString('cs-CZ'),
    event_date: null,
    expires_at: periodEnd,
    stripe_payment_intent_id: paymentIntentId,
  };
  const { data: purchase, error } = await supabase.from('parent_purchases').upsert(purchaseRow, { onConflict: 'id' }).select().single();
  if (error) throw error;

  // Permanentka: prodloužit existující členskou, jinak založit.
  const { data: passes } = await supabase
    .from('digital_passes')
    .select('id,expires_at')
    .eq('participant_id', metadata.participant_id)
    .eq('product_id', product.id)
    .eq('pass_kind', 'membership')
    .order('created_at', { ascending: false })
    .limit(1);
  let passId = passes?.[0]?.id || null;
  if (passId) {
    const { error: extendError } = await supabase.from('digital_passes').update({ expires_at: periodEnd, purchase_id: purchaseId }).eq('id', passId);
    if (extendError) throw extendError;
  } else {
    passId = `pass-${purchaseId}`;
    const { error: passError } = await supabase.from('digital_passes').upsert({
      id: passId,
      participant_id: metadata.participant_id,
      holder_name: metadata.participant_name,
      title: product.title,
      location: product.place,
      nfc_chip_id: `NFC-${String(metadata.participant_id).slice(0, 8).toUpperCase()}-${String(product.id).slice(0, 8).toUpperCase()}`,
      total_entries: 0,
      used_entries: 0,
      pass_kind: 'membership',
      expires_at: periodEnd,
      product_id: product.id,
      purchase_id: purchaseId,
      org_id: purchaseRow.org_id,
    }, { onConflict: 'id' });
    if (passError) throw passError;
  }

  await Promise.all([
    syncProductCapacity(product),
    syncCoachSessionEnrollment(product),
    syncParticipantPaidPurchases(metadata.participant_id, product),
    syncParentPaymentForPurchase(purchase),
  ]);
  await supabase.from('membership_subscriptions').upsert({
    id: subscriptionId,
    org_id: purchaseRow.org_id,
    product_id: product.id,
    participant_id: metadata.participant_id,
    participant_name: metadata.participant_name,
    parent_profile_id: metadata.parent_profile_id || null,
    pass_id: passId,
    stripe_customer_id: typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id || null,
    status: 'active',
    cancel_at_period_end: Boolean(sub.cancel_at_period_end),
    current_period_end: periodEnd,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'id' });

  if (existing?.status !== 'Zaplaceno') {
    await safelySendPaymentConfirmationEmail(purchase, metadata.receipt_email || invoice.customer_email);
    // Automatické obnovy už ne: souhlas dal rodič u první platby a mezitím ho mohl odvolat.
    if (invoice.billing_reason === 'subscription_create') await safelySendMetaPurchaseEvent(purchase, metadata.receipt_email || invoice.customer_email, metadata);
  }
  return true;
}

// Webhook: změna/zrušení předplatného členství.
async function handleMembershipSubscriptionUpdated(subscription, isDeleted) {
  if (subscription?.metadata?.membership_subscription !== '1') return false;
  const status = isDeleted ? 'canceled' : (['active', 'trialing'].includes(subscription.status) ? 'active' : subscription.status === 'past_due' || subscription.status === 'unpaid' ? 'past_due' : subscription.status === 'canceled' ? 'canceled' : 'incomplete');
  await supabase.from('membership_subscriptions').update({
    status,
    cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
    current_period_end: isoDayFromUnix(subscription.current_period_end),
    updated_at: new Date().toISOString(),
  }).eq('id', subscription.id);
  return true;
}

// Nákup dárkového poukazu — veřejné, bez přihlášení (kupuje babička, teta…).
// Jen Team VYS: brána je platformní Stripe a poukaz se uplatňuje na naše kroužky.
const GIFT_VOUCHER_OPTIONS = [
  { entries: 10, amount: 2190 },
  { entries: 15, amount: 3190 },
];

app.get('/api/gift-vouchers/options', asyncRoute(async (_request, response) => {
  response.json({ options: GIFT_VOUCHER_OPTIONS });
}));

app.post('/api/gift-vouchers/checkout', asyncRoute(async (request, response) => {
  requireServices();
  const entries = Number(request.body.entries) === 15 ? 15 : 10;
  const option = GIFT_VOUCHER_OPTIONS.find((item) => item.entries === entries);
  const buyerEmail = normalizedEmail(request.body.buyerEmail);
  if (!buyerEmail) throw httpError('Zadej platný e-mail, pošleme na něj poukaz.', 400);
  const successUrl = requiredString(request.body.successUrl, 'successUrl');
  const cancelUrl = requiredString(request.body.cancelUrl, 'cancelUrl');
  const buyerName = optionalString(request.body.buyerName)?.slice(0, 80) || '';
  const recipientName = optionalString(request.body.recipientName)?.slice(0, 80) || '';
  const giftMessage = optionalString(request.body.giftMessage)?.slice(0, 200) || '';

  const { orgStripe } = await getProductOrgStripe({ org_id: VYS_ORG_ID });

  const session = await orgStripe.checkout.sessions.create({
    mode: 'payment',
    locale: 'cs',
    success_url: successUrl,
    cancel_url: cancelUrl,
    customer_email: buyerEmail,
    // Webhook poslouchá payment_intent.succeeded — metadata musí být i na
    // intentu, do session.metadata se samy nepropíšou.
    payment_intent_data: {
      receipt_email: buyerEmail,
      metadata: {
        gift_voucher_purchase: '1',
        gift_entries: String(entries),
        amount: String(option.amount),
        buyer_email: buyerEmail,
        buyer_name: buyerName,
        recipient_name: recipientName,
        gift_message: giftMessage,
      },
    },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'czk',
        unit_amount: option.amount * 100,
        product_data: {
          name: `Dárkový poukaz — permanentka na ${entries} vstupů`,
          description: 'Parkour kroužek Team VYS · platí v kterémkoliv našem městě',
        },
      },
    }],
    metadata: {
      gift_voucher_purchase: '1',
      gift_entries: String(entries),
      amount: String(option.amount),
      buyer_email: buyerEmail,
      buyer_name: buyerName,
      recipient_name: recipientName,
      gift_message: giftMessage,
    },
  });

  response.json({ id: session.id, url: session.url });
}));

// Ověření poukazu před uplatněním — appka podle toho ukáže, na kolik vstupů je.
app.post('/api/gift-vouchers/check', asyncRoute(async (request, response) => {
  requireServices();
  await requirePurchaser(request);
  const voucher = await loadGiftVoucher(requiredString(request.body.code, 'code'));
  if (!voucher) throw httpError('Tohle není kód dárkového poukazu.', 400);
  response.json({ code: voucher.code, entries: voucher.entries, amount: voucher.amount_czk });
}));

/**
 * Uplatnění poukazu — permanentka ZDARMA, bez Stripe. Poukaz musí sedět na
 * počet vstupů produktu; po uplatnění se zapíše nákup se stavem Zaplaceno
 * (částka 0) a spustí se stejné následné kroky jako po reálné platbě
 * (permanentka, kapacita, zápis do kroužku).
 */
app.post('/api/gift-vouchers/redeem', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requirePurchaser(request);

  const code = requiredString(request.body.code, 'code');
  const productId = requiredString(request.body.productId, 'productId');
  const participantId = requiredString(request.body.participantId, 'participantId');
  const participantName = requiredString(request.body.participantName, 'participantName');
  await assertParticipantAccessible(actor, participantId);
  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);

  const voucher = await loadGiftVoucher(code);
  if (!voucher) throw httpError('Tohle není kód dárkového poukazu.', 400);

  const product = await ensureProductCapacity(productId, participantId);
  await assertOrgHasRoomForChild(product.org_id, participantId);
  assertGiftVoucherFitsProduct(voucher, product);
  await assertRequiredDocumentsSigned(product, participantId, participantName);
  // Město s víc školami (Vyškov): rodič i u poukazu vybírá, kam bude dítě
  // chodit — stejná validace a zápis do extra_courses jako u placeného nákupu.
  const extraPlaces = await resolveExtraPlacesSelection(product, request.body.extraPlaces);

  const purchaseId = `gift-${voucher.code.toLowerCase()}`;
  const row = {
    id: purchaseId,
    org_id: product.org_id || VYS_ORG_ID,
    parent_profile_id: parentProfileId,
    product_id: product.id,
    participant_id: participantId,
    participant_name: participantName,
    type: product.type,
    title: product.title,
    amount: 0,
    original_amount: Number(product.price) || voucher.amount_czk,
    discount_code: voucher.code,
    discount_amount: Number(product.price) || voucher.amount_czk,
    price_label: `Dárkový poukaz · ${voucher.entries} vstupů`,
    place: product.place,
    status: 'Zaplaceno',
    paid_at: new Date().toLocaleDateString('cs-CZ'),
    event_date: product.event_date || null,
    training_days: Array.isArray(request.body.trainingDays) && request.body.trainingDays.length > 0
      ? request.body.trainingDays.map(String)
      : null,
  };

  // Poukaz zamkneme PŘED vytvořením nákupu — dvě současná uplatnění si tak
  // nevyrobí dvě permanentky z jednoho poukazu.
  const { data: locked, error: lockError } = await supabase
    .from('gift_vouchers')
    .update({
      status: 'redeemed',
      redeemed_at: new Date().toISOString(),
      redeemed_purchase_id: purchaseId,
      redeemed_by_profile_id: parentProfileId || null,
    })
    .eq('id', voucher.id)
    .eq('status', 'active')
    .select('id')
    .maybeSingle();
  if (lockError) throw lockError;
  if (!locked) throw httpError('Tenhle dárkový poukaz už byl uplatněný.', 409);

  try {
    const { data, error } = await supabase.from('parent_purchases').upsert(row, { onConflict: 'id' }).select().single();
    if (error) throw error;
    await syncPaidPurchaseSideEffects(data);
    await applyExtraPlacesFromMetadata(data, { extra_places: extraPlaces ? extraPlaces.join('|') : '' });
    response.status(201).json({ ok: true, purchase: data, entries: voucher.entries });
  } catch (purchaseError) {
    // Nákup selhal → poukaz vrátíme do hry, ať o něj rodič nepřijde.
    await supabase
      .from('gift_vouchers')
      .update({ status: 'active', redeemed_at: null, redeemed_purchase_id: null, redeemed_by_profile_id: null })
      .eq('id', voucher.id);
    throw purchaseError;
  }
}));

// Admin vystaví poukaz ručně (dárek, výhra, reklamace) — pošle se e-mailem
// stejně jako koupený. Bez platby, proto jen pro admina organizace.
app.post('/api/admin/gift-vouchers', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  if (String(orgId) !== String(VYS_ORG_ID)) throw httpError('Dárkové poukazy jsou zatím jen pro Team VYS.', 403);

  const entries = Number(request.body.entries) === 15 ? 15 : 10;
  const option = GIFT_VOUCHER_OPTIONS.find((item) => item.entries === entries);
  const email = normalizedEmail(request.body.email);
  if (!email) throw httpError('Zadej e-mail, kam poukaz poslat.', 400);

  let code = giftVoucherCode();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: clash } = await supabase.from('gift_vouchers').select('id').eq('code', code).maybeSingle();
    if (!clash) break;
    code = giftVoucherCode();
  }

  const { data: voucher, error } = await supabase
    .from('gift_vouchers')
    .insert({
      code,
      org_id: VYS_ORG_ID,
      entries,
      amount_czk: option.amount,
      status: 'active',
      buyer_email: email,
      buyer_name: optionalString(request.body.buyerName) || profile.name || null,
      recipient_name: optionalString(request.body.recipientName) || null,
      gift_message: optionalString(request.body.giftMessage) || null,
    })
    .select('id,code,entries')
    .single();
  if (error) throw error;

  const sent = await sendGiftVoucherEmail(voucher.id, {
    code: voucher.code,
    entries,
    amount: option.amount,
    email,
    recipientName: optionalString(request.body.recipientName),
    giftMessage: optionalString(request.body.giftMessage),
  });

  response.status(201).json({ ok: true, code: voucher.code, entries, emailed: sent });
}));

app.post('/api/payments/checkout', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requirePurchaser(request);
  requireStripe();

  const productId = requiredString(request.body.productId, 'productId');
  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);

  const participantName = requiredString(request.body.participantName, 'participantName');
  const successUrl = requiredString(request.body.successUrl, 'successUrl');
  const cancelUrl = requiredString(request.body.cancelUrl, 'cancelUrl');
  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const receiptEmail = await profileReceiptEmail(parentProfileId, request.body.receiptEmail || actor.email);
  const product = await ensureProductCapacity(productId, participantId);
  await assertOrgHasRoomForChild(product.org_id, participantId);
  await assertRequiredDocumentsSigned(product, participantId, participantName);
  const originalAmount = Math.round(Number(product.price));
  const discountCode = optionalString(request.body.discountCode);
  const { voucher, discount } = await checkoutDiscount(discountCode, product, { participantId, parentProfileId });

  const codeDiscountAmount = discount ? Math.round((originalAmount * discount.percent) / 100) : 0;
  // Sourozenecká sleva je pravidlo Team VYS, jiným klubům ji sami nedáváme.
  const siblingDiscount = (product.org_id || VYS_ORG_ID) === VYS_ORG_ID ? await siblingDiscountForPurchase(parentProfileId, participantId, product.type) : 0;
  const discountAmount = codeDiscountAmount + siblingDiscount;
  const amount = Math.max(0, originalAmount - discountAmount);
  const { orgStripe } = await getProductOrgStripe(product);

  const paymentIntentData = {
    ...(receiptEmail ? { receipt_email: receiptEmail } : {}),
  };

  const session = await orgStripe.checkout.sessions.create({
    mode: 'payment',
    locale: 'cs',
    success_url: successUrl,
    cancel_url: cancelUrl,
    customer_email: receiptEmail || undefined,
    payment_intent_data: Object.keys(paymentIntentData).length > 0 ? paymentIntentData : undefined,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'czk',
          unit_amount: amount * 100,
          product_data: {
            name: product.title,
            description: `${product.place} · ${participantName}`,
          },
        },
      },
    ],
    metadata: {
      parent_profile_id: parentProfileId,
      product_id: product.id,
      participant_id: participantId,
      participant_name: participantName,
      type: product.type,
      title: product.title,
      amount: String(amount),
      original_amount: String(originalAmount),
      discount_code: discountCode || '',
      discount_voucher_id: voucher?.voucherId || '',
      discount_percent: discount?.percent ? String(discount.percent) : '',
      discount_amount: discountAmount ? String(discountAmount) : '',
      sibling_discount: siblingDiscount ? String(siblingDiscount) : '',
      receipt_email: receiptEmail || '',
      price_label: [
        product.price_label,
        discount ? `sleva ${discount.percent} %` : null,
        siblingDiscount ? `sourozenecká sleva −${siblingDiscount} Kč` : null,
      ].filter(Boolean).join(' · '),
      place: product.place,
      org_id: product.org_id || VYS_ORG_ID,
      ...purchaseTerm(product),
    },
  });

  response.json({ id: session.id, url: session.url });
}));

// NFC card status + return countdown for the parent app. Recomputes (and
// lazily persists) the countdown anchor on every call.
app.get('/api/parent/nfc-card/:participantId', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const participantId = requiredString(request.params.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);

  const state = await nfcCardStateForParticipant(participantId);
  response.json({
    enabled: state.enabled,
    status: state.status,
    issuedAt: state.participant.nfc_card_issued_at,
    returnedAt: state.participant.nfc_card_returned_at,
    feePaidAt: state.participant.nfc_fee_paid_at,
    fee: state.fee,
    deadlineDays: state.deadlineDays,
    countdown: state.countdown,
    canPayFee: state.canPayFee,
  });
}));

// Upomínka rodiči za nevrácenou / ztracenou kartičku — admin ji posílá ručně
// z okna „Mají zaplatit". Do zvonečku v aplikaci + push vždy, SMS jen na
// výslovné přání (stojí kredit, jen Team VYS a jen 8–21 h). dryRun vrátí přesné
// znění, telefon a počet zařízení s appkou — nic neodešle ani nezapíše.
function nfcFeeReminderTexts(state) {
  const participant = state.participant;
  const firstName = String(participant.first_name || '').trim() || 'Dítě';
  const fullName = `${participant.first_name || ''} ${participant.last_name || ''}`.trim() || firstName;
  const orgName = orgSignatureName(state.org?.name);
  const fee = state.fee;
  const dueText = state.countdown?.dueAt
    ? new Date(state.countdown.dueAt).toLocaleDateString('cs-CZ', { timeZone: 'Europe/Prague' })
    : null;
  if (state.status === 'lost') {
    return {
      title: `Poplatek za ztracenou kartičku – ${firstName}`,
      body: `Dobrý den, NFC kartička dítěte ${fullName} je vedená jako ztracená. Poplatek ${fee} Kč prosím zaplaťte kartou v aplikaci v sekci Děti. Děkujeme, ${orgName}`,
      smsBody: `Kartička dítěte ${firstName} je vedená jako ztracená. Poplatek ${fee} Kč prosím zaplaťte v aplikaci VYS v sekci Děti. Děkujeme.`,
    };
  }
  return {
    title: `Nevrácená NFC kartička – ${firstName}`,
    body: `Dobrý den, ${fullName} má stále u sebe NFC kartičku z kroužku a lhůta na vrácení vypršela${dueText ? ` ${dueText}` : ''}. Vraťte ji prosím trenérovi na nejbližším tréninku, nebo v aplikaci v sekci Děti zaplaťte poplatek ${fee} Kč kartou. Děkujeme, ${orgName}`,
    smsBody: `${firstName} má stále u sebe NFC kartičku z kroužku, lhůta na vrácení vypršela${dueText ? ` ${dueText}` : ''}. Vraťte ji prosím trenérovi na tréninku, nebo zaplaťte poplatek ${fee} Kč v aplikaci VYS v sekci Děti. Děkujeme.`,
  };
}

async function nfcFeeReminderForParticipant({ participantId, orgId, profile, dryRun, wantSms }) {
  let state;
  try {
    state = await nfcCardStateForParticipant(participantId, { notify: false });
  } catch {
    return { participantId, status: 'skipped', reason: 'Dítě nenalezeno.' };
  }
  const participant = state.participant;
  const name = `${participant.first_name || ''} ${participant.last_name || ''}`.trim() || participantId;
  const base = { participantId, name };
  if ((participant.org_id || VYS_ORG_ID) !== orgId) return { ...base, status: 'skipped', reason: 'Dítě nepatří k tvé organizaci.' };
  if (!state.canPayFee) return { ...base, status: 'skipped', reason: 'Poplatek teď nedluží — kartička je vrácená, zaplacená, nebo ještě běží lhůta.' };
  const parentProfileId = participant.parent_profile_id;
  if (!parentProfileId) return { ...base, status: 'skipped', reason: 'Dítě nemá propojený rodičovský účet.' };

  const texts = nfcFeeReminderTexts(state);
  const orgName = orgSignatureName(state.org?.name);
  const smsText = smsTextFor(orgName, texts.smsBody);
  const phone = (await resolveParentSmsNumbers([parentProfileId])).get(parentProfileId) || null;

  if (dryRun) {
    const { count: pushDevices } = await supabase
      .from('push_tokens')
      .select('token', { count: 'exact', head: true })
      .eq('profile_id', parentProfileId);
    return { ...base, status: 'preview', title: texts.title, body: texts.body, smsText, phone, pushDevices: pushDevices || 0 };
  }

  // Dvojklik nebo dvě otevřená okna: stejnému dítěti nejvýš jednou za 10 minut.
  const { data: recent } = await supabase
    .from('nfc_fee_reminders')
    .select('id')
    .eq('participant_id', participantId)
    .eq('kind', 'manual')
    .gte('created_at', new Date(Date.now() - 10 * 60 * 1000).toISOString())
    .limit(1);
  if (recent && recent.length > 0) return { ...base, status: 'skipped', reason: 'Upomínka tomuhle rodiči odešla před chvílí.' };

  const broadcastId = await deliverParentInboxMessage({
    orgId,
    parentProfileId,
    senderId: profile.id,
    senderName: orgName,
    title: texts.title,
    body: texts.body,
  });
  const pushed = await sendExpoPushToProfiles([parentProfileId], texts.title, texts.body);
  let smsSent = false;
  if (wantSms && phone) {
    smsSent = (await sendSmsToParents([parentProfileId], orgName, texts.smsBody, { orgId, sentBy: profile.id, label: 'Upomínka kartičky' })) > 0;
  }
  const createdAt = new Date().toISOString();
  const { error: logError } = await supabase.from('nfc_fee_reminders').insert({
    id: `manual-${participantId}-${Date.now()}`,
    org_id: orgId,
    participant_id: participantId,
    parent_profile_id: parentProfileId,
    kind: 'manual',
    broadcast_id: broadcastId,
    pushed,
    sms_sent: smsSent,
    sent_by: profile.id,
    created_at: createdAt,
  });
  if (logError) console.error('NFC reminder log failed:', logError);
  return { ...base, status: 'sent', pushed, smsSent, smsRequested: wantSms, phone, createdAt };
}

app.post('/api/admin/nfc/fee-reminders', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const participantIds = Array.isArray(request.body.participantIds)
    ? Array.from(new Set(request.body.participantIds.map((id) => optionalString(id)).filter(Boolean))).slice(0, 100)
    : [];
  if (participantIds.length === 0) throw httpError('Vyber aspoň jedno dítě.', 400);
  if (!(await orgModuleEnabled(orgId, 'module_nfc'))) {
    throw httpError('Modul NFC kartičky je vypnutý. Zapneš ho v Nastavení → Moduly.', 409);
  }

  const dryRun = request.body.dryRun === true;
  const smsAvailable = smsConfigured();
  const wantSms = request.body.sendSms === true;
  if (wantSms && !smsAvailable) throw httpError('SMS brána teď není zapojená.', 400);
  if (wantSms && !dryRun && smsUsesCredit(orgId)) {
    // Upomínka má nejvýš 2 kredity na dítě — stačí hrubá kontrola předem.
    const balance = await smsCreditBalance(orgId);
    if (balance < participantIds.length * 2) {
      throw httpError(`Na SMS upomínky nestačí kredit: potřeba až ${participantIds.length * 2}, zbývá ${balance}. Kredit dokoupíte ve Zprávách.`, 402);
    }
  }
  if (wantSms && !dryRun) {
    const pragueHour = Math.floor(pragueNowMinutes() / 60);
    if (pragueHour < 8 || pragueHour >= 21) {
      throw httpError('SMS posíláme jen mezi 8. a 21. hodinou. Teď pošli upomínku jen do aplikace, nebo SMS zkus ráno.', 400);
    }
  }

  const results = [];
  for (const participantId of participantIds) {
    results.push(await nfcFeeReminderForParticipant({ participantId, orgId, profile, dryRun, wantSms }));
  }
  response.json({ dryRun, smsAvailable, results });
}));

// Stripe Checkout for the NFC deposit fee. Only allowed once the card is lost
// or the return deadline has passed — the server re-validates, the client UI
// gating is just convenience.
app.post('/api/payments/nfc-fee/checkout', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);

  const participantId = requiredString(request.body.participantId, 'participantId');
  const successUrl = requiredString(request.body.successUrl, 'successUrl');
  const cancelUrl = requiredString(request.body.cancelUrl, 'cancelUrl');
  await assertParticipantAccessible(actor, participantId);

  const state = await nfcCardStateForParticipant(participantId);
  if (!state.enabled) throw httpError('Organizace nemá zapnutou zálohu NFC kartiček.', 409);
  if (state.status === 'fee_paid') throw httpError('Poplatek za kartičku už je zaplacený.', 409);
  if (state.status === 'none' || state.status === 'returned') throw httpError('Za tuto kartičku se žádný poplatek neplatí.', 409);
  if (!state.canPayFee) throw httpError('Poplatek jde zaplatit až po uplynutí lhůty na vrácení kartičky.', 409);

  const orgId = state.org?.id || VYS_ORG_ID;
  let orgStripe;
  if (orgId === VYS_ORG_ID) {
    requireStripe();
    orgStripe = stripe;
  } else {
    orgStripe = await requireOrgStripe(orgId, state.org?.name);
  }

  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const receiptEmail = await profileReceiptEmail(parentProfileId, request.body.receiptEmail || actor.email);
  const participantName = `${state.participant.first_name || ''} ${state.participant.last_name || ''}`.trim() || participantId;
  const amount = state.fee;
  const place = state.org?.name || 'Team VYS';
  const feeTitle = state.status === 'lost' ? NFC_FEE_TITLE_LOST : NFC_FEE_TITLE;

  const session = await orgStripe.checkout.sessions.create({
    mode: 'payment',
    locale: 'cs',
    success_url: successUrl,
    cancel_url: cancelUrl,
    customer_email: receiptEmail || undefined,
    payment_intent_data: receiptEmail ? { receipt_email: receiptEmail } : undefined,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'czk',
          unit_amount: amount * 100,
          product_data: {
            name: feeTitle,
            description: `${place} · ${participantName}`,
          },
        },
      },
    ],
    metadata: {
      nfc_fee: '1',
      parent_profile_id: parentProfileId,
      product_id: NFC_FEE_PRODUCT_ID,
      participant_id: participantId,
      participant_name: participantName,
      type: 'Poplatek',
      title: feeTitle,
      amount: String(amount),
      original_amount: String(amount),
      receipt_email: receiptEmail || '',
      price_label: `${amount} Kč`,
      place,
      org_id: orgId,
    },
  });

  response.json({ id: session.id, url: session.url });
}));

// Publishable keys are not secret — this endpoint requires no auth so the
// mobile/web client can load the correct Stripe.js instance for a product's
// owning organization before creating the PaymentIntent Elements/PaymentSheet UI.
app.get('/api/payments/publishable-key', asyncRoute(async (request, response) => {
  requireServices();
  const productId = requiredString(request.query.productId, 'productId');
  const product = await getProduct(productId);
  const orgId = product.org_id || VYS_ORG_ID;

  if (!stripePublishableKey) throw httpError('Na serveru chybí STRIPE_PUBLISHABLE_KEY.', 500);
  if (orgId === VYS_ORG_ID) return response.json({ publishableKey: stripePublishableKey, stripeAccount: null });

  // Cizí klub: stejný veřejný klíč platformy + číslo jeho připojeného účtu.
  const { stripeAccount, orgName } = await getProductOrgStripe(product);
  response.json({ publishableKey: stripePublishableKey, stripeAccount, merchantName: orgName });
}));

// Dokumenty produktu visí v adminu na základním produktu: sdílí je varianta „-15"
// (druhá permanentka kroužku) i další turnusy tábora („-t2"… → „-t1").
function documentSlotProductIds(productId) {
  const id = String(productId);
  return Array.from(new Set([id, id.replace(/-15$/, ''), id.replace(/-t\d+$/, '-t1')]));
}

// Sign-before-pay vynucené i na serveru: povinné elektronické dokumenty musí
// být podepsané pro dítě, ZA KTERÉ se platí. Chrání před záměnou dítěte mezi
// podpisem a platbou (říjen 2026: dokumenty Fotios, platba Manolis) i před
// obejitím brány v klientovi.
async function assertRequiredDocumentsSigned(product, participantId, participantName) {
  const activityType = String(product.type || '');
  if (!['Kroužek', 'Krouzek', 'Tábor', 'Tabor', 'Workshop'].includes(activityType)) return;
  const orgId = product.org_id || VYS_ORG_ID;
  const slotProductIds = documentSlotProductIds(product.id);

  const { data: slots, error: slotsError } = await supabase
    .from('document_slots')
    .select('id,product_id,fulfillment,required,active,activity_type')
    .eq('org_id', orgId)
    .eq('active', true)
    .eq('required', true)
    .eq('fulfillment', 'electronic');
  if (slotsError) throw slotsError;
  const requiredSlots = (slots || []).filter((slot) =>
    String(slot.activity_type || '') === activityType
    && (!slot.product_id || slotProductIds.includes(slot.product_id)));
  if (requiredSlots.length === 0) return;

  const { data: docs, error: docsError } = await supabase
    .from('course_documents')
    .select('id,slot_id,status,product_id')
    .eq('participant_id', participantId)
    .in('product_id', slotProductIds)
    .eq('status', 'signed')
    .is('superseded_by', null);
  if (docsError) throw docsError;
  const signedSlotIds = new Set((docs || []).map((doc) => doc.slot_id).filter(Boolean));
  const missing = requiredSlots.filter((slot) => !signedSlotIds.has(slot.id));
  if (missing.length > 0) {
    throw httpError(`Pro dítě ${participantName} ještě nejsou podepsané povinné dokumenty k tomuto produktu (chybí ${missing.length}). Zkontroluj v aplikaci, že máš vybrané správné dítě, a dokumenty podepiš před platbou.`, 400);
  }
}

app.post('/api/payments/payment-intent', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requirePurchaser(request);
  requireStripe();

  const productId = requiredString(request.body.productId, 'productId');
  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);

  const participantName = requiredString(request.body.participantName, 'participantName');
  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const receiptEmail = await profileReceiptEmail(parentProfileId, request.body.receiptEmail || actor.email);
  const product = await ensureProductCapacity(productId, participantId);
  await assertOrgHasRoomForChild(product.org_id, participantId);
  await assertRequiredDocumentsSigned(product, participantId, participantName);
  const originalAmount = Math.round(Number(product.price));
  const discountCode = optionalString(request.body.discountCode);
  const { voucher, discount } = await checkoutDiscount(discountCode, product, { participantId, parentProfileId });

  const codeDiscountAmount = discount ? Math.round((originalAmount * discount.percent) / 100) : 0;
  // Sourozenecká sleva je pravidlo Team VYS, jiným klubům ji sami nedáváme.
  const siblingDiscount = (product.org_id || VYS_ORG_ID) === VYS_ORG_ID ? await siblingDiscountForPurchase(parentProfileId, participantId, product.type) : 0;
  const discountAmount = codeDiscountAmount + siblingDiscount;
  const amount = Math.max(0, originalAmount - discountAmount);
  if (amount <= 0) throw new Error('Částka platby musí být větší než 0 Kč.');

  const trainingDays = resolveTrainingDaysSelection(product, request.body.trainingDays);
  const extraPlaces = await resolveExtraPlacesSelection(product, request.body.extraPlaces);
  const priceLabel = [
    product.price_label,
    discount ? `sleva ${discount.percent} %` : null,
    siblingDiscount ? `sourozenecká sleva −${siblingDiscount} Kč` : null,
  ].filter(Boolean).join(' · ');
  const metadata = {
    parent_profile_id: parentProfileId,
    product_id: product.id,
    participant_id: participantId,
    participant_name: participantName,
    type: product.type,
    title: product.title,
    amount: String(amount),
    original_amount: String(originalAmount),
    discount_code: discountCode || '',
    discount_voucher_id: voucher?.voucherId || '',
    discount_percent: discount?.percent ? String(discount.percent) : '',
    discount_amount: discountAmount ? String(discountAmount) : '',
    sibling_discount: siblingDiscount ? String(siblingDiscount) : '',
    receipt_email: receiptEmail || '',
    price_label: priceLabel,
    place: product.place,
    org_id: product.org_id || VYS_ORG_ID,
    ...purchaseTerm(product),
    training_days: trainingDays ? trainingDays.join(',') : '',
    extra_places: extraPlaces ? extraPlaces.join('|') : '',
    ad_consent: request.body.adConsent === true ? '1' : '',
  };

  const { orgStripe: piOrgStripe, orgName: piOrgName, stripeAccount: piStripeAccount } = await getProductOrgStripe(product);
  // Platba klubu leží na jeho Stripe účtu. Starší appka o tom neví a platební okno by spadlo.
  if (piStripeAccount && request.body.connect !== true) {
    throw httpError('Platbu tomuhle klubu umí až novější verze aplikace. Aktualizuj ji prosím, nebo zaplať na webu app.aplikacevys.cz.', 409);
  }
  const paymentIntent = await piOrgStripe.paymentIntents.create({
    amount: amount * 100,
    currency: 'czk',
    description: `${piOrgName} · ${product.title} · ${participantName}`,
    receipt_email: receiptEmail || undefined,
    metadata,
    automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
  });

  // Intentionally do NOT write to parent_purchases here — clicking "Koupit" only
  // creates a Stripe PaymentIntent, it does not mean the payment succeeded.
  // The purchase row is created exclusively in finalizePaymentIntent(), once
  // Stripe confirms the PaymentIntent actually succeeded (via the webhook or
  // the explicit /confirm-payment-intent call below).

  response.status(201).json({
    clientSecret: paymentIntent.client_secret,
    paymentIntentId: paymentIntent.id,
    amount,
    originalAmount,
    discountAmount,
    discountPercent: discount?.percent ?? 0,
    siblingDiscount,
    priceLabel,
  });
}));

app.post('/api/payments/confirm-payment-intent', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  requireStripe();

  const paymentIntentId = requiredString(request.body.paymentIntentId, 'paymentIntentId');
  const { object: paymentIntent, orgId: paymentOrgId } = await retrieveFromOwningStripe(
    actor,
    optionalString(request.body.productId),
    (client) => client.paymentIntents.retrieve(paymentIntentId),
  );
  assertPaymentIntentAccessible(actor, paymentIntent);
  const purchase = await finalizePaymentIntent(paymentIntent, { sourceOrgId: paymentOrgId });

  response.json({ purchase: toClientPurchase(purchase) });
}));

// Parent self-service cancellation of a kroužek permanentka:
// allowed only within 14 days of purchase AND when no paid entry was used.
// Refunds the original card payment via the owning org's Stripe account.
app.post('/api/parent/purchases/:id/cancel', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const purchaseId = requiredString(request.params.id, 'purchase id');

  const { data: purchase, error } = await supabase
    .from('parent_purchases')
    .select('*')
    .eq('id', purchaseId)
    .maybeSingle();
  if (error) throw error;
  if (!purchase) throw httpError('Nákup nebyl nalezen.', 404);

  if (actor.role !== 'admin' && purchase.parent_profile_id !== actor.id) {
    throw httpError('Tento nákup nepatří k tvému účtu.', 403);
  }
  if (purchase.status === 'Stornováno') throw httpError('Tento nákup je už stornovaný.', 409);
  if (isFoundationPurchaseId(purchase.id)) {
    throw httpError('Kroužek hradí nadace (Patron dětí). Když dítě nechce dál chodit, napište nám a domluvíme to s nadací.', 409);
  }
  if (purchase.type !== 'Kroužek') {
    throw httpError('Automatické storno je možné jen u permanentky na kroužek. U ostatních produktů nám prosím napiš.', 409);
  }

  const createdAtMs = purchase.created_at ? new Date(purchase.created_at).getTime() : NaN;
  const daysSince = Number.isNaN(createdAtMs) ? Infinity : (Date.now() - createdAtMs) / (1000 * 60 * 60 * 24);
  if (daysSince > 14) {
    throw httpError('Storno je možné jen do 14 dnů od zakoupení. Napiš nám prosím na e-mail o individuální posouzení.', 409);
  }

  const { data: passes, error: passErr } = await supabase
    .from('digital_passes')
    .select('id,used_entries')
    .eq('purchase_id', purchase.id);
  if (passErr) throw passErr;
  const usedEntries = (passes ?? []).reduce((sum, p) => sum + Number(p.used_entries || 0), 0);
  if (usedEntries > 0) {
    throw httpError('Permanentka je už aktivovaná (byl využit vstup), automatické storno už není možné. Napiš nám o individuální řešení.', 409);
  }

  if (!purchase.stripe_payment_intent_id) {
    throw httpError('U této platby chybí údaj pro automatické vrácení. Napiš nám prosím na e-mail a peníze vrátíme ručně.', 409);
  }
  const orgId = purchase.org_id || VYS_ORG_ID;
  const stripeClient = await getOrgStripe(orgId);
  if (!stripeClient) {
    throw httpError('Platbu nejde automaticky vrátit (chybí Stripe). Napiš nám prosím na e-mail.', 409);
  }

  let refund;
  try {
    refund = await stripeClient.refunds.create({ payment_intent: purchase.stripe_payment_intent_id });
  } catch (err) {
    throw httpError(`Vrácení platby se nepodařilo: ${err?.message || 'zkus to prosím znovu'}`, 502);
  }

  await supabase.from('parent_purchases').update({ status: 'Stornováno', paid_at: 'Stornováno' }).eq('id', purchase.id);
  await supabase.from('digital_passes').delete().eq('purchase_id', purchase.id);
  await supabase.from('parent_payments').update({ status: 'refunded' }).ilike('id', `%${purchase.stripe_payment_intent_id}%`);
  await safelySendRefundConfirmationEmail(purchase);

  response.json({ ok: true, refunded: Number(purchase.amount || 0), refundId: refund?.id || null });
}));

// ---------------------------------------------------------------------------
// Potvrzení o platbě (PDF) — rodič si ho stáhne přímo v aplikaci a doloží
// zdravotní pojišťovně / zaměstnavateli. Stažení běží přes krátkodobě podepsaný
// odkaz (HMAC), protože Linking.openURL neumí poslat Authorization hlavičku.
// ---------------------------------------------------------------------------

// Fakturační identita Team VYS pro PDF potvrzení (externí orgy jedou z DB).
const VYS_CONFIRMATION_ISSUER = {
  name: 'Team VYS s.r.o.',
  ico: '30059496',
  address: 'č.p. 198, 683 04 Ruprechtov',
  registry: 'zapsaná v obchodním rejstříku vedeném Krajským soudem v Brně, oddíl C, vložka 154077',
  email: 'info@teamvys.cz',
  phone: '+420 734 167 417',
};

const CONFIRMATION_ACTIVITY_LABELS = {
  'Kroužek': 'sportovní kroužek — pravidelná pohybová aktivita dětí',
  'Tábor': 'sportovní (příměstský) tábor',
  'Workshop': 'sportovní workshop',
};

// Workshopy Team VYS vede youtuber, workshopy ostatních klubů můžou být jakékoli.
function confirmationActivityLabel(type, orgId) {
  if (type === 'Workshop' && (orgId || VYS_ORG_ID) === VYS_ORG_ID) return 'sportovní workshop s youtuberem';
  return CONFIRMATION_ACTIVITY_LABELS[type] || optionalString(type);
}

function confirmationSignature(purchaseId, expires) {
  return crypto
    .createHmac('sha256', supabaseServiceKey || 'vys-payment-confirmation')
    .update(`payment-confirmation:${purchaseId}:${expires}`)
    .digest('hex');
}

// Historie v aplikaci míchá řádky z parent_purchases a parent_payments
// (parent_payments id = `payment-<purchase.id>`), ber proto obojí.
function normalizeConfirmationPurchaseId(value) {
  const id = requiredString(value, 'purchase id');
  return id.startsWith('payment-') ? id.slice('payment-'.length) : id;
}

async function loadConfirmationPurchase(purchaseId) {
  const { data: purchase, error } = await supabase
    .from('parent_purchases')
    .select('*')
    .eq('id', purchaseId)
    .maybeSingle();
  if (error) throw error;
  if (!purchase) throw httpError('Platba nebyla nalezena.', 404);
  if (purchase.status === 'Stornováno') throw httpError('Ke stornované platbě potvrzení nevystavujeme.', 409);
  // Kroužek zaplatila nadace, ne rodič — potvrzení pro pojišťovnu by bylo nepravdivé.
  if (isFoundationPurchaseId(purchase.id)) {
    throw httpError('Tenhle kroužek hradí nadace (Patron dětí), potvrzení o platbě pro pojišťovnu k němu vystavit nejde.', 409);
  }
  return purchase;
}

function formatConfirmationDate(value) {
  const parsed = parseFlexibleDate(value);
  if (parsed) return parsed.toLocaleDateString('cs-CZ');
  const czech = String(value || '').match(/\d{1,2}\.\s*\d{1,2}\.\s*\d{4}/);
  return czech ? czech[0] : null;
}

// Krok 1: aplikace si (s přihlášením) vyžádá podepsaný odkaz na PDF.
app.get('/api/parent/purchases/:id/confirmation-link', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const purchaseId = normalizeConfirmationPurchaseId(request.params.id);
  const purchase = await loadConfirmationPurchase(purchaseId);
  if (actor.role !== 'admin' && purchase.parent_profile_id !== actor.id) {
    throw httpError('Tato platba nepatří k tvému účtu.', 403);
  }

  const expires = Date.now() + 10 * 60 * 1000;
  const token = confirmationSignature(purchase.id, expires);
  const proto = String(request.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = request.headers['x-forwarded-host'] || request.headers.host;
  const url = `${proto}://${host}/api/parent/purchases/${encodeURIComponent(purchase.id)}/confirmation.pdf?e=${expires}&t=${token}`;
  response.json({ url, expiresAt: new Date(expires).toISOString() });
}));

// Krok 2: prohlížeč stáhne PDF přes podepsaný odkaz (bez Authorization).
app.get('/api/parent/purchases/:id/confirmation.pdf', asyncRoute(async (request, response) => {
  requireServices();
  const purchaseId = normalizeConfirmationPurchaseId(request.params.id);
  const expires = Number(request.query.e || 0);
  const token = optionalString(request.query.t) || '';
  if (!expires || !token) throw httpError('Odkaz na potvrzení není platný.', 401);
  if (Date.now() > expires) throw httpError('Platnost odkazu vypršela — otevři potvrzení z aplikace znovu.', 401);
  const expected = confirmationSignature(purchaseId, expires);
  const tokenBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(expected);
  if (tokenBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(tokenBuffer, expectedBuffer)) {
    throw httpError('Odkaz na potvrzení není platný.', 401);
  }

  const purchase = await loadConfirmationPurchase(purchaseId);

  // Vystavitel: Team VYS má plnou identitu natvrdo, externí org z DB.
  let issuer = VYS_CONFIRMATION_ISSUER;
  const orgId = purchase.org_id || VYS_ORG_ID;
  if (orgId !== VYS_ORG_ID) {
    const { data: org, error: orgError } = await supabase
      .from('organizations')
      .select('name,ares_name,ico,city,contact_email')
      .eq('id', orgId)
      .maybeSingle();
    if (orgError) throw orgError;
    if (org) {
      issuer = {
        name: org.ares_name || org.name || 'Organizace',
        ico: optionalString(org.ico),
        address: optionalString(org.city),
        registry: null,
        email: optionalString(org.contact_email),
        phone: null,
      };
    }
  }

  let payer = null;
  if (purchase.parent_profile_id) {
    const { data } = await supabase
      .from('app_profiles')
      .select('name,email')
      .eq('id', purchase.parent_profile_id)
      .maybeSingle();
    payer = data || null;
  }

  // Pojišťovna (VZP, 29. 12. 2026) odmítla doklad, kde byla jen obecná „pohybová
  // aktivita" — musí na něm být konkrétní druh sportu. Bereme ho z klubu.
  const { data: sportOrg } = await supabase
    .from('organizations')
    .select('sport_type')
    .eq('id', orgId)
    .maybeSingle();
  const sport = (optionalString(sportOrg?.sport_type) || (orgId === VYS_ORG_ID ? 'parkour' : ''))
    .replace(/\s+/g, ' ').trim().slice(0, 60) || null;

  let birthLabel = null;
  if (purchase.participant_id) {
    const { data: child } = await supabase
      .from('participants')
      .select('date_of_birth')
      .eq('id', purchase.participant_id)
      .maybeSingle();
    birthLabel = formatConfirmationDate(child?.date_of_birth);
  }

  const PDFDocument = require('pdfkit');
  const path = require('path');
  const fontRegular = path.join(__dirname, 'assets/fonts/Inter-Regular.ttf');
  const fontBold = path.join(__dirname, 'assets/fonts/Inter-Bold.ttf');

  const doc = new PDFDocument({
    size: 'A4',
    margin: 56,
    font: fontRegular,
    info: { Title: 'Potvrzení o platbě', Author: issuer.name },
  });
  doc.registerFont('regular', fontRegular);
  doc.registerFont('bold', fontBold);

  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve, reject) => {
    doc.on('end', resolve);
    doc.on('error', reject);
  });

  const amountLabel = `${Number(purchase.amount || 0).toLocaleString('cs-CZ')} Kč`;
  const paidAtLabel = formatConfirmationDate(purchase.paid_at) || formatConfirmationDate(purchase.created_at);
  const activityLabel = sport && purchase.type === 'Kroužek'
    ? `sportovní kroužek (${sport}) — pravidelné tréninky`
    : confirmationActivityLabel(purchase.type, orgId);
  const issuedLabel = new Date().toLocaleDateString('cs-CZ');

  const labelX = doc.page.margins.left;
  const valueX = labelX + 150;
  const valueWidth = doc.page.width - doc.page.margins.right - valueX;
  const row = (label, value) => {
    if (!value) return;
    const y = doc.y;
    doc.font('bold').fontSize(10).fillColor('#334155').text(label, labelX, y, { width: 145 });
    doc.font('regular').fontSize(10).fillColor('#0f172a').text(String(value), valueX, y, { width: valueWidth });
    doc.moveDown(0.45);
  };
  const sectionTitle = (title) => {
    doc.moveDown(0.9);
    doc.font('bold').fontSize(11).fillColor('#0f172a').text(title.toUpperCase(), labelX, doc.y, { characterSpacing: 0.6 });
    doc.moveDown(0.15);
    doc.moveTo(labelX, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).lineWidth(0.7).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.5);
  };

  doc.font('bold').fontSize(20).fillColor('#0f172a').text('Potvrzení o platbě', labelX, doc.y);
  doc.moveDown(0.2);
  doc.font('regular').fontSize(10).fillColor('#475569').text(`Číslo potvrzení: ${purchase.id}`, labelX, doc.y);
  doc.text(`Datum vystavení: ${issuedLabel}`, labelX, doc.y);

  sectionTitle('Poskytovatel aktivity');
  row('Název', issuer.name);
  row('IČO', issuer.ico);
  row('Sídlo', issuer.address);
  if (issuer.registry) row('Rejstřík', issuer.registry);
  row('E-mail', issuer.email);
  row('Telefon', issuer.phone);

  if (payer?.name || payer?.email) {
    sectionTitle('Plátce');
    row('Jméno', optionalString(payer?.name));
    row('E-mail', optionalString(payer?.email));
  }

  sectionTitle('Údaje o platbě');
  row('Účastník', purchase.participant_name);
  row('Datum narození', birthLabel);
  row('Název aktivity', purchase.title);
  row('Druh sportu', sport);
  row('Druh aktivity', activityLabel);
  row('Místo konání', purchase.place);
  row('Termín', purchase.event_date);
  row('Uhrazená částka', amountLabel);
  row('Datum úhrady', paidAtLabel);
  row('Způsob úhrady', 'online platební kartou (Stripe)');
  row('Identifikátor platby', purchase.stripe_payment_intent_id || purchase.id);

  doc.moveDown(1);
  doc.font('regular').fontSize(10.5).fillColor('#0f172a').text(
    `Potvrzujeme, že výše uvedená platba za účastníka ${purchase.participant_name || ''} byla uhrazena v plné výši ${amountLabel}. `
    + (sport ? `Druh sportu, který účastník u nás navštěvuje: ${sport}. ` : '')
    + 'Toto potvrzení se vystavuje na žádost plátce, zejména pro účely čerpání příspěvku z fondu prevence zdravotní pojišťovny nebo příspěvku zaměstnavatele na pohybové aktivity dětí.',
    labelX,
    doc.y,
    { width: doc.page.width - doc.page.margins.left - doc.page.margins.right, lineGap: 2.5 },
  );

  doc.moveDown(1.6);
  doc.font('regular').fontSize(9).fillColor('#64748b').text(
    `Vystaveno elektronicky systémem Team VYS dne ${issuedLabel}. Potvrzení je platné bez podpisu a razítka.`,
    labelX,
    doc.y,
  );

  doc.end();
  await finished;

  const safeName = String(purchase.participant_name || 'ucastnik')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase() || 'ucastnik';
  response.setHeader('Content-Type', 'application/pdf');
  response.setHeader('Content-Disposition', `attachment; filename="potvrzeni-o-platbe-${safeName}.pdf"`);
  response.send(Buffer.concat(chunks));
}));

// ═══════════════════════════════════════════════════════════════════════════
// Příspěvky od nadací — Patron dětí (Nadace Sirius). Popis: docs/app-architecture.md
// Rodič vyplní žádost v aplikaci → server ji pošle nadaci e-mailem (PDF
// potvrzení o přihlášení a ceně + tlačítka Schválit / Zamítnout) → po schválení
// vznikne nákup `foundation-<id>` se stavem Zaplaceno a proběhnou stejné kroky
// jako po platbě kartou (permanentka, kapacita, zápis do kroužku). Peníze od
// nadace přijdou převodem později → admin je zapíše („Peníze přišly").
// Rodičům se nabídka ukáže, až ji admin klubu zapne (organizations.foundation_settings).
// ═══════════════════════════════════════════════════════════════════════════
const FOUNDATIONS = Object.freeze({
  patron_deti: Object.freeze({
    key: 'patron_deti',
    name: 'Patron dětí',
    legalName: 'Nadace Sirius',
    legalNameDative: 'Nadaci Sirius',
    infoUrl: 'https://www.patrondeti.cz/pozadat-o-pomoc',
    minAmount: 1500,
  }),
});
const FOUNDATION_CONSENT_VERSION = '2026-12-13';
const FOUNDATION_PURCHASE_PREFIX = 'foundation-';
const FOUNDATION_PRODUCT_TYPES = new Set(['Kroužek', 'Tábor']);
const FOUNDATION_OPEN_STATUSES = ['sent', 'approved'];
const FOUNDATION_STATUS_LABELS = Object.freeze({
  sent: 'Čeká na nadaci',
  approved: 'Schváleno, čeká na peníze',
  rejected: 'Zamítnuto',
  funded: 'Peníze přišly',
  cancelled: 'Zrušeno',
});

function isFoundationPurchaseId(id) {
  return String(id || '').startsWith(FOUNDATION_PURCHASE_PREFIX);
}

function foundationOf(row) {
  return FOUNDATIONS[row?.foundation] || FOUNDATIONS.patron_deti;
}

function foundationCzk(value) {
  return `${Number(value || 0).toLocaleString('cs-CZ')} Kč`;
}

function foundationSettingsFromOrg(org) {
  const raw = org?.foundation_settings && typeof org.foundation_settings === 'object' ? org.foundation_settings : {};
  const patron = raw.patron_deti && typeof raw.patron_deti === 'object' ? raw.patron_deti : {};
  return {
    patronDeti: { enabled: patron.enabled === true, email: normalizedEmail(patron.email) },
    bankAccount: optionalString(raw.bank_account),
  };
}

async function loadFoundationOrg(orgId) {
  const { data, error } = await supabase
    .from('organizations')
    .select('id,name,ares_name,ico,city,contact_email,foundation_settings')
    .eq('id', orgId || VYS_ORG_ID)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Organizace nebyla nalezena.', 404);
  return { org: data, settings: foundationSettingsFromOrg(data) };
}

function foundationOrgLabel(org) {
  return !org || String(org.id) === VYS_ORG_ID ? 'Team VYS' : (org.name || 'klub');
}

function foundationIssuerFor(org) {
  if (!org || String(org.id) === VYS_ORG_ID) return { ...VYS_CONFIRMATION_ISSUER, paymentsContact: 'David Kropáč, jednatel' };
  return {
    name: org.ares_name || org.name || 'Organizace',
    ico: optionalString(org.ico),
    address: optionalString(org.city),
    registry: null,
    email: normalizedEmail(org.contact_email),
    phone: null,
    paymentsContact: null,
  };
}

function foundationConsentText(foundation, org) {
  return `Souhlasím s tím, že ${foundationOrgLabel(org)} předá údaje z této žádosti (o mně, o dítěti a o patronovi) ${foundation.legalNameDative} (projekt ${foundation.name}) kvůli vyřízení příspěvku. Potvrzuji, že údaje jsou pravdivé a patron o žádosti ví.`;
}

// Odkaz pro nadaci (rozhodnutí, PDF) — bez expirace, nadace může rozhodovat
// i za několik týdnů. Rozhodnout jde jen jednou (zámek na status 'sent').
function foundationToken(requestId) {
  return crypto.createHmac('sha256', ticketLinkSecret).update(`foundation-request:${requestId}`).digest('hex').slice(0, 32);
}

function foundationTokenValid(requestId, token) {
  const expected = Buffer.from(foundationToken(requestId));
  const given = Buffer.from(String(token || ''));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function foundationDecisionUrl(requestId, action) {
  const base = `${serverPublicUrl}/api/foundation/requests/${encodeURIComponent(requestId)}/decision?t=${foundationToken(requestId)}`;
  return action ? `${base}&action=${action}` : base;
}

function foundationConfirmationUrl(requestId) {
  return `${serverPublicUrl}/api/foundation/requests/${encodeURIComponent(requestId)}/confirmation.pdf?t=${foundationToken(requestId)}`;
}

async function loadFoundationRequest(requestId) {
  const id = requiredString(requestId, 'request id');
  const { data, error } = await supabase.from('foundation_requests').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Žádost nebyla nalezena.', 404);
  return data;
}

function foundationRequestForParent(row) {
  const foundation = foundationOf(row);
  return {
    id: row.id,
    status: row.status,
    statusLabel: FOUNDATION_STATUS_LABELS[row.status] || row.status,
    foundation: { key: foundation.key, name: foundation.name },
    productId: row.product_id,
    productTitle: row.product_title,
    place: row.place,
    participantId: row.participant_id,
    participantName: row.participant_name,
    amount: row.amount,
    variableSymbol: String(row.vs),
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    canCancel: row.status === 'sent',
    confirmationUrl: foundationConfirmationUrl(row.id),
  };
}

function foundationRequestForAdmin(row) {
  return {
    ...foundationRequestForParent(row),
    parentProfileId: row.parent_profile_id,
    parentName: row.parent_name,
    parentEmail: row.parent_email,
    parentPhone: row.parent_phone,
    childBirthDate: row.child_birth_date,
    trainingDays: row.training_days || [],
    story: row.story,
    garantName: row.garant_name,
    garantRole: row.garant_role,
    garantEmail: row.garant_email,
    garantPhone: row.garant_phone,
    sentTo: row.sent_to,
    sentAt: row.sent_at,
    decidedVia: row.decided_via,
    decisionNote: row.decision_note,
    purchaseId: row.purchase_id,
    fundsAmount: row.funds_amount,
    fundsReceivedAt: row.funds_received_at,
    decisionUrl: foundationDecisionUrl(row.id),
  };
}

function foundationSettingsForAdmin(settings) {
  return {
    patronDetiEnabled: settings.patronDeti.enabled,
    patronDetiEmail: settings.patronDeti.email,
    bankAccount: settings.bankAccount,
    foundation: FOUNDATIONS.patron_deti,
  };
}

async function buildFoundationConfirmationPdf(row, org, settings) {
  const PDFDocument = require('pdfkit');
  const path = require('path');
  const issuer = foundationIssuerFor(org);
  const foundation = foundationOf(row);
  const fontRegular = path.join(__dirname, 'assets/fonts/Inter-Regular.ttf');
  const fontBold = path.join(__dirname, 'assets/fonts/Inter-Bold.ttf');
  const doc = new PDFDocument({
    size: 'A4',
    margin: 56,
    font: fontRegular,
    info: { Title: 'Potvrzení o přihlášení a ceně', Author: issuer.name },
  });
  doc.registerFont('regular', fontRegular);
  doc.registerFont('bold', fontBold);

  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve, reject) => {
    doc.on('end', resolve);
    doc.on('error', reject);
  });

  const labelX = doc.page.margins.left;
  const valueX = labelX + 150;
  const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const valueWidth = doc.page.width - doc.page.margins.right - valueX;
  const line = (label, value) => {
    if (!value) return;
    const y = doc.y;
    doc.font('bold').fontSize(10).fillColor('#334155').text(label, labelX, y, { width: 145 });
    doc.font('regular').fontSize(10).fillColor('#0f172a').text(String(value), valueX, y, { width: valueWidth });
    doc.moveDown(0.45);
  };
  const section = (title) => {
    doc.moveDown(0.9);
    doc.font('bold').fontSize(11).fillColor('#0f172a').text(title.toUpperCase(), labelX, doc.y, { characterSpacing: 0.6 });
    doc.moveDown(0.15);
    doc.moveTo(labelX, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).lineWidth(0.7).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.5);
  };

  const issued = new Date().toLocaleDateString('cs-CZ');
  const amountLabel = foundationCzk(row.amount);
  const days = Array.isArray(row.training_days) && row.training_days.length > 0 ? row.training_days.join(', ') : null;

  doc.font('bold').fontSize(20).fillColor('#0f172a').text('Potvrzení o přihlášení a ceně', labelX, doc.y);
  doc.moveDown(0.2);
  doc.font('regular').fontSize(10).fillColor('#475569').text(`Číslo žádosti: ${row.vs}`, labelX, doc.y);
  doc.text(`Datum vystavení: ${issued}`, labelX, doc.y);

  section('Poskytovatel aktivity');
  line('Název', issuer.name);
  line('IČO', issuer.ico);
  line('Sídlo', issuer.address);
  if (issuer.registry) line('Rejstřík', issuer.registry);
  line('Kontakt pro platby', issuer.paymentsContact);
  line('E-mail', issuer.email);
  line('Telefon', issuer.phone);

  section('Dítě');
  line('Jméno', row.participant_name);
  line('Datum narození', formatConfirmationDate(row.child_birth_date) || row.child_birth_date);

  section('Aktivita');
  line('Název', row.product_title);
  line('Druh', CONFIRMATION_ACTIVITY_LABELS[row.product_type] || row.product_type);
  line('Místo', row.place);
  line('Tréninkové dny', days);
  line('Cena', amountLabel);

  section('Platba');
  line('Příjemce', issuer.name);
  line('Číslo účtu', settings.bankAccount || 'sdělíme na vyžádání');
  line('Variabilní symbol', String(row.vs));
  line('Částka', amountLabel);
  line('Zpráva pro příjemce', `${row.participant_name} – ${foundation.name}`);

  doc.moveDown(1);
  doc.font('regular').fontSize(10.5).fillColor('#0f172a').text(
    `Potvrzujeme, že dítě ${row.participant_name} je přihlášeno do aktivity „${row.product_title}“ (${row.place || 'místo podle rozvrhu'}). `
    + `Cena činí ${amountLabel}. Rodina žádá o její úhradu z projektu ${foundation.name} (${foundation.legalName}). `
    + 'Po schválení žádosti dítě zapíšeme a po připsání platby vystavíme potvrzení o úhradě.',
    labelX,
    doc.y,
    { width: contentWidth, lineGap: 2.5 },
  );

  doc.moveDown(1.6);
  doc.font('regular').fontSize(9).fillColor('#64748b').text(
    `Vystaveno elektronicky systémem ${foundationOrgLabel(org)} dne ${issued}. Potvrzení je platné bez podpisu a razítka.`,
    labelX,
    doc.y,
  );

  doc.end();
  await finished;
  return Buffer.concat(chunks);
}

async function sendFoundationRequestEmail(row, org, settings, { resend = false } = {}) {
  const foundation = foundationOf(row);
  const brand = await emailBrandForOrg(org.id);
  const clubEmail = normalizedEmail(org.contact_email) || (String(org.id) === VYS_ORG_ID ? VYS_EMAIL_BRAND.contactEmail : null);
  const to = settings.patronDeti.email || clubEmail;
  if (!to) throw httpError('Klub nemá nastavený e-mail nadace ani vlastní kontaktní e-mail.', 409);
  const forwardNote = !settings.patronDeti.email;

  const emailer = paymentEmailer();
  if (!emailer) {
    console.info(`Foundation request email skipped for ${row.id}: SMTP is not configured.`);
    return { to, sent: false };
  }

  const pdf = await buildFoundationConfirmationPdf(row, org, settings);
  const days = Array.isArray(row.training_days) && row.training_days.length > 0 ? row.training_days.join(', ') : null;
  const birthDate = row.child_birth_date ? (formatConfirmationDate(row.child_birth_date) || row.child_birth_date) : null;
  const clubLabel = foundationOrgLabel(org);
  const parentContact = [row.parent_name, row.parent_email, row.parent_phone].filter(Boolean).join(', ');
  const garantContact = [row.garant_email, row.garant_phone].filter(Boolean).join(', ');
  const accountText = settings.bankAccount ? `na účet ${settings.bankAccount}` : 'na účet uvedený v potvrzení';
  const button = (href, label, color) => `<a href="${href}" style="display:inline-block;margin:0 10px 10px 0;padding:13px 22px;border-radius:12px;background:${color};color:#ffffff;font-weight:800;text-decoration:none;font-size:15px">${label}</a>`;
  const extraHtml = `
    ${forwardNote ? `<p style="margin:0 0 16px;padding:12px 14px;border-radius:12px;background:#FFF4D6;color:#5C4400;font-size:14px;line-height:1.5"><b>Adresa nadace zatím není v adminu nastavená</b>, proto žádost přišla vám. Přepošlete ji ${escapeHtml(foundation.name)} (tlačítka fungují i po přeposlání), nebo adresu doplňte v adminu v sekci Nadace.</p>` : ''}
    <p style="margin:8px 0 6px;font-size:14px;font-weight:700;color:#140E26">Proč rodina žádá</p>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#3F3A52;background:#F6F4FB;border-radius:12px;padding:12px 14px">${escapeHtml(row.story).replace(/\n/g, '<br/>')}</p>
    <div style="margin:18px 0 6px">${button(foundationDecisionUrl(row.id, 'approve'), 'Schválit – dítě může začít chodit', '#15803D')}${button(foundationDecisionUrl(row.id, 'reject'), 'Zamítnout', '#B91C1C')}</div>
    <p style="margin:6px 0 0;font-size:13px;line-height:1.5;color:#6B6680">Tlačítko otevře stránku, kde volbu ještě jednou potvrdíte. Potvrzení o přihlášení a ceně je v příloze (PDF). Peníze prosím pošlete ${escapeHtml(accountText)} s variabilním symbolem ${escapeHtml(String(row.vs))}.</p>`;

  const subject = `${forwardNote ? '[K přeposlání] ' : ''}${resend ? '[Znovu] ' : ''}Žádost o příspěvek ${foundation.name}: ${row.participant_name}, ${row.product_title}`;
  const text = [
    'Dobrý den,',
    '',
    `rodina žádá o příspěvek z projektu ${foundation.name} na aktivitu u ${clubLabel}.`,
    forwardNote ? `(Adresa nadace zatím není v adminu nastavená — přepošlete prosím tento e-mail ${foundation.name}.)` : null,
    '',
    `Dítě: ${row.participant_name}`,
    birthDate ? `Datum narození: ${birthDate}` : null,
    `Aktivita: ${row.product_title}`,
    row.place ? `Místo: ${row.place}` : null,
    days ? `Tréninkové dny: ${days}` : null,
    `Cena: ${foundationCzk(row.amount)}`,
    `Variabilní symbol: ${row.vs}`,
    parentContact ? `Rodič: ${parentContact}` : null,
    `Patron (garant): ${[row.garant_name, row.garant_role].filter(Boolean).join(' – ')}${garantContact ? `, ${garantContact}` : ''}`,
    '',
    'Proč rodina žádá:',
    row.story,
    '',
    `Schválit: ${foundationDecisionUrl(row.id, 'approve')}`,
    `Zamítnout: ${foundationDecisionUrl(row.id, 'reject')}`,
    '',
    `Peníze prosím pošlete ${accountText} s variabilním symbolem ${row.vs}. Potvrzení o přihlášení a ceně je v příloze.`,
    '',
    `Děkujeme, ${brand.name}`,
  ].filter((item) => item !== null).join('\n');

  await emailer.sendMail({
    ...emailSenderFor(brand),
    to,
    subject,
    text,
    attachments: [{ filename: `potvrzeni-prihlaseni-${row.vs}.pdf`, content: pdf, contentType: 'application/pdf' }],
    html: brandEmailHtml({
      heading: 'Žádost o příspěvek na kroužek',
      intro: `Rodina žádá o příspěvek z projektu ${escapeHtml(foundation.name)} na aktivitu u ${escapeHtml(clubLabel)}. Žádost vyplnil rodič v aplikaci klubu a souhlasil s předáním údajů ${escapeHtml(foundation.legalNameDative)}.`,
      rows: [
        ['Dítě', row.participant_name],
        birthDate ? ['Datum narození', birthDate] : null,
        ['Aktivita', row.product_title],
        row.place ? ['Místo', row.place] : null,
        days ? ['Tréninkové dny', days] : null,
        ['Cena', foundationCzk(row.amount)],
        ['Variabilní symbol', String(row.vs)],
        parentContact ? ['Rodič', parentContact] : null,
        ['Patron (garant)', [row.garant_name, row.garant_role].filter(Boolean).join(' – ')],
        garantContact ? ['Kontakt na patrona', garantContact] : null,
      ],
      extraHtml,
      outro: 'Děkujeme, že pomáháte dětem sportovat.',
      brand,
    }),
  });
  return { to, sent: true };
}

async function notifyParentAboutFoundation(row, kind) {
  if (!row?.parent_profile_id) return;
  const foundation = foundationOf(row);
  const texts = {
    submitted: {
      title: 'Žádost o příspěvek je odeslaná',
      body: `Žádost pro ${row.participant_name} na ${row.product_title} jsme poslali ${foundation.name}. Až ji schválí, dítě se do kroužku zapíše samo a dáme vám vědět.`,
    },
    approved: {
      title: `${foundation.name} příspěvek schválil`,
      body: `Dítě ${row.participant_name} je zapsané na ${row.product_title} a může začít chodit. Platbu za kroužek pošle ${foundation.name} přímo nám.`,
    },
    rejected: {
      title: `${foundation.name} žádost nepodpořil`,
      body: `Kroužek ${row.product_title} pro ${row.participant_name} můžete zaplatit v aplikaci kartou. Když si nebudete vědět rady, napište nám.`,
    },
  }[kind];
  if (!texts) return;
  try {
    const brand = await emailBrandForOrg(row.org_id);
    await deliverParentInboxMessage({
      orgId: row.org_id,
      parentProfileId: row.parent_profile_id,
      senderName: brand.isVys ? 'Team VYS' : brand.name,
      title: texts.title,
      body: texts.body,
    });
    await sendExpoPushToProfiles([row.parent_profile_id], texts.title, texts.body);
    const emailer = paymentEmailer();
    const to = normalizedEmail(row.parent_email) || await profileReceiptEmail(row.parent_profile_id);
    if (emailer && to) {
      await emailer.sendMail({
        ...emailSenderFor(brand),
        to,
        subject: texts.title,
        text: `Dobrý den,\n\n${texts.body}\n\n${brand.name}`,
        html: brandEmailHtml({ heading: escapeHtml(texts.title), intro: escapeHtml(texts.body), brand }),
      });
    }
  } catch (error) {
    console.error(`Foundation parent notification (${kind}) failed for ${row.id}:`, error?.message || error);
  }
}

async function approveFoundationRequest(row, { via, note = null } = {}) {
  if (row.status !== 'sent') {
    throw httpError(['approved', 'funded'].includes(row.status) ? 'Žádost už je schválená.' : 'Žádost už je uzavřená.', 409);
  }
  const product = await getProduct(row.product_id);
  const foundation = foundationOf(row);
  const purchaseId = `${FOUNDATION_PURCHASE_PREFIX}${row.id}`;
  const decidedAt = new Date().toISOString();

  // Zámek: vyhraje jen jedno schválení (dvojklik, odkaz z e-mailu i admin naráz).
  const { data: locked, error: lockError } = await supabase
    .from('foundation_requests')
    .update({ status: 'approved', decided_at: decidedAt, decided_via: via, decision_note: note, purchase_id: purchaseId, updated_at: decidedAt })
    .eq('id', row.id)
    .eq('status', 'sent')
    .select('*')
    .maybeSingle();
  if (lockError) throw lockError;
  if (!locked) throw httpError('Žádost mezitím už někdo vyřídil.', 409);

  const purchaseRow = {
    id: purchaseId,
    org_id: row.org_id,
    parent_profile_id: row.parent_profile_id,
    product_id: row.product_id,
    participant_id: row.participant_id,
    participant_name: row.participant_name,
    type: product.type,
    title: product.title,
    amount: row.amount,
    original_amount: row.amount,
    discount_amount: 0,
    price_label: `Hradí ${foundation.name}`,
    place: product.place,
    status: 'Zaplaceno',
    paid_at: new Date().toLocaleDateString('cs-CZ'),
    event_date: product.event_date || null,
    expires_at: product.expires_at || null,
    training_days: Array.isArray(row.training_days) && row.training_days.length > 0 ? row.training_days : null,
  };

  let purchase;
  try {
    const { data, error } = await supabase.from('parent_purchases').upsert(purchaseRow, { onConflict: 'id' }).select().single();
    if (error) throw error;
    purchase = data;
  } catch (purchaseError) {
    // Nákup se nezapsal → žádost vrátíme do stavu „čeká“, ať jde schválit znovu.
    await supabase
      .from('foundation_requests')
      .update({ status: 'sent', decided_at: null, decided_via: null, decision_note: null, purchase_id: null, updated_at: new Date().toISOString() })
      .eq('id', row.id);
    throw purchaseError;
  }

  try {
    await syncPaidPurchaseSideEffects(purchase);
  } catch (syncError) {
    // Nákup existuje; zápis do kroužku jde zopakovat z adminu (akce resync).
    console.error(`Foundation purchase side effects failed for ${purchase.id}:`, syncError?.message || syncError);
  }
  await notifyParentAboutFoundation(locked, 'approved');
  return locked;
}

async function rejectFoundationRequest(row, { via, note = null } = {}) {
  if (row.status !== 'sent') throw httpError('Žádost už je vyřízená.', 409);
  const now = new Date().toISOString();
  const { data: locked, error } = await supabase
    .from('foundation_requests')
    .update({ status: 'rejected', decided_at: now, decided_via: via, decision_note: note, updated_at: now })
    .eq('id', row.id)
    .eq('status', 'sent')
    .select('*')
    .maybeSingle();
  if (error) throw error;
  if (!locked) throw httpError('Žádost mezitím už někdo vyřídil.', 409);
  await notifyParentAboutFoundation(locked, 'rejected');
  return locked;
}

async function cancelFoundationRequest(row) {
  if (row.status !== 'sent') throw httpError('Zrušit jde jen žádost, kterou nadace ještě nevyřídila.', 409);
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('foundation_requests')
    .update({ status: 'cancelled', decided_at: now, updated_at: now })
    .eq('id', row.id)
    .eq('status', 'sent')
    .select('*')
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Žádost mezitím už někdo vyřídil.', 409);
  return data;
}

async function recordFoundationFunds(row, amountRaw) {
  let current = row;
  if (current.status === 'sent') current = await approveFoundationRequest(current, { via: 'admin', note: 'Schváleno při zápisu peněz' });
  if (current.status !== 'approved' && current.status !== 'funded') {
    throw httpError('U zamítnuté nebo zrušené žádosti peníze zapsat nejde.', 409);
  }
  const amount = amountRaw === undefined || amountRaw === null || amountRaw === ''
    ? Number(current.amount)
    : Math.round(Number(amountRaw));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) throw httpError('Zadej částku, která přišla.', 400);
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('foundation_requests')
    .update({ status: 'funded', funds_amount: amount, funds_received_at: now, updated_at: now })
    .eq('id', current.id)
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

async function resendFoundationRequest(row) {
  if (row.status !== 'sent') throw httpError('Znovu poslat jde jen žádost, která čeká na nadaci.', 409);
  const { org, settings } = await loadFoundationOrg(row.org_id);
  const delivery = await sendFoundationRequestEmail(row, org, settings, { resend: true });
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('foundation_requests')
    .update({ sent_to: delivery.to, sent_at: delivery.sent ? now : row.sent_at, updated_at: now })
    .eq('id', row.id)
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

async function resyncFoundationPurchase(row) {
  if (!['approved', 'funded'].includes(row.status) || !row.purchase_id) throw httpError('Žádost zatím není schválená.', 409);
  const { data: purchase, error } = await supabase.from('parent_purchases').select('*').eq('id', row.purchase_id).maybeSingle();
  if (error) throw error;
  if (!purchase) throw httpError('Nákup ke schválené žádosti chybí.', 404);
  await syncPaidPurchaseSideEffects(purchase);
  return row;
}

function sendFoundationPage(response, statusCode, title, bodyHtml, brandName = 'Team VYS') {
  response.status(statusCode);
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Robots-Tag', 'noindex');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.send(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;background:#F6F4FB;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#140E26">
  <div style="max-width:560px;margin:0 auto;padding:32px 16px">
    <div style="background:#140E26;border-radius:18px 18px 0 0;padding:20px 26px"><span style="color:#ffffff;font-size:18px;font-weight:800">${escapeHtml(brandName)}</span><span style="color:#F12BB3;font-size:18px;font-weight:800"> ·</span></div>
    <div style="background:#ffffff;border-radius:0 0 18px 18px;padding:26px;border:1px solid rgba(20,14,38,0.08);border-top:none">
      <h1 style="margin:0 0 14px;font-size:21px;line-height:1.3">${escapeHtml(title)}</h1>
      ${bodyHtml}
    </div>
  </div>
</body></html>`);
}

function foundationSummaryHtml(row) {
  const days = Array.isArray(row.training_days) && row.training_days.length > 0 ? row.training_days.join(', ') : null;
  const rows = [
    ['Dítě', row.participant_name],
    ['Aktivita', row.product_title],
    ['Místo', row.place],
    ['Tréninkové dny', days],
    ['Cena', foundationCzk(row.amount)],
    ['Variabilní symbol', String(row.vs)],
    ['Patron (garant)', [row.garant_name, row.garant_role].filter(Boolean).join(' – ')],
  ].filter(([, value]) => value);
  return `<table style="border-collapse:collapse;font-size:14px;margin:0 0 16px;width:100%">${rows.map(([label, value]) => `<tr><td style="padding:6px 14px 6px 0;font-weight:700;white-space:nowrap;vertical-align:top">${escapeHtml(label)}</td><td style="padding:6px 0;color:#3F3A52">${escapeHtml(String(value))}</td></tr>`).join('')}</table>
  <p style="margin:0 0 6px;font-size:14px;font-weight:700">Proč rodina žádá</p>
  <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#3F3A52;background:#F6F4FB;border-radius:12px;padding:12px 14px">${escapeHtml(row.story).replace(/\n/g, '<br/>')}</p>`;
}

const FOUNDATION_DECIDED_TEXT = {
  approved: 'Žádost je schválená. Dítě je zapsané do kroužku.',
  funded: 'Žádost je schválená a peníze už dorazily. Děkujeme.',
  rejected: 'Žádost je zamítnutá.',
  cancelled: 'Rodina žádost zrušila.',
};

// Stránka pro nadaci: GET jen ukazuje (skenery odkazů v e-mailech nic neschválí),
// rozhodnutí se odešle až tlačítkem (POST).
app.get('/api/foundation/requests/:id/decision', asyncRoute(async (request, response) => {
  requireServices();
  const id = String(request.params.id || '');
  if (!foundationTokenValid(id, request.query.t)) {
    sendFoundationPage(response, 403, 'Odkaz není platný', '<p style="font-size:15px;line-height:1.6">Odkaz je neúplný nebo neplatný. Otevřete ho prosím znovu z e-mailu.</p>');
    return;
  }
  const { data: row, error } = await supabase.from('foundation_requests').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!row) {
    sendFoundationPage(response, 404, 'Žádost nebyla nalezena', '<p style="font-size:15px;line-height:1.6">Žádost už v systému není.</p>');
    return;
  }
  const { org } = await loadFoundationOrg(row.org_id);
  const brandName = foundationOrgLabel(org);
  const foundation = foundationOf(row);
  if (row.status !== 'sent') {
    sendFoundationPage(response, 200, `Žádost: ${row.participant_name}`, `${foundationSummaryHtml(row)}<p style="font-size:15px;line-height:1.6;font-weight:700">${escapeHtml(FOUNDATION_DECIDED_TEXT[row.status] || 'Žádost je vyřízená.')}</p>`, brandName);
    return;
  }
  const action = request.query.action === 'approve' || request.query.action === 'reject' ? request.query.action : null;
  const formAction = `/api/foundation/requests/${encodeURIComponent(row.id)}/decision?t=${foundationToken(row.id)}`;
  const approveForm = `<form method="post" action="${formAction}" style="margin:0 0 14px">
      <input type="hidden" name="action" value="approve"/>
      <button type="submit" style="width:100%;padding:15px 18px;border:0;border-radius:12px;background:#15803D;color:#ffffff;font-size:16px;font-weight:800;cursor:pointer">Potvrdit schválení – dítě může začít chodit</button>
    </form>`;
  const rejectForm = `<form method="post" action="${formAction}" style="margin:0">
      <input type="hidden" name="action" value="reject"/>
      <label style="display:block;font-size:13px;font-weight:700;margin:0 0 6px">Důvod zamítnutí (nepovinné, uvidí ho klub)</label>
      <textarea name="note" rows="3" maxlength="1000" style="width:100%;box-sizing:border-box;border:1px solid #D9D5E5;border-radius:10px;padding:10px;font:inherit;font-size:14px;margin:0 0 10px"></textarea>
      <button type="submit" style="width:100%;padding:13px 18px;border:1px solid #B91C1C;border-radius:12px;background:#ffffff;color:#B91C1C;font-size:15px;font-weight:800;cursor:pointer">Potvrdit zamítnutí</button>
    </form>`;
  const intro = `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3F3A52">Žádost o příspěvek z projektu ${escapeHtml(foundation.name)} na aktivitu u ${escapeHtml(brandName)}.</p>`;
  const forms = action === 'approve' ? approveForm : action === 'reject' ? rejectForm : `${approveForm}${rejectForm}`;
  sendFoundationPage(response, 200, `Žádost: ${row.participant_name}`, `${intro}${foundationSummaryHtml(row)}${forms}`, brandName);
}));

app.post('/api/foundation/requests/:id/decision', express.urlencoded({ extended: false, limit: '20kb' }), asyncRoute(async (request, response) => {
  requireServices();
  const id = String(request.params.id || '');
  if (!foundationTokenValid(id, request.query.t)) {
    sendFoundationPage(response, 403, 'Odkaz není platný', '<p style="font-size:15px;line-height:1.6">Odkaz je neúplný nebo neplatný. Otevřete ho prosím znovu z e-mailu.</p>');
    return;
  }
  const { data: row, error } = await supabase.from('foundation_requests').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!row) {
    sendFoundationPage(response, 404, 'Žádost nebyla nalezena', '<p style="font-size:15px;line-height:1.6">Žádost už v systému není.</p>');
    return;
  }
  const { org } = await loadFoundationOrg(row.org_id);
  const brandName = foundationOrgLabel(org);
  const action = String(request.body?.action || '');
  const note = optionalString(request.body?.note)?.slice(0, 1000) || null;
  try {
    if (action === 'approve') {
      await approveFoundationRequest(row, { via: 'link', note });
      sendFoundationPage(response, 200, 'Schváleno, děkujeme', `<p style="font-size:15px;line-height:1.6">Dítě ${escapeHtml(row.participant_name)} je zapsané na ${escapeHtml(row.product_title)} a může začít chodit. Rodině jsme dali vědět.</p><p style="font-size:15px;line-height:1.6">Peníze prosím pošlete s variabilním symbolem <b>${escapeHtml(String(row.vs))}</b>. Údaje k platbě jsou v PDF v e-mailu.</p>`, brandName);
    } else if (action === 'reject') {
      await rejectFoundationRequest(row, { via: 'link', note });
      sendFoundationPage(response, 200, 'Zamítnuto', '<p style="font-size:15px;line-height:1.6">Žádost je zamítnutá. Rodině jsme dali vědět, že kroužek může zaplatit jinak.</p>', brandName);
    } else {
      sendFoundationPage(response, 400, 'Chybí volba', '<p style="font-size:15px;line-height:1.6">Vraťte se prosím zpět a zvolte Schválit, nebo Zamítnout.</p>', brandName);
    }
  } catch (decisionError) {
    const statusCode = Number(decisionError?.statusCode) || 500;
    if (statusCode >= 500) console.error(`Foundation decision failed for ${id}:`, decisionError);
    const message = statusCode >= 500 ? 'Něco se nepovedlo. Zkuste to prosím za chvíli znovu, nebo nám napište.' : decisionError.message;
    sendFoundationPage(response, statusCode, 'Rozhodnutí se neuložilo', `<p style="font-size:15px;line-height:1.6">${escapeHtml(message)}</p>`, brandName);
  }
}));

app.get('/api/foundation/requests/:id/confirmation.pdf', asyncRoute(async (request, response) => {
  requireServices();
  const id = String(request.params.id || '');
  if (!foundationTokenValid(id, request.query.t)) throw httpError('Odkaz na potvrzení není platný.', 403);
  const row = await loadFoundationRequest(id);
  const { org, settings } = await loadFoundationOrg(row.org_id);
  const pdf = await buildFoundationConfirmationPdf(row, org, settings);
  response.setHeader('Content-Type', 'application/pdf');
  response.setHeader('Content-Disposition', `inline; filename="potvrzeni-prihlaseni-${row.vs}.pdf"`);
  response.setHeader('Cache-Control', 'no-store');
  response.send(pdf);
}));

// Appka se ptá, jestli u produktu nabídnout „Požádat o příspěvek“.
app.get('/api/parent/foundation-options', asyncRoute(async (request, response) => {
  requireServices();
  await requireParentOrAdmin(request);
  const productId = requiredString(request.query.productId, 'productId');
  const product = await getProduct(productId);
  const { org, settings } = await loadFoundationOrg(product.org_id || VYS_ORG_ID);
  const foundation = FOUNDATIONS.patron_deti;
  const amount = Math.round(Number(product.price) || 0);
  const available = settings.patronDeti.enabled
    && FOUNDATION_PRODUCT_TYPES.has(String(product.type))
    && amount >= foundation.minAmount;
  response.json({
    available,
    foundations: available ? [{
      key: foundation.key,
      name: foundation.name,
      legalName: foundation.legalName,
      infoUrl: foundation.infoUrl,
      minAmount: foundation.minAmount,
      amount,
      consentText: foundationConsentText(foundation, org),
    }] : [],
  });
}));

app.get('/api/parent/foundation-requests', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const parentProfileId = parentProfileIdForActor(actor, request.query.parentProfileId);
  const { data, error } = await supabase
    .from('foundation_requests')
    .select('*')
    .eq('parent_profile_id', parentProfileId)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  response.json({ requests: (data || []).map(foundationRequestForParent) });
}));

app.post('/api/parent/foundation-requests', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requirePurchaser(request);
  const productId = requiredString(request.body.productId, 'productId');
  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);
  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const foundation = FOUNDATIONS[optionalString(request.body.foundation) || 'patron_deti'];
  if (!foundation) throw httpError('Neznámá nadace.', 400);

  const product = await ensureProductCapacity(productId, participantId);
  await assertOrgHasRoomForChild(product.org_id, participantId);
  const orgId = product.org_id || VYS_ORG_ID;
  const { org, settings } = await loadFoundationOrg(orgId);
  if (!settings.patronDeti.enabled) throw httpError('Klub zatím žádosti o příspěvek od nadace nepřijímá.', 409);
  if (!FOUNDATION_PRODUCT_TYPES.has(String(product.type))) throw httpError('O příspěvek od nadace jde požádat jen u kroužku nebo tábora.', 409);
  const amount = Math.round(Number(product.price) || 0);
  if (amount < foundation.minAmount) {
    throw httpError(`${foundation.name} přispívá od ${foundationCzk(foundation.minAmount)}, tahle aktivita stojí ${foundationCzk(amount)}.`, 409);
  }

  const story = String(request.body.story || '').trim();
  if (story.length < 40) throw httpError('Napište prosím pár vět o tom, proč o příspěvek žádáte (aspoň 40 znaků).', 400);
  if (story.length > 3000) throw httpError('Text je moc dlouhý, zkraťte ho prosím pod 3 000 znaků.', 400);
  const garantName = optionalString(request.body.garantName);
  if (!garantName || garantName.length < 3) throw httpError('Vyplňte jméno patrona, třeba sociální pracovnice nebo učitele.', 400);
  const garantEmail = normalizedEmail(request.body.garantEmail);
  const garantPhone = optionalString(request.body.garantPhone);
  if (optionalString(request.body.garantEmail) && !garantEmail) throw httpError('E-mail patrona nevypadá správně.', 400);
  if (!garantEmail && !garantPhone) throw httpError('Doplňte na patrona e-mail nebo telefon, ať ho nadace může kontaktovat.', 400);
  if (request.body.consent !== true) throw httpError('Bez souhlasu s předáním údajů nadaci žádost poslat nejde.', 400);

  const { data: participant, error: participantError } = await supabase
    .from('participants')
    .select('id,first_name,last_name,date_of_birth,address,parent_name,parent_phone')
    .eq('id', participantId)
    .maybeSingle();
  if (participantError) throw participantError;
  const participantName = optionalString([participant?.first_name, participant?.last_name].filter(Boolean).join(' '))
    || requiredString(request.body.participantName, 'participantName');
  await assertRequiredDocumentsSigned(product, participantId, participantName);
  const trainingDays = resolveTrainingDaysSelection(product, request.body.trainingDays);

  const { data: openRequests, error: openError } = await supabase
    .from('foundation_requests')
    .select('id')
    .eq('participant_id', participantId)
    .in('product_id', capacityProductIds(product))
    .in('status', FOUNDATION_OPEN_STATUSES)
    .limit(1);
  if (openError) throw openError;
  if (openRequests && openRequests.length > 0) throw httpError('Pro tohle dítě už žádost o příspěvek na tenhle kroužek běží.', 409);

  const { data: parentProfile } = await supabase
    .from('app_profiles')
    .select('name,email,phone')
    .eq('id', parentProfileId)
    .maybeSingle();
  const now = new Date().toISOString();
  const row = {
    id: `fr-${crypto.randomUUID()}`,
    org_id: orgId,
    foundation: foundation.key,
    status: 'sent',
    parent_profile_id: parentProfileId,
    participant_id: participantId,
    participant_name: participantName,
    product_id: product.id,
    product_title: product.title,
    product_type: product.type,
    place: product.place,
    amount,
    training_days: trainingDays && trainingDays.length > 0 ? trainingDays : null,
    parent_name: optionalString(parentProfile?.name) || optionalString(participant?.parent_name),
    parent_email: normalizedEmail(parentProfile?.email) || normalizedEmail(actor.email),
    parent_phone: optionalString(request.body.parentPhone) || optionalString(parentProfile?.phone) || optionalString(participant?.parent_phone),
    child_birth_date: optionalString(participant?.date_of_birth),
    child_address: optionalString(participant?.address),
    story,
    garant_name: garantName,
    garant_role: optionalString(request.body.garantRole),
    garant_email: garantEmail,
    garant_phone: garantPhone,
    consent_at: now,
    consent_version: FOUNDATION_CONSENT_VERSION,
    created_at: now,
    updated_at: now,
  };
  const { data: inserted, error: insertError } = await supabase.from('foundation_requests').insert(row).select('*').single();
  if (insertError) throw insertError;

  let delivery = { to: null, sent: false };
  try {
    delivery = await sendFoundationRequestEmail(inserted, org, settings);
  } catch (sendError) {
    // Žádost zůstává uložená; admin ji vidí jako neodeslanou a pošle znovu.
    console.error(`Foundation request email failed for ${inserted.id}:`, sendError?.message || sendError);
  }
  const { data: saved, error: savedError } = await supabase
    .from('foundation_requests')
    .update({ sent_to: delivery.to, sent_at: delivery.sent ? new Date().toISOString() : null, updated_at: new Date().toISOString() })
    .eq('id', inserted.id)
    .select('*')
    .single();
  if (savedError) console.error(`Foundation request delivery log failed for ${inserted.id}:`, savedError);
  const result = saved || inserted;
  await notifyParentAboutFoundation(result, 'submitted');
  response.status(201).json({ request: foundationRequestForParent(result) });
}));

app.post('/api/parent/foundation-requests/:id/cancel', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const row = await loadFoundationRequest(request.params.id);
  if (actor.role !== 'admin' && row.parent_profile_id !== actor.id) throw httpError('Tahle žádost nepatří k tvému účtu.', 403);
  const updated = await cancelFoundationRequest(row);
  response.json({ request: foundationRequestForParent(updated) });
}));

app.get('/api/admin/foundation-requests', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const [{ settings }, listResult] = await Promise.all([
    loadFoundationOrg(orgId),
    supabase.from('foundation_requests').select('*').eq('org_id', orgId).order('created_at', { ascending: false }).limit(200),
  ]);
  if (listResult.error) throw listResult.error;
  response.json({ settings: foundationSettingsForAdmin(settings), requests: (listResult.data || []).map(foundationRequestForAdmin) });
}));

app.post('/api/admin/foundation-requests/:id/action', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const row = await loadFoundationRequest(request.params.id);
  if (String(row.org_id) !== String(orgId)) throw httpError('Žádost patří jiné organizaci.', 403);
  const action = requiredString(request.body.action, 'action');
  const note = optionalString(request.body.note)?.slice(0, 1000) || null;
  let updated;
  if (action === 'approve') updated = await approveFoundationRequest(row, { via: 'admin', note });
  else if (action === 'reject') updated = await rejectFoundationRequest(row, { via: 'admin', note });
  else if (action === 'funds') updated = await recordFoundationFunds(row, request.body.amount);
  else if (action === 'cancel') updated = await cancelFoundationRequest(row);
  else if (action === 'resend') updated = await resendFoundationRequest(row);
  else if (action === 'resync') updated = await resyncFoundationPurchase(row);
  else throw httpError('Neznámá akce.', 400);
  response.json({ request: foundationRequestForAdmin(updated) });
}));

app.get('/api/admin/foundation-settings', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const { settings } = await loadFoundationOrg(orgId);
  response.json({ settings: foundationSettingsForAdmin(settings) });
}));

app.put('/api/admin/foundation-settings', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const { org } = await loadFoundationOrg(orgId);

  const rawEmail = optionalString(request.body.patronDetiEmail);
  const email = rawEmail ? normalizedEmail(rawEmail) : null;
  if (rawEmail && !email) throw httpError('E-mail nadace nevypadá správně.', 400);
  const rawAccount = optionalString(request.body.bankAccount);
  const account = rawAccount ? rawAccount.replace(/\s+/g, '').toUpperCase() : null;
  if (account && !/^(\d{1,6}-)?\d{2,10}\/\d{4}$/.test(account) && !/^CZ\d{22}$/.test(account)) {
    throw httpError('Číslo účtu zadej ve tvaru 123456789/0100 (nebo IBAN CZ…).', 400);
  }

  const current = org.foundation_settings && typeof org.foundation_settings === 'object' ? org.foundation_settings : {};
  const next = {
    ...current,
    patron_deti: { ...(current.patron_deti || {}), enabled: request.body.patronDetiEnabled === true, email },
    bank_account: account,
  };
  const { data, error } = await supabase
    .from('organizations')
    .update({ foundation_settings: next })
    .eq('id', orgId)
    .select('id,foundation_settings')
    .single();
  if (error) throw error;
  response.json({ settings: foundationSettingsForAdmin(foundationSettingsFromOrg(data)) });
}));

app.post('/api/participants/manual', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);

  const firstName = requiredString(request.body.firstName, 'firstName');
  const lastName = requiredString(request.body.lastName, 'lastName');
  const dateOfBirth = requiredString(request.body.dateOfBirth, 'dateOfBirth');
  const schoolYear = requiredString(request.body.schoolYear, 'schoolYear');
  const parentName = requiredString(request.body.parentName, 'parentName');
  const parentPhone = requiredString(request.body.parentPhone, 'parentPhone');
  const emergencyPhone = requiredString(request.body.emergencyPhone, 'emergencyPhone');
  const address = requiredString(request.body.address, 'address');
  const preferredCourse = optionalString(request.body.preferredCourse) ?? '';
  const departureMode = optionalString(request.body.departureMode) ?? 'parent';
  // Příchod na trénink (parent / alone / afterschool = vyzvednout v družině). Starší appka ho neposílá → NULL = neuvedeno.
  const arrivalMode = optionalString(request.body.arrivalMode) ?? null;
  const allergies = optionalString(request.body.allergies) ?? 'Bez alergií';
  const healthLimits = optionalString(request.body.healthLimits) ?? 'Bez omezení';
  const medicationNote = optionalString(request.body.medicationNote) ?? 'Bez léků';

  if (!['parent', 'alone', 'authorized'].includes(departureMode)) throw httpError('Neplatný způsob odchodu.', 400);
  if (arrivalMode && !['parent', 'alone', 'afterschool'].includes(arrivalMode)) throw httpError('Neplatný způsob příchodu.', 400);

  const participantId = `manual-${slugify(`${firstName}-${lastName}-${dateOfBirth}`)}`;
  await assertParticipantAccessible(actor, participantId);

  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const row = {
    id: participantId,
    parent_profile_id: parentProfileId,
    first_name: firstName,
    last_name: lastName,
    date_of_birth: dateOfBirth,
    school_year: schoolYear,
    parent_name: parentName,
    parent_phone: parentPhone,
    emergency_phone: emergencyPhone,
    address,
    departure_mode: departureMode,
    arrival_mode: arrivalMode,
    authorized_people: optionalString(request.body.authorizedPeople),
    allergies,
    health_limits: healthLimits,
    medication_note: medicationNote,
    coach_note: optionalString(request.body.coachNote),
    without_phone: true,
    active_course: preferredCourse,
    next_training: 'Doplní se po zařazení do kurzu',
    paid_status: 'due',
    active_purchases: [],
  };

  // Generate claim_code for new participants (do not overwrite existing code on upsert)
  const { data: existing } = await supabase.from('participants').select('id,claim_code').eq('id', participantId).maybeSingle();
  if (!existing?.claim_code) row.claim_code = generateClaimCode();

  const { data, error } = await supabase
    .from('participants')
    .upsert(row, { onConflict: 'id' })
    .select('id,first_name,last_name,active_course,claim_code')
    .single();

  if (error) throw error;
  response.status(201).json({ participant: data });
}));

app.post('/api/participants/link', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);

  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);
  const claimCode = requiredString(request.body.claimCode, 'claimCode').toUpperCase().trim();

  const { data: participant, error: findError } = await supabase
    .from('participants')
    .select('id,parent_profile_id,first_name,last_name,active_course')
    .eq('claim_code', claimCode)
    .maybeSingle();

  if (findError) throw findError;
  if (!participant) throw new Error('Účastník s tímto kódem nebyl nalezen. Zkontroluj kód a zkus to znovu.');

  if (participant.parent_profile_id && participant.parent_profile_id !== parentProfileId) {
    throw new Error('Účastník už je připojený k jinému rodičovskému účtu.');
  }

  const { data, error } = await supabase
    .from('participants')
    .update({ parent_profile_id: parentProfileId })
    .eq('id', participant.id)
    .select('id,first_name,last_name,active_course,parent_profile_id')
    .single();

  if (error) throw error;
  response.json({ participant: data });
}));

// Odebrání dítěte z rodičovského účtu. Ručně vytvořený profil bez historie se
// smaže úplně, jinak se jen zruší vazba na rodiče — záznam musí zůstat kvůli
// docházce, platbám a evidenci klubu.
app.delete('/api/participants/:participantId', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const participantId = requiredString(request.params.participantId, 'participantId');

  const { data: participant, error: findError } = await supabase
    .from('participants')
    .select('id,parent_profile_id,attendance_done,first_name,last_name')
    .eq('id', participantId)
    .maybeSingle();
  if (findError) throw findError;
  if (!participant) throw httpError('Účastník nenalezen.', 404);

  if (actor.role !== 'admin' && participant.parent_profile_id !== actor.id) {
    throw httpError('Účastník patří k jinému rodičovskému účtu.', 403);
  }

  const [{ data: purchases, error: purchaseError }, { data: passes, error: passError }] = await Promise.all([
    supabase.from('parent_purchases').select('id').eq('participant_id', participantId).limit(1),
    supabase.from('digital_passes').select('id').eq('participant_id', participantId).limit(1),
  ]);
  if (purchaseError) throw purchaseError;
  if (passError) throw passError;

  const hasHistory = Number(participant.attendance_done || 0) > 0
    || (purchases?.length ?? 0) > 0
    || (passes?.length ?? 0) > 0;
  const canHardDelete = participantId.startsWith('manual-') && !hasHistory;

  if (canHardDelete) {
    const { error } = await supabase.from('participants').delete().eq('id', participantId);
    if (error) throw error;
    response.json({ action: 'deleted' });
    return;
  }

  const { error } = await supabase
    .from('participants')
    .update({ parent_profile_id: null })
    .eq('id', participantId);
  if (error) throw error;
  response.json({ action: 'unlinked' });
}));

// Převod dítěte na jeho vlastní profil: rodič zadá kód (claim_code) nového
// profilu, který si dítě založilo na svém telefonu. Server ověří shodu jména,
// příjmení a data narození (docházka i skeny permanentky se párují podle jména,
// rozdíl by rozbil evidenci) a přenese permanentky, nákupy, platby, dokumenty,
// NFC kartičku i herní postup. Starý ručně vytvořený profil pak jde odebrat.
app.post('/api/participants/transfer', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);

  const sourceParticipantId = requiredString(request.body.sourceParticipantId, 'sourceParticipantId');
  const claimCode = requiredString(request.body.claimCode, 'claimCode').toUpperCase().trim();
  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);

  const { data: source, error: sourceError } = await supabase
    .from('participants')
    .select('*')
    .eq('id', sourceParticipantId)
    .maybeSingle();
  if (sourceError) throw sourceError;
  if (!source) throw httpError('Účastník nenalezen.', 404);
  if (actor.role !== 'admin' && source.parent_profile_id !== actor.id) {
    throw httpError('Účastník patří k jinému rodičovskému účtu.', 403);
  }

  const { data: target, error: targetError } = await supabase
    .from('participants')
    .select('*')
    .eq('claim_code', claimCode)
    .maybeSingle();
  if (targetError) throw targetError;
  if (!target) throw httpError('Profil s tímto kódem nebyl nalezen. Zkontroluj kód v aplikaci dítěte a zkus to znovu.', 404);
  if (target.id === source.id) {
    throw httpError('Tento kód patří stejnému profilu. Zadej kód z NOVÉHO profilu, který si dítě založilo na svém telefonu.', 400);
  }
  if (target.parent_profile_id && target.parent_profile_id !== parentProfileId) {
    throw httpError('Nový profil dítěte je připojený k jinému rodičovskému účtu.', 403);
  }

  const mismatches = [];
  if (normalizePersonNamePart(source.first_name) !== normalizePersonNamePart(target.first_name)) mismatches.push('jméno');
  if (normalizePersonNamePart(source.last_name) !== normalizePersonNamePart(target.last_name)) mismatches.push('příjmení');
  const sourceBirth = parseFlexibleDate(source.date_of_birth);
  const targetBirth = parseFlexibleDate(target.date_of_birth);
  const birthMatches = sourceBirth && targetBirth
    ? sourceBirth.getFullYear() === targetBirth.getFullYear()
      && sourceBirth.getMonth() === targetBirth.getMonth()
      && sourceBirth.getDate() === targetBirth.getDate()
    : String(source.date_of_birth || '').replace(/\s+/g, '') === String(target.date_of_birth || '').replace(/\s+/g, '');
  if (!birthMatches) mismatches.push('datum narození');
  if (mismatches.length > 0) {
    throw httpError(
      `Údaje se neshodují (${mismatches.join(', ')}). Nový profil musí mít stejné jméno, příjmení i datum narození jako ${source.first_name} ${source.last_name}`
      + (source.date_of_birth ? ` (nar. ${source.date_of_birth})` : '')
      + '. Oprav údaje v profilu dítěte a zkus to znovu.',
      409,
    );
  }

  // Přepsání vazeb je idempotentní — při výpadku uprostřed stačí převod spustit znovu.
  // coach_manual_trick_awards: splněné triky (QR od trenéra) musí přejít s dítětem,
  // jinak by po převodu na vlastní účet zmizely ze skill tree.
  const linkedTables = ['digital_passes', 'parent_purchases', 'parent_payments', 'parent_notifications', 'course_documents', 'coach_manual_trick_awards'];
  for (const table of linkedTables) {
    const { error } = await supabase.from(table).update({ participant_id: target.id }).eq('participant_id', source.id);
    if (error) throw error;
  }

  const isEmpty = (value) => value == null
    || (typeof value === 'string' && value.trim() === '')
    || (Array.isArray(value) && value.length === 0);
  const pick = (field) => (isEmpty(target[field]) ? source[field] : target[field]);
  const maxOf = (field) => Math.max(Number(target[field]) || 0, Number(source[field]) || 0);

  const sourceHasNfc = source.nfc_card_status && source.nfc_card_status !== 'none';
  const targetHasNfc = target.nfc_card_status && target.nfc_card_status !== 'none';
  const moveNfc = sourceHasNfc && !targetHasNfc;

  const targetUpdate = {
    parent_profile_id: parentProfileId,
    date_of_birth: pick('date_of_birth'),
    school_year: pick('school_year'),
    parent_name: pick('parent_name'),
    parent_phone: pick('parent_phone'),
    emergency_phone: pick('emergency_phone'),
    address: pick('address'),
    departure_mode: target.departure_mode && target.departure_mode !== 'parent' ? target.departure_mode : source.departure_mode,
    authorized_people: pick('authorized_people'),
    arrival_mode: pick('arrival_mode'),
    allergies: pick('allergies'),
    health_limits: pick('health_limits'),
    medication_note: pick('medication_note'),
    coach_note: pick('coach_note'),
    org_id: target.org_id ?? source.org_id,
    active_course: pick('active_course'),
    extra_courses: isEmpty(target.extra_courses) ? (source.extra_courses ?? []) : target.extra_courses,
    active_purchases: isEmpty(target.active_purchases) ? (source.active_purchases ?? []) : target.active_purchases,
    next_training: pick('next_training'),
    paid_status: source.paid_status ?? target.paid_status,
    bracelet: pick('bracelet'),
    bracelet_color: pick('bracelet_color'),
    xp: maxOf('xp'),
    coins: maxOf('coins'),
    level: maxOf('level'),
    next_bracelet_xp: maxOf('next_bracelet_xp'),
    attendance_done: (Number(target.attendance_done) || 0) + (Number(source.attendance_done) || 0),
    attendance_total: maxOf('attendance_total'),
    converted_attendance: (Number(target.converted_attendance) || 0) + (Number(source.converted_attendance) || 0),
    owned_mascots: [...new Set([...(target.owned_mascots ?? []), ...(source.owned_mascots ?? [])])],
    equipped_mascot_id: target.equipped_mascot_id ?? source.equipped_mascot_id,
    reward_path_month: pick('reward_path_month'),
    reward_path_baseline_xp: isEmpty(target.reward_path_month) ? source.reward_path_baseline_xp : target.reward_path_baseline_xp,
  };
  if (moveNfc) {
    targetUpdate.nfc_card_status = source.nfc_card_status;
    targetUpdate.nfc_card_issued_at = source.nfc_card_issued_at;
    targetUpdate.nfc_card_returned_at = source.nfc_card_returned_at;
    targetUpdate.nfc_fee_paid_at = source.nfc_fee_paid_at;
    targetUpdate.nfc_fee_payment_intent_id = source.nfc_fee_payment_intent_id;
    targetUpdate.nfc_return_countdown_started_at = source.nfc_return_countdown_started_at;
  }

  const { data: updatedTarget, error: updateTargetError } = await supabase
    .from('participants')
    .update(targetUpdate)
    .eq('id', target.id)
    .select('id,first_name,last_name,active_course,parent_profile_id')
    .single();
  if (updateTargetError) throw updateTargetError;

  // Starý profil vyprázdnit, aby se dítě nepočítalo do kurzů dvakrát a aby šel
  // ručně vytvořený záznam bez historie úplně smazat.
  const sourceReset = {
    active_course: '',
    extra_courses: [],
    active_purchases: [],
    next_training: 'Převedeno na vlastní profil dítěte',
    attendance_done: 0,
    converted_attendance: 0,
  };
  if (moveNfc) {
    sourceReset.nfc_card_status = 'none';
    sourceReset.nfc_card_issued_at = null;
    sourceReset.nfc_card_returned_at = null;
    sourceReset.nfc_fee_paid_at = null;
    sourceReset.nfc_fee_payment_intent_id = null;
    sourceReset.nfc_return_countdown_started_at = null;
  }
  const { error: resetError } = await supabase.from('participants').update(sourceReset).eq('id', source.id);
  if (resetError) throw resetError;

  response.json({
    participant: updatedTarget,
    source: { id: source.id, removable: source.id.startsWith('manual-') },
  });
}));

// Set the additional schools (same city) a child can attend on ONE permanentka.
// The child keeps a single kroužek pass; its entries are shared across the
// primary school (active_course) and these extra schools. Attendance RPC and
// admin/coach views read participants.extra_courses.
app.post('/api/participants/extra-courses', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);

  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);

  const requested = Array.isArray(request.body.extraCourses) ? request.body.extraCourses : [];
  const requestedPlaces = [...new Set(requested.map((place) => String(place || '').trim()).filter(Boolean))];

  const { data: participant, error: participantError } = await supabase
    .from('participants')
    .select('id, active_course, org_id')
    .eq('id', participantId)
    .maybeSingle();
  if (participantError) throw participantError;
  if (!participant) throw httpError('Účastník nenalezen.', 404);

  const cityOf = (place) => String(place || '').split(' · ')[0].trim().toLowerCase();
  const primaryCourse = String(participant.active_course || '').trim();
  const primaryCity = cityOf(primaryCourse);

  // Only real published Kroužek schools in the SAME city and same org are allowed
  // (and never the primary course itself). This prevents a client from smuggling
  // arbitrary or cross-city places into extra_courses.
  const { data: courses, error: coursesError } = await supabase
    .from('products')
    .select('place, city, type, org_id, is_published')
    .eq('type', 'Kroužek')
    .eq('is_published', true);
  if (coursesError) throw coursesError;

  const allowed = new Set(
    (courses || [])
      .filter((course) => !participant.org_id || course.org_id === participant.org_id)
      .filter((course) => primaryCity && (String(course.city || '').trim().toLowerCase() === primaryCity || cityOf(course.place) === primaryCity))
      .map((course) => String(course.place || '').trim())
      .filter((place) => place && place !== primaryCourse),
  );

  const extraCourses = requestedPlaces.filter((place) => allowed.has(place));

  const { error: updateError } = await supabase
    .from('participants')
    .update({ extra_courses: extraCourses })
    .eq('id', participantId);
  if (updateError) throw updateError;

  response.json({ ok: true, extraCourses });
}));

// Veřejná stránka vstupenky — otevírá se z QR kódu v potvrzovacím e-mailu.
// Odkaz je podepsaný HMAC tokenem, takže nejde uhodnout cizí vstupenku.
// Odkaz na vstupenku pro QR kód v aplikaci — stejný, jaký jde rodiči e-mailem.
// Podpis se počítá jen na serveru, proto si ho aplikace vyžádá (s přihlášením).
app.get('/api/parent/purchases/:id/ticket-link', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  const purchaseId = String(request.params.id || '').trim();
  if (!purchaseId) throw httpError('Chybí id nákupu.', 400);
  const { data: purchase, error } = await supabase
    .from('parent_purchases')
    .select('id,parent_profile_id,participant_id,status,type')
    .eq('id', purchaseId)
    .maybeSingle();
  if (error) throw error;
  if (!purchase) throw httpError('Vstupenka nenalezena.', 404);
  if (actor.role !== 'admin' && purchase.parent_profile_id !== actor.id) {
    // Účastník s vlastním účtem smí vidět jen vstupenku vystavenou na sebe.
    const ownTicket = actor.role === 'participant' && purchase.participant_id === actor.id;
    if (!ownTicket) throw httpError('Tato vstupenka nepatří k tvému účtu.', 403);
  }
  if (purchase.status !== 'Zaplaceno') throw httpError('Vstupenka není zaplacená.', 409);
  response.json({ url: ticketUrl(purchase.id) });
}));

app.get('/api/ticket/:purchaseId', asyncRoute(async (request, response) => {
  const purchaseId = String(request.params.purchaseId || '');
  const token = String(request.query.t || '');
  const expected = ticketToken(purchaseId);
  const valid = token.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  if (!valid) {
    response.status(403).send('<!doctype html><meta charset="utf-8"><p style="font-family:sans-serif">Neplatný odkaz na vstupenku.</p>');
    return;
  }

  const { data: purchase, error } = await supabase
    .from('parent_purchases')
    .select('id,product_id,participant_id,participant_name,type,title,amount,price_label,place,status,paid_at,event_date,org_id')
    .eq('id', purchaseId)
    .maybeSingle();
  if (error) throw error;
  if (!purchase) {
    response.status(404).send('<!doctype html><meta charset="utf-8"><p style="font-family:sans-serif">Vstupenka nenalezena.</p>');
    return;
  }

  const ticketBrand = await emailBrandForOrg(purchase.org_id);
  const [participantRes, passRes, docsRes] = await Promise.all([
    purchase.participant_id
      ? supabase.from('participants').select('first_name,last_name,date_of_birth,parent_name,parent_phone').eq('id', purchase.participant_id).maybeSingle()
      : Promise.resolve({ data: null }),
    supabase.from('digital_passes').select('total_entries,used_entries,expires_at').eq('id', `pass-${purchase.id}`).maybeSingle(),
    purchase.participant_id
      ? supabase.from('course_documents').select('title,kind,status,signed_at_text,parent_name').eq('participant_id', purchase.participant_id).eq('product_id', purchase.product_id).is('superseded_by', null)
      : Promise.resolve({ data: [] }),
  ]);

  const participant = participantRes.data;
  const pass = passRes.data;
  const docs = docsRes.data || [];
  const paid = purchase.status === 'Zaplaceno';
  const fullName = participant ? `${participant.first_name} ${participant.last_name}` : purchase.participant_name;

  const row = (label, value) => value
    ? `<div style="display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid #EEE9F8"><span style="color:#6B6580;font-size:13px">${escapeHtml(label)}</span><span style="font-weight:700;text-align:right">${escapeHtml(value)}</span></div>`
    : '';
  const docsHtml = docs.length
    ? docs.map((doc) => `<div style="display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid #EEE9F8"><span style="font-size:13px">${escapeHtml(doc.title)}</span><span style="font-weight:700;color:${doc.status === 'signed' || doc.signed_at_text ? '#0E9F6E' : '#D97706'};font-size:13px">${doc.status === 'signed' || doc.signed_at_text ? `Podepsáno${doc.signed_at_text ? ` · ${escapeHtml(doc.signed_at_text)}` : ''}` : 'Čeká na podpis'}</span></div>`).join('')
    : '<p style="color:#6B6580;font-size:13px;margin:8px 0 0">Žádné dokumenty k této akci.</p>';

  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.send(`<!doctype html>
<html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Vstupenka — ${escapeHtml(purchase.title)}</title></head>
<body style="margin:0;background:#F6F4FB;font-family:-apple-system,'Segoe UI',Roboto,sans-serif;color:#1F1B2E">
<div style="max-width:430px;margin:0 auto;padding:20px 16px 40px">
  <div style="background:linear-gradient(135deg,#7C3AED,#C026D3);border-radius:20px;padding:20px;color:#fff">
    <p style="margin:0;font-size:11px;letter-spacing:2px;font-weight:800;opacity:.85">${escapeHtml(ticketBrand.shortName.toUpperCase())} · VSTUPENKA</p>
    <h1 style="margin:6px 0 4px;font-size:20px">${escapeHtml(purchase.title)}</h1>
    <p style="margin:0;font-size:14px;opacity:.9">${escapeHtml(purchase.place)}${purchase.event_date ? ` · ${escapeHtml(purchase.event_date)}` : ''}</p>
    <div style="margin-top:12px;display:inline-block;background:${paid ? '#0E9F6E' : '#D97706'};border-radius:999px;padding:6px 14px;font-weight:800;font-size:13px">${paid ? '✓ ZAPLACENO' : escapeHtml(purchase.status || 'Nezaplaceno')}</div>
  </div>
  <div style="background:#fff;border-radius:20px;padding:18px 20px;margin-top:14px;box-shadow:0 8px 24px rgba(60,30,120,.08)">
    <h2 style="margin:0 0 4px;font-size:15px">Účastník</h2>
    ${row('Jméno', fullName)}
    ${row('Datum narození', participant?.date_of_birth)}
    ${row('Rodič', participant?.parent_name)}
    ${row('Telefon na rodiče', participant?.parent_phone)}
    ${row('Cena', purchase.price_label || `${purchase.amount} Kč`)}
    ${row('Zaplaceno', purchase.paid_at)}
    ${pass ? row('Vstupy', `${Number(pass.used_entries || 0)}/${Number(pass.total_entries || 1)}`) : ''}
  </div>
  <div style="background:#fff;border-radius:20px;padding:18px 20px;margin-top:14px;box-shadow:0 8px 24px rgba(60,30,120,.08)">
    <h2 style="margin:0 0 4px;font-size:15px">Dokumenty</h2>
    ${docsHtml}
  </div>
  <p style="text-align:center;color:#6B6580;font-size:12px;margin-top:18px">${ticketBrand.isVys ? 'Team VYS · teamvys.cz' : `${escapeHtml(ticketBrand.name)} · aplikacevys.cz`}</p>
</div>
</body></html>`);
}));

// Vstupenka pro tým přímo v aplikaci (obecný sken u trenéra): stejná data jako stránka
// /api/ticket/:id, jen jako JSON. Odkaz z QR nese podpis `t` — bez něj se nic neukáže.
// Jen čtení; „odbavení" se nikam nezapisuje.
app.post('/api/staff/ticket/scan', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireStaff(request);
  const purchaseId = requiredString(request.body.purchaseId, 'purchaseId');
  const token = String(request.body.token || '');
  const expected = ticketToken(purchaseId);
  const valid = token.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  if (!valid) throw httpError('Tohle není platná vstupenka.', 400);

  const { data: purchase, error } = await supabase
    .from('parent_purchases')
    .select('id,org_id,product_id,participant_id,participant_name,type,title,amount,price_label,place,status,paid_at,event_date')
    .eq('id', purchaseId)
    .maybeSingle();
  if (error) throw error;
  if (!purchase) throw httpError('Vstupenka nenalezena.', 404);
  // Odpověď nese zdravotní údaje a telefon na rodiče — vidí je jen tým klubu, který akci pořádá.
  if ((purchase.org_id || VYS_ORG_ID) !== await profileOrgId(profile.id)) {
    throw httpError('Tahle vstupenka patří jinému klubu.', 403);
  }

  const [participantRes, docsRes] = await Promise.all([
    purchase.participant_id
      ? supabase.from('participants').select('first_name,last_name,date_of_birth,parent_name,parent_phone,health_limits,allergies').eq('id', purchase.participant_id).maybeSingle()
      : Promise.resolve({ data: null }),
    purchase.participant_id
      ? supabase.from('course_documents').select('title,status,signed_at_text').eq('participant_id', purchase.participant_id).eq('product_id', purchase.product_id).is('superseded_by', null)
      : Promise.resolve({ data: [] }),
  ]);
  const participant = participantRes.data;
  const docs = docsRes.data || [];
  response.json({
    purchaseId: purchase.id,
    title: purchase.title,
    type: purchase.type,
    place: purchase.place,
    eventDate: purchase.event_date,
    paid: ['Zaplaceno', 'Placeno'].includes(purchase.status),
    status: purchase.status,
    priceLabel: purchase.price_label || `${purchase.amount} Kč`,
    participant: {
      name: participant ? `${participant.first_name || ''} ${participant.last_name || ''}`.trim() : purchase.participant_name,
      dateOfBirth: participant?.date_of_birth || null,
      parentName: participant?.parent_name || null,
      parentPhone: participant?.parent_phone || null,
      healthLimits: participant?.health_limits || null,
      allergies: participant?.allergies || null,
    },
    documents: docs.map((doc) => ({ title: doc.title, signed: doc.status === 'signed' || Boolean(doc.signed_at_text) })),
  });
}));

// ---------------------------------------------------------------------------
// Elektronické podpisy dokumentů rodičů — prokazatelná verze (11/2026)
//
// Právní audit 19. 11. 2026: prostý e-podpis platí, ale chyběla prokazatelnost
// (kdo, kdy přesně, jaký text viděl, odkud). Podpis proto zapisuje jen server:
// doplní auth uid a roli podepisujícího, přesný čas, IP + user-agent, snapshot
// šablony ve chvíli podpisu a její verzi. Podepsaný řádek se nikdy nepřepisuje —
// nový podpis téhož slotu vloží řádek s version+1 a starý dostane superseded_by.
// Rodič z klienta už řádky se status='signed' zapisovat nesmí (RLS, migrace
// course_documents_signature_provenance).
// ---------------------------------------------------------------------------
function requestClientIp(request) {
  const forwarded = String(request.headers['x-forwarded-for'] || '');
  return (forwarded.split(',')[0] || request.ip || '').trim() || null;
}

function requestUserAgent(request) {
  const ua = String(request.headers['user-agent'] || '').trim();
  return ua ? ua.slice(0, 512) : null;
}

function templateVersionOf(body, updatedAt) {
  const hash = crypto.createHash('sha256').update(JSON.stringify(body || {})).digest('hex').slice(0, 16);
  return `sha256:${hash}${updatedAt ? `@${updatedAt}` : ''}`;
}

function pragueDateTimeText(date) {
  return date.toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// Vloží NOVÝ podepsaný řádek pro slot a dosavadní platné verze označí superseded_by.
// Id první verze zůstává ve starém tvaru `slot-<dítě>-<nákup>-<slot>` (kompatibilita
// s existujícími řádky i adminem), další verze mají příponu `-v<N>`.
async function insertSignedCourseDocument(row) {
  const { data: existing, error: existingError } = await supabase
    .from('course_documents')
    .select('id,version,superseded_by')
    .eq('participant_id', row.participant_id)
    .eq('purchase_id', row.purchase_id)
    .eq('slot_id', row.slot_id);
  if (existingError) throw existingError;

  const rows = existing || [];
  const maxVersion = rows.reduce((max, doc) => Math.max(max, Number(doc.version) || 1), 0);
  const version = maxVersion + 1;
  const baseId = `slot-${row.participant_id}-${row.purchase_id}-${row.slot_id}`;
  const id = version === 1 ? baseId : `${baseId}-v${version}`;

  const { data, error } = await supabase
    .from('course_documents')
    .insert({ ...row, id, version, superseded_by: null })
    .select('id,version,signed_at,title')
    .single();
  if (error) throw error;

  const currentIds = rows.filter((doc) => !doc.superseded_by).map((doc) => doc.id);
  if (currentIds.length > 0) {
    const { error: supersedeError } = await supabase
      .from('course_documents')
      .update({ superseded_by: id })
      .in('id', currentIds);
    if (supersedeError) throw supersedeError;
  }
  return data;
}

function formatSignedValue(field, value) {
  if (field.type === 'check') return value === true ? 'Ano' : 'Ne';
  const text = typeof value === 'string' ? value.trim() : '';
  return text || '—';
}

// Automatické potvrzení rodiči: text dokumentu, vyplněné hodnoty a čas podpisu.
// Jen pro Team VYS (branding e-mailu); cizí organizace mají potvrzení v aplikaci.
async function sendDocumentSignedEmail({ to, document, product, participantName, parentName, signedAt, mode, snapshot, payload, signedByRole, orgId }) {
  if (!to) return false;
  const emailer = paymentEmailer();
  if (!emailer) {
    console.info(`Document signature email skipped for ${document.id}: SMTP is not configured.`);
    return false;
  }

  const brand = await emailBrandForOrg(orgId || product?.org_id);
  const when = `${pragueDateTimeText(signedAt)} (Europe/Prague)`;
  const how = mode === 'scan' ? 'nahraný podepsaný dokument (sken)' : 'elektronicky v aplikaci';
  const who = signedByRole === 'admin' ? `${parentName} (zapsal administrátor organizace)` : parentName;
  const fields = Array.isArray(snapshot?.fields) ? snapshot.fields : [];
  const clauses = Array.isArray(snapshot?.clauses) ? snapshot.clauses : [];

  const textLines = [
    'Dobrý den,',
    '',
    `potvrzujeme, že byl podepsán dokument „${document.title}“.`,
    '',
    `Dítě: ${participantName}`,
    `Aktivita: ${product.title}${product.place ? ` · ${product.place}` : ''}`,
    `Podepsal(a): ${who}`,
    `Čas podpisu: ${when}`,
    `Způsob: ${how}`,
    `Verze podpisu: ${document.version}`,
  ];
  let extraHtml = '';
  if (mode !== 'scan') {
    textLines.push('', 'Znění dokumentu v okamžiku podpisu:');
    if (snapshot?.intro) textLines.push(snapshot.intro);
    clauses.forEach((clause, index) => textLines.push(`${index + 1}. ${clause}`));
    textLines.push('', 'Vyplněné údaje:');
    for (const field of fields) textLines.push(`${field.label}: ${formatSignedValue(field, payload[field.id])}`);
    textLines.push(`Podpis: ${payload.signature || parentName}`);

    extraHtml = `<div style="margin:16px 0;padding:16px;border:1px solid rgba(20,14,38,0.10);border-radius:14px;background:#FAF9FD">
      <p style="margin:0 0 8px;font-size:12px;font-weight:800;letter-spacing:0.04em;text-transform:uppercase;color:#6B6580">Znění dokumentu v okamžiku podpisu</p>
      ${snapshot?.intro ? `<p style="margin:0 0 10px;font-size:14px;line-height:1.6;color:#140E26">${escapeHtml(snapshot.intro)}</p>` : ''}
      ${clauses.map((clause, index) => `<p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#3F3A52"><b>${index + 1}.</b> ${escapeHtml(clause)}</p>`).join('')}
      <p style="margin:14px 0 8px;font-size:12px;font-weight:800;letter-spacing:0.04em;text-transform:uppercase;color:#6B6580">Vyplněné údaje</p>
      <table style="border-collapse:collapse;font-size:13px;width:100%">
        ${fields.map((field) => `<tr><td style="padding:4px 12px 4px 0;color:#3F3A52;vertical-align:top">${escapeHtml(field.label)}</td><td style="padding:4px 0;font-weight:700;color:#140E26;vertical-align:top">${escapeHtml(formatSignedValue(field, payload[field.id]))}</td></tr>`).join('')}
        <tr><td style="padding:4px 12px 4px 0;color:#3F3A52">Podpis</td><td style="padding:4px 0;font-weight:700;color:#140E26">${escapeHtml(String(payload.signature || parentName))}</td></tr>
      </table>
    </div>`;
  }
  textLines.push('', 'Tento e-mail je automatické potvrzení a slouží jako doklad o podpisu. Uschovejte si ho prosím.', '', `Děkujeme, ${brand.name}`);

  await emailer.sendMail({
    ...emailSenderFor(brand),
    to,
    subject: `Potvrzení podpisu — ${document.title}`,
    text: textLines.join('\n'),
    html: brandEmailHtml({
      brand,
      heading: 'Dokument podepsán ✍️',
      intro: `potvrzujeme, že byl podepsán dokument <b>${escapeHtml(document.title)}</b>. Tento e-mail je automatické potvrzení a slouží jako doklad o podpisu.`,
      rows: [
        ['Dítě', participantName],
        ['Aktivita', `${product.title}${product.place ? ` · ${product.place}` : ''}`],
        ['Podepsal(a)', who],
        ['Čas podpisu', when],
        ['Způsob', how],
        ['Verze podpisu', String(document.version)],
      ],
      extraHtml,
      outro: 'Uschovejte si prosím toto potvrzení.',
    }),
  });
  return true;
}

// ─── Zdravotní údaje z podepsaného prohlášení → karta dítěte ─────────────────
// Trenér čte alergie, omezení, léky a nouzový kontakt z `participants`. Rodič
// je ale vyplňuje (a podepisuje) v dokumentu „Prohlášení o zdravotním stavu" —
// a při registraci dítěte často nechal výchozí „Bez alergií". Bez přepisu sem
// trenér viděl „Bez zdravotních omezení" u dítěte s astmatem. Podepsaný údaj
// má přednost; údaj z karty se nezahazuje, když říká něco jiného.

/** Vrátí text jen tehdy, když opravdu něco říká („Bez alergií", „nemá", „——" = nic). */
function meaningfulHealthText(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const bare = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, '').trim();
  if (bare.length < 3) return '';
  if (/^(bez|zadn|nema|neni|nejsou|nic|zdrav|v poradku|vse ok|ne ne)/.test(bare)) return '';
  return text;
}

function mergeHealthText(signed, current) {
  const fromDocument = meaningfulHealthText(signed);
  const onCard = meaningfulHealthText(current);
  if (!fromDocument) return null; // dokument nic nového neříká → kartu neměnit
  if (!onCard) return fromDocument;
  if (fromDocument.toLowerCase() === onCard.toLowerCase()) return null;
  const tokens = (text) => Array.from(new Set(text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/).filter((word) => word.length > 2)));
  const a = tokens(fromDocument);
  const b = tokens(onCard);
  const shared = a.filter((word) => b.some((other) => other === word || (word.length >= 4 && other.startsWith(word.slice(0, 4))))).length;
  // Stejná informace jinými slovy / s překlepem → stačí podepsané znění.
  if (shared / Math.max(1, Math.min(a.length, b.length)) >= 0.5) return fromDocument;
  return onCard.includes(fromDocument) ? null : `${fromDocument} · ${onCard}`;
}

function mergeEmergencyPhone(signed, current) {
  const digits = (value) => String(value ?? '').replace(/\D/g, '');
  const fromDocument = String(signed ?? '').replace(/\s+/g, ' ').trim();
  if (digits(fromDocument).length < 9) return null;
  if (digits(current).length < 9) return fromDocument;
  const known = digits(current);
  const fresh = fromDocument.split(/[,;/]+/).map((part) => part.trim())
    .filter((part) => digits(part).length >= 9 && !known.includes(digits(part).slice(-9)));
  return fresh.length > 0 ? `${String(current).trim()}, ${fresh.join(', ')}` : null;
}

async function syncHealthFromSignedDocument(participantId, payload) {
  if (!participantId || !payload || typeof payload !== 'object') return null;
  const has = (key) => Object.prototype.hasOwnProperty.call(payload, key);
  if (!['allergies', 'health_limits', 'healthLimits', 'medication', 'medicationNote', 'emergency_phone', 'emergencyPhone'].some(has)) return null;

  const { data: participant, error } = await supabase
    .from('participants')
    .select('id,allergies,health_limits,medication_note,emergency_phone')
    .eq('id', participantId)
    .maybeSingle();
  if (error) throw error;
  if (!participant) return null;

  const updates = {};
  const allergies = mergeHealthText(payload.allergies, participant.allergies);
  if (allergies) updates.allergies = allergies;
  const limits = mergeHealthText(payload.health_limits ?? payload.healthLimits, participant.health_limits);
  if (limits) updates.health_limits = limits;
  const medication = mergeHealthText(payload.medication ?? payload.medicationNote, participant.medication_note);
  if (medication) updates.medication_note = medication;
  const emergency = mergeEmergencyPhone(payload.emergency_phone ?? payload.emergencyPhone, participant.emergency_phone);
  if (emergency) updates.emergency_phone = emergency;

  if (Object.keys(updates).length === 0) return null;
  const { error: updateError } = await supabase.from('participants').update(updates).eq('id', participantId);
  if (updateError) throw updateError;
  return updates;
}

app.post('/api/course-documents/sign', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);

  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);
  const slotId = requiredString(request.body.slotId, 'slotId');
  const productId = requiredString(request.body.productId, 'productId');
  const purchaseId = requiredString(request.body.purchaseId, 'purchaseId');
  const signature = optionalString(request.body.signature);
  const values = request.body.values && typeof request.body.values === 'object' && !Array.isArray(request.body.values) ? request.body.values : {};
  const scan = request.body.scan && typeof request.body.scan === 'object' ? request.body.scan : null;
  const mode = scan ? 'scan' : 'electronic';

  const product = await getProduct(productId);
  const orgId = product.org_id || VYS_ORG_ID;

  const { data: slot, error: slotError } = await supabase
    .from('document_slots')
    .select('id,org_id,label,fulfillment,required,active,activity_type,product_id,template_id')
    .eq('id', slotId)
    .maybeSingle();
  if (slotError) throw slotError;
  if (!slot || !slot.active) throw httpError('Dokument k podpisu nebyl nalezen.', 404);
  if (String(slot.org_id) !== String(orgId)) throw httpError('Dokument nepatří k organizaci tohoto produktu.', 403);
  if (slot.product_id && !documentSlotProductIds(product.id).includes(slot.product_id)) throw httpError('Dokument nepatří k tomuto produktu.', 400);

  const { data: participant, error: participantError } = await supabase
    .from('participants')
    .select('first_name,last_name,parent_profile_id')
    .eq('id', participantId)
    .maybeSingle();
  if (participantError) throw participantError;
  const participantName = optionalString(request.body.participantName)
    || [participant?.first_name, participant?.last_name].filter(Boolean).join(' ').trim()
    || 'Účastník';

  const now = new Date();
  let payload = {};
  let templateSnapshot = null;
  let templateVersion = null;
  let scanColumns = {};

  if (mode === 'scan') {
    const scanPath = requiredString(scan.path, 'scan.path');
    const scanFilename = requiredString(scan.filename, 'scan.filename');
    if (actor.role !== 'admin' && !scanPath.startsWith(`${actor.id}/${participantId}/`)) {
      throw httpError('Nahraný soubor nepatří k tomuto účtu.', 403);
    }
    scanColumns = { scan_path: scanPath, scan_filename: scanFilename, scan_uploaded_at: now.toISOString() };
  } else {
    if (slot.fulfillment !== 'electronic') throw httpError('Tento dokument se nahrává podepsaný jako sken, ne elektronicky.', 400);
    if (!slot.template_id) throw httpError('Šablona dokumentu není dostupná.', 409);
    const { data: template, error: templateError } = await supabase
      .from('document_templates')
      .select('id,name,kind,body,updated_at')
      .eq('id', slot.template_id)
      .maybeSingle();
    if (templateError) throw templateError;
    if (!template || template.kind !== 'electronic' || !template.body || typeof template.body !== 'object') {
      throw httpError('Šablona dokumentu není dostupná.', 409);
    }
    const fields = Array.isArray(template.body.fields) ? template.body.fields : [];
    if (!signature) throw httpError('Podepište dokument svým jménem a příjmením.', 400);
    for (const field of fields) {
      if (!field || !field.required) continue;
      const value = values[field.id];
      const missing = field.type === 'check' ? value !== true : !(typeof value === 'string' && value.trim());
      if (missing) throw httpError(`Vyplňte prosím „${field.label}“.`, 400);
    }
    payload = { signature };
    for (const field of fields) {
      if (!field?.id) continue;
      const value = values[field.id];
      payload[field.id] = field.type === 'check' ? value === true : (typeof value === 'string' ? value.trim().slice(0, 4000) : '');
    }
    templateSnapshot = {
      templateId: template.id,
      name: template.name,
      updatedAt: template.updated_at,
      intro: typeof template.body.intro === 'string' ? template.body.intro : null,
      clauses: Array.isArray(template.body.clauses) ? template.body.clauses : [],
      fields,
    };
    templateVersion = templateVersionOf(template.body, template.updated_at);
  }

  const parentName = signature || optionalString(actor.name) || 'Zákonný zástupce';
  const signedAtText = `${pragueDateTimeText(now)} · ${mode === 'scan' ? 'naskenováno' : 'elektronicky'}${actor.role === 'admin' ? ' · zapsal admin' : ''}`;
  const activityType = ['Kroužek', 'Tábor', 'Workshop'].includes(String(slot.activity_type)) ? slot.activity_type : (product.type || 'Kroužek');

  const document = await insertSignedCourseDocument({
    participant_id: participantId,
    participant_name: participantName,
    purchase_id: purchaseId,
    product_id: product.id,
    activity_type: activityType,
    org_id: orgId,
    slot_id: slot.id,
    kind: 'custom',
    title: slot.label,
    status: 'signed',
    parent_name: parentName,
    course_place: product.place || '',
    payload,
    signed_at_text: signedAtText,
    updated_at_text: pragueDateTimeText(now),
    signed_by_profile_id: actor.id,
    signed_by_role: actor.role,
    signed_at: now.toISOString(),
    signed_ip: requestClientIp(request),
    signed_user_agent: requestUserAgent(request),
    template_snapshot: templateSnapshot,
    template_version: templateVersion,
    legal_version: optionalString(request.body.legalVersion),
    app_version: optionalString(request.body.appVersion),
    ...scanColumns,
  });

  // Co rodič v dokumentu uvedl o zdraví, musí hned vidět trenér.
  try {
    await syncHealthFromSignedDocument(participantId, payload);
  } catch (error) {
    console.error(`Health sync from document ${document.id} failed:`, error);
  }

  // Potvrzení podpisu jde všem organizacím (dřív jen Team VYS — šablona nesla jeho značku).
  let emailed = false;
  {
    try {
      const recipientProfileId = participant?.parent_profile_id || (actor.role !== 'admin' ? actor.id : null);
      const to = await profileReceiptEmail(recipientProfileId, actor.role !== 'admin' ? actor.email : null);
      emailed = await sendDocumentSignedEmail({
        to,
        document,
        product,
        participantName,
        parentName,
        signedAt: now,
        mode,
        snapshot: templateSnapshot,
        payload,
        signedByRole: actor.role,
        orgId,
      });
    } catch (error) {
      console.error(`Document signature email failed for ${document.id}:`, error);
    }
  }

  response.status(201).json({
    document: { id: document.id, version: document.version, signedAt: document.signed_at, title: document.title, status: 'signed' },
    emailed,
  });
}));

app.post('/api/course-documents', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);

  const productId = requiredString(request.body.productId, 'productId');
  const participantId = requiredString(request.body.participantId, 'participantId');
  await assertParticipantAccessible(actor, participantId);

  const participantName = requiredString(request.body.participantName, 'participantName');
  const participantFirstName = requiredString(request.body.participantFirstName, 'participantFirstName');
  const participantLastName = requiredString(request.body.participantLastName, 'participantLastName');
  const documents = Array.isArray(request.body.documents) ? request.body.documents : [];

  if (documents.length === 0) throw new Error('At least one document is required.');

  const product = await getProduct(productId);
  const parentProfileId = parentProfileIdForActor(actor, request.body.parentProfileId);

  const { error: participantError } = await supabase
    .from('participants')
    .upsert({
      id: participantId,
      parent_profile_id: parentProfileId,
      first_name: participantFirstName,
      last_name: participantLastName,
      active_course: product.place,
      next_training: product.event_date || product.expires_at || 'Doplní se po registraci',
    }, { onConflict: 'id' });

  if (participantError) throw participantError;

  const now = new Date();
  const purchaseId = `pending-${participantId}-${product.id}`;
  const rows = documents.map((document) => {
    const kind = requiredString(document.kind, 'document kind');
    const title = requiredString(document.title, 'document title');
    const parentName = requiredString(document.parentName, 'parentName');
    const payload = document.payload && typeof document.payload === 'object' ? document.payload : {};

    return {
      id: `web-doc-${participantId}-${product.id}-${kind}`,
      participant_id: participantId,
      participant_name: participantName,
      purchase_id: purchaseId,
      product_id: product.id,
      activity_type: product.type,
      kind,
      title,
      status: 'signed',
      parent_name: parentName,
      course_place: product.place,
      payload: {
        ...payload,
        savedFrom: 'web-parent-checkout',
        savedVia: 'teamvys-api',
      },
      signed_at_text: now.toLocaleDateString('cs-CZ'),
      updated_at_text: now.toLocaleString('cs-CZ'),
      signed_by_profile_id: actor.id,
      signed_by_role: actor.role,
      signed_at: now.toISOString(),
      signed_ip: requestClientIp(request),
      signed_user_agent: requestUserAgent(request),
    };
  });

  const { data, error } = await supabase
    .from('course_documents')
    .upsert(rows, { onConflict: 'id' })
    .select('id,participant_id,product_id,kind,title,status,updated_at_text');

  if (error) throw error;
  response.status(201).json({ documents: data });
}));

// ---------------------------------------------------------------------------
// Admin → parents broadcast messages (parent notification center)
// ---------------------------------------------------------------------------
app.post('/api/admin/broadcasts', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  await assertOrgFullPlan(orgId, 'Hromadné zprávy rodičům jsou');

  const title = requiredString(request.body.title, 'title');
  const body = requiredString(request.body.body, 'body');
  const audience = optionalString(request.body.audience) === 'selected' ? 'selected' : 'all';
  const requestedParentProfileIds = Array.isArray(request.body.parentProfileIds)
    ? Array.from(new Set(request.body.parentProfileIds.map((id) => optionalString(id)).filter(Boolean)))
    : [];

  if (requestedParentProfileIds.length === 0) throw httpError('Vyber aspoň jednoho příjemce.', 400);

  // SECURITY: this route uses the service role (bypasses RLS), and the client
  // only ever offers org-scoped parents in its UI — but that's not enough on
  // its own, since nothing stops a crafted request from passing an arbitrary
  // parentProfileId. Cross-check every id against organization_members for
  // THIS admin's org before writing anything, so a message can never reach a
  // parent belonging to a different organization.
  const { data: memberRows, error: memberError } = await supabase
    .from('organization_members')
    .select('profile_id')
    .eq('org_id', orgId)
    .eq('role', 'parent')
    .in('profile_id', requestedParentProfileIds);
  if (memberError) throw memberError;

  const validParentIds = new Set((memberRows || []).map((row) => row.profile_id));
  const parentProfileIds = requestedParentProfileIds.filter((id) => validParentIds.has(id));

  if (parentProfileIds.length === 0) throw httpError('Žádný z vybraných příjemců nepatří k tvé organizaci.', 403);

  // SMS jen na výslovné přání (stojí peníze) a jen se zapojenou bránou. Team VYS
  // platí bránu přímo, cizí klub z předplaceného kreditu — ten se ověří dřív,
  // než cokoli odejde.
  const smsAvailable = smsConfigured();
  const wantSms = request.body.sendSms === true && smsAvailable;
  const smsTitle = wantSms ? await smsTitleForOrg(orgId, title) : title;
  if (wantSms) assertSmsCredit(await smsQuote(orgId, parentProfileIds, smsTitle, body));

  const senderName = profile.name || 'Organizace';
  const nowIso = new Date().toISOString();

  const { data: broadcast, error: broadcastError } = await supabase
    .from('parent_broadcasts')
    .insert({
      org_id: orgId,
      sender_id: profile.id,
      sender_name: senderName,
      title,
      body,
      audience,
      recipient_count: parentProfileIds.length,
      created_at: nowIso,
    })
    .select('id')
    .single();
  if (broadcastError) throw broadcastError;

  const recipientRows = parentProfileIds.map((parentProfileId) => ({
    broadcast_id: broadcast.id,
    org_id: orgId,
    parent_profile_id: parentProfileId,
    title,
    body,
    sender_name: senderName,
    created_at: nowIso,
  }));
  const { error: recipientsError } = await supabase.from('parent_broadcast_recipients').insert(recipientRows);
  if (recipientsError) throw recipientsError;

  // Best-effort native push to each parent (no-op for parents without a device).
  const pushed = await sendExpoPushToProfiles(parentProfileIds, title, body);

  // Push má jen zlomek rodičů (web verze token nemá — 26. 10. došly děti
  // k zavřené tělocvičně). Volitelně proto zpráva odejde i e-mailem.
  let emailed = 0;
  if (request.body.sendEmail === true) {
    emailed = await emailBroadcastToParents(parentProfileIds, title, body, orgId);
  }

  let smsSent = 0;
  if (wantSms) {
    smsSent = await sendSmsToParents(parentProfileIds, smsTitle, body, { orgId, sentBy: profile.id, label: title });
  }

  response.status(201).json({
    ok: true,
    broadcastId: broadcast.id,
    recipients: parentProfileIds.length,
    pushed,
    emailed,
    smsSent,
    smsConfigured: smsAvailable,
    skipped: requestedParentProfileIds.length - parentProfileIds.length,
  });
}));

// AI koncept hromadné zprávy: admin napíše zadání („trénink v Blansku se zítra
// ruší kvůli turnaji") a Claude vrátí hotový titulek + text. Podpis se bere
// z názvu organizace — každá org podepisuje sebe, ne Team VYS.
app.post('/api/admin/broadcasts/compose', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  if (!anthropicApiKey) throw httpError('AI psaní zpráv není na serveru nakonfigurované.', 503);
  const prompt = requiredString(request.body.prompt, 'zadání').slice(0, 600);

  const { data: org } = await supabase.from('organizations').select('name').eq('id', orgId).maybeSingle();
  const orgName = org?.name || 'Vaše organizace';

  const anthropicResponse = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': anthropicApiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 700,
      system: `Píšeš hromadné zprávy rodičům dětí ze sportovního klubu „${orgName}". Zpráva jde do aplikace, push notifikací a e-mailem.

Z admina dostaneš zadání a vrátíš POUZE JSON {"title": "...", "body": "..."} bez markdownu okolo.
- title: max 70 znaků, věcný, smí začínat jedním vhodným emoji (⚠️ zrušení, 🎉 radost, ℹ️ info). Obsahuje den a místo, pokud je znáš ze zadání.
- body: 3–6 vět česky, vykání, oslovení „Milí rodiče,". Jen fakta ze zadání — nic si nevymýšlej (časy, data a důvody, které v zadání nejsou, nepřidávej). U zrušeného tréninku připomeň, že vstup z permanentky se neodečítá. Zakonči poděkováním a podpisem „${orgName}".`,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!anthropicResponse.ok) {
    const detail = await anthropicResponse.text().catch(() => '');
    console.error('Broadcast compose API error:', anthropicResponse.status, detail.slice(0, 300));
    throw httpError('Zprávu se nepodařilo vygenerovat, zkus to za chvíli.', 502);
  }
  const result = await anthropicResponse.json();
  const text = (result.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('').trim();
  let draft;
  try {
    draft = JSON.parse(text.replace(/^```json?\s*/i, '').replace(/```\s*$/, ''));
  } catch {
    throw httpError('Zprávu se nepodařilo vygenerovat, zkus to za chvíli.', 502);
  }
  const title = optionalString(draft?.title)?.slice(0, 120);
  const body = optionalString(draft?.body)?.slice(0, 2000);
  if (!title || !body) throw httpError('Zprávu se nepodařilo vygenerovat, zkus to za chvíli.', 502);
  response.json({ title, body });
}));

// ── SMS brána (BulkGate) — čtvrtý kanál hromadných zpráv ────────────────────
// Aktivuje se env proměnnými SMS_BULKGATE_APP_ID + SMS_BULKGATE_TOKEN; bez
// nich je vše no-op a admin UI ukáže, že SMS ještě nejsou zapojené.
const smsBulkgateAppId = envValue('SMS_BULKGATE_APP_ID');
const smsBulkgateToken = envValue('SMS_BULKGATE_TOKEN');

function smsConfigured() {
  return Boolean(smsBulkgateAppId && smsBulkgateToken);
}

// SMS s diakritikou jede v unicode = jen 70 znaků na segment (dražší);
// čeština bez háčků má 160 znaků/segment a je pořád dobře čitelná.
function smsPlainText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7E\n]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function normalizePhoneForSms(value) {
  const cleaned = String(value || '').replace(/[^\d+]/g, '');
  if (!cleaned) return null;
  if (cleaned.startsWith('+')) return cleaned;
  if (cleaned.startsWith('00')) return `+${cleaned.slice(2)}`;
  if (/^\d{9}$/.test(cleaned)) return `+420${cleaned}`;
  return null;
}

// Telefon rodiče pro SMS: z profilu, jinak číslo zapsané u jeho dítěte.
async function resolveParentSmsNumbers(parentProfileIds) {
  const phoneByProfile = new Map();
  if (parentProfileIds.length === 0) return phoneByProfile;
  const { data: profiles, error } = await supabase
    .from('app_profiles')
    .select('id, phone')
    .in('id', parentProfileIds);
  if (error) throw error;
  (profiles || []).forEach((row) => {
    const number = normalizePhoneForSms(row.phone);
    if (number) phoneByProfile.set(row.id, number);
  });
  // Rodič bez telefonu v profilu (registrace přes Apple/Google, starší účty):
  // vezmeme číslo zapsané u jeho dítěte. Případ Putnová 16. 11. — zpráva o svátku
  // ani o zpoždění trenéra jí nedošla, protože profil měl phone = null.
  const missing = parentProfileIds.filter((id) => !phoneByProfile.has(id));
  if (missing.length > 0) {
    const { data: kids, error: kidsError } = await supabase
      .from('participants')
      .select('parent_profile_id, parent_phone')
      .in('parent_profile_id', missing)
      .not('parent_phone', 'is', null);
    if (kidsError) throw kidsError;
    (kids || []).forEach((row) => {
      if (phoneByProfile.has(row.parent_profile_id)) return;
      const number = normalizePhoneForSms(row.parent_phone);
      if (number) phoneByProfile.set(row.parent_profile_id, number);
    });
  }
  return phoneByProfile;
}

// ── SMS kredit klubů ─────────────────────────────────────────────────────────
// SMS cizích organizací jdou přes naši bránu (jeden účet BulkGate) a klub je
// platí předplaceným kreditem: 1 kredit = 1 SMS do 160 znaků, delší (do 306) = 2.
// Zůstatek je součet knihy `org_sms_ledger`. Team VYS kredit nemá, bránu platí přímo.
// Ceny balíčků se mění jen tady — admin si je načítá ze serveru.
const SMS_CREDIT_PACKS = [
  { key: 's', credits: 100, priceCzk: 190 },
  { key: 'm', credits: 300, priceCzk: 490 },
  { key: 'l', credits: 1000, priceCzk: 1490 },
];
// SMS v ceně předplatného: připíšou se klubu s každou zaplacenou fakturou za software.
// 0 = vypnuto (rozhodnutí o ceníku zatím nepadlo).
const SMS_PLAN_CREDITS_PER_INVOICE = 0;
const SMS_MAX_CHARS = 306; // dva spojené segmenty po 153 znacích

function smsSegments(text) {
  return text.length <= 160 ? 1 : Math.ceil(text.length / 153);
}

function smsTextFor(title, body) {
  return smsPlainText(`${title}: ${body}`).slice(0, SMS_MAX_CHARS);
}

function smsUsesCredit(orgId) {
  return Boolean(orgId) && String(orgId) !== VYS_ORG_ID;
}

/** Cizí klub: SMS začíná jeho názvem (odesílatel je obecné číslo brány). */
async function smsTitleForOrg(orgId, title) {
  if (!smsUsesCredit(orgId)) return title;
  const brand = await emailBrandForOrg(orgId);
  return brand?.name ? `${brand.name} - ${title}` : title;
}

async function smsCreditBalance(orgId) {
  const { data, error } = await supabase.rpc('teamvys_sms_balance', { p_org: orgId });
  if (error) throw error;
  return Number(data) || 0;
}

async function addSmsCredits({ orgId, credits, id, kind, note, amountCzk = null, createdBy = null }) {
  const amount = Math.round(Number(credits) || 0);
  if (!orgId || amount <= 0 || !id) return false;
  const { error } = await supabase.from('org_sms_ledger').upsert({
    id,
    org_id: orgId,
    delta: amount,
    kind,
    note: note || null,
    amount_czk: amountCzk,
    created_by: createdBy,
  }, { onConflict: 'id', ignoreDuplicates: true });
  if (error) throw error;
  return true;
}

// Kolik kreditů by zpráva stála a jestli na ni klub má. Volá se PŘED odesláním
// čehokoli, aby zpráva neodešla do appky a SMS pak spadla na kreditu.
async function smsQuote(orgId, parentProfileIds, title, body) {
  const phoneByProfile = await resolveParentSmsNumbers(parentProfileIds);
  const numbers = new Set(phoneByProfile.values()).size;
  const segments = smsSegments(smsTextFor(title, body));
  if (!smsUsesCredit(orgId)) return { numbers, segments, credits: 0, balance: null, enough: true };
  const credits = numbers * segments;
  const balance = await smsCreditBalance(orgId);
  return { numbers, segments, credits, balance, enough: balance >= credits };
}

function assertSmsCredit(quote) {
  if (quote.enough) return;
  throw httpError(`Na SMS nestačí kredit: zpráva potřebuje ${quote.credits}, zbývá ${quote.balance}. Kredit dokoupíte ve Zprávách.`, 402);
}

// `options.orgId` cizího klubu = odeslání se strhne z jeho kreditu (a co brána
// nepřijme, vrátí se). Bez orgId nebo pro Team VYS se nic neúčtuje.
async function sendSmsToParents(parentProfileIds, title, body, options = {}) {
  if (!smsConfigured() || parentProfileIds.length === 0) return 0;
  const phoneByProfile = await resolveParentSmsNumbers(parentProfileIds);
  const numbers = Array.from(new Set(phoneByProfile.values()));
  if (numbers.length === 0) return 0;

  // Max 2 segmenty — delší text patří do appky a e-mailu.
  const text = smsTextFor(title, body);

  const charged = smsUsesCredit(options.orgId);
  const segments = smsSegments(text);
  let spendId = null;
  if (charged) {
    spendId = `send-${crypto.randomUUID()}`;
    const { data: balanceAfter, error: spendError } = await supabase.rpc('teamvys_sms_spend', {
      p_org: options.orgId,
      p_credits: numbers.length * segments,
      p_id: spendId,
      p_note: `${smsPlainText(options.label || title).slice(0, 80)} · ${numbers.length}× SMS`,
      p_by: options.sentBy || null,
    });
    if (spendError) throw spendError;
    if (!(Number(balanceAfter) >= 0)) return 0; // kredit nestačí → neposíláme nic
  }

  let sent = 0;
  for (let i = 0; i < numbers.length; i += 8) {
    const batch = numbers.slice(i, i + 8);
    const results = await Promise.all(batch.map(async (number) => {
      try {
        const response = await fetch('https://portal.bulkgate.com/api/2.0/advanced/transactional', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            application_id: smsBulkgateAppId,
            application_token: smsBulkgateToken,
            number,
            text,
            sender_id: 'gSystem',
            country: 'cz',
          }),
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          console.error(`Broadcast SMS failed for ${number}:`, response.status, detail.slice(0, 200));
        }
        return response.ok;
      } catch (smsError) {
        console.error(`Broadcast SMS failed for ${number}:`, smsError?.message || smsError);
        return false;
      }
    }));
    sent += results.filter(Boolean).length;
  }
  if (charged && sent < numbers.length) {
    // Co brána nepřijala, klub neplatí.
    await addSmsCredits({
      orgId: options.orgId,
      credits: (numbers.length - sent) * segments,
      id: `refund-${spendId}`,
      kind: 'refund',
      note: `Nedoručeno ${numbers.length - sent}× SMS — vráceno`,
    }).catch((refundError) => console.error('SMS credit refund failed:', refundError?.message || refundError));
  }
  return sent;
}

// ── SMS leadům z reklam (fronta `lead_sms_outbox`) ──────────────────────────
// Leady z Meta formulářů nejsou v DB (žijí v Google Tabulkách), takže je do
// fronty zapisuje marketingový autopilot přes SQL. Endpoint jen odešle, co už
// ve frontě je — sám žádné číslo ani text nepřijímá, proto může být veřejný:
// bez přístupu do databáze přes něj nikdo SMS neodešle. Mimo 8–21 h nic
// neposílá (lidem v noci nepíšeme), fronta počká na další zavolání.
async function finalizeSmsCreditPurchase(paymentIntent) {
  requireServices();
  const metadata = paymentIntent.metadata || {};
  const orgId = optionalString(metadata.org_id);
  const pack = SMS_CREDIT_PACKS.find((item) => item.key === metadata.sms_pack);
  // Kredity se berou z balíčku na serveru; metadata jsou jen pojistka, kdyby se ceník mezitím změnil.
  const credits = Math.round(Number(metadata.sms_credits) || 0) || pack?.credits || 0;
  if (!orgId || credits <= 0) {
    console.error('SMS credit purchase without org or credits:', paymentIntent.id);
    return null;
  }
  await addSmsCredits({
    orgId,
    credits,
    id: `stripe-${paymentIntent.id}`,
    kind: 'purchase',
    note: `Nákup ${credits} SMS`,
    amountCzk: Number(paymentIntent.amount_received ?? paymentIntent.amount ?? 0) / 100,
    createdBy: optionalString(metadata.admin_id) || null,
  });
  return { orgId, credits };
}

// Karta „SMS kredit" ve Zprávách adminu: zůstatek, spotřeba, balíčky, poslední pohyby.
app.get('/api/admin/sms/credit', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const usesCredit = smsUsesCredit(orgId);
  if (!usesCredit) {
    response.json({ available: smsConfigured(), usesCredit: false, balance: null, sentThisMonth: 0, packs: [], history: [] });
    return;
  }
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const [balance, historyResult, monthResult] = await Promise.all([
    smsCreditBalance(orgId),
    supabase.from('org_sms_ledger').select('id,delta,kind,note,amount_czk,created_at').eq('org_id', orgId).order('created_at', { ascending: false }).limit(30),
    supabase.from('org_sms_ledger').select('delta,kind').eq('org_id', orgId).in('kind', ['send', 'refund']).gte('created_at', monthStart.toISOString()).limit(1000),
  ]);
  if (historyResult.error) throw historyResult.error;
  if (monthResult.error) throw monthResult.error;
  const sentThisMonth = Math.max(0, -(monthResult.data || []).reduce((sum, row) => sum + Number(row.delta || 0), 0));
  response.json({
    available: smsConfigured(),
    usesCredit: true,
    balance,
    sentThisMonth,
    packs: SMS_CREDIT_PACKS,
    history: (historyResult.data || []).map((row) => ({
      id: row.id,
      delta: Number(row.delta) || 0,
      kind: row.kind,
      note: row.note || '',
      amountCzk: row.amount_czk === null ? null : Number(row.amount_czk),
      createdAt: row.created_at,
    })),
  });
}));

// Dokoupení kreditu: jednorázová platba kartou na platformním Stripe (platí klub nám).
app.post('/api/admin/sms/credit/checkout', asyncRoute(async (request, response) => {
  requireServices();
  requireStripe();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  if (!smsUsesCredit(orgId)) throw httpError('Team VYS platí SMS bránu přímo, kredit nepotřebuje.', 400);
  const pack = SMS_CREDIT_PACKS.find((item) => item.key === optionalString(request.body.pack));
  if (!pack) throw httpError('Neznámý balíček SMS.', 400);
  const successUrl = requiredString(request.body.successUrl, 'successUrl');
  const cancelUrl = requiredString(request.body.cancelUrl, 'cancelUrl');

  const { data: org, error: orgError } = await supabase.from('organizations').select('id,name,contact_email').eq('id', orgId).maybeSingle();
  if (orgError) throw orgError;
  if (!org) throw httpError('Organizace nenalezena.', 404);

  const metadata = {
    sms_credit: '1',
    org_id: orgId,
    sms_pack: pack.key,
    sms_credits: String(pack.credits),
    admin_id: profile.id,
  };
  const buyerEmail = normalizedEmail(org.contact_email) || normalizedEmail(profile.email);
  // Záměrně BEZ `customer: org.stripe_customer_id`: faktura na zákazníka s předplatným
  // by přes invoice.paid přepsala konec předplatného klubu (handleOrgInvoicePaid).
  const sessionParams = {
    mode: 'payment',
    locale: 'cs',
    success_url: successUrl,
    cancel_url: cancelUrl,
    ...(buyerEmail ? { customer_email: buyerEmail } : {}),
    metadata,
    // Webhook poslouchá payment_intent.succeeded — metadata musí být i na intentu.
    payment_intent_data: { metadata, description: `SMS kredit ${pack.credits} zpráv — ${org.name}` },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'czk',
        unit_amount: pack.priceCzk * 100,
        product_data: { name: `SMS kredit — ${pack.credits} zpráv`, description: `Organizace ${org.name}` },
      },
    }],
  };
  let session;
  try {
    // Faktura ze Stripe jako doklad pro klub.
    session = await stripe.checkout.sessions.create({ ...sessionParams, invoice_creation: { enabled: true } });
  } catch (invoiceError) {
    // Omezený klíč nemusí smět faktury — platba pak proběhne jen s potvrzením o zaplacení.
    if (invoiceError?.type !== 'StripePermissionError') throw invoiceError;
    console.error('SMS credit checkout: invoice_creation not permitted, retrying without it.');
    session = await stripe.checkout.sessions.create(sessionParams);
  }
  response.json({ url: session.url });
}));

// Návrat z platby: připíše kredit hned (webhook může dorazit o chvíli později; obojí je idempotentní).
app.post('/api/admin/sms/credit/confirm', asyncRoute(async (request, response) => {
  requireServices();
  requireStripe();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const sessionId = requiredString(request.body.sessionId, 'sessionId');
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] });
  if (session.metadata?.sms_credit !== '1' || session.metadata?.org_id !== orgId) throw httpError('Platba nepatří k tvé organizaci.', 404);
  let credited = false;
  if (session.payment_status === 'paid' && session.payment_intent && typeof session.payment_intent === 'object' && session.payment_intent.status === 'succeeded') {
    await finalizeSmsCreditPurchase(session.payment_intent);
    credited = true;
  }
  response.json({ credited, balance: await smsCreditBalance(orgId) });
}));

async function bulkgateCreditInfo() {
  try {
    const response = await fetch('https://portal.bulkgate.com/api/2.0/advanced/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ application_id: smsBulkgateAppId, application_token: smsBulkgateToken }),
    });
    if (!response.ok) return null;
    const payload = await response.json().catch(() => null);
    const data = payload?.data || null;
    if (!data) return null;
    return { credit: data.credit ?? null, currency: data.currency ?? null };
  } catch {
    return null;
  }
}

app.post('/api/lead-sms/flush', asyncRoute(async (request, response) => {
  if (!smsConfigured()) {
    response.status(503).json({ error: 'SMS brána není zapojená.' });
    return;
  }
  const pragueHour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Prague', hour: '2-digit', hour12: false,
  }).format(new Date()));
  if (pragueHour < 8 || pragueHour >= 21) {
    response.json({ deferred: true, reason: 'Mimo 8–21 h se SMS neposílají.' });
    return;
  }

  const { data: queued, error } = await supabase
    .from('lead_sms_outbox')
    .select('id, phone, body')
    .eq('status', 'queued')
    .order('created_at', { ascending: true })
    .limit(60);
  if (error) throw error;

  let sent = 0;
  let failed = 0;
  for (const row of queued || []) {
    // Atomické převzetí řádku — dvě souběžná zavolání nepošlou SMS dvakrát.
    const { data: claimed, error: claimError } = await supabase
      .from('lead_sms_outbox')
      .update({ status: 'sending' })
      .eq('id', row.id)
      .eq('status', 'queued')
      .select('id');
    if (claimError) throw claimError;
    if (!claimed || claimed.length === 0) continue;

    const number = normalizePhoneForSms(row.phone);
    // 2 spojené segmenty bez diakritiky = 306 znaků.
    const text = smsPlainText(row.body).slice(0, 306);
    let ok = false;
    let detail = '';
    if (!number || !number.startsWith('+420') || !text) {
      detail = 'Neplatné číslo (jen +420) nebo prázdný text.';
    } else {
      try {
        const smsResponse = await fetch('https://portal.bulkgate.com/api/2.0/advanced/transactional', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            application_id: smsBulkgateAppId,
            application_token: smsBulkgateToken,
            number,
            text,
            sender_id: 'gSystem',
            country: 'cz',
          }),
        });
        detail = (await smsResponse.text().catch(() => '')).slice(0, 500);
        ok = smsResponse.ok;
      } catch (smsError) {
        detail = String(smsError?.message || smsError).slice(0, 500);
      }
    }
    const { error: markError } = await supabase
      .from('lead_sms_outbox')
      .update({
        status: ok ? 'sent' : 'failed',
        sent_at: ok ? new Date().toISOString() : null,
        provider_response: detail,
      })
      .eq('id', row.id);
    if (markError) console.error('lead_sms_outbox mark failed:', markError.message);
    if (ok) sent += 1; else failed += 1;
  }

  const { count: remaining } = await supabase
    .from('lead_sms_outbox')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'queued');
  response.json({ sent, failed, remaining: remaining || 0, credit: await bulkgateCreditInfo() });
}));

async function emailBroadcastToParents(parentProfileIds, title, body, orgId) {
  const emailer = paymentEmailer();
  if (!emailer || parentProfileIds.length === 0) return 0;
  const { data: profiles, error } = await supabase
    .from('app_profiles')
    .select('email')
    .in('id', parentProfileIds);
  if (error) throw error;
  const recipients = Array.from(new Set((profiles || []).map((row) => row.email).filter(Boolean)));
  if (recipients.length === 0) return 0;

  const brand = await emailBrandForOrg(orgId);
  const html = brandEmailHtml({
    brand,
    heading: title,
    intro: escapeHtml(body).replace(/\n/g, '<br/>'),
    rows: [],
    outro: 'Zprávu najdete i v aplikaci v centru oznámení.',
  });

  // Individuální maily místo BCC dávek: BCC po 40 padalo do spamu a selhání
  // jedné dávky tiše zahodilo až 40 adres (stížnosti rodičů z Brandýsa 28. 10.).
  // Resend SMTP povoluje 10 požadavků/s. Paralelní dávky po 8 + okamžitý retry
  // to překročily a 9 z 19 mailů spadlo na „550 Too many requests" (Brandýs 16. 11.).
  // Proto posíláme sekvenčně s rozestupem a při rate-limitu čekáme před opakováním.
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const sendTo = async (address) => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await emailer.sendMail({ ...emailSenderFor(brand), to: address, subject: title, html });
        return true;
      } catch (mailError) {
        const message = String(mailError?.message || mailError);
        const rateLimited = /too many requests|rate limit|429/i.test(message);
        if (attempt === 3) {
          console.error(`Broadcast email failed for ${address}:`, message);
          return false;
        }
        await sleep(rateLimited ? 1200 * attempt : 400);
      }
    }
    return false;
  };

  let sent = 0;
  const failed = [];
  for (const address of recipients) {
    const ok = await sendTo(address);
    if (ok) sent += 1;
    else failed.push(address);
    await sleep(150);
  }
  if (failed.length > 0) console.error('Broadcast email: nedoručené adresy:', failed.join(', '));
  return sent;
}

// Znovuposlání e-mailu už odeslané hromadné zprávy — všem příjemcům, nebo jen
// vybraným (rodiče, kterým mail nedorazil / spadl do spamu).
app.post('/api/admin/broadcasts/:id/resend-email', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const broadcastId = requiredString(request.params.id, 'broadcast id');

  const { data: broadcast, error: broadcastError } = await supabase
    .from('parent_broadcasts')
    .select('id,org_id,title,body')
    .eq('id', broadcastId)
    .maybeSingle();
  if (broadcastError) throw broadcastError;
  if (!broadcast || (broadcast.org_id || VYS_ORG_ID) !== orgId) throw httpError('Zpráva nenalezena.', 404);

  const { data: recipientRows, error: recipientsError } = await supabase
    .from('parent_broadcast_recipients')
    .select('parent_profile_id')
    .eq('broadcast_id', broadcastId);
  if (recipientsError) throw recipientsError;
  const allIds = (recipientRows || []).map((row) => row.parent_profile_id);

  const requested = Array.isArray(request.body.parentProfileIds) ? request.body.parentProfileIds.map(String) : null;
  const targetIds = requested && requested.length > 0 ? allIds.filter((id) => requested.includes(id)) : allIds;
  if (targetIds.length === 0) throw httpError('Žádný z vybraných rodičů není příjemcem této zprávy.', 400);

  const sent = await emailBroadcastToParents(targetIds, broadcast.title, broadcast.body, orgId);
  response.json({ ok: true, requested: targetIds.length, emailSent: sent });
}));


app.get('/api/admin/broadcasts', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const { data, error } = await supabase
    .from('parent_broadcasts')
    .select('id,title,body,audience,recipient_count,sender_name,created_at')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  response.json({ broadcasts: data || [] });
}));

// ---------------------------------------------------------------------------
// Admin → coaches broadcast messages (coach notification center)
// ---------------------------------------------------------------------------
app.post('/api/admin/coach-broadcasts', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const title = requiredString(request.body.title, 'title');
  const body = requiredString(request.body.body, 'body');
  const audience = optionalString(request.body.audience) === 'selected' ? 'selected' : 'all';
  const requestedCoachIds = Array.isArray(request.body.coachProfileIds)
    ? Array.from(new Set(request.body.coachProfileIds.map((id) => optionalString(id)).filter(Boolean)))
    : [];

  if (requestedCoachIds.length === 0) throw httpError('Vyber aspoň jednoho trenéra.', 400);

  // SECURITY: same reasoning as /api/admin/broadcasts — this route runs with
  // the service role, so every requested id must be proven to be a coach of
  // THIS admin's organization before anything is written.
  const { data: coachRows, error: coachError } = await supabase
    .from('app_profiles')
    .select('id')
    .eq('org_id', orgId)
    .eq('role', 'coach')
    .in('id', requestedCoachIds);
  if (coachError) throw coachError;

  const validCoachIds = new Set((coachRows || []).map((row) => row.id));
  const coachProfileIds = requestedCoachIds.filter((id) => validCoachIds.has(id));

  if (coachProfileIds.length === 0) throw httpError('Žádný z vybraných trenérů nepatří k tvé organizaci.', 403);

  const senderName = profile.name || 'Organizace';
  const nowIso = new Date().toISOString();

  const { data: broadcast, error: broadcastError } = await supabase
    .from('coach_broadcasts')
    .insert({
      org_id: orgId,
      sender_id: profile.id,
      sender_name: senderName,
      title,
      body,
      audience,
      recipient_count: coachProfileIds.length,
      created_at: nowIso,
    })
    .select('id')
    .single();
  if (broadcastError) throw broadcastError;

  const recipientRows = coachProfileIds.map((coachProfileId) => ({
    broadcast_id: broadcast.id,
    org_id: orgId,
    coach_profile_id: coachProfileId,
    title,
    body,
    sender_name: senderName,
    created_at: nowIso,
  }));
  const { error: recipientsError } = await supabase.from('coach_broadcast_recipients').insert(recipientRows);
  if (recipientsError) throw recipientsError;

  const pushed = await sendExpoPushToProfiles(coachProfileIds, title, body);

  response.status(201).json({
    ok: true,
    broadcastId: broadcast.id,
    recipients: coachProfileIds.length,
    pushed,
    skipped: requestedCoachIds.length - coachProfileIds.length,
  });
}));

app.get('/api/admin/coach-broadcasts', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const { data, error } = await supabase
    .from('coach_broadcasts')
    .select('id,title,body,audience,recipient_count,sender_name,created_at')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  response.json({ broadcasts: data || [] });
}));

// ---------------------------------------------------------------------------
// Organization-defined document slots
// ---------------------------------------------------------------------------
const DOCUMENT_SLOT_ACTIVITY_TYPES = ['Kroužek', 'Tábor', 'Workshop'];
const DOCUMENT_SLOT_FULFILLMENTS = ['electronic', 'upload', 'both'];
const DOCUMENT_SLOT_TEMPLATE_KINDS = ['gdpr', 'guardian-consent', 'health', 'departure', 'infection-free', 'packing', 'workshop-terms'];

function documentSlotFromRow(row) {
  return {
    id: row.id,
    orgId: row.org_id,
    activityType: row.activity_type,
    label: row.label,
    description: row.description ?? null,
    fulfillment: row.fulfillment,
    templateKind: row.template_kind ?? null,
    productId: row.product_id ?? null,
    templateId: row.template_id ?? null,
    templatePath: row.template_path ?? null,
    templateFilename: row.template_filename ?? null,
    required: row.required,
    // Povinný, ale doplňuje se až po zaplacení (platbu neblokuje, pak v aplikaci svítí jako chybějící).
    requiredAfterPayment: row.required_after_payment === true,
    sortOrder: row.sort_order,
    active: row.active,
    updatedAt: row.updated_at,
  };
}

function validateDocumentSlotActivity(activityType) {
  if (!DOCUMENT_SLOT_ACTIVITY_TYPES.includes(activityType)) {
    throw httpError('Neplatný typ aktivity. Povolené: Kroužek, Tábor, Workshop.', 400);
  }
}

app.get('/api/admin/document-slots', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const activityType = optionalString(request.query.activityType);
  const productId = optionalString(request.query.productId);

  let query = supabase
    .from('document_slots')
    .select('*')
    .eq('org_id', orgId)
    .order('activity_type', { ascending: true })
    .order('sort_order', { ascending: true });

  if (activityType) query = query.eq('activity_type', activityType);
  if (productId) query = query.eq('product_id', productId);

  const { data, error } = await query;
  if (error) throw error;
  response.json({ slots: (data || []).map(documentSlotFromRow) });
}));

app.post('/api/admin/document-slots', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const activityType = requiredString(request.body.activityType, 'typ aktivity');
  validateDocumentSlotActivity(activityType);

  const label = requiredString(request.body.label, 'název pole');
  const description = optionalString(request.body.description);
  const fulfillment = optionalString(request.body.fulfillment) || 'both';
  if (!DOCUMENT_SLOT_FULFILLMENTS.includes(fulfillment)) {
    throw httpError('Neplatný způsob plnění. Povolené: electronic, upload, both.', 400);
  }
  const templateKind = optionalString(request.body.templateKind);
  if (templateKind && !DOCUMENT_SLOT_TEMPLATE_KINDS.includes(templateKind)) {
    throw httpError('Neplatná elektronická šablona.', 400);
  }
  // „Po zaplacení" a „před platbou" se vylučují: dokument po zaplacení platbu blokovat nesmí.
  const requiredAfterPayment = request.body.requiredAfterPayment === true;
  const required = requiredAfterPayment ? false : (request.body.required === undefined ? true : Boolean(request.body.required));
  const sortOrder = Number.isFinite(Number(request.body.sortOrder)) ? Number(request.body.sortOrder) : 0;
  const productId = optionalString(request.body.productId);
  const templatePath = optionalString(request.body.templatePath);
  const templateFilename = optionalString(request.body.templateFilename);
  const templateId = optionalString(request.body.templateId);

  const { data, error } = await supabase
    .from('document_slots')
    .insert({
      org_id: orgId,
      activity_type: activityType,
      label,
      description,
      fulfillment,
      template_kind: templateKind,
      product_id: productId,
      template_id: templateId,
      template_path: templatePath,
      template_filename: templateFilename,
      required,
      required_after_payment: requiredAfterPayment,
      sort_order: sortOrder,
      active: true,
    })
    .select('*')
    .single();

  if (error) throw error;
  response.status(201).json({ slot: documentSlotFromRow(data) });
}));

app.patch('/api/admin/document-slots/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'id pole');

  const { data: existing, error: existingError } = await supabase
    .from('document_slots')
    .select('id,org_id')
    .eq('id', id)
    .maybeSingle();
  if (existingError) throw existingError;
  if (!existing || existing.org_id !== orgId) throw httpError('Pole nebylo nalezeno.', 404);

  const patch = {};
  if (request.body.label !== undefined) patch.label = requiredString(request.body.label, 'název pole');
  if (request.body.description !== undefined) patch.description = optionalString(request.body.description);
  if (request.body.fulfillment !== undefined) {
    const fulfillment = requiredString(request.body.fulfillment, 'způsob plnění');
    if (!DOCUMENT_SLOT_FULFILLMENTS.includes(fulfillment)) throw httpError('Neplatný způsob plnění.', 400);
    patch.fulfillment = fulfillment;
  }
  if (request.body.templateKind !== undefined) {
    const templateKind = optionalString(request.body.templateKind);
    if (templateKind && !DOCUMENT_SLOT_TEMPLATE_KINDS.includes(templateKind)) throw httpError('Neplatná elektronická šablona.', 400);
    patch.template_kind = templateKind;
  }
  if (request.body.required !== undefined) patch.required = Boolean(request.body.required);
  if (request.body.requiredAfterPayment !== undefined) {
    patch.required_after_payment = request.body.requiredAfterPayment === true;
    if (patch.required_after_payment) patch.required = false;
  } else if (patch.required === true) {
    patch.required_after_payment = false;
  }
  if (request.body.sortOrder !== undefined && Number.isFinite(Number(request.body.sortOrder))) patch.sort_order = Number(request.body.sortOrder);
  if (request.body.active !== undefined) patch.active = Boolean(request.body.active);
  if (request.body.productId !== undefined) patch.product_id = optionalString(request.body.productId);
  if (request.body.templatePath !== undefined) patch.template_path = optionalString(request.body.templatePath);
  if (request.body.templateFilename !== undefined) patch.template_filename = optionalString(request.body.templateFilename);
  if (request.body.templateId !== undefined) patch.template_id = optionalString(request.body.templateId);

  if (Object.keys(patch).length === 0) throw httpError('Není co upravit.', 400);

  const { data, error } = await supabase
    .from('document_slots')
    .update(patch)
    .eq('id', id)
    .select('*')
    .single();

  if (error) throw error;
  response.json({ slot: documentSlotFromRow(data) });
}));

app.delete('/api/admin/document-slots/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'id pole');

  const { data: existing, error: existingError } = await supabase
    .from('document_slots')
    .select('id,org_id')
    .eq('id', id)
    .maybeSingle();
  if (existingError) throw existingError;
  if (!existing || existing.org_id !== orgId) throw httpError('Pole nebylo nalezeno.', 404);

  const { error } = await supabase.from('document_slots').delete().eq('id', id);
  if (error) throw error;
  response.json({ ok: true });
}));

// Parent / app read: active slot definitions for an org + activity type.
app.get('/api/document-slots', asyncRoute(async (request, response) => {
  requireServices();
  await requireParentOrAdmin(request);

  const orgId = optionalString(request.query.orgId) || VYS_ORG_ID;
  const activityType = optionalString(request.query.activityType);
  const productId = optionalString(request.query.productId);

  let query = supabase
    .from('document_slots')
    .select('*')
    .eq('active', true)
    .order('sort_order', { ascending: true });

  if (productId) {
    query = query.eq('product_id', productId);
  } else {
    query = query.eq('org_id', orgId);
    if (activityType) query = query.eq('activity_type', activityType);
  }

  const { data, error } = await query;
  if (error) throw error;
  response.json({ slots: (data || []).map(documentSlotFromRow) });
}));

// ---------------------------------------------------------------------------
// Reusable document template library (per organization)
// ---------------------------------------------------------------------------
const DOCUMENT_TEMPLATE_KINDS = ['file', 'electronic'];
const CUSTOM_FIELD_TYPES = ['text', 'textarea', 'check', 'choice', 'date'];

function documentTemplateFromRow(row) {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    kind: row.kind || 'file',
    filePath: row.file_path ?? null,
    fileFilename: row.file_filename ?? null,
    body: row.body ?? null,
    createdAt: row.created_at,
  };
}

// Validate + normalize the custom electronic document body coming from the admin
// builder. Throws httpError(400) on malformed input.
function normalizeElectronicBody(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};

  const intro = typeof source.intro === 'string' ? source.intro.trim().slice(0, 2000) : '';

  const clausesInput = Array.isArray(source.clauses) ? source.clauses : [];
  const clauses = clausesInput
    .filter((c) => typeof c === 'string')
    .map((c) => c.trim())
    .filter(Boolean)
    .slice(0, 40)
    .map((c) => c.slice(0, 1000));

  const fieldsInput = Array.isArray(source.fields) ? source.fields : [];
  const usedIds = new Set();
  const fields = [];
  for (const rawField of fieldsInput.slice(0, 40)) {
    if (!rawField || typeof rawField !== 'object') continue;
    const label = typeof rawField.label === 'string' ? rawField.label.trim().slice(0, 200) : '';
    if (!label) continue;
    const type = CUSTOM_FIELD_TYPES.includes(rawField.type) ? rawField.type : 'text';

    let id = typeof rawField.id === 'string' && rawField.id.trim() ? rawField.id.trim().slice(0, 60) : '';
    if (!id) id = `f_${fields.length + 1}`;
    id = id.replace(/[^a-zA-Z0-9_]/g, '_');
    while (usedIds.has(id)) id = `${id}_`;
    usedIds.add(id);

    const field = { id, label, type, required: Boolean(rawField.required) };
    if (type === 'choice') {
      const options = (Array.isArray(rawField.options) ? rawField.options : [])
        .filter((o) => typeof o === 'string')
        .map((o) => o.trim())
        .filter(Boolean)
        .slice(0, 20)
        .map((o) => o.slice(0, 120));
      field.options = options;
    }
    fields.push(field);
  }

  if (!intro && clauses.length === 0 && fields.length === 0) {
    throw httpError('Elektronický dokument musí mít úvodní text, klauzuli nebo aspoň jedno pole.', 400);
  }

  return { intro: intro || null, clauses, fields };
}

app.get('/api/admin/document-templates', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const { data, error } = await supabase
    .from('document_templates')
    .select('*')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false });

  if (error) throw error;
  response.json({ templates: (data || []).map(documentTemplateFromRow) });
}));

app.post('/api/admin/document-templates', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const name = requiredString(request.body.name, 'název šablony');
  const kind = DOCUMENT_TEMPLATE_KINDS.includes(request.body.kind) ? request.body.kind : 'file';

  const insert = { org_id: orgId, name, kind };
  if (kind === 'electronic') {
    insert.body = normalizeElectronicBody(request.body.body);
    insert.file_path = null;
    insert.file_filename = null;
  } else {
    insert.file_path = requiredString(request.body.filePath, 'soubor šablony');
    insert.file_filename = requiredString(request.body.fileFilename, 'název souboru');
    insert.body = null;
  }

  const { data, error } = await supabase
    .from('document_templates')
    .insert(insert)
    .select('*')
    .single();

  if (error) throw error;
  response.status(201).json({ template: documentTemplateFromRow(data) });
}));

app.patch('/api/admin/document-templates/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'id šablony');

  const { data: existing, error: existingError } = await supabase
    .from('document_templates')
    .select('id,org_id,kind')
    .eq('id', id)
    .maybeSingle();
  if (existingError) throw existingError;
  if (!existing || existing.org_id !== orgId) throw httpError('Šablona nebyla nalezena.', 404);

  const patch = {};
  if (request.body.name !== undefined) patch.name = requiredString(request.body.name, 'název šablony');
  if (request.body.body !== undefined && existing.kind === 'electronic') {
    patch.body = normalizeElectronicBody(request.body.body);
  }
  if (Object.keys(patch).length === 0) throw httpError('Není co uložit.', 400);
  patch.updated_at = new Date().toISOString();

  const { data, error } = await supabase
    .from('document_templates')
    .update(patch)
    .eq('id', id)
    .select('*')
    .single();

  if (error) throw error;
  response.json({ template: documentTemplateFromRow(data) });
}));

// Public/parent: fetch electronic template bodies for an org so the mobile app
// can render + let parents fill and sign a custom document.
app.get('/api/document-templates', asyncRoute(async (request, response) => {
  requireServices();
  await requireParentOrAdmin(request);
  const orgId = optionalString(request.query.orgId);
  const templateId = optionalString(request.query.id);

  let query = supabase.from('document_templates').select('*').eq('kind', 'electronic');
  if (orgId) query = query.eq('org_id', orgId);
  if (templateId) query = query.eq('id', templateId);

  const { data, error } = await query;
  if (error) throw error;
  response.json({ templates: (data || []).map(documentTemplateFromRow) });
}));

app.delete('/api/admin/document-templates/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'id šablony');

  const { data: existing, error: existingError } = await supabase
    .from('document_templates')
    .select('id,org_id')
    .eq('id', id)
    .maybeSingle();
  if (existingError) throw existingError;
  if (!existing || existing.org_id !== orgId) throw httpError('Šablona nebyla nalezena.', 404);

  const { error } = await supabase.from('document_templates').delete().eq('id', id);
  if (error) throw error;
  response.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Library documents attached to a coach (trenér)
// ---------------------------------------------------------------------------
function coachDocumentFromRow(row) {
  const tpl = row.document_templates || {};
  return {
    id: row.id,
    coachId: row.coach_id,
    templateId: row.template_id,
    createdAt: row.created_at,
    template: {
      id: tpl.id ?? row.template_id,
      name: tpl.name ?? 'Dokument',
      kind: tpl.kind ?? 'file',
      filePath: tpl.file_path ?? null,
      fileFilename: tpl.file_filename ?? null,
    },
  };
}

app.get('/api/admin/coach-documents', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const coachId = optionalString(request.query.coachId);

  let query = supabase
    .from('coach_documents')
    .select('id,coach_id,template_id,created_at,document_templates(id,name,kind,file_path,file_filename)')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false });
  if (coachId) query = query.eq('coach_id', coachId);

  const { data, error } = await query;
  if (error) throw error;
  response.json({ documents: (data || []).map(coachDocumentFromRow) });
}));

app.post('/api/admin/coach-documents', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const coachId = requiredString(request.body.coachId, 'trenér');
  const templateId = requiredString(request.body.templateId, 'dokument');

  const { data: tpl, error: tplError } = await supabase
    .from('document_templates')
    .select('id,org_id')
    .eq('id', templateId)
    .maybeSingle();
  if (tplError) throw tplError;
  if (!tpl || tpl.org_id !== orgId) throw httpError('Dokument nebyl nalezen.', 404);

  const { data, error } = await supabase
    .from('coach_documents')
    .upsert({ org_id: orgId, coach_id: coachId, template_id: templateId }, { onConflict: 'coach_id,template_id' })
    .select('id,coach_id,template_id,created_at,document_templates(id,name,kind,file_path,file_filename)')
    .single();
  if (error) throw error;
  response.status(201).json({ document: coachDocumentFromRow(data) });
}));

app.delete('/api/admin/coach-documents/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'id');

  const { data: existing, error: existingError } = await supabase
    .from('coach_documents')
    .select('id,org_id')
    .eq('id', id)
    .maybeSingle();
  if (existingError) throw existingError;
  if (!existing || existing.org_id !== orgId) throw httpError('Záznam nebyl nalezen.', 404);

  const { error } = await supabase.from('coach_documents').delete().eq('id', id);
  if (error) throw error;
  response.json({ ok: true });
}));

app.post('/api/payments/confirm', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireParentOrAdmin(request);
  requireStripe();

  const sessionId = requiredString(request.body.sessionId, 'sessionId');
  const { object: session, orgId: sessionOrgId } = await retrieveFromOwningStripe(
    actor,
    optionalString(request.body.productId),
    (client) => client.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] }),
  );
  assertCheckoutSessionAccessible(actor, session);
  await assertConnectPaymentOrg(sessionOrgId, { productId: session.metadata?.product_id });

  if (session.payment_status !== 'paid') throw new Error('Stripe payment is not paid yet.');

  const metadata = session.metadata || {};
  const amount = Number(metadata.amount || Math.round((session.amount_total || 0) / 100));
  const row = {
    id: `stripe-${session.id}`,
    parent_profile_id: optionalString(metadata.parent_profile_id),
    product_id: requiredString(metadata.product_id, 'product metadata'),
    participant_id: requiredString(metadata.participant_id, 'participant metadata'),
    participant_name: requiredString(metadata.participant_name, 'participantName metadata'),
    type: requiredString(metadata.type, 'type metadata'),
    title: requiredString(metadata.title, 'title metadata'),
    amount,
    original_amount: Number(metadata.original_amount || amount),
    discount_code: optionalString(metadata.discount_code),
    discount_percent: metadata.discount_percent ? Number(metadata.discount_percent) : null,
    discount_amount: metadata.discount_amount ? Number(metadata.discount_amount) : 0,
    price_label: metadata.price_label || `${amount} Kč`,
    place: requiredString(metadata.place, 'place metadata'),
    org_id: sessionOrgId && sessionOrgId !== VYS_ORG_ID ? sessionOrgId : optionalString(metadata.org_id) || VYS_ORG_ID,
    status: 'Zaplaceno',
    paid_at: new Date(session.created * 1000).toLocaleDateString('cs-CZ'),
    event_date: metadata.event_date || null,
    expires_at: metadata.expires_at || null,
    stripe_checkout_session_id: session.id,
    stripe_payment_intent_id: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || null,
  };

  const { data: existingPurchase, error: existingPurchaseError } = await supabase
    .from('parent_purchases')
    .select('status')
    .eq('id', row.id)
    .maybeSingle();

  if (existingPurchaseError) throw existingPurchaseError;

  const { data, error } = await supabase
    .from('parent_purchases')
    .upsert(row, { onConflict: 'id' })
    .select()
    .single();

  if (error) throw error;
  await syncPaidPurchaseSideEffects(data);
  if (existingPurchase?.status !== 'Zaplaceno') {
    await safelySendPaymentConfirmationEmail(data, metadata.receipt_email || session.customer_details?.email || session.customer_email);
  }
  response.json({ purchase: toClientPurchase(data) });
}));

app.get('/api/admin/finance', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const [purchasesResult, payoutTransfersResult, coachesResult] = await Promise.all([
    supabase.from('parent_purchases').select('*').eq('org_id', orgId).order('created_at', { ascending: false }),
    supabase.from('admin_coach_payout_transfers').select('*').eq('org_id', orgId).order('created_at', { ascending: false }),
    supabase.from('coach_profiles').select('id,level,xp,qr_tricks_approved,stripe_account_id').eq('org_id', orgId),
  ]);

  if (purchasesResult.error) throw purchasesResult.error;
  if (payoutTransfersResult.error) throw payoutTransfersResult.error;
  if (coachesResult.error) throw coachesResult.error;

  response.json({
    purchases: (purchasesResult.data || []).filter((purchase) => !isDemoAdminRecord(purchase.id, purchase.parent_profile_id, purchase.participant_id)),
    payoutTransfers: (payoutTransfersResult.data || []).filter((transfer) => !isDemoAdminRecord(transfer.id, transfer.coach_id, transfer.coach_name)),
    coaches: (coachesResult.data || []).filter((coach) => !isDemoAdminRecord(coach.id)),
  });
}));

function isDemoAdminRecord(...values) {
  return values.some((value) => {
    if (typeof value !== 'string') return false;
    const normalized = normalizeAdminSeedText(value);
    return normalized === 'coach demo'
      || normalized === 'parent demo'
      || normalized === 'participant demo'
      || normalized === 'admin demo'
      || normalized === 'demo child 1'
      || normalized === 'demo child 2'
      || normalized.startsWith('demo ')
      || normalized.includes(' demo ')
      || normalized.includes(' test ')
      || normalized.startsWith('test ')
      || normalized.endsWith(' test')
      || normalized === 'test'
      || normalized.includes('filip trener')
      || normalized.includes('eliska novakova')
      || normalized.includes('alex svoboda')
      || normalized.includes('nela horakova');
  });
}

function isSeedInvoice(row) {
  const supplier = normalizeAdminSeedText(row?.dodavatel);
  const description = normalizeAdminSeedText(row?.popis);
  const amount = String(row?.castka || '').replace(/\s+/g, '');
  const invoiceText = `${supplier} ${description}`;

  return (supplier === 'zs nadrazni vyskov' && description.includes('pronajem telocvicny') && amount === '3200')
    || (supplier === 'orel jednota vyskov' && description.includes('pronajem haly') && amount === '8500')
    || (supplier === 'sportovni sklad praha' && description.includes('nakup matraci') && amount === '14200')
    || (supplier === 'zs prostejov' && description.includes('pronajem telocvicny') && amount === '2800')
    || (invoiceText.includes('test') && invoiceText.includes('teamvys'));
}

function normalizeAdminSeedText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Coach e-mail + name: app_profiles first, auth.users metadata as fallback.
async function resolveCoachContact(coachId) {
  const { data: coachProfile } = await supabase
    .from('app_profiles')
    .select('email,name')
    .eq('id', coachId)
    .maybeSingle();

  let to = normalizedEmail(coachProfile?.email);
  let coachName = optionalString(coachProfile?.name);
  if (!to) {
    try {
      const { data: authMeta } = await supabase.rpc('teamvys_get_coach_auth_meta', { p_coach_ids: [coachId] });
      const meta = Array.isArray(authMeta) ? authMeta[0] : null;
      to = normalizedEmail(meta?.email);
      coachName = coachName || optionalString(meta?.full_name);
    } catch (metaError) {
      console.warn(`Coach auth meta lookup failed for ${coachId}: ${metaError.message}`);
    }
  }
  return { to, coachName };
}

// Reuses the coach's Express account (creating it on first call) and mints a
// fresh onboarding link. Links are only valid ~5 minutes, so never cache this.
async function createCoachOnboardingLink(coachId, coachOrgId, returnUrl, refreshUrl) {
  const coachStripe = await requirePayoutStripe(coachOrgId);

  const { data: coachRow, error: coachRowError } = await supabase
    .from('coach_profiles')
    .select('stripe_account_id')
    .eq('id', coachId)
    .maybeSingle();
  if (coachRowError) throw coachRowError;

  // Trenér je fyzická osoba — bez tohohle se ho Stripe ptá jako firmy
  // (web, popis podnikání…) a onboarding lidi odrazoval (hlášeno 11. 11. 2026).
  // S předvyplněným profilem zbyde jméno, datum narození, adresa a číslo účtu.
  const coachBusinessPrefill = {
    business_type: 'individual',
    business_profile: {
      mcc: '7999',
      product_description: 'Trenér dětských sportovních kroužků — odměny od organizace',
      ...(coachOrgId === VYS_ORG_ID ? { url: 'https://teamvys.cz' } : {}),
    },
  };

  let accountId = coachRow?.stripe_account_id ?? null;
  if (!accountId) {
    const { to } = await resolveCoachContact(coachId);
    const account = await coachStripe.accounts.create({
      type: 'express',
      country: 'CZ',
      email: to || undefined,
      ...coachBusinessPrefill,
      metadata: { coach_id: coachId, org_id: coachOrgId },
    });
    accountId = account.id;

    const { error: updateError } = await supabase
      .from('coach_profiles')
      .update({ stripe_account_id: accountId })
      .eq('id', coachId);
    if (updateError) throw updateError;
  }

  if (coachRow?.stripe_account_id) {
    // Účty založené před prefill opravou: doplň profil zpětně, ať se jich
    // Stripe přestane ptát na firmu. U rozjetého/odeslaného onboardingu může
    // update spadnout — pak necháme být, trenér už je stejně za těmi otázkami.
    try {
      await coachStripe.accounts.update(accountId, coachBusinessPrefill);
    } catch (prefillError) {
      console.warn(`Stripe prefill update failed for ${accountId}: ${prefillError.message}`);
    }
  }

  const accountLink = await coachStripe.accountLinks.create({
    account: accountId,
    refresh_url: refreshUrl,
    return_url: returnUrl,
    type: 'account_onboarding',
  });

  return { accountId, onboardingUrl: accountLink.url };
}

// Notify a coach by e-mail that their account has been approved. Called by the
// web admin after a successful approval RPC. Admin-only and org-scoped.
app.post('/api/admin/coaches/:coachId/notify-approved', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const coachId = requiredString(request.params.coachId, 'coachId');

  const { data: coach, error: coachError } = await supabase
    .from('coach_profiles')
    .select('org_id')
    .eq('id', coachId)
    .maybeSingle();
  if (coachError) throw coachError;
  if (!coach) throw httpError('Trenér nenalezen.', 404);
  if ((coach.org_id || VYS_ORG_ID) !== orgId) {
    throw httpError('Můžete spravovat pouze trenéry vlastní organizace.', 403);
  }

  const { to, coachName } = await resolveCoachContact(coachId);

  // Resolve org name for the e-mail body.
  const { data: org } = await supabase
    .from('organizations')
    .select('name')
    .eq('id', orgId)
    .maybeSingle();

  await safelySendCoachApprovalEmail(to, coachName, org?.name, orgId);
  response.json({ ok: true, emailed: Boolean(to) });
}));

app.post('/api/admin/coaches/:coachId/stripe-onboarding', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  requireStripe();

  const coachId = requiredString(request.params.coachId, 'coachId');
  const returnUrl = requiredString(request.body.returnUrl, 'returnUrl');
  const refreshUrl = requiredString(request.body.refreshUrl, 'refreshUrl');

  const { data: profileData } = await supabase
    .from('coach_profiles')
    .select('org_id,stripe_account_id')
    .eq('id', coachId)
    .maybeSingle();
  if (!profileData) throw httpError('Trenér nebyl nalezen.', 404);

  if ((profileData.org_id || VYS_ORG_ID) !== orgId) {
    throw httpError('Můžete spravovat pouze trenéry vlastní organizace.', 403);
  }

  const coachOrgId = profileData.org_id || VYS_ORG_ID;
  const link = await createCoachOnboardingLink(coachId, coachOrgId, returnUrl, refreshUrl);

  // The link dies in minutes, so the admin's click also e-mails the coach a
  // pointer into the app, where they can start a fresh one themselves.
  const { to, coachName } = await resolveCoachContact(coachId);
  const { data: org } = await supabase
    .from('organizations')
    .select('name')
    .eq('id', coachOrgId)
    .maybeSingle();
  await safelySendCoachStripeOnboardingEmail(to, coachName, org?.name, coachOrgId);

  response.json({ ...link, emailed: Boolean(to) });
}));

// Coach-initiated onboarding: no admin needed and the link is always fresh.
// ─── Certifikáty trenéra ─────────────────────────────────────────────────────
// Trenér si sám nahraje svoje osvědčení (kurz, školení, zdravotník…). Admin
// i koordinátor je pak vidí u trenéra mezi dokumenty a můžou si je stáhnout.
const COACH_CERTIFICATES_BUCKET = 'coach-certificates';

function coachCertificateFromRow(row) {
  return {
    id: row.id,
    coachId: row.coach_id,
    title: row.title,
    fileFilename: row.file_filename,
    note: row.note,
    createdAt: row.created_at,
  };
}

// Roli coach si jde zvolit při registraci — trenérem je až po schválení adminem
// (coach_profiles.approval_status). Bez téhle kontroly mohl neschválený účet
// rušit tréninky (e-mail a push ostatním trenérům) nebo si nárokovat odměnu.
async function requireCoach(request) {
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role === 'admin') return profile;
  if (profile.role !== 'coach') throw httpError('Tahle sekce je pouze pro trenéra.', 403);

  const { data: coach, error } = await supabase
    .from('coach_profiles')
    .select('approval_status')
    .eq('id', profile.id)
    .maybeSingle();
  if (error) throw error;
  if (coach?.approval_status !== 'approved') throw httpError('Trenérský účet ještě není schválený.', 403);
  return profile;
}

// ─── Zástup/absence na jednom tréninku (trenér sám za sebe) ─────────────────
// Trenér si v kalendáři odhlásí nebo vezme jeden konkrétní den. Zapisuje se do
// shared_training_overrides (stejná tabulka jako admin kalendář), takže stálé
// týdenní obsazení v coach_sessions zůstává beze změny.
// Když někdo trénink zruší, ostatní trenéři organizace dostanou e-mail i push,
// aby mohl někdo zaskočit — jinak by se o díře nikdo nedozvěděl.
const CZECH_WEEKDAYS_LONG = ['neděli', 'pondělí', 'úterý', 'středu', 'čtvrtek', 'pátek', 'sobotu'];

function czechOccurrenceLabel(occurrenceDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(occurrenceDate || ''));
  if (!match) return String(occurrenceDate || '');
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(date.getTime())) return String(occurrenceDate);
  return `${CZECH_WEEKDAYS_LONG[date.getDay()]} ${date.getDate()}. ${date.getMonth() + 1}. ${date.getFullYear()}`;
}

/** Kolik trenérů na daný trénink a den zbývá po zápisu override. */
async function remainingCoachesForOccurrence(orgId, productId, occurrenceDate, context) {
  const place = optionalString(context.place);
  const day = optionalString(context.day);
  const time = optionalString(context.time);
  if (!place || !day || !time) return null;
  const [city, venue] = place.split('·').map((part) => part.trim());
  if (!city || !venue) return null;

  const { data: sessionRows, error } = await supabase
    .from('coach_sessions')
    .select('coach_id,city,venue,day,time,org_id')
    .eq('city', city)
    .eq('venue', venue)
    .eq('day', day)
    .eq('time', time);
  if (error) throw error;
  const baseCoachIds = new Set((sessionRows || [])
    .filter((row) => (row.org_id || VYS_ORG_ID) === orgId)
    .map((row) => row.coach_id)
    .filter(Boolean));

  const { data: overrideRows, error: overrideError } = await supabase
    .from('shared_training_overrides')
    .select('coach_id,action')
    .eq('product_id', productId)
    .eq('occurrence_date', occurrenceDate);
  if (overrideError) throw overrideError;
  for (const row of overrideRows || []) {
    if (row.action === 'remove') baseCoachIds.delete(row.coach_id);
    if (row.action === 'add') baseCoachIds.add(row.coach_id);
  }
  return baseCoachIds.size;
}

async function notifyCoachesAboutRelease({ orgId, releasedBy, releasedByName, productId, occurrenceDate, context, dryRun = false }) {
  // Příjemci: ostatní schválení trenéři organizace. Hledá se záskok, takže to
  // musí vidět i trenéři, kteří na tom kroužku běžně nejsou.
  const { data: coachProfiles, error: coachError } = await supabase
    .from('coach_profiles')
    .select('id,org_id,approval_status')
    .eq('approval_status', 'approved');
  if (coachError) throw coachError;
  const recipientIds = (coachProfiles || [])
    .filter((coach) => (coach.org_id || VYS_ORG_ID) === orgId && coach.id !== releasedBy)
    .map((coach) => coach.id);
  if (recipientIds.length === 0) return { emailed: 0, pushed: 0 };

  const { data: profiles, error: profilesError } = await supabase
    .from('app_profiles')
    .select('id,name,email')
    .in('id', recipientIds);
  if (profilesError) throw profilesError;

  const place = optionalString(context.place) || 'trénink';
  const time = optionalString(context.time);
  const group = optionalString(context.group);
  const whenLabel = czechOccurrenceLabel(occurrenceDate);
  const remaining = await remainingCoachesForOccurrence(orgId, productId, occurrenceDate, context);

  const title = remaining === 0 ? 'Trénink zůstal bez trenéra' : 'Trenér zrušil trénink';
  const bodyText = `${releasedByName} nepřijde na ${whenLabel} — ${place}${time ? `, ${time}` : ''}.${remaining === 0 ? ' Trénink teď nemá nikoho, kdo by ho vedl.' : ''} Zaskočit můžeš v aplikaci v kalendáři tréninků.`;

  const pushed = dryRun ? 0 : await sendExpoPushToProfiles(recipientIds, title, bodyText);

  const emailer = paymentEmailer();
  const recipientEmails = (profiles || []).map((row) => row.email).filter(Boolean);
  if (!emailer || recipientEmails.length === 0) {
    if (!emailer) console.info('Coach release email skipped: SMTP is not configured.');
    return { emailed: 0, pushed };
  }

  const brand = await emailBrandForOrg(orgId);
  const html = brandEmailHtml({
    brand,
    heading: remaining === 0 ? 'Trénink zůstal bez trenéra' : 'Trenér zrušil trénink',
    intro: `${escapeHtml(releasedByName)} se odhlásil z tréninku. Pokud můžeš zaskočit, vezmi si ho v aplikaci v kalendáři tréninků.`,
    rows: [
      ['Kdy', whenLabel + (time ? ` · ${time}` : '')],
      ['Kde', place],
      group ? ['Skupina', group] : null,
      ['Odhlásil se', releasedByName],
      remaining !== null ? ['Trenérů na tréninku', remaining === 0 ? 'nikdo — trénink je bez trenéra' : String(remaining)] : null,
    ],
    outro: 'Díky, že si hlídáte kalendář.',
  });

  if (dryRun) {
    return { emailed: 0, pushed: 0, dryRun: true, subject: remaining === 0 ? `Bez trenéra: ${place} — ${whenLabel}` : `Zrušený trénink: ${place} — ${whenLabel}`, bodyText, remaining, recipients: recipientEmails.length };
  }

  // Příjemci jdou do BCC — trenéři si navzájem nevidí e-maily.
  await emailer.sendMail({
    ...emailSenderFor(brand),
    to: smtpFrom,
    bcc: recipientEmails,
    subject: remaining === 0 ? `Bez trenéra: ${place} — ${whenLabel}` : `Zrušený trénink: ${place} — ${whenLabel}`,
    text: `Dobrý den,\n\n${bodyText}\n\nDěkujeme, ${brand.name}`,
    html,
  });

  return { emailed: recipientEmails.length, pushed };
}

app.post('/api/coach/training-override', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireCoach(request);
  const orgId = profile.org_id || VYS_ORG_ID;
  const productId = requiredString(request.body.productId, 'productId');
  const occurrenceDate = requiredString(request.body.occurrenceDate, 'occurrenceDate');
  const action = request.body.action;
  if (!['add', 'remove', 'clear'].includes(action)) throw httpError("action musí být 'add', 'remove' nebo 'clear'.", 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurrenceDate)) throw httpError('occurrenceDate musí být ve formátu YYYY-MM-DD.', 400);

  // SECURITY: trenér mění vždy jen sám sebe — coach_id se bere z tokenu,
  // nikdy z těla požadavku, takže nikoho jiného odhlásit nemůže.
  const coachId = profile.id;
  const context = {
    place: optionalString(request.body.place),
    day: optionalString(request.body.day),
    time: optionalString(request.body.time),
    group: optionalString(request.body.group),
  };

  // dryRun = jen náhled rozesílky (pro ověření), nic se nezapisuje ani neodesílá.
  if (request.body.dryRun === true) {
    const preview = await notifyCoachesAboutRelease({
      orgId, releasedBy: coachId, releasedByName: profile.name || 'Trenér', productId, occurrenceDate, context, dryRun: true,
    });
    response.json({ ok: true, dryRun: true, preview });
    return;
  }

  const { data: existing, error: existingError } = await supabase
    .from('shared_training_overrides')
    .select('id,action')
    .eq('product_id', productId)
    .eq('occurrence_date', occurrenceDate)
    .eq('coach_id', coachId)
    .maybeSingle();
  if (existingError) throw existingError;

  if (action === 'clear') {
    const { error } = await supabase
      .from('shared_training_overrides')
      .delete()
      .eq('product_id', productId)
      .eq('occurrence_date', occurrenceDate)
      .eq('coach_id', coachId);
    if (error) throw error;
    response.json({ ok: true, notified: null });
    return;
  }

  const { error } = await supabase.from('shared_training_overrides').upsert(
    { org_id: orgId, product_id: productId, occurrence_date: occurrenceDate, coach_id: coachId, action },
    { onConflict: 'product_id,occurrence_date,coach_id' },
  );
  if (error) throw error;

  // E-mail jen při novém zrušení — opakované klepnutí nerozesílá znovu.
  let notified = null;
  if (action === 'remove' && existing?.action !== 'remove') {
    try {
      notified = await notifyCoachesAboutRelease({
        orgId,
        releasedBy: coachId,
        releasedByName: profile.name || 'Trenér',
        productId,
        occurrenceDate,
        context,
      });
    } catch (notifyError) {
      // Zrušení tréninku musí projít i když e-mail selže.
      console.error('Coach release notification failed:', notifyError);
    }
  }

  response.json({ ok: true, notified });
}));

app.post('/api/coach/certificates/upload-url', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireCoach(request);
  const filename = optionalString(request.body.filename) || 'certifikat.pdf';
  const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
  const path = `${profile.id}/${Date.now()}_${safe}`;

  const { data, error } = await supabase.storage.from(COACH_CERTIFICATES_BUCKET).createSignedUploadUrl(path);
  if (error) throw error;
  response.json({ signedUrl: data.signedUrl, path: data.path });
}));

app.post('/api/coach/certificates', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireCoach(request);
  const title = requiredString(request.body.title, 'název certifikátu');
  const filePath = requiredString(request.body.filePath, 'soubor');
  // Cesta musí patřit tomuhle trenérovi — jinak by šlo přivlastnit cizí soubor.
  if (!filePath.startsWith(`${profile.id}/`)) throw httpError('Neplatná cesta k souboru.', 400);

  const { data, error } = await supabase
    .from('coach_certificates')
    .insert({
      org_id: profile.org_id || VYS_ORG_ID,
      coach_id: profile.id,
      title,
      file_path: filePath,
      file_filename: optionalString(request.body.filename),
      note: optionalString(request.body.note),
    })
    .select('id,coach_id,title,file_filename,note,created_at')
    .single();
  if (error) throw error;
  response.status(201).json({ certificate: coachCertificateFromRow(data) });
}));

app.get('/api/coach/certificates', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireCoach(request);
  const { data, error } = await supabase
    .from('coach_certificates')
    .select('id,coach_id,title,file_filename,note,created_at')
    .eq('coach_id', profile.id)
    .order('created_at', { ascending: false });
  if (error) throw error;
  response.json({ certificates: (data || []).map(coachCertificateFromRow) });
}));

app.delete('/api/coach/certificates/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireCoach(request);
  const id = requiredString(request.params.id, 'id');

  const { data: row, error: rowError } = await supabase
    .from('coach_certificates')
    .select('id,coach_id,file_path')
    .eq('id', id)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row || row.coach_id !== profile.id) throw httpError('Certifikát nenalezen.', 404);

  await supabase.storage.from(COACH_CERTIFICATES_BUCKET).remove([row.file_path]);
  const { error } = await supabase.from('coach_certificates').delete().eq('id', id);
  if (error) throw error;
  response.json({ ok: true });
}));

// Admin: certifikáty všech trenérů organizace (volitelně jednoho trenéra).
app.get('/api/admin/coach-certificates', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const coachId = optionalString(request.query.coachId);

  let query = supabase
    .from('coach_certificates')
    .select('id,coach_id,title,file_filename,note,created_at')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false });
  if (coachId) query = query.eq('coach_id', coachId);

  const { data, error } = await query;
  if (error) throw error;
  response.json({ certificates: (data || []).map(coachCertificateFromRow) });
}));

// Podepsaný odkaz ke stažení — admin kdekoliv ve své org, koordinátor jen
// u trenérů, na které vidí, trenér u svých vlastních.
app.get('/api/coach-certificates/:id/url', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAuthenticatedProfile(request);
  const id = requiredString(request.params.id, 'id');

  const { data: row, error } = await supabase
    .from('coach_certificates')
    .select('id,org_id,coach_id,file_path')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  if (!row) throw httpError('Certifikát nenalezen.', 404);

  const sameOrg = (row.org_id || VYS_ORG_ID) === (profile.org_id || VYS_ORG_ID);
  // Roli coordinator si jde zvolit při registraci — koordinátorem je až ten,
  // komu admin přiřadil kraj (řádek v coordinator_profiles).
  let assignedCoordinator = false;
  if (profile.role === 'coordinator' && sameOrg && row.coach_id !== profile.id) {
    const { data: coordinatorRow, error: coordinatorError } = await supabase
      .from('coordinator_profiles')
      .select('id')
      .eq('id', profile.id)
      .maybeSingle();
    if (coordinatorError) throw coordinatorError;
    assignedCoordinator = Boolean(coordinatorRow);
  }
  const allowed = row.coach_id === profile.id
    || (profile.role === 'admin' && sameOrg)
    || assignedCoordinator;
  if (!allowed) throw httpError('Na tenhle certifikát nemáš přístup.', 403);

  const { data: signed, error: signError } = await supabase.storage
    .from(COACH_CERTIFICATES_BUCKET)
    .createSignedUrl(row.file_path, 300);
  if (signError) throw signError;
  response.json({ url: signed.signedUrl });
}));

app.post('/api/coach/stripe-onboarding', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireStaff(request);
  requireStripe();

  const coachId = profile.id;
  const returnUrl = requiredString(request.body.returnUrl, 'returnUrl');
  const refreshUrl = requiredString(request.body.refreshUrl, 'refreshUrl');

  const { data: coach } = await supabase
    .from('coach_profiles')
    .select('org_id')
    .eq('id', coachId)
    .maybeSingle();
  if (!coach) throw httpError('Trenérský profil nebyl nalezen.', 404);

  const link = await createCoachOnboardingLink(coachId, coach.org_id || VYS_ORG_ID, returnUrl, refreshUrl);
  response.json(link);
}));

// Current Stripe state of the signed-in coach, so the app can tell them whether
// payouts are actually ready or Stripe still wants something.
app.get('/api/coach/stripe-status', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireStaff(request);

  const { data: coach } = await supabase
    .from('coach_profiles')
    .select('org_id,stripe_account_id')
    .eq('id', profile.id)
    .maybeSingle();
  if (!coach) throw httpError('Trenérský profil nebyl nalezen.', 404);

  const accountId = coach.stripe_account_id || null;
  if (!accountId) return response.json({ accountId: null, payoutsEnabled: false, detailsSubmitted: false });

  const coachStripe = await requirePayoutStripe(coach.org_id || VYS_ORG_ID);
  const account = await coachStripe.accounts.retrieve(accountId);
  response.json({
    accountId,
    payoutsEnabled: Boolean(account.payouts_enabled),
    detailsSubmitted: Boolean(account.details_submitted),
  });
}));

// Prohlášení poplatníka („růžovka"): admin si u trenéra odklikne, že ho má
// podepsané. Bez něj se z každé DPP výplaty sráží 15% daň (viz trainer-payouts).
app.post('/api/admin/coaches/:coachId/tax-declaration', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const coachId = requiredString(request.params.coachId, 'coachId');
  const signed = request.body.signed === true;

  const { data: coach } = await supabase
    .from('coach_profiles')
    .select('org_id')
    .eq('id', coachId)
    .maybeSingle();
  if (!coach) throw httpError('Trenér nebyl nalezen.', 404);
  if ((coach.org_id || VYS_ORG_ID) !== orgId) {
    throw httpError('Můžete spravovat pouze trenéry vlastní organizace.', 403);
  }

  const { error } = await supabase
    .from('coach_profiles')
    .update({ tax_declaration_signed: signed })
    .eq('id', coachId);
  if (error) throw error;

  response.json({ ok: true, signed });
}));

// Skutečná připravenost trenéra na výplatu podle Stripe (ne jen „má acct_…"):
// transfers capability, chybějící údaje a dostupný zůstatek platformy.
// Admin karta podle toho ukáže, proč výplata neprojde, místo tiché 400.
app.get('/api/admin/coaches/:coachId/payout-readiness', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const coachId = requiredString(request.params.coachId, 'coachId');

  const { data: coach } = await supabase
    .from('coach_profiles')
    .select('org_id,stripe_account_id')
    .eq('id', coachId)
    .maybeSingle();
  if (!coach) throw httpError('Trenér nebyl nalezen.', 404);
  if ((coach.org_id || VYS_ORG_ID) !== orgId) throw httpError('Můžete spravovat pouze trenéry vlastní organizace.', 403);
  if (!coach.stripe_account_id) return response.json({ ready: false, reason: 'no-account' });

  const coachStripe = await requirePayoutStripe(coach.org_id || VYS_ORG_ID);
  const account = await coachStripe.accounts.retrieve(coach.stripe_account_id);
  const transfersCapability = account.capabilities?.transfers || 'inactive';
  const currentlyDue = account.requirements?.currently_due || [];
  const disabledReason = account.requirements?.disabled_reason || null;

  let availableCzk = null;
  try {
    const balance = await coachStripe.balance.retrieve();
    const czk = (balance.available || []).find((item) => item.currency === 'czk');
    availableCzk = czk ? Math.floor(czk.amount / 100) : 0;
  } catch (balanceError) {
    availableCzk = null; // klíč nemusí mít Balance: Read — nevadí, jen to neukážeme
  }

  response.json({
    ready: transfersCapability === 'active',
    transfersCapability,
    payoutsEnabled: Boolean(account.payouts_enabled),
    detailsSubmitted: Boolean(account.details_submitted),
    currentlyDue,
    disabledReason,
    availableCzk,
  });
}));

// Kde jsou peníze z odeslané výplaty: transfer na Stripe účtu trenéra +
// zůstatek a payouty jeho účtu (kdy dorazí na banku). Odpověď na „nic mi nedošlo".
app.get('/api/admin/trainer-payouts/:coachId/:periodKey/status', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const coachId = requiredString(request.params.coachId, 'coachId');
  const periodKey = requiredString(request.params.periodKey, 'periodKey');

  const { data: row } = await supabase
    .from('admin_coach_payout_transfers')
    .select('*')
    .eq('coach_id', coachId)
    .eq('period_key', periodKey)
    .maybeSingle();
  if (!row) return response.json({ found: false });
  if ((row.org_id || VYS_ORG_ID) !== orgId) throw httpError('Cizí organizace.', 403);

  const result = { found: true, transfer: row, stripe: null, accountBalance: null, payouts: [], errors: [] };
  if (row.mode === 'bank_transfer') return response.json(result); // zaplaceno z banky, ve Stripu nic není
  const payoutStripe = await requirePayoutStripe(row.org_id || VYS_ORG_ID);

  if (row.stripe_transfer_id) {
    try {
      const transfer = await payoutStripe.transfers.retrieve(row.stripe_transfer_id);
      result.stripe = {
        id: transfer.id,
        amountCzk: Math.round(transfer.amount / 100),
        created: new Date(transfer.created * 1000).toISOString(),
        destination: transfer.destination,
        reversed: transfer.reversed,
        amountReversedCzk: Math.round((transfer.amount_reversed || 0) / 100),
      };
    } catch (error) {
      result.errors.push(`transfer: ${error.message}`);
    }
  }
  if (row.stripe_account_id) {
    try {
      const balance = await payoutStripe.balance.retrieve({ stripeAccount: row.stripe_account_id });
      const sum = (items) => Math.round((items || []).filter((i) => i.currency === 'czk').reduce((a, i) => a + i.amount, 0) / 100);
      result.accountBalance = { availableCzk: sum(balance.available), pendingCzk: sum(balance.pending) };
    } catch (error) {
      result.errors.push(`balance: ${error.message}`);
    }
    try {
      const payouts = await payoutStripe.payouts.list({ limit: 5 }, { stripeAccount: row.stripe_account_id });
      result.payouts = (payouts.data || []).map((p) => ({
        id: p.id,
        amountCzk: Math.round(p.amount / 100),
        status: p.status,
        arrivalDate: new Date(p.arrival_date * 1000).toISOString().slice(0, 10),
        method: p.method,
        failureMessage: p.failure_message || null,
      }));
    } catch (error) {
      result.errors.push(`payouts: ${error.message}`);
    }
  }
  response.json(result);
}));

app.post('/api/admin/trainer-payouts', asyncRoute(async (request, response) => {
  requireServices();
  const actor = await requireAdmin(request);
  requireStripe();

  const coachId = requiredString(request.body.coachId, 'coachId');
  const coachName = requiredString(request.body.coachName, 'coachName');
  const periodKey = requiredString(request.body.periodKey, 'periodKey');
  const periodStart = requiredString(request.body.periodStart, 'periodStart');
  const periodEnd = requiredString(request.body.periodEnd, 'periodEnd');
  const stripeAccountId = requiredString(request.body.stripeAccountId, 'stripeAccountId');
  if (!/^\d{4}-\d{2}$/.test(periodKey) || !periodStart.startsWith(periodKey)) throw httpError('Neplatné období výplaty.', 400);
  const requestedAmount = Math.round(Number(request.body.amount || 0));
  // Částku určuje VÝHRADNĚ server z nevyplacené docházky. Dřív se při nule bral
  // požadavek z adminu — tak se zpětný zápis zaplatil jednou „ručně" a podruhé
  // v dalším měsíci.
  const payout = await calculateTrainerPayout(coachId, periodKey, periodStart, periodEnd);
  const calculatedAmount = payout.amount;
  const amount = calculatedAmount;
  const availableFrom = nextMonthFirstIso(periodEnd);

  if (!Number.isFinite(amount) || amount <= 0) {
    throw httpError(requestedAmount > 0
      ? `Za ${periodKey} už není co vyplácet — docházka z toho měsíce je vyplacená. Obnov stránku.`
      : `Za ${periodKey} není co vyplácet.`, 400);
  }
  if (todayIsoDate() < availableFrom) throw new Error(`Výplatu za ${periodKey} lze poslat nejdříve ${availableFrom}.`);

  // Resolve the organization of the admin and of the coach so payouts stay
  // org-scoped. VYS coaches are paid from the platform balance; coaches of an
  // external org are paid from THAT org's own connected Stripe balance.
  const { data: actorProfile } = await supabase
    .from('app_profiles')
    .select('org_id')
    .eq('id', actor.id)
    .maybeSingle();
  const actorOrgId = actorProfile?.org_id || VYS_ORG_ID;

  const { data: coachProfile } = await supabase
    .from('coach_profiles')
    .select('org_id,invoices_manually,tax_declaration_signed')
    .eq('id', coachId)
    .maybeSingle();
  const coachOrgId = coachProfile?.org_id || VYS_ORG_ID;

  if (actorOrgId !== VYS_ORG_ID && coachOrgId !== actorOrgId) {
    throw httpError('Můžete vyplácet pouze trenéry vlastní organizace.', 403);
  }

  const { data: existingTransfer, error: existingTransferError } = await supabase
    .from('admin_coach_payout_transfers')
    .select('id,status')
    .eq('coach_id', coachId)
    .eq('period_key', periodKey)
    .in('status', ['paid', 'pending'])
    .limit(1)
    .maybeSingle();

  if (existingTransferError) throw existingTransferError;
  if (existingTransfer) throw new Error('Tento trenér už má výplatu za daný měsíc odeslanou.');

  // Srážková daň 15 % z DPP: trenér bez podepsaného prohlášení poplatníka
  // („růžovky") dostane netto a org daň odvede FÚ sama. Fakturující trenéři
  // si daně řeší sami, těch se srážka nikdy netýká.
  const withholdTax = coachProfile?.invoices_manually !== true && coachProfile?.tax_declaration_signed !== true;
  const taxWithheld = withholdTax ? Math.floor(amount * 0.15) : 0;
  const netAmount = amount - taxWithheld;
  if (netAmount <= 0) throw new Error('Částka výplaty po srážce daně musí být větší než 0 Kč.');

  // Use the org's own Stripe client for the transfer.
  const payoutStripe = await requirePayoutStripe(coachOrgId);

  const transferParams = {
    amount: netAmount * 100,
    currency: 'czk',
    destination: stripeAccountId,
    description: `Výplata ${coachName} ${periodKey}`,
    metadata: { coach_id: coachId, coach_name: coachName, period_key: periodKey, period_start: periodStart, period_end: periodEnd, calculated_amount: String(calculatedAmount), gross_amount: String(amount), tax_withheld: String(taxWithheld), bonus_amount: String(payout.bonusAmount), leaderboard_bonus: String(payout.leaderboardBonus), attendance_records: String(payout.attendanceIds.length), org_id: coachOrgId },
  };

  const transfer = await payoutStripe.transfers.create(transferParams);

  const row = {
    id: `coach-payout-${coachId}-${periodKey}`,
    coach_id: coachId,
    coach_name: coachName,
    period_key: periodKey,
    period_start: periodStart,
    period_end: periodEnd,
    amount: netAmount,
    gross_amount: amount,
    tax_withheld: taxWithheld,
    bonus_amount: payout.bonusAmount,
    currency: 'czk',
    status: 'paid',
    mode: 'connect_transfer',
    stripe_account_id: stripeAccountId,
    stripe_transfer_id: transfer.id,
    stripe_payout_id: null,
    created_at_text: createdAtText(),
    available_from: availableFrom,
    org_id: coachOrgId,
  };

  const { data, error } = await supabase
    .from('admin_coach_payout_transfers')
    .upsert(row, { onConflict: 'coach_id,period_key' })
    .select()
    .single();

  if (error) throw error;

  const markFailures = await markPayoutRecordsPaid(coachId, periodKey, payout);

  response.status(201).json({
    transfer: data,
    ...(markFailures.length > 0 ? { warning: 'Výplata odešla, ale docházku se nepodařilo označit jako vyplacenou — napiš do chatu Technika, ať se nezaplatí podruhé.' } : {}),
  });
}));

// Trenér zaplacený výjimečně ručně převodem z banky (14. 12. 2026). Odsud žádné peníze
// neodchází — měsíc se jen zapíše jako vyplacený. Částku počítá server stejně jako u
// Stripe a docházka dostane stejnou značku, takže ji žádná další výplata nezapočte.
// Funguje i klubům, kterým výplaty přes Stripe zatím nejedou.
app.post('/api/admin/trainer-payouts/bank-transfer', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const coachId = requiredString(request.body.coachId, 'coachId');
  const coachName = requiredString(request.body.coachName, 'coachName');
  const periodKey = requiredString(request.body.periodKey, 'periodKey');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodKey)) throw httpError('Neplatné období výplaty.', 400);
  const { periodStart, periodEnd } = monthBounds(periodKey);
  const availableFrom = nextMonthFirstIso(periodEnd);
  const today = pragueDayKey();
  if (today < availableFrom) throw httpError('Měsíc ještě neskončil, odškrtnout ho půjde od prvního dne dalšího měsíce.', 400);
  // Kdy peníze z banky odešly (výchozí dnešek) — podle toho se počítá termín srážkové daně.
  const paidOn = optionalString(request.body.paidOn) || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || Number.isNaN(Date.parse(`${paidOn}T12:00:00Z`)) || paidOn > today || paidOn < periodStart) {
    throw httpError('Datum platby musí být mezi začátkem vypláceného měsíce a dneškem.', 400);
  }

  const { data: coach, error: coachError } = await supabase
    .from('coach_profiles')
    .select('org_id,invoices_manually,tax_declaration_signed')
    .eq('id', coachId)
    .maybeSingle();
  if (coachError) throw coachError;
  if (!coach) throw httpError('Trenér nebyl nalezen.', 404);
  if ((coach.org_id || VYS_ORG_ID) !== orgId) throw httpError('Můžete spravovat pouze trenéry vlastní organizace.', 403);

  const { data: existing, error: existingError } = await supabase
    .from('admin_coach_payout_transfers')
    .select('mode')
    .eq('coach_id', coachId)
    .eq('period_key', periodKey)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing) {
    throw httpError(existing.mode === 'bank_transfer'
      ? 'Tenhle měsíc už je odškrtnutý jako zaplacený převodem. Obnov stránku.'
      : 'Za tenhle měsíc už odešla výplata přes Stripe. Obnov stránku.', 409);
  }

  const payout = await calculateTrainerPayout(coachId, periodKey, periodStart, periodEnd);
  const amount = payout.amount;
  if (!Number.isFinite(amount) || amount <= 0) throw httpError('Za tenhle měsíc není co vyplácet. Obnov stránku.', 400);
  // Srážková daň jako u Stripe: trenér na DPP bez růžovky dostane částku po dani.
  const withholdTax = coach.invoices_manually !== true && coach.tax_declaration_signed !== true;
  const taxWithheld = withholdTax ? Math.floor(amount * 0.15) : 0;
  const netAmount = amount - taxWithheld;
  // Admin potvrzuje částku, kterou vidí. Když se mezitím změnila docházka nebo růžovka,
  // nic se nezapíše — jinak by evidence nesouhlasila s tím, co odešlo z banky.
  if (Math.round(Number(request.body.amount)) !== amount || Math.round(Number(request.body.netAmount)) !== netAmount) {
    throw httpError(`Částka se mezitím změnila, trenér má za tenhle měsíc dostat ${netAmount.toLocaleString('cs-CZ')} Kč. Obnov stránku a zkontroluj ji ve Výplatách.`, 409);
  }
  const [paidYear, paidMonth, paidDay] = paidOn.split('-').map(Number);

  const { data, error } = await supabase
    .from('admin_coach_payout_transfers')
    .insert({
      id: `coach-payout-${coachId}-${periodKey}`,
      coach_id: coachId,
      coach_name: coachName,
      period_key: periodKey,
      period_start: periodStart,
      period_end: periodEnd,
      amount: netAmount,
      gross_amount: amount,
      tax_withheld: taxWithheld,
      bonus_amount: payout.bonusAmount,
      currency: 'czk',
      status: 'paid',
      mode: 'bank_transfer',
      stripe_account_id: null,
      stripe_transfer_id: null,
      stripe_payout_id: null,
      paid_record_ids: [...payout.attendanceIds, ...payout.adjustmentIds],
      created_at_text: `${paidDay}. ${paidMonth}. ${paidYear}`,
      available_from: availableFrom,
      org_id: orgId,
    })
    .select()
    .single();
  if (error?.code === '23505') throw httpError('Tenhle měsíc už je vyplacený. Obnov stránku.', 409);
  if (error) throw error;

  // Žádné peníze odsud neodešly, takže při chybě jde všechno bezpečně vrátit.
  const markFailures = await markPayoutRecordsPaid(coachId, periodKey, payout);
  if (markFailures.length > 0) {
    await supabase.rpc('teamvys_undo_bank_payout', { p_coach_id: coachId, p_period_key: periodKey });
    throw httpError('Odškrtnutí se nepodařilo uložit, nic se nezměnilo. Zkus to prosím znovu.', 500);
  }

  response.status(201).json({ transfer: data });
}));

// Vrátit omylem odškrtnutý převod: měsíc i docházka jsou zase nevyplacené.
// Výplatu odeslanou přes Stripe takhle vrátit nejde — ty peníze opravdu odešly.
app.delete('/api/admin/trainer-payouts/bank-transfer/:coachId/:periodKey', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const coachId = requiredString(request.params.coachId, 'coachId');
  const periodKey = requiredString(request.params.periodKey, 'periodKey');

  const { data: row, error: rowError } = await supabase
    .from('admin_coach_payout_transfers')
    .select('org_id,mode')
    .eq('coach_id', coachId)
    .eq('period_key', periodKey)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row) throw httpError('Tenhle měsíc už odškrtnutý není. Obnov stránku.', 404);
  if ((row.org_id || VYS_ORG_ID) !== orgId) throw httpError('Můžete spravovat pouze trenéry vlastní organizace.', 403);
  if (row.mode !== 'bank_transfer') throw httpError('Výplata přes Stripe už odešla, tady ji vrátit nejde.', 409);

  const { error } = await supabase.rpc('teamvys_undo_bank_payout', { p_coach_id: coachId, p_period_key: periodKey });
  if (error) throw error;
  response.json({ ok: true });
}));

app.post('/api/admin/invoices/upload-url', asyncRoute(async (request, response) => {
  requireServices();
  await requireAdmin(request);

  const filename = optionalString(request.body.filename) || 'invoice.pdf';
  const path = `${Date.now()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const { data, error } = await supabase.storage.from('invoices').createSignedUploadUrl(path);
  if (error) throw error;
  response.json({ signedUrl: data.signedUrl, path: data.path });
}));

// ── Přečtení faktury AI ─────────────────────────────────────────────────────
// Admin nahraje PDF/foto faktury a server z ní nechá vytáhnout dodavatele,
// částku, data a — u faktur za NFC kartičky — i počet kusů. Vrácená data se
// ve formuláři jen předvyplní, admin je pořád může přepsat.
const INVOICE_READ_MIME = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

app.post('/api/admin/invoices/read', asyncRoute(async (request, response) => {
  requireServices();
  await requireAdmin(request);
  if (!anthropicApiKey) throw httpError('Čtení faktur není na serveru nakonfigurované.', 503);

  const path = requiredString(request.body.path, 'cesta k souboru');
  const extension = (path.split('.').pop() || '').toLowerCase();
  const mediaType = INVOICE_READ_MIME[extension];
  if (!mediaType) throw httpError('Umím přečíst jen PDF nebo obrázek faktury (jpg, png, webp).', 400);

  const { data: file, error: downloadError } = await supabase.storage.from('invoices').download(path);
  if (downloadError || !file) throw httpError('Nahraný soubor se nepodařilo načíst.', 404);
  const buffer = Buffer.from(await file.arrayBuffer());
  if (buffer.length > 9 * 1024 * 1024) throw httpError('Soubor je moc velký (max 9 MB).', 413);

  // Nápovědy z admina: existující štítky a seznam míst, ať AI trefí kategorii
  // i tělocvičnu místo vymýšlení nových hodnot.
  const categories = Array.isArray(request.body.categories)
    ? request.body.categories.map((item) => optionalString(item)).filter(Boolean).slice(0, 40)
    : [];
  const places = Array.isArray(request.body.places)
    ? request.body.places.map((item) => optionalString(item)).filter(Boolean).slice(0, 120)
    : [];

  const systemPrompt = `Čteš fakturu nebo účtenku sportovního klubu a vracíš POUZE JSON, bez markdownu okolo.

Klíče (co nevidíš, dej null — nic si nedomýšlej):
- "supplier": název dodavatele (kdo fakturu vystavil, ne odběratel/klub)
- "amount": celková částka K ÚHRADĚ včetně DPH, jen číslo v Kč bez měny a mezer
- "issuedDate": datum vystavení "YYYY-MM-DD"
- "dueDate": datum splatnosti "YYYY-MM-DD"
- "invoiceNumber": číslo faktury/variabilní symbol
- "description": max 80 znaků, čeho se faktura týká
- "category": JEDEN štítek${categories.length ? ` — nejlépe z: ${categories.join(', ')}` : ''}; když nic nesedí, vymysli krátký výstižný (např. Tělocvična, NFC kartičky, Marketing, Vybavení)
- "place": PŘESNÝ název tělocvičny ze seznamu níž, pokud faktura patří některé z nich (poznáš to podle adresy, názvu školy nebo města na faktuře); jinak null
- "nfcCardCount": počet kusů NFC/RFID čipových kartiček, pokud je faktura právě za ně; jinak null. Sečti všechny řádky s kartičkami. Kusy ber z množství, ne z ceny.

Seznam tělocvičen:
${places.length ? places.map((item) => `- ${item}`).join('\n') : '(žádné)'}`;

  const contentBlock = mediaType === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } }
    : { type: 'image', source: { type: 'base64', media_type: mediaType, data: buffer.toString('base64') } };

  const anthropicResponse = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': anthropicApiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 900,
      system: systemPrompt,
      messages: [{ role: 'user', content: [contentBlock, { type: 'text', text: 'Přečti fakturu a vrať JSON.' }] }],
    }),
  });
  if (!anthropicResponse.ok) {
    const detail = await anthropicResponse.text().catch(() => '');
    console.error('Invoice read API error:', anthropicResponse.status, detail.slice(0, 300));
    throw httpError('Fakturu se nepodařilo přečíst, vyplň údaje ručně.', 502);
  }
  const result = await anthropicResponse.json();
  const text = (result.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('').trim();
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^```json?\s*/i, '').replace(/```\s*$/, ''));
  } catch {
    throw httpError('Fakturu se nepodařilo přečíst, vyplň údaje ručně.', 502);
  }

  const toNumber = (value) => {
    const number = Number(String(value ?? '').replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(number) && number > 0 ? number : null;
  };
  const toDate = (value) => {
    const date = optionalString(value);
    return date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
  };
  const place = optionalString(parsed?.place);

  response.json({
    supplier: optionalString(parsed?.supplier)?.slice(0, 160) || null,
    amount: toNumber(parsed?.amount),
    issuedDate: toDate(parsed?.issuedDate),
    dueDate: toDate(parsed?.dueDate),
    invoiceNumber: optionalString(parsed?.invoiceNumber)?.slice(0, 60) || null,
    description: optionalString(parsed?.description)?.slice(0, 200) || null,
    category: optionalString(parsed?.category)?.slice(0, 60) || null,
    gymPlace: places.includes(place) ? place : null,
    nfcCardCount: toNumber(parsed?.nfcCardCount) ? Math.round(toNumber(parsed.nfcCardCount)) : null,
  });
}));

// Připsání nakoupených NFC kartiček k org nastavení (z přečtené faktury).
app.post('/api/admin/nfc/cards', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const delta = Math.round(Number(request.body.delta));
  if (!Number.isFinite(delta) || delta === 0) throw httpError('Počet kartiček musí být číslo.', 400);

  const { data: org, error: loadError } = await supabase
    .from('organizations')
    .select('nfc_cards_purchased')
    .eq('id', orgId)
    .maybeSingle();
  if (loadError) throw loadError;

  const current = Math.max(0, Number(org?.nfc_cards_purchased) || 0);
  const next = Math.max(0, current + delta);
  const { error: updateError } = await supabase
    .from('organizations')
    .update({ nfc_cards_purchased: next })
    .eq('id', orgId);
  if (updateError) throw updateError;

  response.json({ cardsPurchased: next, previous: current });
}));

app.post('/api/admin/products/video-upload-url', asyncRoute(async (request, response) => {
  requireServices();
  await requireAdmin(request);

  const filename = optionalString(request.body.filename) || 'video.mp4';
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `${Date.now()}_${safeName}`;
  const { data, error } = await supabase.storage.from('product-videos').createSignedUploadUrl(path);
  if (error) throw error;
  response.json({ signedUrl: data.signedUrl, path: data.path });
}));

// Faktura trenéra a faktura za halu jsou jen doklad k částce, kterou kraji počítá
// docházka (hodiny trenérů, nájem za odtrénované lekce). Ke kraji se proto
// nepřiřazují a do jeho nákladů nevstupují, jinak by se odečetly dvakrát.
// Stejné pravidlo drží admin (invoiceCoveredByAttendance v admin-dashboard.tsx).
function invoiceCoveredByAttendance(invoice) {
  if (invoice.coach_id || invoice.zdroj === 'coach') return true;
  const label = String(invoice.kategorie || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  return label.startsWith('trener') || label.includes('telocvic') || label.includes('najem');
}

function invoiceRegionFromInput(value) {
  const region = optionalString(value);
  if (!region) return null;
  if (!CZECH_REGIONS.includes(region)) throw httpError('Neznámý kraj.', 400);
  return region;
}

// Kraje, kterým jde fakturu přiřadit: kde klub něco pořádá nebo má koordinátora.
// Klub bez koordinátorů dostane prázdný seznam a volbu kraje vůbec neuvidí.
async function invoiceRegionOptions(orgId) {
  if (!(await orgModuleEnabled(orgId, 'module_coordinators'))) return [];
  const [productsRes, coordinatorsRes] = await Promise.all([
    supabase.from('products').select('region').eq('org_id', orgId).not('region', 'is', null),
    supabase.from('coordinator_profiles').select('id,org_id,region'),
  ]);
  if (productsRes.error) throw productsRes.error;
  if (coordinatorsRes.error) throw coordinatorsRes.error;
  const coordinators = (coordinatorsRes.data || []).filter((row) => (row.org_id || VYS_ORG_ID) === orgId && row.region);
  if (coordinators.length === 0) return [];

  const { data: people, error: peopleError } = await supabase.from('app_profiles').select('id,name').in('id', coordinators.map((row) => row.id));
  if (peopleError) throw peopleError;
  const nameById = new Map((people || []).map((person) => [person.id, person.name || null]));
  const regions = new Set([...(productsRes.data || []), ...coordinators].map((row) => row.region).filter(Boolean));
  return Array.from(regions)
    .sort((a, b) => a.localeCompare(b, 'cs'))
    .map((region) => ({
      region,
      coordinator: coordinators.filter((row) => row.region === region).map((row) => nameById.get(row.id)).filter(Boolean).join(', ') || null,
    }));
}

const ADMIN_INVOICE_COLUMNS = 'id,dodavatel,castka,mena,datum_vystaveni,datum_splatnosti,cislo_faktury,popis,file_url,kategorie,zaplaceno,datum_zaplaceni,odeslal,coach_id,coordinator_id,zdroj,prijato,created_at,gym_place,nfc_card_count,nfc_cards_applied,period,region';

app.get('/api/admin/invoices', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const [{ data, error }, regions] = await Promise.all([
    supabase
      .from('invoices')
      .select(ADMIN_INVOICE_COLUMNS)
      .eq('org_id', orgId)
      .order('created_at', { ascending: false }),
    // Bez krajů se faktury i tak musí načíst — jen zmizí volba kraje.
    invoiceRegionOptions(orgId).catch((regionsError) => {
      console.error('[admin/invoices] kraje se nenačetly:', regionsError?.message || regionsError);
      return [];
    }),
  ]);

  if (error) throw error;
  response.json({ invoices: (data || []).filter((invoice) => !isSeedInvoice(invoice)), regions });
}));

app.post('/api/admin/invoices', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const invoice = request.body.invoice || {};
  const amount = Math.round(Number(invoice.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Částka faktury musí být větší než 0.');

  const row = {
    dodavatel: requiredString(invoice.supplier, 'dodavatel'),
    popis: optionalString(invoice.description) || null,
    castka: String(amount),
    mena: 'CZK',
    datum_vystaveni: optionalString(invoice.issuedDate),
    datum_splatnosti: optionalString(invoice.dueDate),
    zaplaceno: Boolean(invoice.paid),
    datum_zaplaceni: invoice.paid ? optionalString(invoice.paidDate) || todayIsoDate() : null,
    kategorie: optionalString(invoice.category),
    file_url: optionalString(invoice.fileUrl),
    gym_place: optionalString(invoice.gymPlace),
    nfc_card_count: Number.isFinite(Number(invoice.nfcCardCount)) && Number(invoice.nfcCardCount) > 0
      ? Math.round(Number(invoice.nfcCardCount))
      : null,
    nfc_cards_applied: Boolean(invoice.nfcCardsApplied),
    zdroj: 'admin',
    region: invoiceRegionFromInput(invoice.region),
    org_id: orgId,
  };
  if (invoiceCoveredByAttendance(row)) row.region = null;

  const { data, error } = await supabase
    .from('invoices')
    .insert(row)
    .select(ADMIN_INVOICE_COLUMNS)
    .single();

  if (error) throw error;
  response.status(201).json({ invoice: data });
}));

app.patch('/api/admin/invoices/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const id = requiredString(request.params.id, 'invoice id');
  // Částečný update: posílá se buď `paid`, nebo `category` (přeřazení štítku),
  // nebo obojí. Chybějící pole se nepřepisuje.
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(request.body, 'paid')) {
    const paid = Boolean(request.body.paid);
    patch.zaplaceno = paid;
    patch.datum_zaplaceni = paid ? todayIsoDate() : null;
  }
  if (Object.prototype.hasOwnProperty.call(request.body, 'category')) {
    patch.kategorie = optionalString(request.body.category) || null;
  }
  // Přijetí faktury nahrané trenérem/koordinátorem v aplikaci → objeví se v sekci Faktury.
  if (Object.prototype.hasOwnProperty.call(request.body, 'accepted')) {
    patch.prijato = Boolean(request.body.accepted);
  }
  // Přiřazení faktury k tělocvičně (produktu) — prázdná hodnota vazbu zruší.
  if (Object.prototype.hasOwnProperty.call(request.body, 'gymPlace')) {
    patch.gym_place = optionalString(request.body.gymPlace) || null;
  }
  // Kraj, který náklad nese celý — prázdná hodnota = celý klub. Faktura, kterou
  // poslal koordinátor, zůstává u jeho kraje: podle něj ji vidí u měsíce výplaty.
  const changesRegion = Object.prototype.hasOwnProperty.call(request.body, 'region');
  if (changesRegion || Object.prototype.hasOwnProperty.call(patch, 'kategorie')) {
    const { data: current, error: currentError } = await supabase
      .from('invoices')
      .select('id,kategorie,coach_id,zdroj,region')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();
    if (currentError) throw currentError;
    if (!current) throw httpError('Faktura nenalezena.', 404);
    const region = changesRegion ? invoiceRegionFromInput(request.body.region) : current.region;
    if (current.zdroj === 'koordinator') {
      if (changesRegion) throw httpError('Faktura koordinátora patří vždy k jeho kraji.', 400);
    } else if (region && invoiceCoveredByAttendance({ ...current, ...patch })) {
      if (changesRegion) throw httpError('Nájem a trenéry počítá systém ke kraji sám z docházky, fakturu k němu přiřadit nejde.', 400);
      patch.region = null;
    } else if (changesRegion) {
      patch.region = region;
    }
  }
  if (Object.keys(patch).length === 0) throw new Error('Není co upravit.');

  const { data, error } = await supabase
    .from('invoices')
    .update(patch)
    .eq('id', id)
    .eq('org_id', orgId)
    .select(ADMIN_INVOICE_COLUMNS)
    .single();

  if (error) throw error;
  response.json({ invoice: data });
}));

app.delete('/api/admin/invoices/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const id = requiredString(request.params.id, 'invoice id');
  const { error } = await supabase.from('invoices').delete().eq('id', id).eq('org_id', orgId);
  if (error) throw error;
  response.json({ ok: true });
}));

app.get('/api/admin/products', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const { data, error } = await supabase
    .from('products')
    .select('id,type,title,city,place,venue,gym_contact,price,price_label,original_price,entries_total,billing_model,membership_months,membership_valid_until,primary_meta,secondary_meta,description,important_info,badge,event_date,expires_at,capacity_total,capacity_current,hero_image,gallery,map_query,latitude,longitude,coach_ids,training_focus,is_published,skill_category,interest_mode,included_items,bring_items,age_from,age_to,workshop_details')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false });

  if (error) throw error;
  response.json({ products: data || [] });
}));

// Výchozí kraj produktu pro klub bez koordinátorů: nejčastější kraj jeho
// produktů (celý klub tak leží v jednom kraji), jinak kraj podle města klubu,
// jinak Praha. Po zapnutí koordinátorů ho admin může rozdělit.
async function defaultProductRegion(orgId) {
  const { data: rows, error } = await supabase
    .from('products')
    .select('region')
    .eq('org_id', orgId)
    .not('region', 'is', null)
    .limit(1000);
  if (error) throw error;
  const counts = new Map();
  for (const item of rows || []) {
    const region = String(item.region || '').trim();
    if (region) counts.set(region, (counts.get(region) || 0) + 1);
  }
  const top = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (top) return top;
  const { data: org, error: orgError } = await supabase.from('organizations').select('city').eq('id', orgId).maybeSingle();
  if (orgError) throw orgError;
  return regionForCity(org?.city) || CZECH_REGIONS[0];
}

function deriveVenueFromPlace(city, place) {
  const prefix = `${String(city || '').trim()} · `;
  const placeText = String(place || '').trim();
  return placeText.startsWith(prefix) ? placeText.slice(prefix.length) : placeText;
}

app.post('/api/admin/products', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const product = request.body.product;
  if (!product || typeof product.id !== 'string' || product.id.trim().length === 0) {
    throw new Error('Invalid product: id is required.');
  }

  const allowed = ['id', 'type', 'title', 'city', 'place', 'venue', 'gym_contact', 'price', 'price_label', 'original_price', 'entries_total', 'billing_model', 'membership_months', 'membership_valid_until', 'primary_meta', 'secondary_meta', 'description', 'important_info', 'badge', 'event_date', 'expires_at', 'capacity_total', 'capacity_current', 'hero_image', 'gallery', 'coach_ids', 'training_focus', 'is_published', 'interest_mode', 'map_query', 'latitude', 'longitude', 'skill_category', 'region', 'included_items', 'bring_items', 'workshop_details'];
  const row = Object.fromEntries(Object.entries(product).filter(([key]) => allowed.includes(key)));

  requiredString(row.type, 'type');
  requiredString(row.title, 'title');
  requiredString(row.city, 'city');
  requiredString(row.place, 'place');
  if (!row.region) row.region = regionForCity(row.city);

  // Trenérská appka skládá lokalitu jako „město · venue", rodiče mají v
  // active_course hodnotu place. Když se rozjedou (Sokolovna vs. Sokol
  // Vršovice), trenér nevidí děti na docházce — venue proto u kroužků
  // odvozujeme z place a ručně poslanou hodnotu ignorujeme.
  if (String(row.type) === 'Kroužek') {
    row.venue = deriveVenueFromPlace(row.city, row.place);
  }

  // Org separation: a product always belongs to the admin's organization.
  // If the product already exists, it must belong to the same org (no cross-org edits).
  const { data: existing, error: existingError } = await supabase
    .from('products')
    .select('org_id,region')
    .eq('id', row.id)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing && existing.org_id && existing.org_id !== orgId) {
    throw httpError('Tento produkt patří jiné organizaci.', 403);
  }
  row.org_id = orgId;

  // Klub bez koordinátorů kraj ve formuláři nevidí, ale products.region nesmí
  // zůstat prázdný: místo bez kraje by po zapnutí koordinátorů nepatřilo nikomu.
  // Team VYS (modul zapnutý) se chová jako dřív.
  if (!row.region && !(await orgModuleEnabled(orgId, 'module_coordinators'))) {
    row.region = existing?.region || await defaultProductRegion(orgId);
  }

  // Přiřazení trenérů se mění výhradně přes /api/admin/products/:id/coaches.
  // Plný upsert produktu ho nesmí přepsat (stará data ve stavu klienta dřív
  // mazala coach_ids při každé editaci produktu).
  if (existing) delete row.coach_ids;

  // Fotky vložené jako data: URL se nesmí uložit do řádku produktu — veřejný
  // seznam produktů by pak měl megabajty a brzdil každou stránku webu.
  if ('hero_image' in row) row.hero_image = await externalizeInlineImage(row.hero_image);
  if (Array.isArray(row.gallery)) row.gallery = await Promise.all(row.gallery.map(externalizeInlineImage));

  const { data, error } = await supabase
    .from('products')
    .upsert(row, { onConflict: 'id' })
    .select('id')
    .single();

  if (error) throw error;
  response.status(201).json({ id: data.id });
}));

function coachIdList(value) {
  return Array.isArray(value) ? Array.from(new Set(value.filter((item) => typeof item === 'string' && item.trim()))) : null;
}

// Kdo se ke kroužku nebo workshopu zapsal sám v aplikaci a přiřazený není: Map(produkt → [trenér]).
// Zápis v aplikaci schváleného trenéra rovnou přiřadí (databáze, teamvys_coach_signed_session), takže tu
// zbyde jen výjimka: zapsal se dřív, než kroužek na tom místě a čase vznikl. Rodiče ho uvidí, až ho někdo přiřadí.
async function signedCoachesByProduct(orgId) {
  const { data, error } = await supabase.rpc('teamvys_signed_coaches', { p_org_id: orgId });
  if (error) throw error;
  const byProduct = new Map();
  for (const row of data || []) byProduct.set(row.product_id, [...(byProduct.get(row.product_id) || []), row.coach_id].sort());
  return byProduct;
}

// Změna trenérů. Ukládá se jen rozdíl proti `before`, ne celý seznam: kdo se mezitím zapsal sám nebo
// koho přiřadil někdo jiný, zůstane. Databáze změnu propíše do obou variant kroužku (10/15 vstupů)
// i trenérovi do aplikace (coach_sessions) a vrátí výsledné products.coach_ids.
async function changeProductCoaches(productId, { before, after, oneRemoval = false }) {
  const added = after.filter((id) => !before.includes(id));
  let removed = before.filter((id) => !after.includes(id));
  if (oneRemoval) removed = added.length > 0 ? [] : removed.slice(0, 1);
  const { data, error } = await supabase.rpc('teamvys_change_product_coaches', { p_product_id: productId, p_add: added, p_remove: removed });
  if (error) throw error;
  return data || [];
}

// Samostatná změna přiřazení trenérů k produktu (admin, org-scoped).
app.post('/api/admin/products/:id/coaches', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const productId = requiredString(request.params.id, 'product id');
  const coachIds = coachIdList(request.body.coachIds);
  if (!coachIds) throw httpError('coachIds musí být pole.', 400);

  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id,org_id,coach_ids')
    .eq('id', productId)
    .maybeSingle();
  if (productError) throw productError;
  if (!product || (product.org_id || VYS_ORG_ID) !== orgId) {
    throw httpError('Tento produkt nepatří do tvé organizace.', 403);
  }

  // Admin posílá i seznam před změnou, aby šel odebrat i trenér, který se zapsal sám.
  const before = coachIdList(request.body.previousCoachIds) ?? product.coach_ids ?? [];
  response.json({ ok: true, coachIds: await changeProductCoaches(productId, { before, after: coachIds }) });
}));

// Zájemci o kroužky v testovacím režimu — vidí jen admin (org-scoped).
app.get('/api/admin/product-interests', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const { data, error } = await supabase
    .from('product_interests')
    .select('id,product_id,first_name,last_name,email,phone,source,created_at')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  response.json({ interests: data || [] });
}));

// Spuštění prodeje kroužku, který sbíral zájem: vypne interest_mode (u obou
// variant 10/15 vstupů) a pošle push zájemcům z appky, že se otevřelo.
async function launchInterestProduct(scope, productId) {
  const baseId = productId.endsWith('-15') ? productId.slice(0, -3) : productId;
  const ids = [baseId, `${baseId}-15`];

  let query = supabase
    .from('products')
    .update({ interest_mode: false, is_published: true })
    .in('id', ids)
    .eq('interest_mode', true)
    .eq('org_id', scope.orgId);
  if (scope.region) query = query.eq('region', scope.region);

  const { data, error } = await query.select('id,title');
  if (error) throw error;
  if (!data || data.length === 0) throw httpError('Produkt nenalezen nebo už je spuštěný.', 404);

  const { data: interestRows } = await supabase
    .from('product_interests')
    .select('parent_profile_id')
    .in('product_id', ids)
    .not('parent_profile_id', 'is', null);
  const parentIds = [...new Set((interestRows || []).map((row) => row.parent_profile_id))];
  if (parentIds.length > 0) {
    void sendExpoPushToProfiles(parentIds, 'Kroužek se otevřel!', `${data[0].title} má dost zájemců — přihlašování je spuštěné, místo si teď můžeš rezervovat v aplikaci.`);
  }

  return data.map((row) => row.id);
}

app.post('/api/admin/products/:id/launch', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const productId = requiredString(request.params.id, 'product id');

  const ids = await launchInterestProduct({ orgId }, productId);
  response.json({ ok: true, ids });
}));

app.delete('/api/admin/products/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const id = request.params.id;
  if (!id) {
    throw new Error('Product id is required.');
  }

  const { error } = await supabase.from('products').delete().eq('id', id).eq('org_id', orgId);
  if (error) throw error;
  response.json({ ok: true });
}));

// ============================================================================
// Interní info k produktu (jen pro admina): kontakt na tělocvičnu + smlouvy.
// Tabulka product_admin_info má RLS bez policies — klienti ji nikdy nečtou
// přímo (products má public-read policy, proto data NESMÍ být ve products).
// ============================================================================

const PRODUCT_CONTRACTS_BUCKET = 'product-contracts';

function sanitizeProductContracts(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      name: optionalString(item.name) || 'smlouva.pdf',
      path: optionalString(item.path) || '',
      uploadedAt: optionalString(item.uploadedAt) || new Date().toISOString(),
    }))
    .filter((item) => item.path.length > 0);
}

app.get('/api/admin/products/:id/admin-info', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const productId = requiredString(request.params.id, 'product id');

  const { data, error } = await supabase
    .from('product_admin_info')
    .select('product_id,contact_name,contact_role,contact_phone,contact_email,notes,contracts,updated_at')
    .eq('product_id', productId)
    .eq('org_id', orgId)
    .maybeSingle();

  if (error) throw error;
  response.json({ info: data || null });
}));

app.post('/api/admin/products/:id/admin-info', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const productId = requiredString(request.params.id, 'product id');

  // Produkt musí existovat a patřit do stejné organizace.
  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id,org_id')
    .eq('id', productId)
    .maybeSingle();
  if (productError) throw productError;
  if (!product) throw httpError('Produkt nenalezen.', 404);
  if (product.org_id && product.org_id !== orgId) throw httpError('Tento produkt patří jiné organizaci.', 403);

  const info = request.body.info || {};
  const row = {
    product_id: productId,
    org_id: orgId,
    contact_name: optionalString(info.contactName) || null,
    contact_role: optionalString(info.contactRole) || null,
    contact_phone: optionalString(info.contactPhone) || null,
    contact_email: optionalString(info.contactEmail) || null,
    notes: optionalString(info.notes) || null,
    contracts: sanitizeProductContracts(info.contracts),
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('product_admin_info')
    .upsert(row, { onConflict: 'product_id' })
    .select('product_id,contact_name,contact_role,contact_phone,contact_email,notes,contracts,updated_at')
    .single();

  if (error) throw error;
  response.json({ info: data });
}));

app.post('/api/admin/products/contract-upload-url', asyncRoute(async (request, response) => {
  requireServices();
  await requireAdmin(request);

  const filename = optionalString(request.body.filename) || 'smlouva.pdf';
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  const path = `${Date.now()}_${safeName}`;
  const { data, error } = await supabase.storage.from(PRODUCT_CONTRACTS_BUCKET).createSignedUploadUrl(path);
  if (error) throw error;
  response.json({ signedUrl: data.signedUrl, path: data.path });
}));

app.get('/api/admin/products/contract-url', asyncRoute(async (request, response) => {
  requireServices();
  await requireAdmin(request);

  const path = requiredString(request.query.path, 'path');
  const { data, error } = await supabase.storage.from(PRODUCT_CONTRACTS_BUCKET).createSignedUrl(path, 300);
  if (error) throw error;
  response.json({ signedUrl: data.signedUrl });
}));

// ============================================================================
// Krajští koordinátoři: region-scoped stats + coach assignment + product
// proposals (prices approved by admin) + tasks + invoices + % commission.
// ============================================================================

const CITY_REGIONS = {
  blansko: 'Jihomoravský kraj',
  vyskov: 'Jihomoravský kraj',
  brandys: 'Středočeský kraj',
  jesenice: 'Středočeský kraj',
  jesenik: 'Olomoucký kraj',
  prostejov: 'Olomoucký kraj',
  praha: 'Praha',
  vrsovice: 'Praha',
  veliny: 'Pardubický kraj',
};

const CZECH_REGIONS = ['Praha', 'Středočeský kraj', 'Jihočeský kraj', 'Plzeňský kraj', 'Karlovarský kraj', 'Ústecký kraj', 'Liberecký kraj', 'Královéhradecký kraj', 'Pardubický kraj', 'Kraj Vysočina', 'Jihomoravský kraj', 'Olomoucký kraj', 'Zlínský kraj', 'Moravskoslezský kraj'];

function normalizeCityKey(value) {
  return String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, '');
}

function regionForCity(city) {
  return CITY_REGIONS[normalizeCityKey(city)] || null;
}

async function requireCoordinator(request) {
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role !== 'coordinator') throw httpError('Tahle sekce je pouze pro koordinátora.', 403);
  const { data, error } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id,region,percent,permissions')
    .eq('id', profile.id)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Koordinátor zatím nemá přiřazený kraj. Ozvi se adminovi.', 403);
  // Vypnutý modul Koordinátoři a kraje: koordinátor nic nezapíše ani nepošle
  // (zprávy kraji, pushe, AI průzkum, Meta e-mail). Jeho data v DB zůstávají.
  if (!(await orgModuleEnabled(data.org_id || VYS_ORG_ID, 'module_coordinators'))) {
    throw httpError('Koordinátoři jsou v tomhle klubu vypnutí. Zapne je admin v Nastavení → Moduly.', 403);
  }
  return { ...profile, orgId: data.org_id || VYS_ORG_ID, region: data.region, percent: data.percent ?? 30, permissions: normalizeCoordinatorPermissions(data.permissions) };
}

// Místa v kraji koordinátora podle krajských produktů — stejně jako v jeho přehledu.
async function coordinatorRegionPlaces(coordinator) {
  const { data, error } = await supabase
    .from('products')
    .select('place')
    .eq('org_id', coordinator.orgId)
    .eq('region', coordinator.region);
  if (error) throw error;
  return new Set((data || []).map((row) => row.place).filter(Boolean));
}

// Per-koordinátorská oprávnění (nastavuje admin): jiné organizace nemusí chtít,
// aby koordinátor viděl finance, osobní údaje dětí nebo údaje trenérů.
const COORDINATOR_PERMISSION_KEYS = ['finance', 'children_data', 'coach_data', 'forgotten_attendance', 'training_ratings', 'attendance_stats', 'broadcasts', 'meta_ad_requests', 'delete_coach_attendance', 'backdated_child_attendance'];
function normalizeCoordinatorPermissions(raw) {
  const permissions = {};
  for (const key of COORDINATOR_PERMISSION_KEYS) {
    permissions[key] = raw && typeof raw === 'object' ? raw[key] !== false : true;
  }
  return permissions;
}

function parseInvoiceAmount(value) {
  const numeric = Number(String(value ?? '').replace(/[^\d.,-]/g, '').replace(',', '.'));
  return Number.isFinite(numeric) ? Math.round(numeric) : 0;
}

const CZECH_MONTH_NAMES = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];

function monthKeyFromDate(date) {
  if (!date || Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

// period_label výplat má formát „říjen 2025" (cs-CZ long month) — mapujeme zpět na YYYY-MM.
function monthKeyFromPeriodLabel(label) {
  const text = optionalString(label);
  if (!text) return null;
  const match = text.trim().toLowerCase().match(/^(\S+)\s+(\d{4})$/);
  if (!match) return null;
  const index = CZECH_MONTH_NAMES.indexOf(match[1]);
  if (index === -1) return null;
  return `${match[2]}-${String(index + 1).padStart(2, '0')}`;
}

// Kraj finance: tržby ze zaplacených nákupů krajských produktů minus náklady
// (docházka trenérů na krajských místech + zaplacené krajské faktury).
// Provize koordinátora = percent % z kladného čistého zisku.
async function computeRegionFinance(orgId, region, percent, coordinatorId, commissionEnabled = true) {
  const { data: products, error: productsError } = await supabase
    .from('products')
    .select('id,type,title,city,place,venue,gym_contact,price,price_label,entries_total,billing_model,membership_months,membership_valid_until,capacity_total,capacity_current,coach_ids,is_published,interest_mode,region,event_date,hero_image,primary_meta,latitude,longitude')
    .eq('org_id', orgId)
    .eq('region', region)
    .order('created_at', { ascending: false });
  if (productsError) throw productsError;

  const productIds = (products || []).map((product) => product.id);
  const regionPlaces = new Set((products || []).map((product) => product.place).filter(Boolean));

  let purchases = [];
  if (productIds.length > 0) {
    const { data, error } = await supabase
      .from('parent_purchases')
      .select('id,product_id,participant_id,participant_name,type,title,amount,place,status,paid_at,created_at')
      .eq('org_id', orgId)
      .in('product_id', productIds)
      .order('created_at', { ascending: false });
    if (error) throw error;
    purchases = data || [];
  }

  // Nákupy mají v DB status 'Zaplaceno' (Stripe tok) — 'Placeno' necháváme pro jistotu kvůli starším řádkům.
  const revenue = purchases.filter((p) => p.status === 'Zaplaceno' || p.status === 'Placeno').reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  const { data: attendance, error: attendanceError } = await supabase
    .from('coach_attendance_records')
    .select('id,coach_id,date_text,place,duration_hours,amount,created_at')
    .eq('org_id', orgId);
  if (attendanceError) throw attendanceError;
  const regionAttendance = (attendance || []).filter((record) => regionPlaces.has(record.place));
  const coachCost = regionAttendance.reduce((sum, record) => sum + (Number(record.amount) || 0), 0);

  const { data: childAttendance, error: childAttendanceError } = await supabase
    .from('child_attendance_records')
    .select('id,session_id,date_text,location,attendees,created_at')
    .order('created_at', { ascending: false });
  if (childAttendanceError) throw childAttendanceError;
  const regionChildAttendance = (childAttendance || []).filter((record) => regionPlaces.has(record.location));

  const placesList = Array.from(regionPlaces);
  let regionParticipants = [];
  if (placesList.length > 0) {
    const participantCols = 'id,first_name,last_name,active_course,extra_courses,paid_status,level,xp,attendance_done,trophies,bracelet,bracelet_color,school_year,parent_name,parent_phone,emergency_phone,departure_mode,arrival_mode,allergies,health_limits,nfc_card_status,nfc_fee_paid_at';
    const [primaryRes, extraRes] = await Promise.all([
      supabase.from('participants').select(participantCols).in('active_course', placesList),
      supabase.from('participants').select(participantCols).overlaps('extra_courses', placesList),
    ]);
    if (primaryRes.error) throw primaryRes.error;
    const seen = new Set();
    regionParticipants = [...(primaryRes.data || []), ...(extraRes.error ? [] : extraRes.data || [])].filter((row) => {
      if (seen.has(row.id) || row.id.startsWith('demo-')) return false;
      seen.add(row.id);
      return true;
    });
  }

  const { data: invoices, error: invoicesError } = await supabase
    .from('invoices')
    .select('id,dodavatel,castka,mena,popis,kategorie,cislo_faktury,period,zaplaceno,datum_zaplaceni,file_url,zdroj,coach_id,coordinator_id,region,odeslal,created_at')
    .eq('org_id', orgId)
    .eq('region', region)
    .order('created_at', { ascending: false });
  if (invoicesError) throw invoicesError;
  // Faktura za odměnu samotného koordinátora nesmí snižovat čistý zisk kraje
  // (jinak by si provizní koordinátor fakturou vlastní odměny snížil provizi).
  const isCoordinatorRewardInvoice = (invoice) => {
    // Faktura, kterou koordinátor poslal přes appku, je jeho vlastní odměna —
    // nesmí snižovat zisk kraje (snížila by si vlastní provizi).
    if (invoice.zdroj === 'koordinator' && invoice.coordinator_id) return true;
    const normalized = `${invoice.kategorie || ''} ${invoice.popis || ''}`
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return normalized.includes('odmena koordinator');
  };
  // Nájem a trenéři se počítají níž z docházky, jejich faktura je jen doklad.
  const countsAsRegionCost = (invoice) => Boolean(invoice.zaplaceno) && !isCoordinatorRewardInvoice(invoice) && !invoiceCoveredByAttendance(invoice);
  const invoiceCost = (invoices || [])
    .filter(countsAsRegionCost)
    .reduce((sum, invoice) => sum + parseInvoiceAmount(invoice.castka), 0);

  // ── Nájmy hal: gym_rents (Kč/h) × skutečně odtrénované lekce v kraji. Lekce
  // se pozná z trenérského zápisu (id nese kroužek + den; dva trenéři na jedné
  // lekci = jedna lekce). Čipnuté dny bez trenérského zápisu se počítají
  // opatrně jako jedna hodina na místo a den.
  const { data: gymRents, error: gymRentsError } = await supabase
    .from('gym_rents')
    .select('location_key,hourly_rate')
    .eq('org_id', orgId);
  if (gymRentsError) throw gymRentsError;
  const rentKey = (value) => String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const rentRateByKey = new Map((gymRents || []).map((row) => [row.location_key, Number(row.hourly_rate) || 0]));
  const rentRateFor = (place) => rentRateByKey.get(rentKey(place)) || 0;
  const isoFromText = (value) => {
    const parsed = parseFlexibleDate(value);
    return parsed ? `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}` : null;
  };
  const rentLessons = new Map();
  for (const record of regionAttendance) {
    const idMatch = /^coach-att-[0-9a-f-]{36}-(.+)-(\d{4}-\d{2}-\d{2})$/i.exec(record.id || '');
    const courseId = idMatch ? idMatch[1].replace(/-15$/, '') : null;
    const dateIso = (idMatch && idMatch[2]) || isoFromText(record.date_text) || isoFromText(record.created_at);
    if (!dateIso) continue;
    const lessonKey = `${courseId || rentKey(record.place)}|${dateIso}`;
    const hours = Number(record.duration_hours) > 0 ? Number(record.duration_hours) : 1;
    const existing = rentLessons.get(lessonKey);
    if (!existing || hours > existing.hours) rentLessons.set(lessonKey, { place: record.place, hours, dateIso });
  }
  const rentCoveredDays = new Set(Array.from(rentLessons.values()).map((lesson) => `${rentKey(lesson.place)}|${lesson.dateIso}`));
  for (const record of regionChildAttendance) {
    const dateIso = isoFromText(record.date_text) || isoFromText(record.created_at);
    if (!dateIso) continue;
    const dayKey = `${rentKey(record.location)}|${dateIso}`;
    if (rentCoveredDays.has(dayKey)) continue;
    rentCoveredDays.add(dayKey);
    rentLessons.set(`chip-${dayKey}`, { place: record.location, hours: 1, dateIso });
  }
  const rentCost = Math.round(Array.from(rentLessons.values()).reduce((sum, lesson) => sum + lesson.hours * rentRateFor(lesson.place), 0));

  // ── Marketing: celoorganizační marketingové faktury (bez kraje) se do kraje
  // promítají poměrem jeho tržeb na tržbách organizace; faktury přiřazené
  // přímo kraji už sedí v invoiceCost, takže se nepočítají dvakrát.
  const { data: orgInvoices, error: orgInvoicesError } = await supabase
    .from('invoices')
    .select('id,castka,kategorie,popis,zaplaceno,datum_zaplaceni,created_at')
    .eq('org_id', orgId)
    .is('region', null);
  if (orgInvoicesError) throw orgInvoicesError;
  const isMarketingInvoice = (invoice) => `${invoice.kategorie || ''}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().includes('marketing');
  const { data: orgPaidPurchases, error: orgPurchasesError } = await supabase
    .from('parent_purchases')
    .select('amount,status')
    .eq('org_id', orgId)
    .in('status', ['Zaplaceno', 'Placeno']);
  if (orgPurchasesError) throw orgPurchasesError;
  const orgRevenue = (orgPaidPurchases || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const revenueShare = orgRevenue > 0 ? Math.min(revenue / orgRevenue, 1) : 0;
  const orgMarketingInvoices = (orgInvoices || []).filter((invoice) => invoice.zaplaceno && !isCoordinatorRewardInvoice(invoice) && isMarketingInvoice(invoice));
  const marketingCost = Math.round(orgMarketingInvoices.reduce((sum, invoice) => sum + parseInvoiceAmount(invoice.castka), 0) * revenueShare);

  // ── Měsíční poplatek za systém (appka, Stripe, AI, podpora) — strhává se ze
  // zisku kraje před dělením. Výše je org nastavení `region_system_fee_czk`,
  // default odpovídá SaaS ceníku (2 490 Kč/měs), 0 = vypnuto.
  const orgFlags = await orgFeatureFlags(orgId);
  const systemFeeRaw = Number(orgFlags?.region_system_fee_czk);
  const systemFeeCzk = Number.isFinite(systemFeeRaw) && systemFeeRaw >= 0 ? Math.round(systemFeeRaw) : 2490;

  // Klesající pásma provize z MĚSÍČNÍHO čistého zisku, marginálně (jako daň).
  // Sazby i hranice jsou org nastavení (admin → okno „Pásma provize"); default
  // dle Davida: do 100 000 Kč → 30 %, do 250 000 → 25 %, nad → 20 %.
  const tierNumber = (key, fallback) => {
    const value = Number(orgFlags?.[key]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const tier1Limit = tierNumber('commission_tier1_limit_czk', 100000);
  const tier2Limit = Math.max(tierNumber('commission_tier2_limit_czk', 250000), tier1Limit);
  const commissionTiers = {
    tier1Limit,
    tier2Limit,
    tier1Percent: tierNumber('commission_tier1_percent', 30),
    tier2Percent: tierNumber('commission_tier2_percent', 25),
    tier3Percent: tierNumber('commission_tier3_percent', 20),
  };
  const monthlyCommission = (monthNet) => {
    if (!commissionEnabled || monthNet <= 0) return 0;
    const band1 = Math.min(monthNet, tier1Limit);
    const band2 = Math.min(Math.max(monthNet - tier1Limit, 0), tier2Limit - tier1Limit);
    const band3 = Math.max(monthNet - tier2Limit, 0);
    return Math.round((band1 * commissionTiers.tier1Percent + band2 * commissionTiers.tier2Percent + band3 * commissionTiers.tier3Percent) / 100);
  };

  const { data: payouts, error: payoutsError } = await supabase
    .from('coordinator_payouts')
    .select('id,coordinator_id,coordinator_name,amount,note,period_label,created_at')
    .eq('coordinator_id', coordinatorId)
    .order('created_at', { ascending: false });
  if (payoutsError) throw payoutsError;

  const paidOut = (payouts || []).reduce((sum, payout) => sum + (Number(payout.amount) || 0), 0);

  // Měsíční rozpad pro přehlednou výplatu na konci měsíce.
  const monthlyMap = new Map();
  const monthBucket = (key) => {
    if (!monthlyMap.has(key)) monthlyMap.set(key, { key, revenue: 0, coachCost: 0, invoiceCost: 0, rentCost: 0, marketingCost: 0, paidOut: 0 });
    return monthlyMap.get(key);
  };
  for (const purchase of purchases) {
    if (purchase.status !== 'Zaplaceno' && purchase.status !== 'Placeno') continue;
    const key = monthKeyFromDate(parseFlexibleDate(purchase.paid_at) || parseFlexibleDate(purchase.created_at));
    if (key) monthBucket(key).revenue += Number(purchase.amount) || 0;
  }
  for (const record of regionAttendance) {
    const key = monthKeyFromDate(parseFlexibleDate(record.date_text) || parseFlexibleDate(record.created_at));
    if (key) monthBucket(key).coachCost += Number(record.amount) || 0;
  }
  for (const invoice of invoices || []) {
    if (!countsAsRegionCost(invoice)) continue;
    const key = monthKeyFromDate(parseFlexibleDate(invoice.datum_zaplaceni) || parseFlexibleDate(invoice.created_at));
    if (key) monthBucket(key).invoiceCost += parseInvoiceAmount(invoice.castka);
  }
  for (const payout of payouts || []) {
    const key = monthKeyFromPeriodLabel(payout.period_label) || monthKeyFromDate(parseFlexibleDate(payout.created_at));
    if (key) monthBucket(key).paidOut += Number(payout.amount) || 0;
  }
  for (const lesson of rentLessons.values()) {
    const key = lesson.dateIso.slice(0, 7);
    monthBucket(key).rentCost += Math.round(lesson.hours * rentRateFor(lesson.place));
  }
  for (const invoice of orgMarketingInvoices) {
    const key = monthKeyFromDate(parseFlexibleDate(invoice.datum_zaplaceni) || parseFlexibleDate(invoice.created_at));
    if (key) monthBucket(key).marketingCost += Math.round(parseInvoiceAmount(invoice.castka) * revenueShare);
  }

  // Faktury, které koordinátor poslal ke konkrétnímu měsíci (sloupec period,
  // starší bez period padají do měsíce odeslání) — admin je vidí v měsíční
  // tabulce vedle částky k výplatě, koordinátor ve Výplatách.
  const coordinatorInvoicesByMonth = new Map();
  for (const invoice of invoices || []) {
    if (invoice.zdroj !== 'koordinator' || invoice.coordinator_id !== coordinatorId) continue;
    const key = typeof invoice.period === 'string' && /^\d{4}-\d{2}$/.test(invoice.period)
      ? invoice.period
      : monthKeyFromDate(parseFlexibleDate(invoice.created_at));
    if (!key) continue;
    const list = coordinatorInvoicesByMonth.get(key) || [];
    list.push({
      id: invoice.id,
      amount: parseInvoiceAmount(invoice.castka),
      zaplaceno: !!invoice.zaplaceno,
      file_url: invoice.file_url,
      cislo_faktury: invoice.cislo_faktury,
      created_at: invoice.created_at,
    });
    coordinatorInvoicesByMonth.set(key, list);
    monthBucket(key); // měsíc s fakturou se musí v tabulce ukázat i bez obratu
  }

  // Poplatek za systém se účtuje jen měsícům, kdy kraj reálně běžel; čistý zisk
  // i provize jsou součtem měsíců (pásma se počítají z měsíčního zisku).
  const monthHasActivity = (bucket) => bucket.revenue > 0 || bucket.coachCost > 0 || bucket.rentCost > 0 || bucket.invoiceCost > 0 || bucket.marketingCost > 0;
  const monthNetOf = (bucket) => bucket.revenue - bucket.coachCost - bucket.invoiceCost - bucket.rentCost - bucket.marketingCost - (monthHasActivity(bucket) ? systemFeeCzk : 0);
  const allBuckets = Array.from(monthlyMap.values());
  const net = allBuckets.reduce((sum, bucket) => sum + monthNetOf(bucket), 0);
  const commission = allBuckets.reduce((sum, bucket) => sum + monthlyCommission(monthNetOf(bucket)), 0);
  const owed = commissionEnabled ? Math.max(commission - paidOut, 0) : 0;

  const monthly = allBuckets
    .sort((a, b) => (a.key < b.key ? 1 : -1))
    .slice(0, 12)
    .map((bucket) => {
      const monthNet = monthNetOf(bucket);
      const monthCommission = monthlyCommission(monthNet);
      const [yearPart, monthPart] = bucket.key.split('-');
      return {
        ...bucket,
        systemFee: monthHasActivity(bucket) ? systemFeeCzk : 0,
        label: `${CZECH_MONTH_NAMES[Number(monthPart) - 1]} ${yearPart}`,
        net: monthNet,
        commission: monthCommission,
        owed: commissionEnabled ? Math.max(monthCommission - bucket.paidOut, 0) : 0,
        coordinatorInvoices: coordinatorInvoicesByMonth.get(bucket.key) || [],
      };
    });

  return {
    monthly,
    products: products || [],
    purchases,
    attendance: regionAttendance,
    childAttendance: regionChildAttendance,
    participants: regionParticipants,
    invoices: invoices || [],
    payouts: payouts || [],
    finance: { revenue, coachCost, invoiceCost, rentCost, marketingCost, systemFeeCzk, net, percent, commissionEnabled, commission, paidOut, owed, commissionTiers },
    // Odtrénované lekce s cenou nájmu — vstup pro mapu měst (buildRegionLocations); do odpovědí se neposílá.
    rentLessons: Array.from(rentLessons.values()).map((lesson) => ({ place: lesson.place, dateIso: lesson.dateIso, cost: Math.round(lesson.hours * rentRateFor(lesson.place)) })),
  };
}

// ── Mapa měst koordinátora ──────────────────────────────────────────────────
// Rozpad kraje po městech pro mapu v přehledu koordinátora (stejný obsah jako
// mapa kroužků v adminu): kdo tam učí, termíny, děti, dokumenty, hodnocení,
// zisk a výdaje, smlouvy s halou a faktury. Počítá se na serveru, aby citlivá
// čísla podle oprávnění vůbec neopustila server. Město s víc halami nese ve
// `spots` totéž pro každou halu zvlášť — mapa ho po přiblížení rozdělí.
function locationTextKey(value) {
  return String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function isCourseProductType(type) {
  const normalized = locationTextKey(type);
  return !normalized.includes('tabor') && !normalized.includes('workshop');
}

// Kroužky blíž než tohle jsou v jedné budově, i když mají halu pojmenovanou pokaždé trochu jinak.
const SAME_BUILDING_METERS = 60;
// Stejně pojmenovaná hala („Tělocvična") dál než tohle je jiné místo.
const SAME_HALL_NAME_METERS = 500;

function hasMapPin(product) {
  return [product.latitude, product.longitude].every((value) => value !== null && Number.isFinite(Number(value)));
}

// Název haly u kroužku; starší kroužky ji mají jen v místě („Vyškov · ZŠ Purkyňova").
function hallNameOf(product) {
  const place = String(product.place || '').trim();
  return String(product.venue || '').trim() || place.split('·').slice(1).join('·').trim() || place || String(product.city || '').trim();
}

// Rozdělí kroužky jednoho města na haly. Stejná pravidla má mapa v adminu
// (aplikacevys.cz, groupCoursesByPlace v admin-dashboard.tsx).
function groupCoursesByHall(products) {
  const halls = [];
  for (const product of products) {
    const home = halls.find((hall) => hall.some((other) => {
      const distance = hasMapPin(other) && hasMapPin(product)
        ? haversineMeters(Number(other.latitude), Number(other.longitude), Number(product.latitude), Number(product.longitude))
        : null;
      if (locationTextKey(hallNameOf(other)) === locationTextKey(hallNameOf(product))) return distance === null || distance <= SAME_HALL_NAME_METERS;
      return distance !== null && distance <= SAME_BUILDING_METERS;
    }));
    if (home) home.push(product);
    else halls.push([product]);
  }
  return halls;
}

async function loadRegionGymInvoices(orgId, placeKeys) {
  if (placeKeys.size === 0) return [];
  const { data, error } = await supabase
    .from('invoices')
    .select('id,dodavatel,castka,popis,zaplaceno,datum_vystaveni,created_at,file_url,gym_place')
    .eq('org_id', orgId)
    .not('gym_place', 'is', null);
  if (error) throw error;
  return (data || []).filter((invoice) => placeKeys.has(locationTextKey(invoice.gym_place)));
}

async function buildRegionLocations({ orgId, financeData, coaches, permissions }) {
  const allCourses = (financeData.products || []).filter((product) => isCourseProductType(product.type) && String(product.city || '').trim());
  const isVisible = (product) => product.is_published !== false;
  const visibleCourses = allCourses.filter(isVisible);
  if (visibleCourses.length === 0) return { locations: [], missingPinCount: 0 };

  const regionProductIds = allCourses.map((product) => product.id);
  const regionPlaces = Array.from(new Set(allCourses.map((product) => product.place).filter(Boolean)));
  const regionPlaceKeys = new Set(regionPlaces.map(locationTextKey));
  const showFinance = permissions.finance !== false;

  const since = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const documentCols = 'id,participant_name,product_id,title,status,course_place';
  const [docsByProduct, docsByPlace, ratingsRes, adminInfoRes, gymInvoices] = await Promise.all([
    supabase.from('course_documents').select(documentCols).in('product_id', regionProductIds).is('superseded_by', null),
    regionPlaces.length > 0
      ? supabase.from('course_documents').select(documentCols).in('course_place', regionPlaces).is('superseded_by', null)
      : Promise.resolve({ data: [] }),
    permissions.training_ratings !== false && regionPlaces.length > 0
      ? supabase.from('training_ratings').select('place,rating').eq('org_id', orgId).gte('rating_date', since).in('place', regionPlaces)
      : Promise.resolve({ data: [] }),
    showFinance
      ? supabase.from('product_admin_info').select('product_id,contracts').eq('org_id', orgId).in('product_id', regionProductIds)
      : Promise.resolve({ data: [] }),
    showFinance ? loadRegionGymInvoices(orgId, regionPlaceKeys) : Promise.resolve([]),
  ]);
  const documentById = new Map();
  for (const row of [...(docsByProduct.data || []), ...(docsByPlace.data || [])]) documentById.set(row.id, row);
  const documents = Array.from(documentById.values());
  const ratings = ratingsRes.data || [];
  const contractsByProduct = new Map((adminInfoRes.data || []).map((row) => [row.product_id, sanitizeProductContracts(row.contracts)]));

  const now = new Date();
  const thisMonth = monthKeyFromDate(now);
  const prevMonth = monthKeyFromDate(new Date(now.getFullYear(), now.getMonth() - 1, 1));
  const periodOf = (monthKey) => (monthKey === thisMonth ? 'month' : monthKey === prevMonth ? 'prev' : null);
  const emptyFinance = () => ({ income: 0, coachCost: 0, rent: 0, net: 0, payments: 0 });
  const cleanMeta = (product) => String(product.primary_meta || '').trim().replace(/\s*-\s*/g, '–') || product.title;

  const placesOf = (products) => new Set(products.map((product) => product.place).filter(Boolean));

  // Jedno místo na mapě se vším, co ukazuje jeho panel: celé město, nebo jedna hala v něm.
  // `all` = jeho kroužky i se skrytými (kvůli starším platbám a docházce), `shared` = zápisy místa
  // („Praha · Sokolovna"), které má ve městě víc hal. Lidé se u nich ukážou v každé z nich, ale
  // peníze, hodnocení a faktury by se počítaly dvakrát — zůstanou jen v součtu města.
  const describePlace = ({ key, label, kind, all, shared, cityProductIds }) => {
    const visible = all.filter(isVisible);
    const pinned = visible.filter(hasMapPin);
    const allPlaces = placesOf(all);
    const places = new Set(Array.from(allPlaces).filter((place) => !shared.has(place)));
    const placeKeys = new Set(Array.from(places).map(locationTextKey));
    const productIds = new Set(all.map((product) => product.id));
    const productByPlace = new Map(visible.filter((product) => product.place).map((product) => [product.place, product]));

    // Varianty permanentky (10/15 vstupů, období členství) jsou jeden termín.
    const courseMap = new Map();
    for (const product of visible) {
      const courseKey = `${product.title}|${product.place}`;
      const entry = courseMap.get(courseKey) || { id: product.id, venue: product.venue || product.place || '', when: cleanMeta(product), taken: 0, capacity: 0, interest: !!product.interest_mode };
      entry.taken = Math.max(entry.taken, Number(product.capacity_current) || 0);
      entry.capacity = Math.max(entry.capacity, Number(product.capacity_total) || 0);
      entry.interest = entry.interest && !!product.interest_mode;
      courseMap.set(courseKey, entry);
    }
    const courses = Array.from(courseMap.values());

    const participants = (financeData.participants || [])
      .filter((participant) => allPlaces.has(participant.active_course) || (participant.extra_courses || []).some((course) => allPlaces.has(course)))
      .map((participant) => {
        const place = allPlaces.has(participant.active_course) ? participant.active_course : (participant.extra_courses || []).find((course) => allPlaces.has(course));
        const product = productByPlace.get(place);
        return {
          id: participant.id,
          name: `${participant.first_name || ''} ${participant.last_name || ''}`.trim() || 'Bez jména',
          course: product ? cleanMeta(product) : (place || ''),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'cs'));

    const coachIds = new Set();
    for (const product of all) for (const coachId of product.coach_ids || []) coachIds.add(coachId);
    const placeCoaches = (coaches || [])
      .filter((coach) => coachIds.has(coach.id) || (coach.places || []).some((place) => allPlaces.has(place)))
      .map((coach) => ({ id: coach.id, name: coach.name || 'Trenér', photoUrl: coach.profile_photo_url || null }));

    // Dokument patří k hale svého kroužku; podle zapsaného místa se řadí, jen když kroužek z města není.
    const placeDocuments = documents.filter((document) => (cityProductIds.has(document.product_id) ? productIds.has(document.product_id) : places.has(document.course_place)));
    const placeRatings = ratings.filter((rating) => places.has(rating.place));

    let finance = null;
    let invoices = { count: 0, total: 0, unpaid: 0, items: [] };
    let contracts = [];
    if (showFinance) {
      finance = { month: emptyFinance(), prev: emptyFinance(), all: emptyFinance() };
      const add = (monthKey, field, amount, isPayment = false) => {
        const buckets = [finance.all];
        const period = periodOf(monthKey);
        if (period) buckets.push(finance[period]);
        for (const bucket of buckets) {
          bucket[field] += amount;
          if (isPayment) bucket.payments += 1;
        }
      };
      for (const purchase of financeData.purchases || []) {
        if (!productIds.has(purchase.product_id)) continue;
        if (purchase.status !== 'Zaplaceno' && purchase.status !== 'Placeno') continue;
        add(monthKeyFromDate(parseFlexibleDate(purchase.paid_at) || parseFlexibleDate(purchase.created_at)), 'income', Number(purchase.amount) || 0, true);
      }
      for (const record of financeData.attendance || []) {
        if (!places.has(record.place)) continue;
        add(monthKeyFromDate(parseFlexibleDate(record.date_text) || parseFlexibleDate(record.created_at)), 'coachCost', Number(record.amount) || 0);
      }
      for (const lesson of financeData.rentLessons || []) {
        if (!places.has(lesson.place)) continue;
        add(String(lesson.dateIso || '').slice(0, 7), 'rent', Number(lesson.cost) || 0);
      }
      for (const bucket of Object.values(finance)) bucket.net = bucket.income - bucket.coachCost - bucket.rent;

      const placeInvoices = gymInvoices.filter((invoice) => placeKeys.has(locationTextKey(invoice.gym_place)));
      invoices = {
        count: placeInvoices.length,
        total: placeInvoices.reduce((sum, invoice) => sum + parseInvoiceAmount(invoice.castka), 0),
        unpaid: placeInvoices.filter((invoice) => !invoice.zaplaceno).length,
        items: placeInvoices.map((invoice) => ({
          id: String(invoice.id),
          supplier: invoice.dodavatel || '',
          description: invoice.popis || '',
          amount: parseInvoiceAmount(invoice.castka),
          issuedDate: String(invoice.datum_vystaveni || invoice.created_at || '').slice(0, 10),
          paid: !!invoice.zaplaceno,
          hasFile: !!invoice.file_url,
        })),
      };

      // Stejný soubor může viset u obou variant kroužku — ukaž ho jednou.
      const seenPaths = new Set();
      for (const product of all) {
        for (const contract of contractsByProduct.get(product.id) || []) {
          if (seenPaths.has(contract.path)) continue;
          seenPaths.add(contract.path);
          contracts.push({ productId: product.id, name: contract.name, path: contract.path, uploadedAt: contract.uploadedAt, venue: product.venue || product.place || '' });
        }
      }
    }

    return {
      key,
      label,
      kind,
      city: String(visible[0].city).trim(),
      lat: pinned.reduce((sum, product) => sum + Number(product.latitude), 0) / pinned.length,
      lng: pinned.reduce((sum, product) => sum + Number(product.longitude), 0) / pinned.length,
      spots: [],
      interestOnly: courses.every((course) => course.interest),
      venues: Array.from(new Set(visible.map((product) => String(product.venue || product.place || '').trim()).filter(Boolean))),
      courses,
      coaches: placeCoaches,
      participants,
      capacity: courses.filter((course) => !course.interest).reduce((sum, course) => sum + course.capacity, 0),
      documents: {
        signed: placeDocuments.filter((document) => document.status === 'signed').length,
        missing: placeDocuments.filter((document) => document.status !== 'signed').map((document) => ({ id: document.id, participantName: document.participant_name || '', title: document.title || 'Dokument' })),
      },
      rating: placeRatings.length > 0
        ? { average: placeRatings.reduce((sum, rating) => sum + Number(rating.rating || 0), 0) / placeRatings.length, count: placeRatings.length }
        : null,
      finance,
      invoices,
      contracts,
    };
  };

  const byLabel = (a, b) => a.label.localeCompare(b.label, 'cs');
  const cityKeys = Array.from(new Set(visibleCourses.map((product) => locationTextKey(product.city))));
  const locations = [];
  let missingPinCount = 0;

  for (const cityKey of cityKeys) {
    const cityAll = allCourses.filter((product) => locationTextKey(product.city) === cityKey);
    const cityProductIds = new Set(cityAll.map((product) => product.id));
    const halls = groupCoursesByHall(cityAll);
    const visibleHalls = halls.filter((hall) => hall.some(isVisible));
    const pinnedHalls = visibleHalls.filter((hall) => hall.some((product) => isVisible(product) && hasMapPin(product)));
    missingPinCount += visibleHalls.length - pinnedHalls.length;
    if (pinnedHalls.length === 0) continue;

    const city = describePlace({ key: cityKey, label: String(cityAll.find(isVisible).city).trim(), kind: 'city', all: cityAll, shared: new Set(), cityProductIds });
    if (pinnedHalls.length > 1) {
      const hallPlaces = halls.flatMap((hall) => Array.from(placesOf(hall)));
      const shared = new Set(hallPlaces.filter((place, index) => hallPlaces.indexOf(place) !== index));
      city.spots = pinnedHalls
        .map((hall) => describePlace({ key: `${cityKey}|${hall[0].id}`, label: hallNameOf(hall.find(isVisible)), kind: 'venue', all: hall, shared, cityProductIds }))
        .sort(byLabel);
    }
    locations.push(city);
  }

  return { locations: locations.sort(byLabel), missingPinCount };
}

// ─── Zprávy od koordinátora rodičům a trenérům v jeho kraji ─────────────────
// Stejný mechanismus jako admin broadcast (centrum oznámení v appce + push),
// jen příjemci jsou omezení na kraj koordinátora a funkce se dá vypnout
// v adminu (oprávnění `broadcasts`).
async function coordinatorRegionRecipients(coordinator) {
  const financeData = await computeRegionFinance(coordinator.orgId, coordinator.region, coordinator.percent, coordinator.id, coordinator.commissionEnabled !== false);
  const products = financeData.products || [];
  const placesList = Array.from(new Set(products.map((product) => product.place).filter(Boolean)));

  // Rodiče: děti zapsané na místa kraje → jejich rodičovské profily.
  let parents = [];
  if (placesList.length > 0) {
    const cols = 'id,first_name,last_name,active_course,parent_profile_id,paid_status';
    const [primaryRes, extraRes] = await Promise.all([
      supabase.from('participants').select(cols).in('active_course', placesList),
      supabase.from('participants').select(cols).overlaps('extra_courses', placesList),
    ]);
    if (primaryRes.error) throw primaryRes.error;
    if (extraRes.error) throw extraRes.error;
    const children = new Map();
    for (const row of [...(primaryRes.data || []), ...(extraRes.data || [])]) {
      if (!row.parent_profile_id || children.has(row.id)) continue;
      children.set(row.id, row);
    }
    const parentIds = Array.from(new Set(Array.from(children.values()).map((row) => row.parent_profile_id)));
    if (parentIds.length > 0) {
      // Jen rodiče, kteří jsou členy téhle organizace.
      const [profilesRes, membersRes] = await Promise.all([
        supabase.from('app_profiles').select('id,name').in('id', parentIds),
        supabase.from('organization_members').select('profile_id').eq('org_id', coordinator.orgId).eq('role', 'parent').in('profile_id', parentIds),
      ]);
      if (profilesRes.error) throw profilesRes.error;
      if (membersRes.error) throw membersRes.error;
      const memberSet = new Set((membersRes.data || []).map((row) => row.profile_id));
      const nameById = new Map((profilesRes.data || []).map((row) => [row.id, row.name]));
      const byParent = new Map();
      for (const child of children.values()) {
        if (!memberSet.has(child.parent_profile_id)) continue;
        const entry = byParent.get(child.parent_profile_id) || { id: child.parent_profile_id, name: nameById.get(child.parent_profile_id) || 'Rodič', children: [] };
        entry.children.push({ name: `${child.first_name || ''} ${child.last_name || ''}`.trim(), course: child.active_course || '', unpaid: child.paid_status === 'due' });
        byParent.set(child.parent_profile_id, entry);
      }
      parents = Array.from(byParent.values()).sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    }
  }

  // Trenéři kraje — stejná logika jako v přehledu koordinátora.
  const { data: coachProfiles, error: coachError } = await supabase
    .from('coach_profiles')
    .select('id,org_id,approval_status,assigned_courses,profile_photo_url')
    .eq('approval_status', 'approved');
  if (coachError) throw coachError;
  const regionPlaceSet = new Set(placesList);
  const regionCoachIdSet = new Set();
  for (const product of products) for (const coachId of product.coach_ids || []) regionCoachIdSet.add(coachId);
  for (const coach of coachProfiles || []) {
    if ((coach.org_id || VYS_ORG_ID) !== coordinator.orgId) continue;
    if ((coach.assigned_courses || []).some((course) => regionPlaceSet.has(course))) regionCoachIdSet.add(coach.id);
  }
  for (const record of financeData.attendance || []) if (record.coach_id) regionCoachIdSet.add(record.coach_id);
  const orgCoachIdSet = new Set((coachProfiles || []).filter((coach) => (coach.org_id || VYS_ORG_ID) === coordinator.orgId).map((coach) => coach.id));
  const coachIds = Array.from(regionCoachIdSet).filter((coachId) => orgCoachIdSet.has(coachId));
  let coaches = [];
  if (coachIds.length > 0) {
    const { data: coachRows, error } = await supabase.from('app_profiles').select('id,name').in('id', coachIds);
    if (error) throw error;
    coaches = (coachRows || []).map((row) => {
      const places = new Set();
      for (const product of products) if ((product.coach_ids || []).includes(row.id) && product.place) places.add(product.place);
      return { id: row.id, name: row.name || 'Trenér', places: Array.from(places) };
    }).sort((a, b) => a.name.localeCompare(b.name, 'cs'));
  }

  return { parents, coaches, places: placesList };
}

app.get('/api/coordinator/broadcasts', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  if (!coordinator.permissions.broadcasts) {
    response.json({ disabled: true, parents: [], coaches: [], places: [], history: [] });
    return;
  }
  const recipients = await coordinatorRegionRecipients(coordinator);
  const [parentHistory, coachHistory] = await Promise.all([
    supabase.from('parent_broadcasts').select('id,title,body,audience,recipient_count,created_at').eq('sender_id', coordinator.id).order('created_at', { ascending: false }).limit(30),
    supabase.from('coach_broadcasts').select('id,title,body,audience,recipient_count,created_at').eq('sender_id', coordinator.id).order('created_at', { ascending: false }).limit(30),
  ]);
  if (parentHistory.error) throw parentHistory.error;
  if (coachHistory.error) throw coachHistory.error;
  const history = [
    ...(parentHistory.data || []).map((row) => ({ ...row, target: 'parents' })),
    ...(coachHistory.data || []).map((row) => ({ ...row, target: 'coaches' })),
  ].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  response.json({ disabled: false, ...recipients, history });
}));

app.post('/api/coordinator/broadcasts', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  if (!coordinator.permissions.broadcasts) throw httpError('Posílání zpráv ti admin vypnul.', 403);

  const target = optionalString(request.body.target) === 'coaches' ? 'coaches' : 'parents';
  const title = requiredString(request.body.title, 'title');
  const body = requiredString(request.body.body, 'body');
  const audience = optionalString(request.body.audience) === 'selected' ? 'selected' : 'all';
  const requestedIds = Array.isArray(request.body.recipientIds)
    ? Array.from(new Set(request.body.recipientIds.map((id) => optionalString(id)).filter(Boolean)))
    : [];
  if (requestedIds.length === 0) throw httpError('Vyber aspoň jednoho příjemce.', 400);

  // SECURITY: koordinátor smí psát jen lidem ze svého kraje — každé id se
  // ověří proti seznamu, který server sám sestavil.
  const recipients = await coordinatorRegionRecipients(coordinator);
  const allowed = new Set((target === 'coaches' ? recipients.coaches : recipients.parents).map((row) => row.id));
  const recipientIds = requestedIds.filter((id) => allowed.has(id));
  if (recipientIds.length === 0) throw httpError('Žádný z vybraných příjemců nepatří do tvého kraje.', 403);

  // SMS jen rodičům a na výslovné přání; cizí klub platí z kreditu (ověří se předem).
  const smsAvailable = smsConfigured() && target === 'parents';
  const wantSms = request.body.sendSms === true && smsAvailable;
  const smsTitle = wantSms ? await smsTitleForOrg(coordinator.orgId, title) : title;
  if (wantSms) assertSmsCredit(await smsQuote(coordinator.orgId, recipientIds, smsTitle, body));

  const senderName = coordinator.name ? `${coordinator.name} · koordinátor` : 'Koordinátor kraje';
  const nowIso = new Date().toISOString();
  const broadcastTable = target === 'coaches' ? 'coach_broadcasts' : 'parent_broadcasts';
  const recipientTable = target === 'coaches' ? 'coach_broadcast_recipients' : 'parent_broadcast_recipients';
  const recipientColumn = target === 'coaches' ? 'coach_profile_id' : 'parent_profile_id';

  const { data: broadcast, error: broadcastError } = await supabase
    .from(broadcastTable)
    .insert({ org_id: coordinator.orgId, sender_id: coordinator.id, sender_name: senderName, title, body, audience, recipient_count: recipientIds.length, created_at: nowIso })
    .select('id')
    .single();
  if (broadcastError) throw broadcastError;

  const { error: recipientsError } = await supabase.from(recipientTable).insert(recipientIds.map((id) => ({
    broadcast_id: broadcast.id,
    org_id: coordinator.orgId,
    [recipientColumn]: id,
    title,
    body,
    sender_name: senderName,
    created_at: nowIso,
  })));
  if (recipientsError) throw recipientsError;

  const pushed = await sendExpoPushToProfiles(recipientIds, title, body);

  let smsSent = 0;
  if (wantSms) {
    smsSent = await sendSmsToParents(recipientIds, smsTitle, body, { orgId: coordinator.orgId, sentBy: coordinator.id, label: title });
  }

  response.status(201).json({ ok: true, broadcastId: broadcast.id, recipients: recipientIds.length, pushed, smsSent, smsConfigured: smsAvailable, skipped: requestedIds.length - recipientIds.length });
}));

app.get('/api/coordinator/overview', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role !== 'coordinator') throw httpError('Tahle sekce je pouze pro koordinátora.', 403);
  const { data: coordinatorProfile, error: coordinatorProfileError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id,region,percent,permissions,profile_photo_url,commission_enabled,payout_method')
    .eq('id', profile.id)
    .maybeSingle();
  if (coordinatorProfileError) throw coordinatorProfileError;
  if (!coordinatorProfile) {
    response.json({
      pending: true,
      coordinator: { id: profile.id, name: profile.name, email: profile.email, phone: profile.phone ?? null, profile_photo_url: null, region: null, percent: null, commissionEnabled: true, payoutMethod: null },
      products: [], purchases: [], attendance: [], childAttendance: [], participants: [], invoices: [], payouts: [], contracts: [],
      finance: { revenue: 0, coachCost: 0, invoiceCost: 0, net: 0, percent: 0, commissionEnabled: true, commission: 0, paidOut: 0, owed: 0 },
      coaches: [], tasks: [], requests: [],
    });
    return;
  }
  if (!(await orgModuleEnabled(coordinatorProfile.org_id || VYS_ORG_ID, 'module_coordinators'))) {
    throw httpError('Koordinátoři jsou v tomhle klubu vypnutí. Zapne je admin v Nastavení → Moduly.', 403);
  }
  const coordinator = {
    ...profile,
    orgId: coordinatorProfile.org_id || VYS_ORG_ID,
    region: coordinatorProfile.region,
    percent: coordinatorProfile.percent ?? 30,
    commissionEnabled: coordinatorProfile.commission_enabled !== false,
    payoutMethod: coordinatorProfile.payout_method || 'invoice',
  };
  const permissions = normalizeCoordinatorPermissions(coordinatorProfile.permissions);

  const financeData = await computeRegionFinance(coordinator.orgId, coordinator.region, coordinator.percent, coordinator.id, coordinator.commissionEnabled);

  // U kroužku trénuje i ten, kdo se zapsal sám v aplikaci — koordinátor ho vidí mezi trenéry kroužku.
  // Když seznam selže, přehled kraje se načte aspoň s přiřazenými.
  try {
    const signedCoaches = await signedCoachesByProduct(coordinator.orgId);
    financeData.products = (financeData.products || []).map((product) => ({
      ...product,
      coach_ids: [...(product.coach_ids || []), ...(signedCoaches.get(product.id) || [])],
    }));
  } catch (signedError) {
    console.error('[coordinator/overview] zapsaní trenéři se nenačetli:', signedError?.message || signedError);
  }

  // Smlouvy (DPP/HPP) koordinátora — ať v aplikaci vidí stav a může si stáhnout PDF.
  const { data: contractRows, error: contractsError } = await supabase
    .from('coordinator_contract_files')
    .select('id,kind,year,status,status_changed_at,original_path,original_filename,signed_path,signed_filename,signed_uploaded_at,note,created_at')
    .eq('coordinator_id', coordinator.id)
    .order('created_at', { ascending: false });
  if (contractsError) throw contractsError;

  // Trenéři jen z koordinátorova kraje: přiřazení ke krajskému produktu,
  // s kurzem na místě kraje nebo se zapsanou docházkou v kraji.
  const { data: coachProfiles, error: coachError } = await supabase
    .from('coach_profiles')
    .select('id,org_id,approval_status,assigned_courses,profile_photo_url')
    .eq('approval_status', 'approved');
  if (coachError) throw coachError;
  const regionPlaceSet = new Set((financeData.products || []).map((product) => product.place).filter(Boolean));
  const approvedOrgCoaches = (coachProfiles || []).filter((coach) => (coach.org_id || VYS_ORG_ID) === coordinator.orgId);
  const coachProfileById = new Map(approvedOrgCoaches.map((coach) => [coach.id, coach]));
  const regionCoachIdSet = new Set();
  for (const product of financeData.products || []) {
    for (const coachId of product.coach_ids || []) regionCoachIdSet.add(coachId);
  }
  for (const coach of approvedOrgCoaches) {
    if ((coach.assigned_courses || []).some((course) => regionPlaceSet.has(course))) regionCoachIdSet.add(coach.id);
  }
  for (const record of financeData.attendance || []) {
    if (record.coach_id) regionCoachIdSet.add(record.coach_id);
  }
  const orgCoachIds = Array.from(regionCoachIdSet).filter((coachId) => coachProfileById.has(coachId));

  let coaches = [];
  if (orgCoachIds.length > 0) {
    const [profilesRes, payoutsRes, documentsRes] = await Promise.all([
      supabase.from('app_profiles').select('id,name,email,phone').in('id', orgCoachIds),
      supabase.from('coach_payouts').select('coach_id,hourly_rate,status').in('coach_id', orgCoachIds),
      supabase
        .from('coach_documents')
        .select('coach_id,created_at,document_templates(name,kind)')
        .eq('org_id', coordinator.orgId)
        .in('coach_id', orgCoachIds),
    ]);
    if (profilesRes.error) throw profilesRes.error;
    const payoutByCoach = new Map((payoutsRes.error ? [] : payoutsRes.data || []).map((row) => [row.coach_id, row]));
    const documentsByCoach = new Map();
    for (const doc of documentsRes.error ? [] : documentsRes.data || []) {
      const list = documentsByCoach.get(doc.coach_id) || [];
      list.push({ name: doc.document_templates?.name ?? 'Dokument', kind: doc.document_templates?.kind ?? null, created_at: doc.created_at });
      documentsByCoach.set(doc.coach_id, list);
    }
    coaches = (profilesRes.data || []).map((profileRow) => {
      const places = new Set();
      for (const product of financeData.products || []) {
        if ((product.coach_ids || []).includes(profileRow.id) && product.place) places.add(product.place);
      }
      for (const course of coachProfileById.get(profileRow.id)?.assigned_courses || []) {
        if (regionPlaceSet.has(course)) places.add(course);
      }
      return {
        ...profileRow,
        profile_photo_url: coachProfileById.get(profileRow.id)?.profile_photo_url ?? null,
        hourly_rate: payoutByCoach.get(profileRow.id)?.hourly_rate ?? null,
        payout_status: payoutByCoach.get(profileRow.id)?.status ?? null,
        documents: documentsByCoach.get(profileRow.id) || [],
        places: Array.from(places),
      };
    });
  }

  const { data: tasks, error: tasksError } = await supabase
    .from('coordinator_tasks')
    .select('id,title,done,due_date,created_at,city,phase,template_key')
    .eq('coordinator_id', coordinator.id)
    .order('created_at', { ascending: false });
  if (tasksError) throw tasksError;

  const { data: requests, error: requestsError } = await supabase
    .from('coordinator_product_requests')
    .select('id,payload,status,admin_note,created_at,resolved_at')
    .eq('coordinator_id', coordinator.id)
    .order('created_at', { ascending: false });
  if (requestsError) throw requestsError;

  // Denní zástupy/absence ve sdíleném kalendáři tréninků (stejná tabulka jako admin).
  let trainingOverrides = [];
  const regionProductIds = (financeData.products || []).map((product) => product.id);
  if (regionProductIds.length > 0) {
    const { data: overrideRows, error: overridesError } = await supabase
      .from('shared_training_overrides')
      .select('id,product_id,occurrence_date,coach_id,action')
      .in('product_id', regionProductIds);
    if (overridesError) throw overridesError;
    trainingOverrides = overrideRows || [];
  }

  // Mapa měst — musí se spočítat před ořezem níž (potřebuje částky), oprávnění
  // si hlídá sama. Když selže, přehled kraje se i tak načte.
  let regionLocations = { locations: [], missingPinCount: 0 };
  try {
    regionLocations = await buildRegionLocations({ orgId: coordinator.orgId, financeData, coaches, permissions });
  } catch (locationsError) {
    console.error('[coordinator/overview] mapa měst se nespočítala:', locationsError?.message || locationsError);
  }
  delete financeData.rentLessons;

  // Ořez dat podle oprávnění — citlivé údaje nesmí opustit server.
  if (!permissions.finance) {
    financeData.finance = { revenue: 0, coachCost: 0, invoiceCost: 0, net: 0, percent: 0, commissionEnabled: coordinator.commissionEnabled, commission: 0, paidOut: 0, owed: 0 };
    financeData.monthly = [];
    financeData.purchases = (financeData.purchases || []).map((purchase) => ({ ...purchase, amount: null }));
    financeData.invoices = [];
    financeData.payouts = [];
    financeData.attendance = (financeData.attendance || []).map((record) => ({ ...record, amount: null }));
    financeData.products = (financeData.products || []).map((product) => ({ ...product, price: null, price_label: null }));
    financeData.participants = (financeData.participants || []).map((participant) => ({ ...participant, paid_status: null }));
  }
  if (!permissions.children_data) {
    financeData.participants = (financeData.participants || []).map((participant) => ({
      ...participant,
      parent_name: null,
      parent_phone: null,
      emergency_phone: null,
      departure_mode: null,
      arrival_mode: null,
      allergies: null,
      health_limits: null,
    }));
  }
  if (!permissions.coach_data) {
    coaches = coaches.map((coach) => ({ ...coach, email: null, phone: null, hourly_rate: null, documents: [] }));
  }

  response.json({
    coordinator: {
      id: coordinator.id,
      name: coordinator.name,
      email: coordinator.email,
      phone: coordinator.phone ?? null,
      profile_photo_url: coordinatorProfile.profile_photo_url ?? null,
      region: coordinator.region,
      percent: coordinator.percent,
      commissionEnabled: coordinator.commissionEnabled,
      payoutMethod: coordinator.payoutMethod,
    },
    permissions,
    ...financeData,
    contracts: contractRows || [],
    coaches,
    tasks: tasks || [],
    requests: requests || [],
    trainingOverrides,
    locations: regionLocations.locations,
    locationsMissingPins: regionLocations.missingPinCount,
  });
}));

// Podepsaný odkaz na soubor k městu z mapy koordinátora: smlouva s halou
// (product_admin_info) nebo faktura přiřazená k hale. Jen pro kraj koordinátora
// a jen s oprávněním Finance.
// Dokumenty jednoho dítěte pro koordinátora — stejný pohled, jaký má admin v detailu
// účastníka: znění dokumentu ve chvíli podpisu, vyplněné údaje a kdo a kdy podepsal.
// Jen děti z jeho kraje a jen s oprávněním „údaje dětí". IP adresu podpisu neposíláme —
// k ověření, že je podepsáno, ji koordinátor nepotřebuje (zůstává jen adminovi).
app.get('/api/coordinator/participants/:id/documents', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role !== 'coordinator') throw httpError('Tahle sekce je pouze pro koordinátora.', 403);
  const { data: coordinatorProfile, error: coordinatorProfileError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id,region,percent,permissions,commission_enabled')
    .eq('id', profile.id)
    .maybeSingle();
  if (coordinatorProfileError) throw coordinatorProfileError;
  if (!coordinatorProfile) throw httpError('Koordinátor ještě nemá přiřazený kraj.', 403);
  if (!(await orgModuleEnabled(coordinatorProfile.org_id || VYS_ORG_ID, 'module_coordinators'))) {
    throw httpError('Koordinátoři jsou v tomhle klubu vypnutí. Zapne je admin v Nastavení → Moduly.', 403);
  }
  const permissions = normalizeCoordinatorPermissions(coordinatorProfile.permissions);
  if (!permissions.children_data) throw httpError('Údaje dětí ti organizace nezpřístupnila.', 403);

  const participantId = String(request.params.id || '').trim();
  if (!participantId) throw httpError('Chybí účastník.', 400);
  const orgId = coordinatorProfile.org_id || VYS_ORG_ID;
  const financeData = await computeRegionFinance(orgId, coordinatorProfile.region, coordinatorProfile.percent ?? 30, coordinatorProfile.id, coordinatorProfile.commission_enabled !== false);
  if (!(financeData.participants || []).some((participant) => participant.id === participantId)) {
    throw httpError('Tohle dítě nepatří do tvého kraje.', 403);
  }

  const { data: rows, error: documentsError } = await supabase
    .from('course_documents')
    .select('id,title,kind,status,activity_type,course_place,parent_name,signed_at,signed_at_text,signed_by_role,version,payload,template_snapshot,updated_at_text,updated_at')
    .eq('participant_id', participantId)
    .is('superseded_by', null)
    .order('updated_at', { ascending: false });
  if (documentsError) throw documentsError;

  response.json({
    documents: (rows || []).map((row) => ({
      id: row.id,
      title: row.title || 'Dokument',
      status: row.status || 'missing',
      activityType: row.activity_type || null,
      coursePlace: row.course_place || null,
      parentName: row.parent_name || null,
      signedAt: row.signed_at || null,
      signedAtText: row.signed_at_text || row.updated_at_text || null,
      signedByRole: row.signed_by_role || null,
      version: Number(row.version) || 1,
      payload: row.payload && typeof row.payload === 'object' ? row.payload : null,
      templateSnapshot: row.template_snapshot && typeof row.template_snapshot === 'object' ? row.template_snapshot : null,
    })),
  });
}));

app.get('/api/coordinator/location-file-url', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  if (coordinator.permissions.finance === false) throw httpError('K souborům kraje nemáš přístup.', 403);

  const { data: regionProducts, error: regionProductsError } = await supabase
    .from('products')
    .select('id,place')
    .eq('org_id', coordinator.orgId)
    .eq('region', coordinator.region);
  if (regionProductsError) throw regionProductsError;

  const kind = optionalString(request.query.kind);
  if (kind === 'invoice') {
    const id = requiredString(request.query.id, 'id');
    const { data: invoice, error } = await supabase
      .from('invoices')
      .select('id,org_id,file_url,gym_place')
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    const placeKeys = new Set((regionProducts || []).map((product) => locationTextKey(product.place)).filter(Boolean));
    if (!invoice || invoice.org_id !== coordinator.orgId || !invoice.file_url || !placeKeys.has(locationTextKey(invoice.gym_place))) {
      throw httpError('Faktura nenalezena.', 404);
    }
    const { data: signed, error: signError } = await supabase.storage.from('invoices').createSignedUrl(invoice.file_url, 300);
    if (signError) throw signError;
    response.json({ url: signed.signedUrl });
    return;
  }

  const productId = requiredString(request.query.productId, 'productId');
  const path = requiredString(request.query.path, 'path');
  if (!(regionProducts || []).some((product) => product.id === productId)) throw httpError('Smlouva nenalezena.', 404);
  const { data: info, error: infoError } = await supabase
    .from('product_admin_info')
    .select('contracts')
    .eq('product_id', productId)
    .eq('org_id', coordinator.orgId)
    .maybeSingle();
  if (infoError) throw infoError;
  if (!sanitizeProductContracts(info?.contracts).some((contract) => contract.path === path)) throw httpError('Smlouva nenalezena.', 404);
  const { data: signed, error: signError } = await supabase.storage.from(PRODUCT_CONTRACTS_BUCKET).createSignedUrl(path, 300);
  if (signError) throw signError;
  response.json({ url: signed.signedUrl });
}));

// Podepsaný odkaz na PDF smlouvy koordinátora (originál i podepsaná verze).
app.get('/api/coordinator/contracts/:id/url', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const id = requiredString(request.params.id, 'contract id');
  const variant = optionalString(request.query.variant) === 'signed' ? 'signed_path' : 'original_path';

  const { data: row, error } = await supabase
    .from('coordinator_contract_files')
    .select('id,coordinator_id,original_path,signed_path')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  if (!row || row.coordinator_id !== coordinator.id) throw httpError('Smlouva nenalezena.', 404);
  const path = row[variant];
  if (!path) throw httpError('Soubor smlouvy zatím není nahraný.', 404);

  const { data: signed, error: signError } = await supabase.storage.from('dpp-files').createSignedUrl(path, 300);
  if (signError) throw signError;
  response.json({ url: signed.signedUrl });
}));

// Koordinátor si může upravit vlastní profil (jméno, telefon, profilovou fotku).
app.patch('/api/coordinator/profile', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role !== 'coordinator') throw httpError('Tahle sekce je pouze pro koordinátora.', 403);

  const patch = {};
  if (typeof request.body.name === 'string' && request.body.name.trim()) patch.name = request.body.name.trim();
  if (typeof request.body.phone === 'string') patch.phone = request.body.phone.trim() || null;
  if (Object.keys(patch).length > 0) {
    const { error } = await supabase.from('app_profiles').update(patch).eq('id', profile.id);
    if (error) throw error;
  }

  if (typeof request.body.profilePhotoUrl === 'string' && request.body.profilePhotoUrl) {
    const { error } = await supabase
      .from('coordinator_profiles')
      .update({ profile_photo_url: request.body.profilePhotoUrl })
      .eq('id', profile.id);
    if (error) throw error;
  }

  response.json({ ok: true });
}));

// ─── AI průzkum města ────────────────────────────────────────────────────────
// Koordinátor si nechá zmapovat město (obyvatelstvo, školy, konkurence) přes
// Claude s webovým vyhledáváním. Měsíční limit per organizace drží náklady na
// uzdě; funkci zapíná org flag coordinator_city_research (cizí orgy vypnuto).
const CITY_RESEARCH_MONTHLY_LIMIT = 10;

async function cityResearchUsage(orgId) {
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const { count, error } = await supabase
    .from('city_research_reports')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', orgId)
    .gte('created_at', monthStart.toISOString());
  if (error) throw error;
  return { used: count || 0, limit: CITY_RESEARCH_MONTHLY_LIMIT };
}

app.get('/api/coordinator/city-research', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const flags = await orgFeatureFlags(coordinator.orgId);
  if (flags.coordinator_city_research !== true) {
    response.json({ enabled: false, report: null, usage: null });
    return;
  }
  const city = requiredString(request.query.city, 'město');
  const [{ data: rows, error }, usage] = await Promise.all([
    supabase
      .from('city_research_reports')
      .select('id,city,report,created_at')
      .eq('org_id', coordinator.orgId)
      .ilike('city', city)
      .order('created_at', { ascending: false })
      .limit(1),
    cityResearchUsage(coordinator.orgId),
  ]);
  if (error) throw error;
  response.json({ enabled: true, report: rows?.[0] ?? null, usage });
}));

app.post('/api/coordinator/city-research', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const flags = await orgFeatureFlags(coordinator.orgId);
  if (flags.coordinator_city_research !== true) throw httpError('AI průzkum města není pro tvou organizaci zapnutý.', 403);
  if (!anthropicApiKey) throw httpError('AI průzkum není na serveru nakonfigurovaný.', 503);
  const city = requiredString(request.body.city, 'město').slice(0, 60);

  const usage = await cityResearchUsage(coordinator.orgId);
  if (usage.used >= usage.limit) {
    throw httpError(`Měsíční limit ${usage.limit} průzkumů je vyčerpaný. Další se odemknou začátkem příštího měsíce.`, 429);
  }

  const systemPrompt = `Jsi analytik trhu dětských sportovních kroužků v Česku. Uživatel zvažuje otevření parkourového kroužku pro děti 6–14 let v zadaném městě a potřebuje stručný průzkum, aby se rozhodl.

Vyhledej aktuální informace na webu a napiš report ČESKY, stručně v odrážkách — žádné dlouhé odstavce ani úvodní věty. Formát: prostý text bez markdownu (žádné hvězdičky ani mřížky), názvy sekcí na samostatném řádku VELKÝMI PÍSMENY, odrážky začínej pomlčkou. Přesně tyhle sekce v tomhle pořadí:

VERDIKT — jediný řádek: ANO / OPATRNĚ / NE a jedna věta proč.
KLÍČOVÁ ČÍSLA — 3 až 5 odrážek ve tvaru "- Popisek: hodnota" (obyvatelé města, odhad dětí 6–14 let, počet konkurenčních kroužků, běžná cena konkurence…). Hodnota krátká, ať se vejde do dlaždice.
OBYVATELSTVO — max 3 odrážky: město + spádové obce, odhad dětí 6–14 let (hledej data ČSÚ).
ŠKOLY A TĚLOCVIČNY — max 4 odrážky: ZŠ s tělocvičnou, sportovní haly, TJ Sokol; kde by šlo trénovat.
KONKURENCE — max 5 odrážek: parkour, gymnastika a pohybové kroužky ve městě a okolí; kdo, co, za kolik.
ZÁVĚR — max 4 odrážky: potenciál (kolik dětí reálně připadá v úvahu), hlavní rizika, doporučený další krok.

Každá odrážka max 140 znaků. U klíčových čísel uveď v závorce zdroj (jen doménu). Co nedohledáš, přiznej — nic si nevymýšlej. Celkově max 300 slov.`;

  const anthropicResponse = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': anthropicApiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 3000,
      system: systemPrompt,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 6 }],
      messages: [{
        role: 'user',
        content: `Město: ${city}${coordinator.region ? ` (${coordinator.region})` : ''}. Kontext: permanentka 2 190 Kč / 10 vstupů, tréninky ve všední dny odpoledne v tělocvičnách ZŠ, skupiny do 20 dětí.`,
      }],
    }),
  });
  if (!anthropicResponse.ok) {
    const detail = await anthropicResponse.text().catch(() => '');
    console.error('City research API error:', anthropicResponse.status, detail.slice(0, 400));
    throw httpError('Průzkum se nepodařilo vygenerovat, zkus to za chvíli.', 502);
  }
  const result = await anthropicResponse.json();
  const reportText = (result.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (!reportText) throw httpError('Průzkum se nepodařilo vygenerovat, zkus to za chvíli.', 502);

  const { data: saved, error: saveError } = await supabase
    .from('city_research_reports')
    .insert({ org_id: coordinator.orgId, coordinator_id: coordinator.id, city, report: reportText })
    .select('id,city,report,created_at')
    .single();
  if (saveError) throw saveError;

  response.status(201).json({ enabled: true, report: saved, usage: { used: usage.used + 1, limit: usage.limit } });
}));

// Koordinátor smaže chybný zápis docházky trenéra (oprávnění delete_coach_attendance,
// admin ho přepíná v kartě koordinátora). Po smazání se přepočítá podklad výplaty
// stejně, jako to dělá admin v dashboardu.
app.delete('/api/coordinator/coach-attendance/:id', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  if (coordinator.permissions.delete_coach_attendance === false) {
    throw httpError('Mazání docházky trenérů ti admin vypnul.', 403);
  }
  const recordId = requiredString(request.params.id, 'record id');

  const { data: record, error } = await supabase
    .from('coach_attendance_records')
    .select('id,coach_id')
    .eq('id', recordId)
    .maybeSingle();
  if (error) throw error;
  if (!record) throw httpError('Záznam docházky nenalezen.', 404);

  const { data: coachProfile } = await supabase
    .from('coach_profiles')
    .select('org_id')
    .eq('id', record.coach_id)
    .maybeSingle();
  if ((coachProfile?.org_id || VYS_ORG_ID) !== coordinator.orgId) {
    throw httpError('Záznam nepatří k tvé organizaci.', 403);
  }

  const { error: deleteError } = await supabase.from('coach_attendance_records').delete().eq('id', recordId);
  if (deleteError) throw deleteError;

  const { data: rest } = await supabase
    .from('coach_attendance_records')
    .select('duration_hours,amount')
    .eq('coach_id', record.coach_id);
  const remaining = rest || [];
  const loggedHours = remaining.reduce((sum, row) => sum + (Number(row.duration_hours) || 0), 0);
  const baseAmount = remaining.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
  await supabase
    .from('coach_payouts')
    .update({ logged_hours: loggedHours, base_amount: baseAmount, updated_at: new Date().toISOString() })
    .eq('coach_id', record.coach_id);

  response.json({ ok: true, coachId: record.coach_id, loggedHours, baseAmount });
}));

// ─── Plán rozjezdu nového města ──────────────────────────────────────────────
// Osvědčený postup (sepsal koordinátor Pavel Novák, říjen 2026) jako živý
// checklist v Úkolníčku: 6 fází od průzkumu trhu po vyhodnocení. Appka k
// jednotlivým krokům ukazuje nápovědu a odkazy podle template_key.
const NEW_CITY_PLAN_TEMPLATE = [
  { phase: 1, key: 'research_city', title: 'Zmapovat město a spádové obce' },
  { phase: 1, key: 'research_competition', title: 'Zjistit konkurenci — co už ve městě funguje' },
  { phase: 1, key: 'research_ad_test', title: 'Ověřit zájem rodičů reklamou' },
  { phase: 2, key: 'venue_contact', title: 'Oslovit školy, Sokol a sportovní haly' },
  { phase: 2, key: 'venue_terms', title: 'Domluvit cenu, termíny a nářadí' },
  { phase: 2, key: 'venue_contract', title: 'Poslat smlouvu s tělocvičnou adminovi' },
  { phase: 2, key: 'venue_flyers_deal', title: 'Domluvit letáky do škol a družin' },
  { phase: 3, key: 'coach_find', title: 'Najít trenéry v místě' },
  { phase: 3, key: 'coach_training', title: 'Proškolit trenéry' },
  { phase: 3, key: 'coach_schedule', title: 'Sestavit rozvrh a přiřadit trenéry' },
  { phase: 4, key: 'launch_proposal', title: 'Navrhnout kroužek v aplikaci (sběr zájmu)' },
  { phase: 4, key: 'launch_flyers', title: 'Vytisknout a roznést letáky' },
  { phase: 4, key: 'launch_capacity', title: 'Hlídat naplněnost skupin' },
  { phase: 5, key: 'open_demo', title: 'Uspořádat ukázkovou lekci zdarma' },
  { phase: 5, key: 'open_parents', title: 'Odpovídat rodičům na dotazy' },
  { phase: 5, key: 'open_quality', title: 'Navštívit první tréninky osobně' },
  { phase: 6, key: 'eval_profit', title: 'Spočítat rentabilitu skupiny' },
  { phase: 6, key: 'eval_feedback', title: 'Posbírat zpětnou vazbu a upravit časy' },
];

app.post('/api/coordinator/tasks/city-plan', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const city = requiredString(request.body.city, 'město').slice(0, 60);

  const { data: existing, error: existingError } = await supabase
    .from('coordinator_tasks')
    .select('id')
    .eq('coordinator_id', coordinator.id)
    .eq('city', city)
    .limit(1);
  if (existingError) throw existingError;
  if (existing && existing.length > 0) throw httpError(`Plán pro město ${city} už máš založený.`, 409);

  const rows = NEW_CITY_PLAN_TEMPLATE.map((item) => ({
    coordinator_id: coordinator.id,
    org_id: coordinator.orgId,
    title: item.title,
    city,
    phase: item.phase,
    template_key: item.key,
  }));
  const { data, error } = await supabase
    .from('coordinator_tasks')
    .insert(rows)
    .select('id,title,done,due_date,created_at,city,phase,template_key');
  if (error) throw error;
  response.status(201).json({ tasks: data || [] });
}));

app.delete('/api/coordinator/tasks/city-plan', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const city = requiredString(request.query.city, 'město');
  const { error } = await supabase
    .from('coordinator_tasks')
    .delete()
    .eq('coordinator_id', coordinator.id)
    .eq('city', city);
  if (error) throw error;
  response.json({ ok: true });
}));

app.post('/api/coordinator/tasks', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const title = requiredString(request.body.title, 'úkol');
  const { data, error } = await supabase
    .from('coordinator_tasks')
    .insert({ coordinator_id: coordinator.id, org_id: coordinator.orgId, title, due_date: optionalString(request.body.dueDate) })
    .select('id,title,done,due_date,created_at,city,phase,template_key')
    .single();
  if (error) throw error;
  response.status(201).json({ task: data });
}));

app.patch('/api/coordinator/tasks/:id', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const id = requiredString(request.params.id, 'task id');
  const patch = {};
  if (typeof request.body.done === 'boolean') patch.done = request.body.done;
  if (typeof request.body.title === 'string' && request.body.title.trim()) patch.title = request.body.title.trim();
  const { data, error } = await supabase
    .from('coordinator_tasks')
    .update(patch)
    .eq('id', id)
    .eq('coordinator_id', coordinator.id)
    .select('id,title,done,due_date,created_at,city,phase,template_key')
    .single();
  if (error) throw error;
  response.json({ task: data });
}));

app.delete('/api/coordinator/tasks/:id', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const id = requiredString(request.params.id, 'task id');
  const { error } = await supabase.from('coordinator_tasks').delete().eq('id', id).eq('coordinator_id', coordinator.id);
  if (error) throw error;
  response.json({ ok: true });
}));

// Koordinátor může zapsat trénink trenérovi na kroužku svého kraje (jako admin).
// Funkci admin vypíná per-koordinátor v jeho oprávněních (coordinator_profiles.permissions).
app.post('/api/coordinator/attendance', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  if (coordinator.permissions.forgotten_attendance === false) {
    throw httpError('Zápis zapomenuté docházky máš vypnutý — ozvi se adminovi.', 403);
  }
  const coachId = requiredString(request.body.coachId, 'coachId');
  const place = requiredString(request.body.place, 'place');
  // Datum se ukládá vždy ve tvaru „20. 11. 2026", ať se pozná už zapsaný den.
  const requested = czechDateParts(optionalString(request.body.dateText) ?? new Date().toLocaleDateString('cs-CZ'));
  if (!requested || requested.month < 1 || requested.month > 12 || requested.day < 1 || requested.day > 31) {
    throw httpError('Datum zadej ve tvaru 20. 11. 2026.', 400);
  }
  if (new Date(requested.year, requested.month - 1, requested.day).getTime() > Date.now()) {
    throw httpError('Trénink v budoucnu zapsat nejde.', 400);
  }
  const dateText = `${requested.day}. ${requested.month}. ${requested.year}`;
  const durationHours = Number(request.body.durationHours);
  if (!Number.isFinite(durationHours) || durationHours <= 0) throw httpError('Vyplň počet hodin.', 400);

  // Stejný den a místo už trenér zapsané má → nezapisovat podruhé (dvojitá
  // odměna). Další lekci navíc musí koordinátor výslovně potvrdit (`extra`).
  const sameDay = await coachRecordsOnDay(coachId, place, requested);
  if (sameDay.length > 0 && request.body.extra !== true) {
    const loggedHours = sameDay.reduce((sum, record) => sum + (Number(record.duration_hours) || 0), 0);
    throw httpError(`Trenér už má ${dateText} na tomto místě zapsáno ${String(loggedHours).replace('.', ',')} h. Podruhé ho nezapisuji — pokud jde o další lekci navíc, potvrď zápis znovu.`, 409);
  }

  // Odměnu NEBERE z požadavku — koordinátor ji měnit nesmí (to umí jen admin).
  const hourlyRate = await coachHourlyRate(coachId, coordinator.orgId);
  const amount = Math.round(hourlyRate * durationHours);

  const { data: regionProducts, error: regionProductsError } = await supabase
    .from('products')
    .select('place')
    .eq('org_id', coordinator.orgId)
    .eq('region', coordinator.region);
  if (regionProductsError) throw regionProductsError;
  if (!(regionProducts || []).some((product) => product.place === place)) {
    throw httpError('Tohle místo nepatří do tvého kraje.', 403);
  }

  const row = {
    id: `coord-att-${coordinator.id.slice(0, 8)}-${Date.now()}`,
    coach_id: coachId,
    session_id: null,
    date_text: dateText,
    place,
    status: 'Zapsáno koordinátorem',
    present: true,
    duration_hours: durationHours,
    hourly_rate: Math.round(hourlyRate),
    amount,
    org_id: coordinator.orgId,
  };
  const { data, error } = await supabase.from('coach_attendance_records').insert(row).select().single();
  if (error) throw error;
  response.status(201).json({ attendance: data });
}));

// Koordinátor smí u krajského produktu měnit jen přiřazení trenérů.
app.post('/api/coordinator/products/:id/coaches', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const productId = requiredString(request.params.id, 'product id');
  const coachIds = coachIdList(request.body.coachIds);
  if (!coachIds) throw httpError('coachIds musí být pole.', 400);

  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id,org_id,region,coach_ids')
    .eq('id', productId)
    .maybeSingle();
  if (productError) throw productError;
  if (!product || (product.org_id || VYS_ORG_ID) !== coordinator.orgId || product.region !== coordinator.region) {
    throw httpError('Tento produkt nepatří do tvého kraje.', 403);
  }

  let before = coachIdList(request.body.previousCoachIds);
  // Starší appka pošle jen nový seznam, v kalendáři navíc nejvýš dva trenéry. Jedno ťuknutí je
  // jedna změna, proto se podle neúplného seznamu nikdy neodebere víc než jeden trenér.
  const oneRemoval = !before;
  if (!before) before = [...(product.coach_ids || []), ...((await signedCoachesByProduct(coordinator.orgId)).get(productId) || [])];
  response.json({ ok: true, coachIds: await changeProductCoaches(productId, { before, after: coachIds, oneRemoval }) });
}));

// Nepovinné kontaktní údaje k tělocvičně — může doplnit i koordinátor.
app.post('/api/coordinator/products/:id/gym-contact', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const productId = requiredString(request.params.id, 'product id');
  const raw = request.body.gymContact;
  if (raw != null && typeof raw !== 'string') throw httpError('gymContact musí být text.', 400);
  const gymContact = raw && raw.trim().length > 0 ? raw.trim().slice(0, 1000) : null;

  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id,org_id,region')
    .eq('id', productId)
    .maybeSingle();
  if (productError) throw productError;
  if (!product || (product.org_id || VYS_ORG_ID) !== coordinator.orgId || product.region !== coordinator.region) {
    throw httpError('Tento produkt nepatří do tvého kraje.', 403);
  }

  const { error } = await supabase.from('products').update({ gym_contact: gymContact }).eq('id', productId);
  if (error) throw error;
  response.json({ ok: true, gymContact });
}));

// Koordinátor přejmenuje kroužek — název je to, co rodiče vidí na webu,
// takže typicky nahradí obecné „Parkour kroužek" názvem školy.
app.post('/api/coordinator/products/:id/title', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const productId = requiredString(request.params.id, 'product id');
  const title = requiredString(request.body.title, 'title').trim().slice(0, 120);
  if (title.length < 2) throw httpError('Název musí mít aspoň 2 znaky.', 400);

  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id,org_id,region')
    .eq('id', productId)
    .maybeSingle();
  if (productError) throw productError;
  if (!product || (product.org_id || VYS_ORG_ID) !== coordinator.orgId || product.region !== coordinator.region) {
    throw httpError('Tento produkt nepatří do tvého kraje.', 403);
  }

  const { error } = await supabase.from('products').update({ title }).eq('id', productId);
  if (error) throw error;
  response.json({ ok: true, title });
}));

// Denní zástup/absence v kalendáři tréninků — nemění stálé týdenní obsazení.
// action 'add'/'remove' zapíše override pro daný den, 'clear' ho zase smaže.
app.post('/api/coordinator/products/:id/training-override', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const productId = requiredString(request.params.id, 'product id');
  const occurrenceDate = requiredString(request.body.occurrenceDate, 'occurrenceDate');
  const coachId = requiredString(request.body.coachId, 'coachId');
  const action = request.body.action;
  if (!['add', 'remove', 'clear'].includes(action)) throw httpError("action musí být 'add', 'remove' nebo 'clear'.", 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurrenceDate)) throw httpError('occurrenceDate musí být ve formátu YYYY-MM-DD.', 400);

  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id,org_id,region')
    .eq('id', productId)
    .maybeSingle();
  if (productError) throw productError;
  if (!product || (product.org_id || VYS_ORG_ID) !== coordinator.orgId || product.region !== coordinator.region) {
    throw httpError('Tento produkt nepatří do tvého kraje.', 403);
  }

  if (action === 'clear') {
    const { error } = await supabase
      .from('shared_training_overrides')
      .delete()
      .eq('product_id', productId)
      .eq('occurrence_date', occurrenceDate)
      .eq('coach_id', coachId);
    if (error) throw error;
  } else {
    const { error } = await supabase.from('shared_training_overrides').upsert(
      { org_id: coordinator.orgId, product_id: productId, occurrence_date: occurrenceDate, coach_id: coachId, action },
      { onConflict: 'product_id,occurrence_date,coach_id' },
    );
    if (error) throw error;
  }
  response.json({ ok: true });
}));

// Zájemci o kroužky v testovacím režimu — koordinátor vidí jen svůj kraj.
app.get('/api/coordinator/product-interests', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const { data: products, error: productsError } = await supabase
    .from('products')
    .select('id')
    .eq('org_id', coordinator.orgId)
    .eq('region', coordinator.region);
  if (productsError) throw productsError;
  const ids = (products || []).map((row) => row.id);
  if (ids.length === 0) return response.json({ interests: [] });
  const { data, error } = await supabase
    .from('product_interests')
    .select('id,product_id,first_name,last_name,email,phone,source,created_at')
    .in('product_id', ids)
    .order('created_at', { ascending: false });
  if (error) throw error;
  response.json({ interests: data || [] });
}));

app.post('/api/coordinator/products/:id/launch', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const productId = requiredString(request.params.id, 'product id');
  const ids = await launchInterestProduct({ orgId: coordinator.orgId, region: coordinator.region }, productId);
  response.json({ ok: true, ids });
}));

// Návrh produktu / ceny — schvaluje admin. Ceny kroužků (10/15 vstupů) jsou
// fixní a nastavuje je admin, koordinátor posílá jen návrh nákladů.
app.post('/api/coordinator/product-requests', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const payload = request.body.payload;
  if (!payload || typeof payload !== 'object') throw httpError('Chybí návrh produktu.', 400);
  requiredString(payload.title, 'název');
  requiredString(payload.city, 'město');

  // Žádost o průzkum zájmu Meta reklamou: ze zadání se pak (v chatu Marketing)
  // připraví příspěvek a z něj reklama. Tlačítko samo nic NESPOUŠTÍ — adminovi
  // jen odejde e-mail se zadáním, útratu schvaluje on. Jen pro Team VYS,
  // reklamní účet i proces patří Davidovi.
  const metaAdTest = payload.metaAdTest === true;
  if (metaAdTest) {
    if (coordinator.orgId !== VYS_ORG_ID) throw httpError('Průzkum přes Meta reklamu je dostupný jen pro Team VYS.', 403);
    if (!coordinator.permissions.meta_ad_requests) throw httpError('Průzkumy přes reklamu ti admin nepovolil.', 403);
    requiredString(payload.venue, 'tělocvična');
    requiredString(payload.proposedSchedule, 'navrhovaný den a čas');
    if (!payload.ageFrom && !payload.ageTo) throw httpError('Vyplň věk dětí — bez něj nejde reklama zacílit.', 400);
  }

  const { data, error } = await supabase
    .from('coordinator_product_requests')
    .insert({
      coordinator_id: coordinator.id,
      coordinator_name: coordinator.name,
      org_id: coordinator.orgId,
      region: coordinator.region,
      payload,
    })
    .select('id,payload,status,admin_note,created_at,resolved_at')
    .single();
  if (error) throw error;

  if (metaAdTest) {
    try {
      await sendMetaAdTestEmail(coordinator, payload);
    } catch (mailError) {
      // Návrh je uložený; e-mail je best-effort (admin ho uvidí i v adminu).
      console.error('Meta ad test email failed:', mailError?.message || mailError);
    }
  }

  response.status(201).json({ request: data });
}));

// Zadání testovací reklamy pro admina — všechno, co potřebuje k postavení
// kampaně, bez doptávání: město, tělocvična, den a čas, věk, poznámka
// a e-mail koordinátora (na ten se pak sdílí tabulka s leady).
async function sendMetaAdTestEmail(coordinator, payload) {
  const emailer = paymentEmailer();
  if (!emailer) {
    console.info('Meta ad test email skipped: SMTP is not configured.');
    return;
  }
  const { data: admins, error } = await supabase
    .from('app_profiles')
    .select('email')
    .eq('role', 'admin')
    .eq('org_id', coordinator.orgId);
  if (error) throw error;
  const recipients = (admins || []).map((row) => row.email).filter(Boolean);
  if (recipients.length === 0) return;

  const age = [payload.ageFrom, payload.ageTo].filter(Boolean).join('–');
  const brand = await emailBrandForOrg(coordinator.orgId);
  const html = brandEmailHtml({
    brand,
    heading: `Žádost o průzkum zájmu: ${escapeHtml(payload.city)} 🎯`,
    intro: `Koordinátor <b>${escapeHtml(coordinator.name || coordinator.email || 'bez jména')}</b> žádá o průzkum zájmu o nový kroužek přes Meta reklamu (cca 500 Kč/týden). Návrh zároveň čeká na schválení v adminu — po schválení sbírá zájemce v režimu sběru zájmu.`,
    rows: [
      ['Město', payload.city],
      ['Tělocvična (plán)', payload.venue || '—'],
      ['Den a čas', payload.proposedSchedule || '—'],
      ['Věk dětí', age ? `${age} let` : '—'],
      ['Název kroužku', payload.title],
      payload.capacityTotal ? ['Kapacita', String(payload.capacityTotal)] : null,
      ['Poznámka koordinátora', payload.note || '—'],
      ['Kraj', coordinator.region || '—'],
      ['Koordinátor', `${coordinator.name || '—'} · ${coordinator.email || '—'}${coordinator.phone ? ` · ${coordinator.phone}` : ''}`],
    ],
    extraHtml: `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3F3A52">Další krok: v chatu <b>Marketing</b> nech z tohoto zadání vygenerovat příspěvek a z něj reklamu s rychlým formulářem; tabulku leadů pro město pak nasdílej na <b>${escapeHtml(coordinator.email || 'e-mail koordinátora')}</b>. Spuštění je na tobě — tenhle e-mail nic neutrácí.</p>`,
    outro: 'Zadání přišlo z aplikace, sekce Návrhy.',
  });

  await emailer.sendMail({
    ...emailSenderFor(brand),
    to: recipients,
    subject: `🎯 Průzkum zájmu přes Metu — ${payload.city} (${coordinator.name || 'koordinátor'})`,
    html,
  });
}

app.post('/api/coordinator/invoices/upload-url', asyncRoute(async (request, response) => {
  requireServices();
  await requireCoordinator(request);
  const filename = optionalString(request.body.filename) || 'invoice.pdf';
  const path = `${Date.now()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const { data, error } = await supabase.storage.from('invoices').createSignedUploadUrl(path);
  if (error) throw error;
  response.json({ signedUrl: data.signedUrl, path: data.path });
}));

app.post('/api/coordinator/invoices', asyncRoute(async (request, response) => {
  requireServices();
  const coordinator = await requireCoordinator(request);
  const invoice = request.body.invoice || {};
  const amount = Math.round(Number(invoice.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Částka faktury musí být větší než 0.');

  const row = {
    dodavatel: optionalString(invoice.supplier) || coordinator.name || 'Koordinátor',
    castka: String(amount),
    mena: 'CZK',
    datum_vystaveni: optionalString(invoice.issuedAt) || todayIsoDate(),
    datum_splatnosti: optionalString(invoice.dueAt),
    cislo_faktury: optionalString(invoice.number),
    popis: optionalString(invoice.description) || `Faktura koordinátora (${coordinator.region})`,
    kategorie: optionalString(invoice.category) || 'Koordinátor',
    file_url: optionalString(invoice.fileUrl),
    zaplaceno: false,
    odeslal: coordinator.name || coordinator.email,
    zdroj: 'koordinator',
    coordinator_id: coordinator.id,
    region: coordinator.region,
    org_id: coordinator.orgId,
    prijato: false,
    // Vazba na měsíc provize — admin fakturu uvidí v tabulce Platby po měsících.
    period: typeof invoice.period === 'string' && /^\d{4}-\d{2}$/.test(invoice.period) ? invoice.period : null,
  };

  const { data, error } = await supabase.from('invoices').insert(row).select('id').single();
  if (error) throw error;
  response.status(201).json({ id: data.id });
}));

// --- Admin správa koordinátorů -------------------------------------------

// ── Barvy koordinátorů na mapě kroužků ──────────────────────────────────────
// Každý koordinátor má svou barvu špendlíků. Ukládá se do nastavení organizace
// (organizations.feature_flags.coordinator_colors = { <id>: '#RRGGBB' }); kdo
// ji nastavenou nemá, dostane barvu z palety podle pořadí založení.
const COORDINATOR_COLOR_PALETTE = ['#8B1DFF', '#1E88E5', '#F12BB3', '#1FB37A', '#FF7A1A', '#0FB5BA', '#E5484D', '#7A5AF8'];
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

function coordinatorColorResolver(coordinatorRows, flags) {
  const stored = flags?.coordinator_colors && typeof flags.coordinator_colors === 'object' ? flags.coordinator_colors : {};
  const ordered = [...coordinatorRows].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || String(a.id).localeCompare(String(b.id)));
  const fallbackById = new Map(ordered.map((row, index) => [row.id, COORDINATOR_COLOR_PALETTE[index % COORDINATOR_COLOR_PALETTE.length]]));
  return (coordinatorId) => (HEX_COLOR_PATTERN.test(String(stored[coordinatorId] || '')) ? String(stored[coordinatorId]).toUpperCase() : fallbackById.get(coordinatorId) || COORDINATOR_COLOR_PALETTE[0]);
}

// Lehký seznam pro mapu kroužků v Přehledu: kdo má který kraj, jakou barvu a
// která města mu patří (podle products.region). Bez financí — ty počítá
// těžký /api/admin/coordinators.
app.get('/api/admin/coordinators/colors', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const { data: coordinatorRows, error: coordinatorError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id,region,created_at');
  if (coordinatorError) throw coordinatorError;
  // Seřazeno od nejstaršího: když kraj sdílí víc koordinátorů (ostrý + testovací
  // účet), mapa přiřadí město prvnímu v seznamu, tedy tomu, kdo kraj dostal dřív.
  const orgCoordinators = (coordinatorRows || [])
    .filter((row) => (row.org_id || VYS_ORG_ID) === orgId)
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  if (orgCoordinators.length === 0) {
    response.json({ coordinators: [] });
    return;
  }

  const [peopleRes, productsRes, flags] = await Promise.all([
    supabase.from('app_profiles').select('id,name,email').in('id', orgCoordinators.map((row) => row.id)),
    supabase.from('products').select('city,region').eq('org_id', orgId).not('region', 'is', null),
    orgFeatureFlags(orgId),
  ]);
  if (peopleRes.error) throw peopleRes.error;
  if (productsRes.error) throw productsRes.error;
  const colorOf = coordinatorColorResolver(orgCoordinators, flags);

  response.json({
    coordinators: orgCoordinators.map((row) => {
      const person = (peopleRes.data || []).find((item) => item.id === row.id);
      const cities = Array.from(new Set((productsRes.data || []).filter((product) => product.region === row.region).map((product) => String(product.city || '').trim()).filter(Boolean)));
      return { id: row.id, name: person?.name || person?.email || 'Koordinátor', region: row.region, color: colorOf(row.id), cities };
    }),
  });
}));

app.patch('/api/admin/coordinators/:id/color', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'coordinator id');
  const color = requiredString(request.body.color, 'color');
  if (!HEX_COLOR_PATTERN.test(color)) throw httpError('Barva musí být ve tvaru #RRGGBB.', 400);

  const { data: row, error: rowError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id')
    .eq('id', id)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row || (row.org_id || VYS_ORG_ID) !== orgId) throw httpError('Koordinátor nenalezen.', 404);

  const flags = await orgFeatureFlags(orgId);
  const colors = { ...(flags.coordinator_colors && typeof flags.coordinator_colors === 'object' ? flags.coordinator_colors : {}), [id]: color.toUpperCase() };
  const { error: updateError } = await supabase.from('organizations').update({ feature_flags: { ...flags, coordinator_colors: colors } }).eq('id', orgId);
  if (updateError) throw updateError;
  response.json({ ok: true, color: color.toUpperCase() });
}));

app.get('/api/admin/coordinators', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const { data: coordinatorRows, error: coordinatorError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id,region,percent,permissions,profile_photo_url,created_at,commission_enabled,payout_method');
  if (coordinatorError) throw coordinatorError;
  const orgCoordinators = (coordinatorRows || []).filter((row) => (row.org_id || VYS_ORG_ID) === orgId);

  // Smlouvy (DPP/HPP) všech koordinátorů organizace — jedno načtení pro celou sekci.
  let contractsByCoordinator = new Map();
  if (orgCoordinators.length > 0) {
    const { data: contractRows, error: contractsError } = await supabase
      .from('coordinator_contract_files')
      .select('id,coordinator_id,kind,year,status,status_changed_at,original_path,original_filename,signed_path,signed_filename,signed_uploaded_at,note,created_at')
      .in('coordinator_id', orgCoordinators.map((row) => row.id))
      .order('created_at', { ascending: false });
    if (contractsError) throw contractsError;
    contractsByCoordinator = new Map();
    for (const contract of contractRows || []) {
      const list = contractsByCoordinator.get(contract.coordinator_id) || [];
      list.push(contract);
      contractsByCoordinator.set(contract.coordinator_id, list);
    }
  }

  let profiles = [];
  if (orgCoordinators.length > 0) {
    const { data, error } = await supabase
      .from('app_profiles')
      .select('id,name,email,phone')
      .in('id', orgCoordinators.map((row) => row.id));
    if (error) throw error;
    profiles = data || [];
  }

  const colorOf = coordinatorColorResolver(orgCoordinators, await orgFeatureFlags(orgId));
  const coordinators = [];
  for (const row of orgCoordinators) {
    const person = profiles.find((p) => p.id === row.id);
    const commissionEnabled = row.commission_enabled !== false;
    const financeData = await computeRegionFinance(orgId, row.region, row.percent ?? 30, row.id, commissionEnabled);
    coordinators.push({
      id: row.id,
      name: person?.name || person?.email || row.id,
      email: person?.email || null,
      phone: person?.phone || null,
      profile_photo_url: row.profile_photo_url || null,
      region: row.region,
      color: colorOf(row.id),
      percent: row.percent ?? 30,
      commissionEnabled,
      payoutMethod: row.payout_method || 'invoice',
      permissions: normalizeCoordinatorPermissions(row.permissions),
      finance: financeData.finance,
      monthly: financeData.monthly,
      payouts: financeData.payouts,
      productCount: financeData.products.length,
      contracts: contractsByCoordinator.get(row.id) || [],
    });
  }

  // Všechny produkty organizace — admin z nich přiřazuje kroužky koordinátorům (přes region).
  const { data: orgProductRows, error: orgProductsError } = await supabase
    .from('products')
    .select('id,type,title,city,place,region,is_published,interest_mode,entries_total')
    .eq('org_id', orgId)
    .order('title', { ascending: true });
  if (orgProductsError) throw orgProductsError;

  const { data: requests, error: requestsError } = await supabase
    .from('coordinator_product_requests')
    .select('id,coordinator_id,coordinator_name,region,payload,status,admin_note,created_at,resolved_at')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })
    .limit(50);
  if (requestsError) throw requestsError;

  // Registrované koordinátorské účty, kterým admin ještě nepřiřadil kraj.
  const { data: candidateRows, error: candidateError } = await supabase
    .from('app_profiles')
    .select('id,name,email,phone,org_id,created_at')
    .eq('role', 'coordinator');
  if (candidateError) throw candidateError;
  const assignedIds = new Set(orgCoordinators.map((row) => row.id));
  const candidates = (candidateRows || [])
    .filter((row) => !assignedIds.has(row.id) && (!row.org_id || row.org_id === orgId))
    .map((row) => ({ id: row.id, name: row.name || row.email || row.id, email: row.email || null, phone: row.phone || null, created_at: row.created_at }));

  response.json({ coordinators, candidates, requests: requests || [], regions: CZECH_REGIONS, products: orgProductRows || [] });
}));

// Přiřazení/odebrání kroužku koordinátorovi = nastavení/vymazání kraje produktu.
// Kroužky existují v páru variant (base + base-15) — měníme obě najednou.
app.post('/api/admin/coordinators/:id/products', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'coordinator id');
  const productId = requiredString(request.body.productId, 'productId');
  const action = requiredString(request.body.action, 'action');
  if (!['assign', 'remove'].includes(action)) throw httpError("action musí být 'assign' nebo 'remove'.", 400);

  const { data: coordinatorRow, error: coordinatorError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id,region')
    .eq('id', id)
    .maybeSingle();
  if (coordinatorError) throw coordinatorError;
  if (!coordinatorRow || (coordinatorRow.org_id || VYS_ORG_ID) !== orgId) throw httpError('Koordinátor nenalezen.', 404);

  const baseId = productId.replace(/-15$/, '');
  const { data: productRows, error: productsError } = await supabase
    .from('products')
    .select('id,org_id,region')
    .in('id', [baseId, `${baseId}-15`]);
  if (productsError) throw productsError;
  const orgRows = (productRows || []).filter((row) => (row.org_id || VYS_ORG_ID) === orgId);
  if (orgRows.length === 0) throw httpError('Produkt nenalezen.', 404);

  const region = action === 'assign' ? coordinatorRow.region : null;
  const { error: updateError } = await supabase
    .from('products')
    .update({ region })
    .in('id', orgRows.map((row) => row.id));
  if (updateError) throw updateError;
  response.json({ ok: true, region, ids: orgRows.map((row) => row.id) });
}));

app.post('/api/admin/coordinators', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);

  const candidateId = optionalString(request.body.id);
  const email = candidateId ? null : requiredString(request.body.email, 'e-mail').toLowerCase();
  const region = requiredString(request.body.region, 'kraj');
  const percent = Math.min(Math.max(Math.round(Number(request.body.percent ?? 30)), 0), 100);
  const commissionEnabled = request.body.commissionEnabled !== false;
  const payoutMethod = ['invoice', 'dpp', 'hpp'].includes(request.body.payoutMethod) ? request.body.payoutMethod : 'invoice';
  if (!CZECH_REGIONS.includes(region)) throw httpError('Neznámý kraj.', 400);

  let personQuery = supabase.from('app_profiles').select('id,role,name,email,org_id');
  personQuery = candidateId ? personQuery.eq('id', candidateId) : personQuery.ilike('email', email);
  const { data: person, error: personError } = await personQuery.maybeSingle();
  if (personError) throw personError;
  if (!person) throw httpError('Uživatel s tímto e-mailem v aplikaci neexistuje. Musí se nejdřív zaregistrovat.', 404);
  if (person.role === 'admin') throw httpError('Admin nemůže být zároveň koordinátor.', 400);
  if ((person.org_id || VYS_ORG_ID) !== orgId && person.org_id) throw httpError('Uživatel patří jiné organizaci.', 403);

  const { error: roleError } = await supabase.from('app_profiles').update({ role: 'coordinator', org_id: orgId }).eq('id', person.id);
  if (roleError) throw roleError;

  const { data, error } = await supabase
    .from('coordinator_profiles')
    .upsert({ id: person.id, org_id: orgId, region, percent, commission_enabled: commissionEnabled, payout_method: payoutMethod }, { onConflict: 'id' })
    .select('id,region,percent,commission_enabled,payout_method')
    .single();
  if (error) throw error;

  response.status(201).json({ coordinator: { id: data.id, name: person.name, email: person.email, region: data.region, percent: data.percent, commissionEnabled: data.commission_enabled !== false, payoutMethod: data.payout_method || 'invoice' } });
}));

// Nastavení odměňování koordinátora: provize zapnout/vypnout, procento, forma výplaty.
app.patch('/api/admin/coordinators/:id/compensation', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'coordinator id');

  const { data: row, error: rowError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id,percent,commission_enabled,payout_method')
    .eq('id', id)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row || (row.org_id || VYS_ORG_ID) !== orgId) throw httpError('Koordinátor nenalezen.', 404);

  const patch = {};
  if (typeof request.body.commissionEnabled === 'boolean') patch.commission_enabled = request.body.commissionEnabled;
  if (request.body.percent !== undefined) {
    const percent = Math.round(Number(request.body.percent));
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw httpError('Provize musí být 0–100 %.', 400);
    patch.percent = percent;
  }
  if (request.body.payoutMethod !== undefined) {
    if (!['invoice', 'dpp', 'hpp'].includes(request.body.payoutMethod)) throw httpError('Neznámá forma výplaty.', 400);
    patch.payout_method = request.body.payoutMethod;
  }
  if (Object.keys(patch).length === 0) throw httpError('Není co uložit.', 400);

  const { data, error } = await supabase
    .from('coordinator_profiles')
    .update(patch)
    .eq('id', id)
    .select('id,percent,commission_enabled,payout_method')
    .single();
  if (error) throw error;

  response.json({ compensation: { percent: data.percent ?? 30, commissionEnabled: data.commission_enabled !== false, payoutMethod: data.payout_method || 'invoice' } });
}));

app.patch('/api/admin/coordinators/:id/permissions', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'coordinator id');

  const { data: row, error: rowError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id,permissions')
    .eq('id', id)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row || (row.org_id || VYS_ORG_ID) !== orgId) throw httpError('Koordinátor nenalezen.', 404);

  const current = normalizeCoordinatorPermissions(row.permissions);
  const incoming = request.body.permissions;
  const permissions = {};
  for (const key of COORDINATOR_PERMISSION_KEYS) {
    permissions[key] = incoming && typeof incoming === 'object' && typeof incoming[key] === 'boolean' ? incoming[key] : current[key];
  }

  const { error: updateError } = await supabase.from('coordinator_profiles').update({ permissions }).eq('id', id);
  if (updateError) throw updateError;
  response.json({ ok: true, permissions });
}));

// Per-org přepínače funkcí (organizations.feature_flags). Jen whitelistované klíče,
// aby admin externí organizace nemohl zapínat VYS-only gamifikaci.
const ADMIN_TOGGLABLE_FEATURE_FLAGS = new Set([
  'coordinator_forgotten_attendance', 'coordinator_training_ratings', 'coordinator_attendance_stats',
  // Motivace nosit NFC kartičku — každá organizace si vybere, co chce.
  'attendance_coins_nfc_only', 'attendance_forgot_card_email', 'attendance_nfc_bonus_entry',
  // AI průzkum města (placená funkce — náklady na Claude API nese platforma).
  'coordinator_city_research',
]);
// Číselná nastavení v témže jsonb (0 = funkce vypnutá, zůstane jen žebříček).
// finance_income_tax_percent: orientační odhad daně z příjmů ve Financích (0 = nepočítat — neziskovky).
const ADMIN_NUMERIC_FEATURE_SETTINGS = new Set(['finance_income_tax_percent', 'coach_attendance_bonus_czk', 'coach_rating_reward_czk', 'region_system_fee_czk', 'commission_tier1_percent', 'commission_tier2_percent', 'commission_tier3_percent', 'commission_tier1_limit_czk', 'commission_tier2_limit_czk']);

app.patch('/api/admin/feature-flags', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const key = requiredString(request.body.key, 'key');
  const isNumeric = ADMIN_NUMERIC_FEATURE_SETTINGS.has(key);
  if (!isNumeric && !ADMIN_TOGGLABLE_FEATURE_FLAGS.has(key)) throw httpError('Tenhle přepínač nelze měnit.', 400);
  let numericValue = null;
  if (isNumeric) {
    numericValue = Math.round(Number(request.body.value));
    if (!Number.isFinite(numericValue) || numericValue < 0 || numericValue > 100000) throw httpError('Hodnota musí být číslo 0–100000.', 400);
  } else if (typeof request.body.enabled !== 'boolean') {
    throw httpError('enabled musí být true/false.', 400);
  }

  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .select('id,feature_flags')
    .eq('id', orgId)
    .maybeSingle();
  if (orgError) throw orgError;
  if (!org) throw httpError('Organizace nenalezena.', 404);

  const featureFlags = { ...(org.feature_flags && typeof org.feature_flags === 'object' ? org.feature_flags : {}), [key]: isNumeric ? numericValue : request.body.enabled };
  const { error: updateError } = await supabase.from('organizations').update({ feature_flags: featureFlags }).eq('id', orgId);
  if (updateError) throw updateError;
  response.json({ ok: true, featureFlags });
}));

// Moduly klubu (admin → Nastavení → Moduly): koordinátoři a kraje, profil dítěte
// (jednoduchý / herní / herní + hra), NFC kartičky, tábory, workshopy, chat, první lekce zdarma. Vypnutí
// jen schová UI v adminu i v appce, data v DB zůstávají a po zapnutí se vrátí.
// Projeví se hned, bez deploye (admin i appka čtou feature_flags za běhu).
app.patch('/api/admin/modules', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const patch = moduleFeatureFlags(parseOrgModulesInput(request.body?.modules));
  if (Object.keys(patch).length === 0) throw httpError('Chybí modul ke změně.', 400);
  await assertOrgFullPlan(orgId, 'Moduly jsou');

  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .select('id,feature_flags')
    .eq('id', orgId)
    .maybeSingle();
  if (orgError) throw orgError;
  if (!org) throw httpError('Organizace nenalezena.', 404);

  const featureFlags = { ...(org.feature_flags && typeof org.feature_flags === 'object' ? org.feature_flags : {}), ...patch };
  const { error: updateError } = await supabase.from('organizations').update({ feature_flags: featureFlags }).eq('id', orgId);
  if (updateError) throw updateError;
  response.json({ ok: true, featureFlags });
}));

// Nastavení denního automatu per organizace (organizations.game_settings.daily_spin).
app.patch('/api/admin/game-settings', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const raw = request.body.dailySpin;
  const rawPath = request.body.rewardPath;
  if (!raw && !Array.isArray(rawPath)) throw httpError('Chybí dailySpin ani rewardPath.', 400);
  const rewards = raw && Array.isArray(raw.rewards) ? raw.rewards.slice(0, 8) : [];
  const cleaned = rewards
    .filter((reward) => reward && typeof reward === 'object' && ['granule', 'coins', 'discount', 'free_lesson'].includes(String(reward.kind)))
    .map((reward) => ({
      kind: String(reward.kind),
      amount: clampSpinAmount(String(reward.kind), reward.amount),
      percent: SPIN_DISCOUNT_PERCENTS.includes(Math.round(Number(reward.percent))) ? Math.round(Number(reward.percent)) : 5,
      weight: Math.max(0, Math.min(100, Math.round(Number(reward.weight) || 0))),
      enabled: reward.enabled !== false,
    }));
  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .select('id,game_settings')
    .eq('id', orgId)
    .maybeSingle();
  if (orgError) throw orgError;
  if (!org) throw httpError('Organizace nenalezena.', 404);
  const gameSettings = { ...(org.game_settings && typeof org.game_settings === 'object' ? org.game_settings : {}) };
  if (raw && typeof raw === 'object') {
    gameSettings.daily_spin = { enabled: raw.enabled !== false, rewards: cleaned.length ? cleaned : undefined };
  }
  // Cesta odměn — organizace si upraví prahy a hodnoty u existujících odměn.
  if (Array.isArray(rawPath)) {
    gameSettings.reward_path = rawPath.slice(0, 20)
      .filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
      .map((item) => ({
        id: String(item.id).slice(0, 48),
        xp: Math.max(0, Math.min(REWARD_PATH_LIMITS.maxXp, Math.round(Number(item.xp) || 0))),
        // Druh odměny jde v adminu přepnout (ikony na cestě).
        kind: ['granule', 'yarn', 'chest', 'card', 'discount'].includes(String(item.kind)) ? String(item.kind) : undefined,
        granule: item.granule == null ? undefined : Math.max(0, Math.min(REWARD_PATH_LIMITS.granule, Math.round(Number(item.granule) || 0))),
        yarnBalls: item.yarnBalls == null ? undefined : Math.max(0, Math.min(REWARD_PATH_LIMITS.yarnBalls, Math.round(Number(item.yarnBalls) || 0))),
        bonusXp: item.bonusXp == null ? undefined : Math.max(0, Math.min(REWARD_PATH_LIMITS.bonusXp, Math.round(Number(item.bonusXp) || 0))),
        discountPercent: item.discountPercent == null ? undefined : (SPIN_DISCOUNT_PERCENTS.includes(Math.round(Number(item.discountPercent))) ? Math.round(Number(item.discountPercent)) : 5),
        chestRarity: ['common', 'rare', 'gold'].includes(String(item.chestRarity)) ? String(item.chestRarity) : undefined,
        enabled: item.enabled !== false,
      }));
    // Ochrana prahů: první pole nesmí být skoro zadarmo a každé další pole musí
    // být aspoň o minGapXp trofejí výš — org nemůže nasypat všechno za pár výher.
    let prevXp = null;
    gameSettings.reward_path = gameSettings.reward_path.map((item) => {
      const floor = prevXp == null ? REWARD_PATH_LIMITS.minFirstXp : prevXp + REWARD_PATH_LIMITS.minGapXp;
      const xp = Math.max(item.xp, floor);
      prevXp = xp;
      return { ...item, xp };
    });
    // Férovost druhů: zlatá truhla 1× a až v závěru cesty atd. — jinak 400.
    const violation = rewardPathKindViolation(gameSettings.reward_path);
    if (violation) throw httpError(violation, 400);
  }
  const { error: updateError } = await supabase.from('organizations').update({ game_settings: gameSettings }).eq('id', orgId);
  if (updateError) throw updateError;
  response.json({ ok: true, gameSettings });
}));

// Čtení pro admin UI (s doplněnými defaulty).
app.get('/api/admin/game-settings', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const gameSettings = await orgGameSettings(orgId);
  response.json({
    dailySpin: dailySpinConfig(gameSettings),
    rewardPath: Array.isArray(gameSettings.reward_path) ? gameSettings.reward_path : [],
  });
}));

app.delete('/api/admin/coordinators/:id', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'coordinator id');

  const { data: row, error: rowError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id')
    .eq('id', id)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row || (row.org_id || VYS_ORG_ID) !== orgId) throw httpError('Koordinátor nenalezen.', 404);

  const { error: deleteError } = await supabase.from('coordinator_profiles').delete().eq('id', id);
  if (deleteError) throw deleteError;
  const { error: roleError } = await supabase.from('app_profiles').update({ role: 'parent' }).eq('id', id).eq('role', 'coordinator');
  if (roleError) throw roleError;
  response.json({ ok: true });
}));

app.post('/api/admin/coordinator-requests/:id/resolve', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'request id');
  const action = requiredString(request.body.action, 'action');
  if (!['approve', 'reject'].includes(action)) throw httpError('Neplatná akce.', 400);

  const { data: req, error: reqError } = await supabase
    .from('coordinator_product_requests')
    .select('id,org_id,region,coordinator_id,coordinator_name,payload,status')
    .eq('id', id)
    .maybeSingle();
  if (reqError) throw reqError;
  if (!req || (req.org_id || VYS_ORG_ID) !== orgId) throw httpError('Žádost nenalezena.', 404);
  if (req.status !== 'pending') throw httpError('Žádost už je vyřízená.', 409);

  let createdProductId = null;
  if (action === 'approve') {
    const payload = req.payload || {};
    createdProductId = `koord-${Date.now()}`;
    const type = payload.type || 'Krouzek';
    const isCourse = type === 'Krouzek' || type === 'Kroužek';
    // Navržené permanentky a období členství z formuláře koordinátora — první
    // položka je základní produkt, další se zakládají jako varianty.
    const entryOptions = (Array.isArray(payload.entriesOptions) ? payload.entriesOptions : [])
      .map((option) => ({ entries: Math.round(Number(option?.entries) || 0), price: Math.round(Number(option?.price) || 0) }))
      .filter((option) => option.entries > 0 && option.price > 0)
      .slice(0, 2);
    const membershipOpts = (Array.isArray(payload.membershipOptions) ? payload.membershipOptions : [])
      .map((option) => ({ months: Math.round(Number(option?.months) || 0), price: Math.round(Number(option?.price) || 0) }))
      .filter((option) => option.months > 0 && option.price > 0)
      .slice(0, 3);
    const isMembership = isCourse && payload.billingModel === 'membership';
    const baseEntries = entryOptions[0]?.entries || 10;
    const baseMonths = isMembership ? (membershipOpts[0]?.months || Math.max(1, Number(payload.membershipMonths) || 1)) : null;
    const price = (isMembership ? membershipOpts[0]?.price : entryOptions[0]?.price) || Number(payload.price) || 0;
    // Úroveň kurzu z návrhu koordinátora — stejné hodnoty jako admin web.
    const skillCategory = ['zacatecnici', 'pokrocili', 'smisene'].includes(payload.skillCategory)
      ? payload.skillCategory
      : 'smisene';
    const city = String(payload.city || '');
    // U kroužků musí platit place = „město · venue", jinak trenér nevidí děti
    // na docházce (viz deriveVenueFromPlace u /api/admin/products).
    const courseVenue = deriveVenueFromPlace(city, payload.place || payload.city);
    const productRow = {
      id: createdProductId,
      type,
      title: String(payload.title || 'Nový produkt'),
      city,
      place: isCourse && city && courseVenue
        ? `${city} · ${courseVenue}`
        : String(payload.place || payload.city || ''),
      venue: isCourse ? courseVenue : optionalString(payload.venue),
      description: optionalString(payload.description) || (isCourse ? (isMembership ? 'Členství na období — tréninky bez počítání vstupů.' : `Permanentka na ${baseEntries} vstupů do tréninku.`) : ''),
      capacity_total: Number(payload.capacityTotal) || 0,
      capacity_current: 0,
      // U kroužku event_date nedává smysl (týdenní trénink; datum jen mátlo).
      event_date: isCourse ? null : optionalString(payload.eventDate),
      price,
      // Popisek ceny generujeme z navržených vstupů / období, ať sedí s cenou.
      price_label: isCourse && price > 0
        ? (isMembership
          ? `Členství · ${membershipMonthsLabel(baseMonths)} · ${price.toLocaleString('cs-CZ')} Kč`
          : `${baseEntries} vstupů · ${price.toLocaleString('cs-CZ')} Kč`)
        : optionalString(payload.priceLabel) || '',
      // Sloupce jsou NOT NULL bez defaultu — bez nich insert spadne.
      primary_meta: optionalString(payload.schedule) || optionalString(payload.proposedSchedule) || optionalString(payload.primaryMeta) || '',
      secondary_meta: isCourse ? (payload.billingModel === 'membership' ? 'Členství na období · NFC docházka' : 'Digitální permanentka přes NFC čip') : '',
      badge: isCourse ? 'Kroužek' : String(type),
      entries_total: isCourse ? (isMembership ? null : baseEntries) : Number(payload.entriesTotal) || null,
      billing_model: isMembership ? 'membership' : 'entries',
      membership_months: isMembership ? baseMonths : null,
      // Poloha vybraná koordinátorem na mapě — web ji ukazuje na mapách
      // a trenérské docházce slouží k GPS ověření na místě.
      map_query: optionalString(payload.mapAddress),
      latitude: payload.latitude != null && Number.isFinite(Number(payload.latitude)) ? Number(payload.latitude) : null,
      longitude: payload.longitude != null && Number.isFinite(Number(payload.longitude)) ? Number(payload.longitude) : null,
      skill_category: skillCategory,
      // Předvyplněné body „Co je v ceně" / „Co s sebou" — jen pro VYS,
      // jiné organizace startují s prázdnými poli.
      included_items: isCourse && orgId === VYS_ORG_ID ? VYS_COURSE_INCLUDED_ITEMS : [],
      bring_items: isCourse && orgId === VYS_ORG_ID ? VYS_COURSE_BRING_ITEMS : [],
      // Kroužek ve sběru zájmu se zveřejní hned — nic se neprodává, jen se
      // sbírají kontakty. Ostrý kroužek čeká, až admin doladí cenu a publikuje.
      is_published: payload.interestMode === true,
      interest_mode: payload.interestMode === true,
      region: req.region,
      org_id: orgId,
      coach_ids: [],
    };

    // Doporučený věk z návrhu — do „Důležité info", odkud ho appka i web čtou.
    const ageFrom = Number.isFinite(Number(payload.ageFrom)) && Number(payload.ageFrom) > 0 ? Math.round(Number(payload.ageFrom)) : null;
    const ageTo = Number.isFinite(Number(payload.ageTo)) && Number(payload.ageTo) > 0 ? Math.round(Number(payload.ageTo)) : null;
    if (ageFrom || ageTo) {
      const ageValue = ageFrom && ageTo
        ? `${Math.min(ageFrom, ageTo)}–${Math.max(ageFrom, ageTo)} let`
        : ageFrom ? `od ${ageFrom} let` : `do ${ageTo} let`;
      productRow.important_info = [{ label: 'Věk', value: ageValue }];
    }
    const { error: productError } = await supabase.from('products').insert(productRow);
    if (productError) throw productError;

    // Hodinovku tělocvičny z návrhu rovnou do Nájmů (gym_rents) — nájem se
    // účtuje po hodinách z konaných tréninků. Existující sazbu nepřepisujeme,
    // tu vlastní admin v sekci Nájem tělocvičen.
    const proposedGymRate = Math.round(Number(payload.proposedGymCost) || 0);
    if (isCourse && proposedGymRate > 0 && productRow.place) {
      const gymKey = String(productRow.place).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
      const { data: existingRent } = await supabase.from('gym_rents').select('location_key,hourly_rate').eq('org_id', orgId).eq('location_key', gymKey).maybeSingle();
      if (!existingRent || !(Number(existingRent.hourly_rate) > 0)) {
        const { error: rentError } = await supabase.from('gym_rents').upsert({ org_id: orgId, location_key: gymKey, label: productRow.place, hourly_rate: proposedGymRate, updated_at: new Date().toISOString() }, { onConflict: 'org_id,location_key' });
        if (rentError) console.error('gym_rents z návrhu se nepropsal:', rentError.message);
      }
    }

    // Kroužek na vstupy existuje ve dvou variantách — druhou (výhodnější)
    // zakládáme z návrhu; id končí -15 kvůli filtrům variant napříč weby,
    // skutečný počet vstupů nese entries_total a popisek. Bez návrhu platí
    // původní automatika 15 vstupů za cenu +1000.
    if (isCourse && !isMembership) {
      const second = entryOptions[1]
        || (entryOptions.length === 0 ? { entries: 15, price: price > 0 ? price + 1000 : 0 } : null);
      if (second) {
        const { error: variantError } = await supabase.from('products').insert({
          ...productRow,
          id: `${createdProductId}-15`,
          price: second.price,
          price_label: second.price > 0 ? `${second.entries} vstupů · ${second.price.toLocaleString('cs-CZ')} Kč` : '',
          entries_total: second.entries,
          secondary_meta: 'Výhodnější digitální permanentka přes NFC čip',
          description: `Permanentka na ${second.entries} vstupů do tréninku.`,
        });
        if (variantError) throw variantError;
      }
    }
    // Každé další období členství je samostatný produkt — rodič si v nabídce
    // vybere délku (stejné místo a čas, groupování podle venue je sloučí).
    if (isCourse && isMembership && membershipOpts.length > 1) {
      for (const option of membershipOpts.slice(1)) {
        const { error: variantError } = await supabase.from('products').insert({
          ...productRow,
          id: `${createdProductId}-m${option.months}`,
          price: option.price,
          price_label: `Členství · ${membershipMonthsLabel(option.months)} · ${option.price.toLocaleString('cs-CZ')} Kč`,
          membership_months: option.months,
        });
        if (variantError) throw variantError;
      }
    }
  }

  const { data, error } = await supabase
    .from('coordinator_product_requests')
    .update({ status: action === 'approve' ? 'approved' : 'rejected', admin_note: optionalString(request.body.adminNote), resolved_at: new Date().toISOString() })
    .eq('id', id)
    .select('id,coordinator_id,coordinator_name,region,payload,status,admin_note,created_at,resolved_at')
    .single();
  if (error) throw error;
  response.json({ request: data, createdProductId });
}));

app.post('/api/admin/coordinators/:id/payouts', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const id = requiredString(request.params.id, 'coordinator id');
  const amount = Math.round(Number(request.body.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Částka výplaty musí být větší než 0.');

  const { data: row, error: rowError } = await supabase
    .from('coordinator_profiles')
    .select('id,org_id')
    .eq('id', id)
    .maybeSingle();
  if (rowError) throw rowError;
  if (!row || (row.org_id || VYS_ORG_ID) !== orgId) throw httpError('Koordinátor nenalezen.', 404);

  const { data: person } = await supabase.from('app_profiles').select('name,email').eq('id', id).maybeSingle();

  const { data, error } = await supabase
    .from('coordinator_payouts')
    .insert({
      coordinator_id: id,
      coordinator_name: person?.name || person?.email || id,
      org_id: orgId,
      amount,
      note: optionalString(request.body.note),
      period_label: optionalString(request.body.periodLabel),
    })
    .select('id,coordinator_id,coordinator_name,amount,note,period_label,created_at')
    .single();
  if (error) throw error;
  response.status(201).json({ payout: data });
}));

// Odvolání zaznamenané výplaty koordinátora — toggle Vyplaceno/Nevyplaceno
// v měsíční tabulce (překlep nebo omylem označený měsíc).
app.delete('/api/admin/coordinator-payouts/:payoutId', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const payoutId = requiredString(request.params.payoutId, 'payout id');
  const { error } = await supabase
    .from('coordinator_payouts')
    .delete()
    .eq('id', payoutId)
    .eq('org_id', orgId);
  if (error) throw error;
  response.json({ ok: true });
}));

// ============================================================================
// Souboj maskotů (kočka vs pes) — trofeje, granule, vylepšení, žebříček
// ============================================================================
// Souboj běží v appce proti botovi; server je autorita nad odměnami: losuje
// trofeje ±25–35, přiděluje granule, hlídá denní limit soubojů, tier bota
// (musí odpovídat trofejím hráče) a strop granulí sebraných v boji.
// Konstanty zrcadlí vys-aplikace/lib/battle/engine.ts.
// Herní nastavení organizace (denní automat…) — jsonb organizations.game_settings.
async function orgGameSettings(orgId) {
  const { data } = await supabase
    .from('organizations')
    .select('game_settings')
    .eq('id', orgId || VYS_ORG_ID)
    .maybeSingle();
  return data?.game_settings && typeof data.game_settings === 'object' ? data.game_settings : {};
}

// Výchozí denní automat — admin si odměny upraví v nastavení své organizace.
// Default: hlavně granule, malá šance na klubíčka a na novou herní kartu
// (pozadí za maskota). Slevy a lekce zdarma si admin zapíná sám.
const DEFAULT_DAILY_SPIN_REWARDS = [
  { kind: 'granule', amount: 40, weight: 70, enabled: true },
  { kind: 'coins', amount: 15, weight: 16, enabled: true },
  { kind: 'card', weight: 14, enabled: true },
  { kind: 'discount', percent: 5, weight: 15, enabled: false },
  { kind: 'free_lesson', weight: 5, enabled: false },
];
// Automat se neodemyká 24 h po zatočení, ale vždy s novým dnem (půlnoc v Praze) —
// pro dítě je to srozumitelné: „zítra zase“.
const PRAGUE_TZ = 'Europe/Prague';

// Kalendářní den v Praze jako YYYY-MM-DD dává pragueDayKey() níž (jediná definice v souboru).
// Dřív tu byla druhá stejnojmenná funkce pro čísla — ta pozdější ji přebila a automat,
// obchod s kartami i herní profil padaly na „date.getTime is not a function".

/** Začátek následujícího dne v Praze jako ISO timestamp. */
function nextPragueMidnightIso(timestamp) {
  const today = pragueDayKey(timestamp);
  // Posouváme po hodinách, dokud se den v Praze nezmění — bezpečné i přes letní čas.
  let cursor = timestamp;
  for (let i = 0; i < 48; i += 1) {
    cursor += 60 * 60 * 1000;
    if (pragueDayKey(cursor) !== today) break;
  }
  // Doladění na celou minutu půlnoci: ubereme po minutách, dokud je ještě nový den.
  for (let i = 0; i < 70; i += 1) {
    const back = cursor - 60 * 1000;
    if (pragueDayKey(back) === today) break;
    cursor = back;
  }
  // Sekundy z původního času zahodíme — odpočet pak sedí na čistou půlnoc.
  return new Date(Math.floor(cursor / 60000) * 60000).toISOString();
}
// Slevové kódy jedou přes stávající pravidla (KROUZEK-5/12/20) — jiná procenta neexistují.
const SPIN_DISCOUNT_PERCENTS = [5, 12, 20];
// Přísné stropy odměn, aby si org nemohla nastavit nefér hru (tisíce klubíček
// za pár trofejí). Clampuje se při zápisu v adminu I při každém čtení, takže
// platí i pro hodnoty uložené dřív. Stejné stropy zná admin UI a appka.
const REWARD_PATH_LIMITS = { granule: 300, yarnBalls: 150, bonusXp: 300, minFirstXp: 40, minGapXp: 60, maxXp: 20000 };
// Férovost druhů odměn na cestě: vzácné odměny mají strop počtu a minimální
// práh trofejí — org nesmí dát zlatou truhlu na každé pole ani hned na první.
// Stejná pravidla zná admin UI (PATH_KIND_RULES) a appka je vynucuje při čtení.
const REWARD_PATH_KIND_RULES = {
  'chest-gold': { max: 1, minXp: 1000, label: 'Zlatá truhla' },
  'chest-rare': { max: 2, minXp: 400, label: 'Vzácná bedna' },
  'chest-common': { max: 3, minXp: 100, label: 'Obyčejná bedna' },
  card: { max: 2, minXp: 400, label: 'Herní karta' },
  discount: { max: 1, minXp: 200, label: 'Sleva' },
};

function rewardPathKindKey(item) {
  if (item.kind === 'chest') return `chest-${item.chestRarity || 'common'}`;
  return item.kind;
}

// Vrátí českou chybovou hlášku, nebo null když cesta pravidla splňuje.
function rewardPathKindViolation(path) {
  const counts = {};
  for (const item of path) {
    if (item.enabled === false) continue;
    const key = rewardPathKindKey(item);
    const rule = REWARD_PATH_KIND_RULES[key];
    if (!rule) continue;
    counts[key] = (counts[key] || 0) + 1;
    if (counts[key] > rule.max) {
      return `${rule.label} může být na cestě nejvýš ${rule.max}× — ať je hra fér.`;
    }
    if (item.xp < rule.minXp) {
      return `${rule.label} může být až od ${rule.minXp} trofejí, ne na začátku cesty.`;
    }
  }
  return null;
}
const SPIN_AMOUNT_LIMITS = { granule: 150, coins: 50 };

function clampSpinAmount(kind, value) {
  const max = SPIN_AMOUNT_LIMITS[kind] ?? 0;
  return Math.max(0, Math.min(max, Math.round(Number(value) || 0)));
}

function dailySpinConfig(gameSettings) {
  const raw = gameSettings?.daily_spin && typeof gameSettings.daily_spin === 'object' ? gameSettings.daily_spin : {};
  const rewards = Array.isArray(raw.rewards) && raw.rewards.length ? raw.rewards : DEFAULT_DAILY_SPIN_REWARDS;
  return {
    enabled: raw.enabled !== false,
    rewards: rewards
      .filter((reward) => reward && typeof reward === 'object')
      .map((reward) => ({
        kind: String(reward.kind),
        amount: clampSpinAmount(String(reward.kind), reward.amount),
        percent: SPIN_DISCOUNT_PERCENTS.includes(Math.round(Number(reward.percent))) ? Math.round(Number(reward.percent)) : 5,
        weight: Math.max(0, Math.min(100, Math.round(Number(reward.weight) || 0))),
        enabled: reward.enabled !== false,
      }))
      .filter((reward) => ['granule', 'coins', 'card', 'discount', 'free_lesson'].includes(reward.kind)),
  };
}

const BATTLE_TROPHY_MIN = 25;
const BATTLE_TROPHY_MAX = 35;
const BATTLE_MAX_YARN = 80;
const BATTLE_DAILY_LIMIT = 25;
const BATTLE_MAX_UPGRADE_LEVEL = 10;
const BATTLE_UPGRADE_STATS = ['hp', 'shield', 'dmg', 'ability', 'budget'];
const BATTLE_DEFAULT_CAT = 'beige-sit';

function battleTierForTrophies(trophies) {
  return Math.min(9, Math.max(0, Math.floor((Number(trophies) || 0) / 120)));
}

function battleUpgradeCost(level) {
  return 60 + 45 * Math.max(0, level);
}

async function requireParticipantRow(request) {
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role !== 'participant') throw httpError('Souboj je jen pro účastníky.', 403);
  const { data: row, error } = await supabase
    .from('participants')
    .select('id,org_id,first_name,last_name,trophies,granule,mascot_upgrades,battle_stats,owned_mascots,equipped_mascot_id,attendance_done,owned_cards,equipped_card')
    .eq('id', profile.id)
    .maybeSingle();
  if (error) throw error;
  if (!row) throw httpError('K tomuto účtu zatím není účastnický profil.', 404);
  return row;
}

function battleProfilePayload(row) {
  const stats = row.battle_stats && typeof row.battle_stats === 'object' ? row.battle_stats : {};
  return {
    trophies: Number(row.trophies) || 0,
    granule: Number(row.granule) || 0,
    upgrades: row.mascot_upgrades && typeof row.mascot_upgrades === 'object' ? row.mascot_upgrades : {},
    stats: {
      wins: Number(stats.wins) || 0,
      losses: Number(stats.losses) || 0,
      streak: Number(stats.streak) || 0,
      bestStreak: Number(stats.bestStreak) || 0,
      battlesToday: stats.dayKey === todayIsoDate() ? Number(stats.dayCount) || 0 : 0,
      dailyLimit: BATTLE_DAILY_LIMIT,
    },
    ownedMascotIds: Array.isArray(row.owned_mascots) ? row.owned_mascots.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean) : [],
    equippedMascotId: row.equipped_mascot_id || null,
    ownedCards: Array.isArray(row.owned_cards) ? row.owned_cards.filter((c) => typeof c === 'string') : [],
    equippedCard: typeof row.equipped_card === 'string' ? row.equipped_card : null,
    tier: battleTierForTrophies(row.trophies),
    claimedTrophyRewards: Array.isArray(stats.claimedTrophyRewards) ? stats.claimedTrophyRewards : [],
    dailySpinAvailableAt: (() => {
      const last = stats.lastDailySpinAt ? Date.parse(stats.lastDailySpinAt) : 0;
      if (!Number.isFinite(last) || last <= 0) return null;
      // Už točil dnes → další až po půlnoci; točil dřív → k dispozici hned.
      return pragueDayKey(last) === pragueDayKey(Date.now()) ? nextPragueMidnightIso(Date.now()) : null;
    })(),
  };
}

app.get('/api/game/profile', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  response.json(battleProfilePayload(row));
}));

// ─── Sběratelské herní karty (pozadí za maskotem) ────────────────────────────
// Tři náhodné karty se každý den prodávají za granule. Nabídka dne je
// deterministická podle data v Praze (mulberry32) — klient počítá tutéž trojici.
const GAME_CARD_IDS = ['01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20'];
const GAME_CARD_PRICE_GRANULE = 150;

function dailyCardShopIds(dateKey = pragueDayKey(Date.now())) {
  let seed = 0;
  for (const ch of dateKey) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  let a = seed >>> 0;
  const rand = () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const shuffled = [...GAME_CARD_IDS];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, 3);
}

// Nákup karty z denní nabídky za granule — server hlídá cenu, nabídku i duplicitu.
app.post('/api/game/buy-card', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const cardId = requiredString(request.body.cardId, 'cardId');
  if (!GAME_CARD_IDS.includes(cardId)) throw httpError('Taková karta neexistuje.', 400);
  if (!dailyCardShopIds().includes(cardId)) throw httpError('Tahle karta dnes v nabídce není.', 400);

  const owned = Array.isArray(row.owned_cards) ? row.owned_cards.filter((c) => typeof c === 'string') : [];
  if (owned.includes(cardId)) throw httpError('Tuhle kartu už máš.', 400);

  const granule = Number(row.granule) || 0;
  if (granule < GAME_CARD_PRICE_GRANULE) throw httpError('Nemáš dost granulí.', 400);

  const nextOwned = [...owned, cardId];
  const { error } = await supabase
    .from('participants')
    .update({ granule: granule - GAME_CARD_PRICE_GRANULE, owned_cards: nextOwned })
    .eq('id', row.id);
  if (error) throw error;

  response.json({ ok: true, granule: granule - GAME_CARD_PRICE_GRANULE, ownedCards: nextOwned });
}));

// Nasazení karty (null = sundat). Karta musí být vlastněná.
app.post('/api/game/equip-card', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const cardId = optionalString(request.body.cardId) || null;
  if (cardId) {
    const owned = Array.isArray(row.owned_cards) ? row.owned_cards : [];
    if (!owned.includes(cardId)) throw httpError('Tuhle kartu zatím nemáš.', 400);
  }
  const { error } = await supabase.from('participants').update({ equipped_card: cardId }).eq('id', row.id);
  if (error) throw error;
  response.json({ ok: true, equippedCard: cardId });
}));

// ─── Online souboje (matchmaking + log tahů) ─────────────────────────────────
// Klient hledá soupeře ve stejné organizaci; když se do pár sekund nikdo
// nenajde, hraje proti psovi (offline). Tahy se přenáší jako log akcí —
// oba klienti je přehrávají stejným enginem (symboly + seed ability jedou
// s akcí, takže výsledek je deterministický na obou stranách).
const MATCH_WAITING_TTL_MS = 25 * 1000;
const MATCH_ACTION_TYPES = ['spin', 'turn-end', 'surrender', 'defeat'];
// `thief` nahradil `yarn` (31. 10.) — yarn se nechává kvůli starším klientům.
const MATCH_SYMBOLS = ['paw', 'energy', 'blast', 'shield', 'heart', 'thief', 'yarn', 'fish', 'coin'];
const MATCH_BETS = [0.5, 1, 2, 3];

function matchPlayerPayload(row, catId) {
  const upgrades = row.mascot_upgrades && typeof row.mascot_upgrades === 'object' ? row.mascot_upgrades : {};
  return {
    participantId: row.id,
    name: String(row.first_name || 'Soupeř').trim().split(' ')[0] || 'Soupeř',
    catId,
    upgrades: upgrades[catId] && typeof upgrades[catId] === 'object' ? upgrades[catId] : {},
    card: typeof row.equipped_card === 'string' ? row.equipped_card : null,
    trophies: Number(row.trophies) || 0,
  };
}

function matchSideOf(match, participantId) {
  if (match.p1?.participantId === participantId) return 'p1';
  if (match.p2?.participantId === participantId) return 'p2';
  return null;
}

async function requireMatch(request, matchId) {
  const row = await requireParticipantRow(request);
  const { data: match, error } = await supabase.from('game_matches').select('*').eq('id', matchId).maybeSingle();
  if (error) throw error;
  if (!match) throw httpError('Souboj nenalezen.', 404);
  const side = matchSideOf(match, row.id);
  if (!side) throw httpError('Tenhle souboj není tvůj.', 403);
  return { row, match, side };
}

// ── Kamarádi ──────────────────────────────────────────────────────────────────
// Přidávají se kódem (sdílí se odkazem); dvojice se ukládá obousměrně.
const FRIEND_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

async function ensureFriendCode(row) {
  const stats = row.battle_stats && typeof row.battle_stats === 'object' ? { ...row.battle_stats } : {};
  if (typeof stats.friendCode === 'string' && stats.friendCode.length >= 6) return stats.friendCode;
  let code = '';
  for (let i = 0; i < 6; i += 1) code += FRIEND_CODE_ALPHABET[Math.floor(Math.random() * FRIEND_CODE_ALPHABET.length)];
  stats.friendCode = code;
  await supabase.from('participants').update({ battle_stats: stats }).eq('id', row.id);
  return code;
}

function friendEntry(p) {
  return {
    id: p.id,
    name: String(p.first_name || 'Kamarád').trim().split(' ')[0] || 'Kamarád',
    mascotId: p.equipped_mascot_id || null,
    trophies: Number(p.trophies) || 0,
  };
}

// Seznam kamarádů + můj kód + čekající výzvy na souboj.
app.get('/api/game/friends', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const code = await ensureFriendCode(row);

  const { data: links, error: linksError } = await supabase
    .from('game_friends').select('friend_id').eq('participant_id', row.id);
  if (linksError) throw linksError;
  const ids = (links || []).map((l) => l.friend_id);
  let friends = [];
  if (ids.length) {
    const { data: rows, error } = await supabase
      .from('participants').select('id,first_name,equipped_mascot_id,trophies').in('id', ids);
    if (error) throw error;
    friends = (rows || []).map(friendEntry).sort((a, b) => b.trophies - a.trophies);
  }

  // Výzvy: čekající zápasy mířené na mě (posledních 10 minut).
  const freshAfter = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { data: pending, error: pendingError } = await supabase
    .from('game_matches')
    .select('id,p1,created_at')
    .eq('org_id', row.org_id)
    .eq('status', 'waiting')
    .gt('created_at', freshAfter)
    .filter('p1->>targetId', 'eq', row.id)
    .order('created_at', { ascending: false })
    .limit(5);
  if (pendingError) throw pendingError;
  const challenges = (pending || []).map((m) => ({
    matchId: m.id,
    friendId: m.p1?.participantId,
    name: m.p1?.name || 'Kamarád',
    at: m.created_at,
  }));

  response.json({ code, friends, challenges });
}));

// Přidání kamaráda kódem — zapíše obě strany najednou.
app.post('/api/game/friends/add', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const code = requiredString(request.body.code, 'code').trim().toUpperCase();
  const { data: candidates, error } = await supabase
    .from('participants')
    .select('id,first_name,equipped_mascot_id,trophies')
    .eq('org_id', row.org_id)
    .filter('battle_stats->>friendCode', 'eq', code)
    .limit(1);
  if (error) throw error;
  const friend = candidates?.[0];
  if (!friend) throw httpError('Takový kód nikdo nemá. Zkontroluj překlepy.', 404);
  if (friend.id === row.id) throw httpError('To je tvůj vlastní kód. 🙂', 400);

  const { error: upsertError } = await supabase.from('game_friends').upsert([
    { participant_id: row.id, friend_id: friend.id, org_id: row.org_id },
    { participant_id: friend.id, friend_id: row.id, org_id: row.org_id },
  ], { onConflict: 'participant_id,friend_id', ignoreDuplicates: true });
  if (upsertError) throw upsertError;

  response.json({ ok: true, friend: friendEntry(friend) });
}));

// Najít/založit souboj: náhodný soupeř, NEBO výzva kamarádovi (friendId).
app.post('/api/game/match/find', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const catId = optionalString(request.body.catId) || BATTLE_DEFAULT_CAT;
  const friendId = optionalString(request.body.friendId) || null;
  const ownedIds = battleProfilePayload(row).ownedMascotIds;
  if (catId !== BATTLE_DEFAULT_CAT && !ownedIds.includes(catId)) throw httpError('S touhle kočkou nemůžeš bojovat.', 400);
  const me = matchPlayerPayload(row, catId);

  if (friendId) {
    const { data: link } = await supabase.from('game_friends').select('friend_id')
      .eq('participant_id', row.id).eq('friend_id', friendId).maybeSingle();
    if (!link) throw httpError('Nejdřív si ho přidej do kamarádů.', 400);
  }

  // Moje staré čekající zápasy zrušit — platí vždy jen ten poslední.
  await supabase.from('game_matches').update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('org_id', row.org_id).eq('status', 'waiting').filter('p1->>participantId', 'eq', row.id);

  // Výzvy kamarádovi žijí déle než náhodné hledání (kamarád musí stihnout přijít).
  const ttl = friendId ? 10 * 60 * 1000 : MATCH_WAITING_TTL_MS;
  const freshAfter = new Date(Date.now() - ttl).toISOString();
  let finder = supabase
    .from('game_matches')
    .select('id,p1')
    .eq('org_id', row.org_id)
    .eq('status', 'waiting')
    .gt('created_at', freshAfter)
    .order('created_at', { ascending: true })
    .limit(1);
  if (friendId) {
    // Hledám výzvu od konkrétního kamaráda mířenou na mě.
    finder = finder.filter('p1->>participantId', 'eq', friendId).filter('p1->>targetId', 'eq', row.id);
  } else {
    // Náhodné párování nikdy nebere cizí výzvy.
    finder = finder.neq('p1->>participantId', row.id).is('p1->>targetId', null);
  }
  const { data: waiting, error: findError } = await finder;
  if (findError) throw findError;

  if (waiting && waiting.length) {
    // Připojení chráněné podmínkou na status — když mě někdo předběhl, čekám sám.
    const { data: claimed, error: claimError } = await supabase
      .from('game_matches')
      .update({ p2: me, status: 'active', updated_at: new Date().toISOString() })
      .eq('id', waiting[0].id)
      .eq('status', 'waiting')
      .select('id,p1')
      .maybeSingle();
    if (claimError) throw claimError;
    if (claimed) {
      response.json({ matchId: claimed.id, role: 'p2', opponent: claimed.p1 });
      return;
    }
  }

  const { data: created, error: insertError } = await supabase
    .from('game_matches')
    .insert({ org_id: row.org_id, p1: friendId ? { ...me, targetId: friendId } : me })
    .select('id')
    .single();
  if (insertError) throw insertError;
  response.json({ matchId: created.id, role: 'p1', opponent: null });
}));

// Stav zápasu + nové akce od pozice `after` (klient si drží počítadlo).
app.get('/api/game/match/:id/state', asyncRoute(async (request, response) => {
  const { match, side } = await requireMatch(request, request.params.id);
  const after = Math.max(0, Math.round(Number(request.query.after) || 0));
  const actions = Array.isArray(match.actions) ? match.actions : [];
  response.json({
    status: match.status,
    side,
    opponent: side === 'p1' ? match.p2 || null : match.p1 || null,
    actions: actions.slice(after),
    total: actions.length,
    winner: match.winner || null,
  });
}));

// Zápis vlastní akce (spin / konec tahu / vzdání / prohra bez mincí).
app.post('/api/game/match/:id/action', asyncRoute(async (request, response) => {
  const { match, side } = await requireMatch(request, request.params.id);
  if (match.status !== 'active') throw httpError('Souboj už neběží.', 409);
  const type = requiredString(request.body.type, 'type');
  if (!MATCH_ACTION_TYPES.includes(type)) throw httpError('Neznámá akce.', 400);
  const action = { side, type, at: new Date().toISOString() };
  if (type === 'spin') {
    const symbols = Array.isArray(request.body.symbols) ? request.body.symbols.map(String) : [];
    if (symbols.length !== 4 || symbols.some((s) => !MATCH_SYMBOLS.includes(s))) throw httpError('Neplatné symboly.', 400);
    const bet = Number(request.body.bet);
    if (!MATCH_BETS.includes(bet)) throw httpError('Neplatná sázka.', 400);
    action.symbols = symbols;
    action.bet = bet;
    action.abilitySeed = Math.max(0, Math.round(Number(request.body.abilitySeed) || 0)) >>> 0;
  }
  const actions = Array.isArray(match.actions) ? match.actions : [];
  const { error } = await supabase
    .from('game_matches')
    .update({ actions: [...actions, action], updated_at: new Date().toISOString() })
    .eq('id', match.id);
  if (error) throw error;
  response.json({ ok: true, total: actions.length + 1 });
}));

// Zrušení vlastního čekání (uplynul limit hledání) / zápis vítěze.
app.post('/api/game/match/:id/cancel', asyncRoute(async (request, response) => {
  const { match, side } = await requireMatch(request, request.params.id);
  if (side === 'p1' && match.status === 'waiting') {
    await supabase.from('game_matches').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', match.id).eq('status', 'waiting');
  }
  response.json({ ok: true });
}));

app.post('/api/game/match/:id/finish', asyncRoute(async (request, response) => {
  const { match } = await requireMatch(request, request.params.id);
  const winner = optionalString(request.body.winner);
  if (winner !== 'p1' && winner !== 'p2') throw httpError('Neplatný vítěz.', 400);
  if (match.status === 'active') {
    await supabase.from('game_matches').update({ status: 'finished', winner, updated_at: new Date().toISOString() }).eq('id', match.id).eq('status', 'active');
  }
  response.json({ ok: true });
}));

app.post('/api/game/battle-result', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const won = request.body.won === true;
  const botTier = Math.round(Number(request.body.botTier));
  const yarnCollected = Math.min(BATTLE_MAX_YARN, Math.max(0, Math.round(Number(request.body.yarnCollected) || 0)));
  const mascotId = optionalString(request.body.mascotId) || BATTLE_DEFAULT_CAT;

  const ownedIds = battleProfilePayload(row).ownedMascotIds;
  if (mascotId !== BATTLE_DEFAULT_CAT && !ownedIds.includes(mascotId)) {
    throw httpError('S touhle kočkou nemůžeš bojovat — nemáš ji z bedny.', 400);
  }
  const myTier = battleTierForTrophies(row.trophies);
  if (!Number.isFinite(botTier) || botTier < Math.max(0, myTier - 1) || botTier > Math.min(9, myTier + 1)) {
    throw httpError('Neplatný soupeř pro tvoje trofeje.', 400);
  }

  const stats = row.battle_stats && typeof row.battle_stats === 'object' ? { ...row.battle_stats } : {};
  const today = todayIsoDate();
  const dayCount = stats.dayKey === today ? Number(stats.dayCount) || 0 : 0;
  if (dayCount >= BATTLE_DAILY_LIMIT) {
    throw httpError(`Dnes už máš odehráno ${BATTLE_DAILY_LIMIT} soubojů — zítra zase. Mezitím se hodí trénink na klubíčka.`, 429);
  }

  const delta = BATTLE_TROPHY_MIN + Math.floor(Math.random() * (BATTLE_TROPHY_MAX - BATTLE_TROPHY_MIN + 1));
  const trophiesBefore = Number(row.trophies) || 0;
  const trophiesAfter = won ? trophiesBefore + delta : Math.max(0, trophiesBefore - delta);
  const granuleReward = (won ? 30 + botTier * 8 : 8) + yarnCollected;
  const granuleAfter = (Number(row.granule) || 0) + granuleReward;

  const streak = won ? (Number(stats.streak) || 0) + 1 : 0;
  const nextStats = {
    wins: (Number(stats.wins) || 0) + (won ? 1 : 0),
    losses: (Number(stats.losses) || 0) + (won ? 0 : 1),
    streak,
    bestStreak: Math.max(Number(stats.bestStreak) || 0, streak),
    lastBattleAt: new Date().toISOString(),
    lastMascotId: mascotId,
    dayKey: today,
    dayCount: dayCount + 1,
  };

  const { error } = await supabase
    .from('participants')
    .update({ trophies: trophiesAfter, granule: granuleAfter, battle_stats: nextStats })
    .eq('id', row.id);
  if (error) throw error;

  response.json({
    won,
    trophyDelta: won ? delta : -Math.min(delta, trophiesBefore),
    trophies: trophiesAfter,
    granuleReward,
    granule: granuleAfter,
    stats: { ...nextStats, battlesToday: nextStats.dayCount, dailyLimit: BATTLE_DAILY_LIMIT },
    tier: battleTierForTrophies(trophiesAfter),
  });
}));

app.post('/api/game/upgrade', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const mascotId = requiredString(request.body.mascotId, 'mascotId');
  const stat = requiredString(request.body.stat, 'stat');
  if (!BATTLE_UPGRADE_STATS.includes(stat)) throw httpError('Neznámé vylepšení.', 400);
  const ownedIds = battleProfilePayload(row).ownedMascotIds;
  if (mascotId !== BATTLE_DEFAULT_CAT && !ownedIds.includes(mascotId)) throw httpError('Tuhle kočku nemáš.', 400);

  const upgrades = row.mascot_upgrades && typeof row.mascot_upgrades === 'object' ? { ...row.mascot_upgrades } : {};
  const current = upgrades[mascotId] && typeof upgrades[mascotId] === 'object' ? { ...upgrades[mascotId] } : {};
  const level = Number(current[stat]) || 0;
  if (level >= BATTLE_MAX_UPGRADE_LEVEL) throw httpError('Tohle vylepšení už je na maximu.', 400);
  const cost = battleUpgradeCost(level);
  const granule = Number(row.granule) || 0;
  if (granule < cost) throw httpError(`Chybí ti ${cost - granule} granulí. Vyhraj další souboj.`, 400);

  current[stat] = level + 1;
  upgrades[mascotId] = current;
  const { error } = await supabase
    .from('participants')
    .update({ granule: granule - cost, mascot_upgrades: upgrades })
    .eq('id', row.id);
  if (error) throw error;
  response.json({ granule: granule - cost, upgrades, mascotId, stat, level: level + 1 });
}));

// Meziodměny za trofeje: mezi arénami (po 120) jsou tři milníky na +30/+60/+90
// trofejí; každý jde vyzvednout jednou a dá granule (víc v pozdějších arénách).
app.post('/api/game/claim-trophy-reward', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const threshold = Math.round(Number(request.body.threshold));
  const tier = Math.floor(threshold / 120);
  const remainder = threshold % 120;
  if (!Number.isFinite(threshold) || tier < 0 || tier > 8 || ![30, 60, 90].includes(remainder)) {
    throw httpError('Neplatný milník.', 400);
  }
  if ((Number(row.trophies) || 0) < threshold) {
    throw httpError('Na tenhle milník ještě nemáš dost trofejí.', 400);
  }
  const stats = row.battle_stats && typeof row.battle_stats === 'object' ? { ...row.battle_stats } : {};
  const claimed = Array.isArray(stats.claimedTrophyRewards) ? [...stats.claimedTrophyRewards] : [];
  if (claimed.includes(threshold)) throw httpError('Tahle odměna už je vyzvednutá.', 400);
  const reward = 20 + tier * 10;
  claimed.push(threshold);
  stats.claimedTrophyRewards = claimed;
  const granule = (Number(row.granule) || 0) + reward;
  const { error } = await supabase
    .from('participants')
    .update({ granule, battle_stats: stats })
    .eq('id', row.id);
  if (error) throw error;
  response.json({ reward, granule, claimedTrophyRewards: claimed });
}));

// Historie docházky účastníka — dítě (a jeho appka) vidí všechny tréninky,
// kde ho trenér zapsal. Záznamy drží jen jména, takže se páruje podle jména
// dítěte v rámci jeho organizace.
app.get('/api/participant/attendance-history', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const fullName = `${row.first_name || ''} ${row.last_name || ''}`.trim().toLowerCase();
  if (!fullName) return response.json({ entries: [] });

  const { data: records, error } = await supabase
    .from('child_attendance_records')
    .select('id,date_text,location,attendees,created_at')
    .eq('org_id', row.org_id || VYS_ORG_ID)
    .order('created_at', { ascending: false })
    .limit(400);
  if (error) throw error;

  const entries = [];
  for (const record of records || []) {
    const attendees = Array.isArray(record.attendees) ? record.attendees : [];
    const mine = attendees.find((item) => String(item?.name || '').trim().toLowerCase() === fullName);
    if (!mine) continue;
    entries.push({
      id: record.id,
      date: record.date_text || (record.created_at ? new Date(record.created_at).toLocaleDateString('cs-CZ') : ''),
      location: record.location || '',
      time: mine.time || null,
      method: mine.method || null,
      createdAt: record.created_at,
    });
    if (entries.length >= 120) break;
  }
  response.json({ entries, total: entries.length });
}));

// Denní automat: jedno roztočení zdarma na kalendářní den (reset o půlnoci v Praze).
// Odměny (granule, klubíčka,
// sleva na kroužek, lekce zdarma) si každá organizace nastaví v adminu —
// server losuje podle vah a odměnu rovnou připíše.
app.post('/api/game/daily-spin', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const settings = dailySpinConfig(await orgGameSettings(row.org_id));
  if (!settings.enabled) throw httpError('Denní automat tu není zapnutý.', 403);

  const stats = row.battle_stats && typeof row.battle_stats === 'object' ? { ...row.battle_stats } : {};
  const last = stats.lastDailySpinAt ? Date.parse(stats.lastDailySpinAt) : 0;
  const now = Date.now();
  if (Number.isFinite(last) && last > 0 && pragueDayKey(last) === pragueDayKey(now)) {
    throw httpError('Dnes už jsi točil — zkus to zase zítra.', 429);
  }

  // Lekce zdarma dává smysl jen s aktivní vstupovou permanentkou.
  let activePass = null;
  const { data: passes } = await supabase
    .from('digital_passes')
    .select('id,total_entries,used_entries,pass_kind,title')
    .eq('participant_id', row.id)
    .order('created_at', { ascending: false })
    .limit(10);
  for (const pass of passes || []) {
    if (pass.pass_kind === 'membership' || isTicketPass(pass)) continue;
    if (Number(pass.total_entries || 0) > Number(pass.used_entries || 0)) { activePass = pass; break; }
  }

  const ownedCards = Array.isArray(row.owned_cards) ? row.owned_cards.filter((c) => typeof c === 'string') : [];
  const unownedCards = GAME_CARD_IDS.filter((id) => !ownedCards.includes(id));

  const pool = settings.rewards.filter((reward) => {
    if (!reward.enabled || reward.weight <= 0) return false;
    if (reward.kind === 'free_lesson') return Boolean(activePass);
    // Karta se losuje, jen dokud má dítě co sbírat.
    if (reward.kind === 'card') return unownedCards.length > 0;
    if (reward.kind === 'granule' || reward.kind === 'coins') return reward.amount > 0;
    return true;
  });
  if (!pool.length) throw httpError('Automat nemá nastavené žádné odměny.', 400);

  const totalWeight = pool.reduce((sum, reward) => sum + reward.weight, 0);
  let roll = Math.random() * totalWeight;
  let picked = pool[pool.length - 1];
  for (const reward of pool) {
    roll -= reward.weight;
    if (roll <= 0) { picked = reward; break; }
  }

  stats.lastDailySpinAt = new Date(now).toISOString();
  const update = { battle_stats: stats };
  const result = { kind: picked.kind };

  if (picked.kind === 'granule') {
    update.granule = (Number(row.granule) || 0) + picked.amount;
    result.amount = picked.amount;
    result.granule = update.granule;
  } else if (picked.kind === 'coins') {
    const { data: coinsRow } = await supabase.from('participants').select('coins').eq('id', row.id).maybeSingle();
    update.coins = (Number(coinsRow?.coins) || 0) + picked.amount;
    result.amount = picked.amount;
    result.coins = update.coins;
  } else if (picked.kind === 'card') {
    const cardId = unownedCards[Math.floor(Math.random() * unownedCards.length)];
    update.owned_cards = [...ownedCards, cardId];
    result.cardId = cardId;
    result.ownedCards = update.owned_cards;
  } else if (picked.kind === 'discount') {
    // Unikátní jednorázový kód vázaný na organizaci — uloží se jako poukaz
    // a při platbě kroužku ho server ověří i spotřebuje (gameVoucherDiscount).
    let suffix = '';
    for (let i = 0; i < 6; i += 1) suffix += FRIEND_CODE_ALPHABET[Math.floor(Math.random() * FRIEND_CODE_ALPHABET.length)];
    const code = `AUTOMAT-${suffix}`;
    const { data: voucher, error: voucherError } = await supabase
      .from('game_vouchers')
      .insert({ org_id: row.org_id, participant_id: row.id, kind: 'discount', percent: picked.percent, code })
      .select('id')
      .single();
    if (voucherError) throw voucherError;
    result.percent = picked.percent;
    result.code = code;
    result.voucherId = voucher.id;
  } else if (picked.kind === 'free_lesson' && activePass) {
    // Vstup zdarma se nepřipisuje hned — je to poukaz, který trenér na místě
    // aktivuje právě jednou (POST /api/game/vouchers/:id/activate).
    const { data: voucher, error: voucherError } = await supabase
      .from('game_vouchers')
      .insert({ org_id: row.org_id, participant_id: row.id, kind: 'free_lesson' })
      .select('id')
      .single();
    if (voucherError) throw voucherError;
    result.passTitle = activePass.title || 'permanentka';
    result.voucherId = voucher.id;
  }

  const { error } = await supabase.from('participants').update(update).eq('id', row.id);
  if (error) throw error;
  response.json({ reward: result, nextSpinAt: nextPragueMidnightIso(now) });
}));

// ── Výhry z automatu (poukazy) ────────────────────────────────────────────────
function voucherPayload(v) {
  return { id: v.id, kind: v.kind, percent: v.percent ?? null, code: v.code ?? null, status: v.status, createdAt: v.created_at, usedAt: v.used_at ?? null };
}

// Moje poukazy — aktivní nahoře, pak nedávno použité.
app.get('/api/game/vouchers', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const { data, error } = await supabase
    .from('game_vouchers')
    .select('id,kind,percent,code,status,created_at,used_at')
    .eq('participant_id', row.id)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) throw error;
  const vouchers = (data || []).sort((a, b) => (a.status === b.status ? 0 : a.status === 'active' ? -1 : 1));
  response.json({ vouchers: vouchers.map(voucherPayload) });
}));

// Aktivace vstupu zdarma — jen jednou (podmíněný UPDATE), přidá vstup na
// aktivní vstupovou permanentku. Mačká trenér na místě.
app.post('/api/game/vouchers/:id/activate', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const { data: voucher, error } = await supabase
    .from('game_vouchers')
    .select('id,kind,status,participant_id')
    .eq('id', request.params.id)
    .maybeSingle();
  if (error) throw error;
  if (!voucher || voucher.participant_id !== row.id) throw httpError('Poukaz nenalezen.', 404);
  if (voucher.kind !== 'free_lesson') throw httpError('Tenhle poukaz se aktivuje při platbě kódem.', 400);
  if (voucher.status !== 'active') throw httpError('Poukaz už byl použitý.', 409);

  let activePass = null;
  const { data: passes } = await supabase
    .from('digital_passes')
    .select('id,total_entries,used_entries,pass_kind,title')
    .eq('participant_id', row.id)
    .order('created_at', { ascending: false })
    .limit(10);
  for (const pass of passes || []) {
    if (pass.pass_kind === 'membership' || isTicketPass(pass)) continue;
    if (Number(pass.total_entries || 0) > Number(pass.used_entries || 0)) { activePass = pass; break; }
  }
  if (!activePass) throw httpError('Nemáš aktivní permanentku, na kterou by šel vstup přidat.', 400);

  // Jednorázovost: UPDATE podmíněný statusem — druhé kliknutí nic nenajde.
  const { data: claimed, error: claimError } = await supabase
    .from('game_vouchers')
    .update({ status: 'used', used_at: new Date().toISOString(), used_note: `vstup na ${activePass.title || 'permanentku'}` })
    .eq('id', voucher.id)
    .eq('status', 'active')
    .select('id')
    .maybeSingle();
  if (claimError) throw claimError;
  if (!claimed) throw httpError('Poukaz už byl použitý.', 409);

  const { error: passError } = await supabase
    .from('digital_passes')
    .update({ total_entries: Number(activePass.total_entries || 0) + 1 })
    .eq('id', activePass.id);
  if (passError) throw passError;

  response.json({ ok: true, passTitle: activePass.title || 'permanentka' });
}));

// Žebříček trofejí v rámci organizace (top 20 + moje pozice).
app.get('/api/game/leaderboard', asyncRoute(async (request, response) => {
  const row = await requireParticipantRow(request);
  const orgId = row.org_id || VYS_ORG_ID;
  const { data: top, error } = await supabase
    .from('participants')
    .select('id,first_name,last_name,trophies,equipped_mascot_id,battle_stats')
    .eq('org_id', orgId)
    .gt('trophies', 0)
    .order('trophies', { ascending: false })
    .limit(20);
  if (error) throw error;
  const entries = (top || [])
    .filter((p) => !String(p.id).startsWith('demo-'))
    .map((p, index) => ({
      rank: index + 1,
      id: p.id,
      name: `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Účastník',
      trophies: Number(p.trophies) || 0,
      mascotId: p.equipped_mascot_id || null,
      wins: Number(p.battle_stats?.wins) || 0,
      isMe: p.id === row.id,
    }));
  let myRank = entries.find((e) => e.isMe)?.rank ?? null;
  if (!myRank) {
    const { count } = await supabase
      .from('participants')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', orgId)
      .gt('trophies', Number(row.trophies) || 0);
    myRank = (count ?? 0) + 1;
  }
  response.json({ entries, myRank, myTrophies: Number(row.trophies) || 0 });
}));

// ============================================================================
// Multi-tenant SaaS (Phase 5): organization registration + subscription billing
// ============================================================================
// Ceník (od 22. 12. 2026): klub začíná ve verzi zdarma, bez karty. Plnou verzi
// si zapne v adminu (Nastavení → Předplatné) a platí podle počtu aktivních dětí.
// The VYS org is the platform owner: stripe_customer_id = NULL,
// subscription_status = 'exempt' — exempt from every check in this section.
//
// Tohle je zdroj pravdy pro účtování. Stejná čísla ukazuje prodejní web
// (aplikacevys.cz `src/lib/org-plans.ts`) — měnit obě místa najednou.
const ORG_TRIAL_DAYS = 0; // 0 = bez zkušební doby, plná verze se platí hned (David 22. 12. 2026). Kladné číslo ji vrátí, jednou za klub.
const ORG_SELF_REGISTRATION_ENABLED = true;
const ORG_FREE_CHILD_LIMIT = 20;
const ORG_YEARLY_MONTHS_CHARGED = 10; // roční platba = 10 měsíců, dva jsou zdarma
const ORG_PAYMENT_GRACE_DAYS = 14; // po neúspěšné platbě běží plná verze ještě 14 dní
const ORG_ACTIVE_CHILD_DAYS = 180; // zrcadlí SQL funkci teamvys_org_child_usage
const ORG_PLAN_TIERS = {
  full_100: { label: 'Do 100 dětí', childLimit: 100, monthlyCzk: 990 },
  full_300: { label: 'Do 300 dětí', childLimit: 300, monthlyCzk: 2490 },
  full_600: { label: 'Do 600 dětí', childLimit: 600, monthlyCzk: 3490 },
};
const ORG_PLAN_COLUMNS = 'id,name,contact_email,org_type,subscription_status,feature_flags,plan,plan_interval,plan_child_limit,stripe_customer_id,stripe_subscription_id,trial_ends_at,subscription_ends_at,plan_cancel_at,plan_payment_failed_at,plan_limit_notified_at';

// Moduly, které verze zdarma nemá. Při přechodu na zdarma se vypnou (data
// zůstávají) a zapamatují, po návratu na plnou verzi se vrátí.
const FREE_PLAN_MODULES = { coordinators: false, nfc: false, childProfile: 'simple', camps: false, workshops: false, chat: false, freeLesson: false };

function orgPlanPriceCzk(planKey, interval) {
  const tier = ORG_PLAN_TIERS[planKey];
  if (!tier) return null;
  return interval === 'year' ? tier.monthlyCzk * ORG_YEARLY_MONTHS_CHARGED : tier.monthlyCzk;
}

function orgPlanIsFull(org) {
  if (!org) return false;
  if (org.subscription_status === 'exempt') return true;
  return Boolean(org.plan) && org.plan !== 'free';
}

// Kolik aktivních dětí klub smí mít. null = bez limitu (Team VYS, dohoda).
function orgChildLimit(org) {
  if (!org || org.subscription_status === 'exempt') return null;
  if (org.plan === 'full_custom') {
    const agreed = Number(org.plan_child_limit);
    return Number.isFinite(agreed) && agreed > 0 ? Math.round(agreed) : null;
  }
  return ORG_PLAN_TIERS[org.plan]?.childLimit ?? ORG_FREE_CHILD_LIMIT;
}

async function orgPlanRow(orgId) {
  const { data, error } = await supabase.from('organizations').select(ORG_PLAN_COLUMNS).eq('id', orgId).maybeSingle();
  if (error) throw error;
  return data || null;
}

// Aktivní dítě = dítě se zaplaceným nákupem v klubu za posledních 180 dní.
async function orgChildUsage(orgId, participantId = null) {
  const { data, error } = await supabase.rpc('teamvys_org_child_usage', { p_org: orgId, p_participant: participantId });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  return { activeChildren: Number(row?.active_children) || 0, participantActive: row?.participant_active === true };
}

function modulesFromFeatureFlags(flags) {
  const source = flags && typeof flags === 'object' ? flags : {};
  return {
    coordinators: source.module_coordinators === true,
    nfc: source.module_nfc === true,
    childProfile: source.shared_game === true ? 'game' : source.shared_mascots === true ? 'rewards' : 'simple',
    camps: source.trainer_camps === true,
    workshops: source.trainer_workshop_registration === true,
    chat: source.module_chat === true,
    freeLesson: source.module_free_lesson === true,
  };
}

// feature_flags po změně balíčku. Klíč plan_full čte admin (schová sekce plné verze).
function featureFlagsForPlan(currentFlags, full) {
  const flags = { ...(currentFlags && typeof currentFlags === 'object' ? currentFlags : {}) };
  if (full) {
    if (flags.plan_full === true) return flags; // klub už plnou verzi má, jeho volby zůstávají
    const saved = flags.plan_saved_modules && typeof flags.plan_saved_modules === 'object' ? parseOrgModulesInput(flags.plan_saved_modules) : {};
    Object.assign(flags, moduleFeatureFlags({ ...DEFAULT_NEW_CLUB_MODULES, ...saved }));
    delete flags.plan_saved_modules;
    flags.plan_full = true;
    return flags;
  }
  if (flags.plan_full === true) flags.plan_saved_modules = modulesFromFeatureFlags(flags);
  Object.assign(flags, moduleFeatureFlags(FREE_PLAN_MODULES));
  flags.plan_full = false;
  return flags;
}

async function setOrgPlan(org, { plan, interval = null, status = null, extra = {} }) {
  const full = plan !== 'free';
  const update = {
    plan,
    plan_interval: full ? interval : null,
    feature_flags: featureFlagsForPlan(org.feature_flags, full),
    ...extra,
  };
  if (status) update.subscription_status = status;
  const { error } = await supabase.from('organizations').update(update).eq('id', org.id).neq('subscription_status', 'exempt');
  if (error) throw error;
  orgStatusCache.delete(org.id);
  return { ...org, ...update };
}

// Funkce plné verze (hromadné zprávy, výplaty trenérům, moduly) ve verzi zdarma nejdou.
async function assertOrgFullPlan(orgId, what) {
  if (!orgId || orgId === VYS_ORG_ID) return;
  const org = await orgPlanRow(orgId);
  if (orgPlanIsFull(org)) return;
  throw httpError(`${what} v plné verzi. Zapnete ji v Nastavení, část Předplatné.`, 403);
}

// Plný klub nepřijme platbu za další dítě. Dítě, které už aktivní je, platí dál.
async function assertOrgHasRoomForChild(orgId, participantId) {
  if (!orgId || orgId === VYS_ORG_ID) return;
  const org = await orgPlanRow(orgId);
  const limit = orgChildLimit(org);
  if (limit === null) return;
  const usage = await orgChildUsage(orgId, participantId);
  if (usage.participantActive || usage.activeChildren < limit) return;
  await notifyOrgChildLimitReached(org, limit).catch((notifyError) => console.error(`Child limit notice failed for org ${orgId}:`, notifyError?.message || notifyError));
  throw httpError(`Klub ${org.name} má teď plno a platbu za další dítě přijmout nemůže. Dejte prosím vědět správci klubu.`, 409);
}

// Správci klubu nejvýš jednou denně: rodič nemohl zaplatit, protože je klub na limitu.
async function notifyOrgChildLimitReached(org, limit) {
  const last = org.plan_limit_notified_at ? new Date(org.plan_limit_notified_at).getTime() : 0;
  if (Date.now() - last < MS_PER_DAY) return;
  const { error } = await supabase.from('organizations').update({ plan_limit_notified_at: new Date().toISOString() }).eq('id', org.id);
  if (error) throw error;
  const emailer = paymentEmailer();
  if (!emailer || !org.contact_email) return;
  const full = orgPlanIsFull(org);
  await emailer.sendMail({
    from: smtpFrom,
    to: org.contact_email,
    subject: `${org.name}: rodič nemohl zaplatit, klub je na limitu dětí`,
    text: [
      'Dobrý den,',
      '',
      `rodič chtěl právě zaplatit za další dítě, ale klub ${org.name} už má ${limit} aktivních dětí. To je limit ${full ? 'vašeho balíčku' : 'verze zdarma'}, takže platba neprošla.`,
      '',
      full
        ? 'Větší balíček vyberete v administraci: Nastavení, část Předplatné. Změna platí hned a rodič může zaplatit znovu.'
        : `Plnou verzi zapnete v administraci: Nastavení, část Předplatné. Zabere to pár minut a rodič pak může zaplatit znovu.`,
      '',
      `${WEB_APP_URL}/admin`,
      '',
      'Team VYS s.r.o.',
    ].join('\n'),
  });
}


// Organization existence verification — the IČO must exist in the Czech
// business registry (ARES). Returns the official registered name.
async function verifyIcoInAres(ico) {
  const normalized = String(ico || '').replace(/\s+/g, '');
  if (!/^\d{8}$/.test(normalized)) throw httpError('IČO musí mít 8 číslic.', 400);

  let aresResponse;
  try {
    aresResponse = await fetch(`https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${normalized}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
  } catch (aresError) {
    console.warn(`ARES lookup failed for ${normalized}: ${aresError.message}`);
    // ARES outage must not block registration entirely — mark as unverified.
    return { ico: normalized, aresName: null };
  }

  if (aresResponse.status === 404) throw httpError('Organizace s tímto IČO nebyla nalezena v registru ARES.', 400);
  if (!aresResponse.ok) {
    console.warn(`ARES lookup returned ${aresResponse.status} for ${normalized}`);
    return { ico: normalized, aresName: null };
  }

  const subject = await aresResponse.json();
  return { ico: normalized, aresName: subject?.obchodniJmeno || null };
}

function mapStripeSubscriptionStatus(stripeStatus) {
  switch (stripeStatus) {
    case 'trialing': return 'trialing';
    case 'active': return 'active';
    case 'past_due': return 'past_due';
    case 'canceled':
    case 'unpaid':
    case 'incomplete_expired':
      return 'canceled';
    default: return null; // 'incomplete', 'paused' → leave current status untouched
  }
}

async function orgByStripeCustomerId(customerId) {
  if (!customerId) return null;
  const { data, error } = await supabase
    .from('organizations')
    .select('id,name,contact_email,subscription_status,plan')
    .eq('stripe_customer_id', customerId)
    .neq('subscription_status', 'exempt')
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

async function findAuthUserByEmail(email) {
  const target = normalizedEmail(email);
  let page = 1;
  for (;;) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const match = (data?.users || []).find((user) => normalizedEmail(user.email) === target);
    if (match) return match;
    if (!data || (data.users || []).length < 200) return null;
    page += 1;
    if (page > 50) return null; // safety bound
  }
}

// Create the org admin auth account with the password chosen at registration.
// Returns the auth user id. If an account with this email already exists, we
// only reset its password when it's our own abandoned-registration orphan
// (flagged org_registration_pending) — never an existing real account, which
// would be an account-takeover vector since e-mail ownership isn't verified.
async function upsertPendingOrgAdminUser(email, password, adminName) {
  const { data: created, error: createError } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { role: 'admin', name: adminName, org_registration_pending: 'true' },
  });
  if (!createError) return created?.user?.id || null;

  if (!/already.*registered|already.*exists|email.*exists/i.test(createError.message || '')) {
    throw createError;
  }

  const existing = await findAuthUserByEmail(email);
  const isOurOrphan = existing && existing.user_metadata?.org_registration_pending === 'true';
  if (!existing || !isOurOrphan) {
    throw httpError('Tento e-mail už má účet na Team VYS. Přihlaste se, nebo použijte jiný e-mail.', 409);
  }

  const { error: updateError } = await supabase.auth.admin.updateUserById(existing.id, {
    password,
    user_metadata: { ...(existing.user_metadata || {}), role: 'admin', name: adminName, org_registration_pending: 'true' },
  });
  if (updateError) throw updateError;
  return existing.id;
}

// Volby modulů z registrace (Stripe metadata `org_modules`, JSON). Chybí-li,
// nebo jsou nečitelné, klub začne s minimem: bez koordinátorů, bez hry, bez NFC.
function orgModulesFromMetadata(raw) {
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(String(raw)) : null;
  } catch {
    parsed = null;
  }
  return { ...DEFAULT_NEW_CLUB_MODULES, ...parseOrgModulesInput(parsed) };
}

// Výchozí feature_flags nového cizího klubu. Parkourový obsah Team VYS zůstává
// vypnutý natvrdo, moduly podle voleb z registrace (zapnout jdou kdykoli v adminu).
function externalOrgFeatureFlags(modules) {
  return {
    org_type: 'external',
    participant_wristbands: false,
    participant_trick_xp: false,
    participant_vys_leaderboard: false,
    participant_spots_map: false,
    participant_vys_quest_map: false,
    participant_tutorials: false,
    trainer_qr_codes: false,
    trainer_spots: false,
    trainer_leaderboard_qr_xp: false,
    coordinator_forgotten_attendance: true,
    coordinator_training_ratings: true,
    coordinator_attendance_stats: true,
    ...moduleFeatureFlags({ ...DEFAULT_NEW_CLUB_MODULES, ...modules }),
  };
}

// Založí řádek organizace, souhlasy a povýší účet správce. Běžná registrace
// zakládá verzi zdarma a čeká na schválení, pozvánka od Team VYS dává plnou
// verzi bez placení a je hned aktivní.
async function provisionOrganization({ orgName, contactEmail, adminName, adminUserId, ico, aresName, legalVersion, sportType, city, modules, stripeCustomerId, status, plan = 'free', note }) {
  const consentAt = new Date().toISOString();

  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .insert({
      name: orgName,
      org_type: 'external',
      sport_type: sportType || null,
      city: city || null,
      contact_email: contactEmail,
      ico: ico || null,
      ares_name: aresName || null,
      stripe_customer_id: stripeCustomerId || null,
      subscription_status: status,
      plan,
      trial_ends_at: null,
      terms_accepted_at: consentAt,
      terms_version: legalVersion,
      dpa_accepted_at: consentAt,
      dpa_version: legalVersion,
      // Plná verze: platí moduly, které si klub vybral. Zdarma: moduly plné verze vypnuté.
      feature_flags: plan !== 'free'
        ? { ...externalOrgFeatureFlags(modules), plan_full: true }
        : featureFlagsForPlan(externalOrgFeatureFlags(modules), false),
    })
    .select('id,name,contact_email')
    .single();
  if (orgError) throw orgError;

  // Audit trail: kept even if the org row is later deleted.
  await supabase.from('legal_consents').insert([
    { subject_type: 'organization', subject_id: org.id, consent_type: 'terms', version: legalVersion, accepted_at: consentAt },
    { subject_type: 'organization', subject_id: org.id, consent_type: 'dpa', version: legalVersion, accepted_at: consentAt },
  ]);

  // Allow the admin email through the existing admin-invite gate, scoped to the new org.
  const { error: inviteError } = await supabase
    .from('admin_account_invites')
    .upsert({ email: contactEmail, active: true, note: note || `Org registration: ${orgName}`, org_id: org.id }, { onConflict: 'email' });
  if (inviteError) throw inviteError;

  // Promote the auth account (created at registration with the chosen password)
  // to admin of the new org. app_profiles is the source of truth for server-side
  // admin checks; updating org_id also fires the membership-sync trigger.
  let provisionedUserId = adminUserId || null;
  if (adminUserId) {
    try {
      await supabase.auth.admin.updateUserById(adminUserId, {
        user_metadata: { role: 'admin', name: adminName, org_id: org.id },
      });
    } catch (metaError) {
      console.warn(`Org provisioning: auth metadata update failed for ${adminUserId}: ${metaError.message}`);
    }
    const { error: profileError } = await supabase
      .from('app_profiles')
      .update({ role: 'admin', org_id: org.id, name: adminName, email: contactEmail })
      .eq('id', adminUserId);
    if (profileError) console.warn(`Org provisioning: app_profiles promote failed for ${adminUserId}: ${profileError.message}`);

    // The signup trigger created a default VYS membership before the org existed
    // (org_id defaulted to VYS). Updating app_profiles.org_id above adds the new
    // org membership via the sync trigger, but the stale VYS membership lingers
    // and would leak VYS data through org-scoped RLS. Remove every membership
    // except the new org so the admin sees ONLY their organization.
    const { error: membershipError } = await supabase
      .from('organization_members')
      .delete()
      .eq('profile_id', adminUserId)
      .neq('org_id', org.id);
    if (membershipError) console.warn(`Org provisioning: stale membership cleanup failed for ${adminUserId}: ${membershipError.message}`);
  } else {
    // Fallback for legacy sessions without a pre-created account: create the
    // user now; the org-aware signup trigger stamps role/org_id.
    const { data: created, error: createError } = await supabase.auth.admin.createUser({
      email: contactEmail,
      email_confirm: true,
      user_metadata: { role: 'admin', name: adminName, org_id: org.id },
    });
    if (createError && !/already.*registered|already.*exists/i.test(createError.message || '')) throw createError;
    provisionedUserId = created?.user?.id || null;
  }

  return { ...org, adminUserId: provisionedUserId };
}

async function handleOrgInvoicePaid(invoice) {
  const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  const org = await orgByStripeCustomerId(customerId);
  if (!org) return; // not an org-subscription invoice
  if (org.subscription_status === 'pending_approval') return; // approval gate: Stripe events must not activate a pending org
  // Nulová faktura (zkušební doba, dobropis při změně balíčku) nic nemění; klub bez placeného balíčku taky ne.
  if (!(Number(invoice.amount_paid) > 0) || !ORG_PLAN_TIERS[org.plan]) return;

  const periodEnd = invoice.lines?.data?.[0]?.period?.end;
  const { error } = await supabase
    .from('organizations')
    .update({
      subscription_status: 'active',
      subscription_ends_at: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
      plan_payment_failed_at: null,
    })
    .eq('id', org.id)
    .neq('subscription_status', 'exempt');
  if (error) throw error;

  // SMS v ceně předplatného (vypnuto, dokud je SMS_PLAN_CREDITS_PER_INVOICE = 0).
  if (SMS_PLAN_CREDITS_PER_INVOICE > 0 && invoice.id && Number(invoice.amount_paid) > 0) {
    await addSmsCredits({
      orgId: org.id,
      credits: SMS_PLAN_CREDITS_PER_INVOICE,
      id: `plan-${invoice.id}`,
      kind: 'grant',
      note: 'SMS v ceně předplatného',
    }).catch((grantError) => console.error('SMS plan credit grant failed:', grantError?.message || grantError));
  }
}

function stripeSubscriptionPeriodEnd(subscription) {
  // Novější verze Stripe API drží konec období u položky předplatného.
  return subscription.current_period_end || subscription.items?.data?.[0]?.current_period_end || null;
}

// Stripe hlásí změnu předplatného klubu → balíček a stav v databázi.
async function syncOrgSubscriptionStatus(subscription, isDeleted) {
  if (subscription.metadata?.org_plan_checkout !== 'true') return;
  const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
  const orgId = optionalString(subscription.metadata?.org_id);
  const org = orgId ? await orgPlanRow(orgId) : null;
  if (!org || org.subscription_status === 'exempt' || org.subscription_status === 'pending_approval') return;

  const stripeStatus = isDeleted ? 'canceled' : subscription.status;
  if (['canceled', 'unpaid', 'incomplete_expired'].includes(stripeStatus)) {
    // Konec staršího předplatného nesmí shodit to, které klub platí teď.
    if (org.stripe_subscription_id && org.stripe_subscription_id !== subscription.id) return;
    await downgradeOrgToFree(org);
    return;
  }
  if (!['trialing', 'active', 'past_due'].includes(stripeStatus)) return; // incomplete, paused: počkáme

  const planKey = optionalString(subscription.metadata?.plan);
  if (!ORG_PLAN_TIERS[planKey]) return;
  const periodEnd = stripeSubscriptionPeriodEnd(subscription);
  const cancelAt = subscription.cancel_at || (subscription.cancel_at_period_end ? periodEnd : null);
  const extra = {
    stripe_customer_id: customerId || org.stripe_customer_id,
    stripe_subscription_id: subscription.id,
    plan_cancel_at: cancelAt ? new Date(cancelAt * 1000).toISOString() : null,
    // Neúspěšná platba klub nezamyká: plná verze běží dál a po 14 dnech spadne na verzi zdarma.
    plan_payment_failed_at: stripeStatus === 'past_due' ? (org.plan_payment_failed_at || new Date().toISOString()) : null,
  };
  if (periodEnd) extra.subscription_ends_at = new Date(periodEnd * 1000).toISOString();
  if (subscription.trial_end) extra.trial_ends_at = new Date(subscription.trial_end * 1000).toISOString();

  await setOrgPlan(org, {
    plan: planKey,
    interval: subscription.metadata?.interval === 'year' ? 'year' : 'month',
    status: stripeStatus === 'trialing' ? 'trialing' : 'active',
    extra,
  });
}

// Dokončený přechod na plnou verzi (Stripe Checkout). Volá ho webhook i admin
// po návratu z platby, takže funguje, i když webhook nedorazí. Idempotentní.
async function applyOrgPlanCheckoutSession(session) {
  if (session.metadata?.org_plan_checkout !== 'true') return null;
  const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
  if (!subscriptionId) return null;
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  await syncOrgSubscriptionStatus(subscription, false);
  return optionalString(session.metadata?.org_id);
}

// Plná verze skončila (zrušení, nezaplaceno) → klub běží dál ve verzi zdarma.
async function downgradeOrgToFree(org) {
  if (org.plan === 'free') return org;
  const next = await setOrgPlan(org, {
    plan: 'free',
    status: 'active',
    extra: { stripe_subscription_id: null, plan_cancel_at: null, plan_payment_failed_at: null, subscription_ends_at: null },
  });
  console.info(`Organization ${org.id} (${org.name}) moved to the free plan.`);
  try {
    const emailer = paymentEmailer();
    if (emailer && org.contact_email) {
      await emailer.sendMail({
        from: smtpFrom,
        to: org.contact_email,
        subject: `${org.name}: plná verze skončila, pokračujete ve verzi zdarma`,
        text: [
          'Dobrý den,',
          '',
          `plná verze klubu ${org.name} skončila. Klub běží dál ve verzi zdarma: do ${ORG_FREE_CHILD_LIMIT} aktivních dětí a bez modulů plné verze.`,
          'O žádná data jste nepřišli. Moduly se jen schovaly a po návratu na plnou verzi budou zpátky tak, jak jste je nechali.',
          '',
          'Plnou verzi zapnete kdykoli znovu v administraci: Nastavení, část Předplatné.',
          `${WEB_APP_URL}/admin`,
          '',
          'Team VYS s.r.o.',
        ].join('\n'),
      });
    }
  } catch (emailError) {
    console.error(`Free plan notice failed for org ${org.id}:`, emailError?.message || emailError);
  }
  return next;
}

// Denně: klub, kterému platba neprošla ani po 14 dnech, přejde na verzi zdarma.
async function enforceOrgPlanPayments() {
  const cutoff = new Date(Date.now() - ORG_PAYMENT_GRACE_DAYS * MS_PER_DAY).toISOString();
  const { data: orgs, error } = await supabase
    .from('organizations')
    .select(ORG_PLAN_COLUMNS)
    .neq('subscription_status', 'exempt')
    .neq('plan', 'free')
    .lt('plan_payment_failed_at', cutoff);
  if (error) throw error;
  let moved = 0;
  for (const org of orgs || []) {
    if (stripe && org.stripe_subscription_id) {
      try {
        await stripe.subscriptions.cancel(org.stripe_subscription_id);
      } catch (cancelError) {
        console.warn(`Stripe subscription cancel failed for org ${org.id}: ${cancelError.message}`);
      }
    }
    await downgradeOrgToFree(org);
    moved += 1;
  }
  return moved;
}

async function sendOrgOnboardingEmail(org, adminName, trialEndsAt, { free = false } = {}) {
  const emailer = paymentEmailer();
  if (!emailer || !org.contact_email) {
    console.info(`Org onboarding email skipped for ${org.id}: SMTP not configured or missing contact email.`);
    return;
  }

  const billingLines = free
    ? ['Systém máte od nás zdarma. Kartu jsme po vás nechtěli a nic se vám nestrhává.']
    : [
      `Začínáte ve verzi zdarma: do ${ORG_FREE_CHILD_LIMIT} aktivních dětí, bez karty a bez časového omezení.`,
      'Až budete chtít víc dětí nebo další funkce, plnou verzi zapnete v administraci v Nastavení, část Předplatné.',
    ];
  const lines = [
    `Dobrý den, ${adminName},`,
    '',
    free
      ? `váš klub ${org.name} je založený a můžete začít.`
      : `vaše organizace ${org.name} byla schválena a je aktivní. Vítejte!`,
    '',
    ...billingLines,
    '',
    `Přihlaste se do administrace na ${WEB_APP_URL}/admin/prihlaseni`,
    'e-mailem a heslem, které jste si zvolili při registraci.',
    '',
    'První kroky:',
    '1. Zapněte platby kartou. Dole v menu otevřete Nastavení (svítí u něj jednička) a klikněte na „Zapnout platby kartou“. Provedeme vás tím krok za krokem a nic k tomu předem mít nemusíte. Zabere to asi čtvrt hodiny a peníze od rodičů chodí rovnou na váš bankovní účet.',
    '2. Založte první kroužek nebo lekci.',
    '3. Pozvěte trenéry a pošlete rodičům odkaz na aplikaci.',
    '',
    'Kdyby cokoli nešlo, stačí odpovědět na tento e-mail.',
    '',
    'Team VYS s.r.o.',
  ];

  await emailer.sendMail({
    from: smtpFrom,
    to: org.contact_email,
    subject: free ? `Klub ${org.name} je založený` : `Organizace ${org.name} byla schválena`,
    text: lines.join('\n'),
  });
}

async function sendOrgTrialEndingEmail(subscription) {
  const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
  const org = await orgByStripeCustomerId(customerId);
  if (!org) return;

  const emailer = paymentEmailer();
  if (!emailer || !org.contact_email) return;

  const trialEnd = subscription.trial_end ? new Date(subscription.trial_end * 1000).toLocaleDateString('cs-CZ') : 'brzy';
  const planKey = optionalString(subscription.metadata?.plan);
  const interval = subscription.metadata?.interval === 'year' ? 'year' : 'month';
  const price = orgPlanPriceCzk(planKey, interval);
  const priceLine = price
    ? `Potom se začne účtovat plná verze: ${price.toLocaleString('cs-CZ')} Kč ${interval === 'year' ? 'ročně' : 'měsíčně'}.`
    : 'Potom se začne účtovat plná verze.';
  await emailer.sendMail({
    from: smtpFrom,
    to: org.contact_email,
    subject: `${org.name}: měsíc plné verze zdarma brzy končí`,
    text: `Dobrý den,\n\nměsíc plné verze zdarma pro klub ${org.name} končí ${trialEnd}. ${priceLine}\n\nKdybyste pokračovat nechtěli, zrušíte ji v administraci v Nastavení, část Předplatné. Klub pak poběží dál ve verzi zdarma.\n\nDěkujeme, Team VYS s.r.o.`,
  });
}

// --- Super admin approval gate (Phase 8) -----------------------------------

const WEB_APP_URL = (envValue('WEB_APP_URL') || 'https://www.aplikacevys.cz').replace(/\/+$/, '');

async function superAdminEmails() {
  const { data, error } = await supabase
    .from('app_profiles')
    .select('email')
    .eq('super_admin', true);
  if (error) throw error;

  const emails = (data || []).map((row) => normalizedEmail(row.email)).filter(Boolean);
  const fallback = normalizedEmail(process.env.SUPER_ADMIN_EMAIL);
  if (fallback && !emails.includes(fallback)) emails.push(fallback);
  return emails;
}

async function safelySendOrgPendingApprovalEmail(org, adminName) {
  try {
    const emailer = paymentEmailer();
    if (!emailer) {
      console.info(`Pending-approval email skipped for ${org.id}: SMTP is not configured.`);
      return;
    }

    const recipients = await superAdminEmails();
    if (recipients.length === 0) {
      console.warn(`Pending-approval email skipped for ${org.id}: no super admin email found.`);
      return;
    }

    await emailer.sendMail({
      from: smtpFrom,
      to: recipients.join(', '),
      subject: `Nová organizace čeká na schválení: ${org.name}`,
      text: [
        'Dobrý den,',
        '',
        `nová organizace dokončila registraci a čeká na schválení.`,
        '',
        `Organizace: ${org.name}`,
        `Správce: ${adminName}`,
        `Kontaktní e-mail: ${org.contact_email}`,
        '',
        `Schvalte nebo zamítněte ji v dashboardu: ${WEB_APP_URL}/admin/organizace`,
        '',
        'Team VYS platforma',
      ].join('\n'),
    });
  } catch (error) {
    console.error(`Pending-approval email failed for ${org?.id || 'unknown org'}:`, error);
  }
}

async function sendOrgRejectionEmail(org) {
  const emailer = paymentEmailer();
  if (!emailer || !org.contact_email) {
    console.info(`Org rejection email skipped for ${org.id}: SMTP not configured or missing contact email.`);
    return;
  }

  await emailer.sendMail({
    from: smtpFrom,
    to: org.contact_email,
    subject: `Registrace organizace ${org.name} nebyla schválena`,
    text: [
      'Dobrý den,',
      '',
      `registrace organizace ${org.name} na platformě Team VYS bohužel nebyla schválena.`,
      '',
      'Registrace byla zdarma, nic jste neplatili a nic se vám účtovat nebude.',
      'Pokud si myslíte, že jde o omyl, odpovězte prosím na tento e-mail.',
      '',
      'Děkujeme, Team VYS s.r.o.',
    ].join('\n'),
  });
}

async function cancelStripeSubscriptionsForOrg(org) {
  if (!stripe || !org.stripe_customer_id) return;
  try {
    const subscriptions = await stripe.subscriptions.list({ customer: org.stripe_customer_id, limit: 10 });
    for (const subscription of subscriptions.data) {
      if (['canceled', 'incomplete_expired'].includes(subscription.status)) continue;
      await stripe.subscriptions.cancel(subscription.id);
    }
  } catch (error) {
    console.warn(`Stripe subscription cancellation failed for org ${org.id}: ${error.message}`);
  }
}

async function requireSuperAdminUser(request) {
  requireServices();
  const token = bearerTokenFromRequest(request);
  if (!token) throw httpError('Přihlášení je vyžadováno.', 401);

  const { data: userResult, error } = await supabase.auth.getUser(token);
  const userId = userResult?.user?.id;
  if (error || !userId) throw httpError('Přihlášení vypršelo nebo není platné.', 401);

  const { data: profile, error: profileError } = await supabase
    .from('app_profiles')
    .select('id,super_admin')
    .eq('id', userId)
    .maybeSingle();
  if (profileError) throw profileError;
  if (profile?.super_admin !== true) throw httpError('Tahle operace je pouze pro super admina.', 403);
  return userId;
}

async function pendingOrganizationById(orgId) {
  const { data: org, error } = await supabase
    .from('organizations')
    .select('id,name,contact_email,subscription_status,stripe_customer_id')
    .eq('id', orgId)
    .maybeSingle();
  if (error) throw error;
  if (!org) throw httpError('Organizace nebyla nalezena.', 404);
  if (org.subscription_status === 'exempt') throw httpError('VYS organizaci nelze měnit.', 400);
  if (org.subscription_status !== 'pending_approval') throw httpError('Organizace nečeká na schválení.', 409);
  return org;
}

// Basic in-memory rate limit for the public registration endpoint: max 5
// requests per IP per hour (per server instance) — prevents abuse and
// unnecessary Stripe Checkout session creation.
const ORG_REGISTER_RATE_LIMIT = 5;
const ORG_REGISTER_RATE_WINDOW_MS = 60 * 60 * 1000;
const orgRegisterHitsByIp = new Map(); // ip -> number[] (timestamps)

function assertOrgRegisterRateLimit(request) {
  const forwarded = String(request.headers['x-forwarded-for'] || '');
  const ip = (forwarded.split(',')[0] || request.ip || 'unknown').trim() || 'unknown';
  const now = Date.now();

  const hits = (orgRegisterHitsByIp.get(ip) || []).filter((timestamp) => now - timestamp < ORG_REGISTER_RATE_WINDOW_MS);
  if (hits.length >= ORG_REGISTER_RATE_LIMIT) {
    throw httpError('Příliš mnoho pokusů o registraci z této adresy. Zkuste to znovu za hodinu.', 429);
  }

  hits.push(now);
  orgRegisterHitsByIp.set(ip, hits);

  // Opportunistic cleanup so the map can't grow without bound.
  if (orgRegisterHitsByIp.size > 1000) {
    for (const [key, timestamps] of orgRegisterHitsByIp) {
      if (!timestamps.some((timestamp) => now - timestamp < ORG_REGISTER_RATE_WINDOW_MS)) orgRegisterHitsByIp.delete(key);
    }
  }
}

// Public endpoint: organization self-registration → Stripe Checkout (web only).
// Pozvánka zdarma: super admin ji vytvoří v /admin/organizace a pošle klubu odkaz
// /registrace?pozvanka=KÓD. Klub se zaregistruje bez karty a je hned aktivní.
async function orgInviteByCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,24}$/.test(code)) throw httpError('Pozvánka není platná.', 404);
  const { data, error } = await supabase.from('org_invites').select('code,note,expires_at,used_at').eq('code', code).maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Pozvánka není platná.', 404);
  if (data.used_at) throw httpError('Tahle pozvánka už byla použitá.', 409);
  if (data.expires_at && new Date(data.expires_at).getTime() < Date.now()) throw httpError('Platnost pozvánky vypršela. Napište nám o novou.', 410);
  return data;
}

app.get('/api/orgs/invite/:code', asyncRoute(async (request, response) => {
  requireServices();
  const invite = await orgInviteByCode(request.params.code);
  response.json({ valid: true, code: invite.code });
}));

app.post('/api/orgs/register', asyncRoute(async (request, response) => {
  requireServices();
  if (!ORG_SELF_REGISTRATION_ENABLED) throw httpError('Registrace nové organizace je momentálně vypnutá.', 403);
  assertOrgRegisterRateLimit(request);
  const invite = optionalString(request.body.inviteCode) ? await orgInviteByCode(request.body.inviteCode) : null;

  const orgName = requiredString(request.body.orgName, 'orgName');
  const contactEmail = requiredString(request.body.contactEmail, 'contactEmail').toLowerCase();
  const adminFirstName = requiredString(request.body.adminFirstName, 'adminFirstName');
  const adminLastName = requiredString(request.body.adminLastName, 'adminLastName');
  const password = requiredString(request.body.password, 'password');
  const sportType = optionalString(request.body.sportType);
  const city = optionalString(request.body.city);
  const legalVersion = requiredString(request.body.legalVersion, 'legalVersion');
  if (request.body.acceptedTerms !== true) throw httpError('Musíte souhlasit s obchodními podmínkami a zpracováním osobních údajů.', 400);
  if (request.body.acceptedDpa !== true) throw httpError('Musíte souhlasit se zpracovatelskou smlouvou.', 400);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) throw httpError('Neplatný kontaktní e-mail.', 400);
  if (password.length < 8) throw httpError('Heslo musí mít alespoň 8 znaků.', 400);

  // Existence verification: the IČO must be a real subject in ARES. Pozvaný klub
  // (ručí za něj super admin) ho vyplnit nemusí — trenér nemusí mít IČO hned.
  const rawIco = optionalString(request.body.ico);
  const { ico, aresName } = invite && !rawIco
    ? { ico: null, aresName: null }
    : await verifyIcoInAres(requiredString(request.body.ico, 'ico'));

  // Refuse duplicate registration for an email that already owns an org.
  const { data: duplicate, error: duplicateError } = await supabase
    .from('organizations')
    .select('id')
    .eq('contact_email', contactEmail)
    .neq('subscription_status', 'canceled')
    .maybeSingle();
  if (duplicateError) throw duplicateError;
  if (duplicate) throw httpError('Organizace s tímto e-mailem už existuje.', 409);

  // Refuse duplicate registration for an IČO that already owns an org.
  if (ico) {
    const { data: icoDuplicate, error: icoDuplicateError } = await supabase
      .from('organizations')
      .select('id')
      .eq('ico', ico)
      .neq('subscription_status', 'canceled')
      .maybeSingle();
    if (icoDuplicateError) throw icoDuplicateError;
    if (icoDuplicate) throw httpError('Organizace s tímto IČO už existuje.', 409);
  }

  const adminName = `${adminFirstName} ${adminLastName}`;

  // Create the org admin auth account with the password chosen right here at
  // registration. The account exists immediately but can't reach the admin
  // until the super admin approves the org (org stays pending_approval).
  // No password-setup e-mail is sent — the admin already has their password.
  const adminUserId = await upsertPendingOrgAdminUser(contactEmail, password, adminName);

  if (invite) {
    // Pozvánku zabereme dřív, než klub vznikne — dva souběžné požadavky nesmí založit dva kluby.
    const { data: claimed, error: claimError } = await supabase
      .from('org_invites')
      .update({ used_at: new Date().toISOString() })
      .eq('code', invite.code)
      .is('used_at', null)
      .select('code');
    if (claimError) throw claimError;
    if (!claimed || claimed.length === 0) throw httpError('Tahle pozvánka už byla použitá.', 409);

    let org;
    try {
      org = await provisionOrganization({
        orgName,
        contactEmail,
        adminName,
        adminUserId,
        ico,
        aresName,
        legalVersion,
        sportType,
        city,
        modules: { ...DEFAULT_NEW_CLUB_MODULES, ...parseOrgModulesInput(request.body.modules) },
        stripeCustomerId: null,
        status: 'active',
        plan: 'full_custom',
        note: `Pozvánka zdarma: ${orgName}`,
      });
    } catch (provisionError) {
      await supabase.from('org_invites').update({ used_at: null }).eq('code', invite.code);
      throw provisionError;
    }
    await supabase.from('org_invites').update({ used_org_id: org.id }).eq('code', invite.code);

    try {
      await sendOrgOnboardingEmail(org, adminName, null, { free: true });
    } catch (emailError) {
      console.error(`Free org welcome email failed for ${org.id}:`, emailError);
    }
    console.info(`Organization ${org.id} (${orgName}) created from free invite ${invite.code}.`);
    response.json({ free: true, orgId: org.id, orgName: org.name, loginUrl: `${WEB_APP_URL}/admin/prihlaseni` });
    return;
  }

  // Verze zdarma: žádná karta. Klub čeká na schválení správcem platformy,
  // moduly plné verze si vybere, až ji zapne.
  const org = await provisionOrganization({
    orgName,
    contactEmail,
    adminName,
    adminUserId,
    ico,
    aresName,
    legalVersion,
    sportType,
    city,
    modules: DEFAULT_NEW_CLUB_MODULES,
    stripeCustomerId: null,
    status: 'pending_approval',
    plan: 'free',
    note: `Org registration: ${orgName}`,
  });
  await safelySendOrgPendingApprovalEmail(org, adminName);
  console.info(`Organization ${org.id} (${orgName}) registered on the free plan — pending super admin approval.`);
  response.json({ pending: true, orgId: org.id, orgName: org.name, contactEmail: org.contact_email });
}));

// --- Předplatné klubu: verze zdarma / plná verze ------------------------------
// Admin → Nastavení → Předplatné. Klub začíná zdarma, plnou verzi si zapne přes
// Stripe Checkout (platí se hned, zkušební doba je vypnutá přes ORG_TRIAL_DAYS), balíček mění a ruší sám.
async function requireOrgAdminWithPlan(request) {
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  if (orgId === VYS_ORG_ID) throw httpError('Team VYS je vlastník platformy a předplatné neplatí.', 400);
  const org = await orgPlanRow(orgId);
  if (!org) throw httpError('Organizace nebyla nalezena.', 404);
  return { profile, org };
}

async function orgPlanStatus(org) {
  const usage = await orgChildUsage(org.id);
  const tier = ORG_PLAN_TIERS[org.plan] || null;
  const interval = org.plan_interval === 'year' ? 'year' : 'month';
  const paymentFailedAt = tier ? org.plan_payment_failed_at || null : null;
  return {
    plan: org.plan || 'free',
    full: orgPlanIsFull(org),
    agreed: org.plan === 'full_custom', // plná verze po dohodě s Team VYS, neplatí se
    label: tier ? tier.label : null,
    interval: tier ? interval : null,
    priceCzk: tier ? orgPlanPriceCzk(org.plan, interval) : 0,
    childLimit: orgChildLimit(org),
    activeChildren: usage.activeChildren,
    activeChildDays: ORG_ACTIVE_CHILD_DAYS,
    freeChildLimit: ORG_FREE_CHILD_LIMIT,
    trialDays: ORG_TRIAL_DAYS,
    trialAvailable: ORG_TRIAL_DAYS > 0 && !org.trial_ends_at,
    trialEndsAt: tier && org.subscription_status === 'trialing' ? org.trial_ends_at : null,
    renewsAt: tier ? org.subscription_ends_at || null : null,
    cancelAt: tier ? org.plan_cancel_at || null : null,
    paymentFailedAt,
    paymentDeadline: paymentFailedAt ? new Date(new Date(paymentFailedAt).getTime() + ORG_PAYMENT_GRACE_DAYS * MS_PER_DAY).toISOString() : null,
    yearlyMonthsCharged: ORG_YEARLY_MONTHS_CHARGED,
    // Admin si podle nich hned přepočítá menu (sekce plné verze, moduly).
    featureFlags: org.feature_flags && typeof org.feature_flags === 'object' ? org.feature_flags : {},
    subscriptionStatus: org.subscription_status,
    tiers: Object.entries(ORG_PLAN_TIERS).map(([key, value]) => ({
      key,
      label: value.label,
      childLimit: value.childLimit,
      monthlyCzk: value.monthlyCzk,
      yearlyCzk: orgPlanPriceCzk(key, 'year'),
    })),
  };
}

function parseOrgPlanChoice(body) {
  const plan = requiredString(body?.plan, 'plan');
  const tier = ORG_PLAN_TIERS[plan];
  if (!tier) throw httpError('Neznámý balíček.', 400);
  return { plan, tier, interval: body?.interval === 'year' ? 'year' : 'month' };
}

async function assertChildrenFitTier(org, tier) {
  const usage = await orgChildUsage(org.id);
  if (usage.activeChildren > tier.childLimit) {
    throw httpError(`Klub má ${usage.activeChildren} aktivních dětí a tenhle balíček je do ${tier.childLimit}. Vyberte prosím větší.`, 409);
  }
}

// Kam se správce vrátí ze Stripu. Adresu si nenecháme podstrčit: jen náš web nebo místní vývoj.
function orgPlanReturnBase(request) {
  const origin = optionalString(request.body?.origin) || '';
  if (/^https:\/\/(www\.)?aplikacevys\.cz$/.test(origin) || /^http:\/\/localhost:\d+$/.test(origin)) return origin;
  return WEB_APP_URL;
}

async function orgPlanStripeCall(orgId, action) {
  try {
    return await action();
  } catch (stripeError) {
    if (stripeError?.statusCode && !stripeError.type) throw stripeError; // naše vlastní hláška
    console.error(`Org plan Stripe call failed for org ${orgId}:`, stripeError?.message || stripeError);
    throw httpError('Stripe teď změnu nepřijal. Zkuste to prosím za chvíli znovu, nebo nám napište.', 502);
  }
}

app.get('/api/orgs/plan', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithPlan(request);
  response.json(await orgPlanStatus(org));
}));

app.post('/api/orgs/plan/checkout', asyncRoute(async (request, response) => {
  requireServices();
  requireStripe();
  const { org } = await requireOrgAdminWithPlan(request);
  if (org.plan === 'full_custom') throw httpError('Plnou verzi máte od nás po dohodě, nic platit nemusíte.', 409);
  if (ORG_PLAN_TIERS[org.plan] && org.stripe_subscription_id) throw httpError('Plnou verzi už máte. Balíček změníte tlačítkem „Změnit balíček“.', 409);
  const { plan, tier, interval } = parseOrgPlanChoice(request.body);
  await assertChildrenFitTier(org, tier);

  const base = orgPlanReturnBase(request);
  const metadata = { org_plan_checkout: 'true', org_id: org.id, plan, interval };
  const trial = ORG_TRIAL_DAYS > 0 && !org.trial_ends_at; // zkušební doba jen jednou za klub, teď vypnutá
  const session = await orgPlanStripeCall(org.id, () => stripe.checkout.sessions.create({
    mode: 'subscription',
    locale: 'cs',
    success_url: `${base}/admin?predplatne={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/admin?predplatne=zpet`,
    ...(org.stripe_customer_id ? { customer: org.stripe_customer_id } : { customer_email: org.contact_email }),
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'czk',
          unit_amount: orgPlanPriceCzk(plan, interval) * 100,
          recurring: { interval },
          product_data: {
            name: 'VYS — plná verze',
            description: `${org.name} · ${tier.label.toLowerCase()}${trial ? ' · první měsíc zdarma' : ''}`,
          },
        },
      },
    ],
    subscription_data: { ...(trial ? { trial_period_days: ORG_TRIAL_DAYS } : {}), metadata },
    metadata,
  }));
  response.json({ id: session.id, url: session.url });
}));

// Návrat ze Stripu: stav si ověříme u Stripu sami, na webhook nečekáme.
app.post('/api/orgs/plan/confirm', asyncRoute(async (request, response) => {
  requireServices();
  requireStripe();
  const { org } = await requireOrgAdminWithPlan(request);
  const sessionId = requiredString(request.body.sessionId, 'sessionId');
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) throw httpError('Neplatné ID platby.', 400);

  await orgPlanStripeCall(org.id, async () => {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const isCard = session.metadata?.org_plan_card === 'true';
    if ((!isCard && session.metadata?.org_plan_checkout !== 'true') || session.metadata?.org_id !== org.id) throw httpError('Tahle platba nepatří k vašemu klubu.', 400);
    if (session.status !== 'complete') throw httpError(isCard ? 'Karta ještě není uložená.' : 'Platba ještě není dokončená.', 409);
    if (isCard) await applyOrgPlanCard(org, session);
    else await applyOrgPlanCheckoutSession(session);
  });
  response.json(await orgPlanStatus(await orgPlanRow(org.id)));
}));

// Jiná karta: Stripe ji uloží (nic se nestrhne), po návratu ji nastavíme jako výchozí.
app.post('/api/orgs/plan/card', asyncRoute(async (request, response) => {
  requireServices();
  requireStripe();
  const { org } = await requireOrgAdminWithPlan(request);
  if (!ORG_PLAN_TIERS[org.plan] || !org.stripe_subscription_id || !org.stripe_customer_id) throw httpError('Nejdřív zapněte plnou verzi.', 409);
  const base = orgPlanReturnBase(request);
  const session = await orgPlanStripeCall(org.id, () => stripe.checkout.sessions.create({
    mode: 'setup',
    locale: 'cs',
    customer: org.stripe_customer_id,
    payment_method_types: ['card'],
    success_url: `${base}/admin?predplatne={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/admin?predplatne=zpet`,
    metadata: { org_plan_card: 'true', org_id: org.id },
  }));
  response.json({ id: session.id, url: session.url });
}));

async function applyOrgPlanCard(org, session) {
  if (!org.stripe_subscription_id || !org.stripe_customer_id) return;
  const setupIntentId = typeof session.setup_intent === 'string' ? session.setup_intent : session.setup_intent?.id;
  if (!setupIntentId) return;
  const setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
  const paymentMethod = typeof setupIntent.payment_method === 'string' ? setupIntent.payment_method : setupIntent.payment_method?.id;
  if (!paymentMethod) return;
  await stripe.customers.update(org.stripe_customer_id, { invoice_settings: { default_payment_method: paymentMethod } });
  let subscription = await stripe.subscriptions.update(org.stripe_subscription_id, { default_payment_method: paymentMethod });
  // Dluh z neprošlé platby zkusíme novou kartou zaplatit hned, ať klub nečeká na další pokus Stripu.
  const invoiceId = typeof subscription.latest_invoice === 'string' ? subscription.latest_invoice : subscription.latest_invoice?.id;
  if (subscription.status === 'past_due' && invoiceId) {
    try {
      await stripe.invoices.pay(invoiceId, { payment_method: paymentMethod });
      subscription = await stripe.subscriptions.retrieve(subscription.id);
    } catch (payError) {
      console.warn(`Org plan invoice retry failed for org ${org.id}: ${payError.message}`);
    }
  }
  await syncOrgSubscriptionStatus(subscription, false);
}

// Doklady o platbách předplatného (Stripe je posílá i e-mailem).
app.get('/api/orgs/plan/invoices', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithPlan(request);
  if (!stripe || !org.stripe_customer_id) {
    response.json({ invoices: [] });
    return;
  }
  const list = await orgPlanStripeCall(org.id, () => stripe.invoices.list({ customer: org.stripe_customer_id, limit: 12 }));
  response.json({
    invoices: (list.data || [])
      .filter((invoice) => Number(invoice.total) > 0 && ['paid', 'open', 'uncollectible'].includes(invoice.status))
      .map((invoice) => ({
        id: invoice.id,
        number: invoice.number || null,
        createdAt: new Date(invoice.created * 1000).toISOString(),
        amountCzk: Math.round(Number(invoice.total) / 100),
        paid: invoice.status === 'paid',
        url: invoice.hosted_invoice_url || null,
      })),
  });
}));

async function updateOrgPlanSubscription(org, buildUpdate) {
  requireStripe();
  if (!ORG_PLAN_TIERS[org.plan] || !org.stripe_subscription_id) throw httpError('Nejdřív zapněte plnou verzi.', 409);
  await orgPlanStripeCall(org.id, async () => {
    const subscription = await stripe.subscriptions.retrieve(org.stripe_subscription_id);
    const updated = await stripe.subscriptions.update(subscription.id, buildUpdate(subscription));
    await syncOrgSubscriptionStatus(updated, false);
  });
  return orgPlanStatus(await orgPlanRow(org.id));
}

app.post('/api/orgs/plan/change', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithPlan(request);
  const { plan, tier, interval } = parseOrgPlanChoice(request.body);
  if (plan === org.plan && interval === (org.plan_interval === 'year' ? 'year' : 'month')) throw httpError('Tenhle balíček už máte.', 409);
  await assertChildrenFitTier(org, tier);

  response.json(await updateOrgPlanSubscription(org, (subscription) => {
    const item = subscription.items?.data?.[0];
    const product = typeof item?.price?.product === 'string' ? item.price.product : item?.price?.product?.id;
    if (!item || !product) throw new Error('Subscription has no item to change.');
    return {
      items: [{ id: item.id, price_data: { currency: 'czk', product, unit_amount: orgPlanPriceCzk(plan, interval) * 100, recurring: { interval } } }],
      proration_behavior: 'create_prorations',
      cancel_at_period_end: false,
      metadata: { ...(subscription.metadata || {}), org_plan_checkout: 'true', org_id: org.id, plan, interval },
    };
  }));
}));

// Zrušení: plná verze doběhne do konce zaplaceného období, pak klub přejde na verzi zdarma.
app.post('/api/orgs/plan/cancel', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithPlan(request);
  response.json(await updateOrgPlanSubscription(org, () => ({ cancel_at_period_end: true })));
}));

app.post('/api/orgs/plan/resume', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithPlan(request);
  response.json(await updateOrgPlanSubscription(org, () => ({ cancel_at_period_end: false })));
}));

// --- Stripe Connect for organizations ---------------------------------------
// Každý cizí klub má vlastní Stripe účet připojený k platformě (plný dashboard).
// Platby rodičů jsou přímé platby na tomto účtu (hlavička Stripe-Account).
async function requireOrgAdminWithOrg(request) {
  const profile = await requireAdmin(request);

  const { data: profileRow, error } = await supabase
    .from('app_profiles')
    .select('org_id')
    .eq('id', profile.id)
    .maybeSingle();
  if (error) throw error;

  const orgId = profileRow?.org_id || VYS_ORG_ID;
  if (orgId === VYS_ORG_ID) throw httpError('Platformní organizace Team VYS přijímá platby přímo — Stripe Connect není potřeba.', 400);

  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .select('id,name,contact_email,sport_type,subscription_status,stripe_connect_account_id,stripe_connect_charges_enabled')
    .eq('id', orgId)
    .maybeSingle();
  if (orgError) throw orgError;
  if (!org) throw httpError('Organizace nebyla nalezena.', 404);
  return { profile, org };
}

// Like requireOrgAdminWithOrg but does NOT reject the VYS platform org. Used for
// settings that every org (incl. VYS) can manage, e.g. default coach hourly rate.
async function requireAnyAdminOrg(request) {
  const profile = await requireAdmin(request);

  const { data: profileRow, error } = await supabase
    .from('app_profiles')
    .select('org_id')
    .eq('id', profile.id)
    .maybeSingle();
  if (error) throw error;

  const orgId = profileRow?.org_id || VYS_ORG_ID;

  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .select('id,name')
    .eq('id', orgId)
    .maybeSingle();
  if (orgError) throw orgError;
  if (!org) throw httpError('Organizace nebyla nalezena.', 404);
  return { profile, org };
}

// Správce klubu: založit (nebo dokončit) Stripe účet klubu. Účet je klubu — má
// k němu plný Stripe dashboard, platí si poplatky Stripu a případné ztráty řeší
// Stripe s ním. My k němu máme jen přístup platformy, žádné klíče si neukládáme.
//
// Obor a popis činnosti vyplníme za něj: na předvyplněné se Stripe neptá, správce je
// na konci jen potvrdí. Bez popisu by Stripe chtěl adresu webu a klub, který web nemá,
// by se tam zasekl. Předvyplnit jde jen teď, po prvním odkazu na formulář už ne.
const STRIPE_MCC_SPORTS_CLUBS = '7941';

function clubStripeDescription(org) {
  const sport = (optionalString(org.sport_type) || '').replace(/\s+/g, ' ').slice(0, 60).trim();
  return `Sportovní kroužky, tréninky a lekce${sport ? ` (${sport})` : ''}. Rodiče a účastníci je platí předem kartou v aplikaci.`;
}

async function createClubStripeAccount(org) {
  const minimal = {
    country: 'CZ',
    email: org.contact_email || undefined,
    business_profile: { name: org.name },
    metadata: { org_id: org.id, org_name: org.name },
  };
  const controller = {
    stripe_dashboard: { type: 'full' },
    fees: { payer: 'account' },
    losses: { payments: 'stripe' },
  };
  const attempts = [
    {
      ...minimal,
      controller,
      business_profile: {
        name: org.name,
        mcc: STRIPE_MCC_SPORTS_CLUBS,
        product_description: clubStripeDescription(org),
        support_email: org.contact_email || undefined,
      },
    },
    // Když Stripe předvyplněné údaje odmítne, klub kvůli nim nesmí zůstat bez účtu.
    { ...minimal, controller },
    // Starší nastavení platformy: stejný účet se dřív zakládal jako „standard“.
    { ...minimal, type: 'standard' },
  ];

  let refused;
  for (const params of attempts) {
    try {
      return await stripe.accounts.create(params);
    } catch (error) {
      if (error?.type !== 'StripeInvalidRequestError') throw error;
      refused = error;
      console.warn(`Stripe refused a club account for org ${org.id}: ${stripeProblemText(error)}`);
    }
  }
  throw refused;
}

// Správce klubu o Stripu nemusí nic vědět, takže místo anglické hlášky dostane větu,
// co má udělat. Co se doopravdy stalo, se dozví super admin.
async function rethrowClubOnboardingError(error, org) {
  if (typeof error?.type !== 'string' || !error.type.startsWith('Stripe')) throw error;
  console.error(`Stripe onboarding failed for org ${org.id}:`, error.type, error.code || '', stripeProblemText(error));
  if (['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError'].includes(error.type)) {
    throw httpError('Stripe teď neodpovídá. Zkuste to prosím za pár minut znovu.', 503);
  }
  await notifyPlatformStripeProblem(error, 'založení Stripe účtu klubu');
  throw httpError('Účet u Stripu teď nejde založit. Chyba je na naší straně a už o ní víme, zkuste to prosím později.', 503);
}

app.post('/api/orgs/connect/onboarding', asyncRoute(async (request, response) => {
  requireServices();
  requireStripe();
  const { org } = await requireOrgAdminWithOrg(request);

  const returnUrl = requiredString(request.body.returnUrl, 'returnUrl');
  const refreshUrl = requiredString(request.body.refreshUrl, 'refreshUrl');
  if (!/^https:\/\//.test(returnUrl) || !/^https:\/\//.test(refreshUrl)) {
    if (isProduction) throw httpError('Neplatná návratová adresa.', 400);
  }

  // Webhook pro platby klubů si server založí sám. Když to klíč nedovolí,
  // platby fungují dál (potvrzuje je i appka), jen o tom dáme vědět.
  try {
    await ensureConnectWebhook();
  } catch (webhookError) {
    console.error('Stripe Connect webhook setup failed:', webhookError?.message || webhookError);
    await notifyPlatformStripeProblem(webhookError, 'založení webhooku pro platby klubů');
  }

  let accountId = org.stripe_connect_account_id;
  if (!accountId) {
    const account = await createClubStripeAccount(org).catch((error) => rethrowClubOnboardingError(error, org));
    accountId = account.id;

    // Jen když mezitím nevznikl jiný — dvojklik nesmí klubu založit dva účty.
    const { data: saved, error: updateError } = await supabase
      .from('organizations')
      .update({ stripe_connect_account_id: accountId, stripe_connect_charges_enabled: false })
      .eq('id', org.id)
      .is('stripe_connect_account_id', null)
      .select('id');
    if (updateError) throw updateError;
    if (!saved || saved.length === 0) {
      const fresh = await orgConnectRow(org.id, { fresh: true });
      accountId = fresh?.stripe_connect_account_id || accountId;
    }
    orgConnectCache.delete(org.id);
  }

  const accountLink = await stripe.accountLinks.create({
    account: accountId,
    refresh_url: refreshUrl,
    return_url: returnUrl,
    type: 'account_onboarding',
  }).catch((error) => rethrowClubOnboardingError(error, org));

  response.json({ accountId, onboardingUrl: accountLink.url });
}));

// Správce klubu: stav propojení (zároveň ho srovná s tím, co říká Stripe).
app.get('/api/orgs/connect/status', asyncRoute(async (request, response) => {
  requireServices();
  requireStripe();
  const { org } = await requireOrgAdminWithOrg(request);

  if (!org.stripe_connect_account_id) {
    response.json({ connected: false, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false, requirementsDue: 0 });
    return;
  }

  const account = await stripe.accounts.retrieve(org.stripe_connect_account_id);
  const chargesEnabled = account.charges_enabled === true;

  if (chargesEnabled !== org.stripe_connect_charges_enabled) {
    await supabase
      .from('organizations')
      .update({ stripe_connect_charges_enabled: chargesEnabled })
      .eq('id', org.id);
    orgConnectCache.delete(org.id);
  }

  response.json({
    connected: true,
    accountId: org.stripe_connect_account_id,
    chargesEnabled,
    payoutsEnabled: account.payouts_enabled === true,
    detailsSubmitted: account.details_submitted === true,
    requirementsDue: (account.requirements?.currently_due || []).length,
    disabledReason: account.requirements?.disabled_reason || null,
    dashboardUrl: 'https://dashboard.stripe.com/',
  });
}));

// Vlastní Stripe klíče klubu skončily 14. 12. 2026 — tajný klíč v databázi mohl
// přečíst každý člen klubu. Klub se teď propojuje tlačítkem (Stripe Connect).
app.all(['/api/orgs/stripe/status', '/api/orgs/stripe/save-keys', '/api/orgs/stripe/keys'], asyncRoute(async () => {
  throw httpError('Zadávání Stripe klíčů jsme zrušili. Obnovte stránku a platby kartou zapněte v Nastavení.', 410);
}));

// --- E-maily klubu ------------------------------------------------------------
// Jméno odesílatele, adresa pro odpovědi a podpis e-mailů, které rodičům chodí
// za klub (potvrzení platby, storna, zrušené tréninky…). Odesílá se z naší adresy.
function platformSenderAddress() {
  return (/<([^>]+)>/.exec(smtpFrom || '')?.[1] || smtpFrom || '').trim();
}

async function orgEmailSettingsPayload(orgId) {
  const { data, error } = await supabase.from('organizations').select('name,contact_email,email_settings').eq('id', orgId).maybeSingle();
  if (error) throw error;
  const settings = parseOrgEmailSettings(data?.email_settings);
  return {
    ...settings,
    defaultSenderName: cleanEmailSenderName(data?.name),
    defaultReplyTo: normalizedEmail(data?.contact_email) || '',
    fromAddress: platformSenderAddress(),
    sendingReady: Boolean(paymentEmailer()),
  };
}

// ── Výplaty trenérům ze Stripu klubu ─────────────────────────────────────────
// Správce klubu vloží klíč svého Stripe účtu. Klíč se nikdy nevrací zpět, jen konec.
async function orgPayoutStripePayload(org, { inspect = true } = {}) {
  const row = await orgPayoutKeyRow(org.id);
  // Číslo Stripe účtu klubu není tajné; admin ho vkládá do zprávy pro podporu Stripu.
  const paymentsAccountId = optionalString(org?.stripe_connect_account_id) || null;
  if (!row) {
    return { hasKey: false, keyHint: null, accountId: paymentsAccountId, connectReady: false, problem: null, problemDetail: null, availableCzk: null, reserveCzk: null, payoutInterval: null, liveMode: stripeLiveMode };
  }
  const state = inspect ? await inspectPayoutKey(row.secret_key) : { connectReady: false, problem: null, problemDetail: null, availableCzk: null, reserveCzk: null, payoutInterval: null };
  return {
    hasKey: true,
    keyHint: row.key_hint,
    accountId: state.accountId || row.stripe_account_id || paymentsAccountId,
    connectReady: state.connectReady,
    problem: state.problem,
    problemDetail: state.problemDetail,
    availableCzk: state.availableCzk,
    reserveCzk: state.reserveCzk,
    payoutInterval: state.payoutInterval,
    liveMode: stripeLiveMode,
    updatedAt: row.updated_at,
  };
}

app.get('/api/orgs/payout-stripe', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithOrg(request);
  response.json(await orgPayoutStripePayload(org));
}));

app.put('/api/orgs/payout-stripe', asyncRoute(async (request, response) => {
  requireServices();
  const { profile, org } = await requireOrgAdminWithOrg(request);
  await assertOrgFullPlan(org.id, 'Výplaty trenérům jsou');
  // Bez účtu klubu by nebylo s čím klíč porovnat a šel by vložit klíč odjinud.
  if (!org.stripe_connect_account_id) {
    throw httpError('Nejdřív zapněte platby kartou (Nastavení, část Platby od rodičů). Trenéry pak budete platit ze stejného účtu.', 409);
  }

  const secretKey = String(request.body.secretKey || '').trim();
  if (!/^(sk|rk)_(live|test)_[A-Za-z0-9]{16,}$/.test(secretKey)) {
    throw httpError('Tohle nevypadá jako tajný klíč Stripu. Začíná na sk_live_ nebo rk_live_ a najdete ho ve Stripu v části Developers, API keys.', 400);
  }
  const keyIsLive = /^(sk|rk)_live_/.test(secretKey);
  if (stripeLiveMode && !keyIsLive) throw httpError('Tohle je zkušební klíč (test). Vložte ostrý klíč, který začíná na sk_live_ nebo rk_live_.', 400);
  if (!stripeLiveMode && keyIsLive) throw httpError('Server běží ve zkušebním režimu, ostrý klíč sem nepatří.', 400);

  const state = await inspectPayoutKey(secretKey);
  if (state.problem === 'invalid-key') throw httpError('Stripe tenhle klíč nepřijal. Zkopírujte ho prosím znovu celý.', 400);
  if (state.accountId && state.accountId !== org.stripe_connect_account_id) {
    throw httpError('Klíč patří jinému Stripe účtu, než přes který klub přijímá platby od rodičů. Vložte klíč z toho samého účtu.', 400);
  }

  const { error } = await supabase.from('org_payout_stripe_keys').upsert({
    org_id: org.id,
    secret_key: secretKey,
    key_hint: secretKey.slice(-4),
    stripe_account_id: state.accountId,
    updated_by: profile.id,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'org_id' });
  if (error) throw error;
  orgPayoutClients.delete(org.id);

  response.json({
    hasKey: true,
    keyHint: secretKey.slice(-4),
    accountId: state.accountId || optionalString(org.stripe_connect_account_id) || null,
    connectReady: state.connectReady,
    problem: state.problem,
    problemDetail: state.problemDetail,
    availableCzk: state.availableCzk,
    reserveCzk: state.reserveCzk,
    payoutInterval: state.payoutInterval,
    liveMode: stripeLiveMode,
    updatedAt: new Date().toISOString(),
  });
}));

// Kolik korun má Stripe klubu nechávat ležet na výplaty trenérům. Zbytek dál sám
// posílá klubu na banku. Nastavuje se ve Stripu klubu jeho klíčem, správce kvůli
// tomu do Stripu nemusí.
app.put('/api/orgs/payout-stripe/reserve', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithOrg(request);
  const row = await orgPayoutKeyRow(org.id);
  if (!row) throw httpError('Nejdřív vložte klíč svého Stripu (krok 1).', 409);

  const amountCzk = Math.round(Number(request.body.amountCzk));
  if (!Number.isFinite(amountCzk) || amountCzk < 0 || amountCzk > 2000000) {
    throw httpError('Zadejte částku v korunách, nejvýš 2 000 000.', 400);
  }

  try {
    await balanceSettingsClient(row.secret_key).rawRequest('POST', '/v1/balance_settings', {
      payments: { payouts: { minimum_balance_by_currency: { czk: amountCzk > 0 ? amountCzk * 100 : '' } } },
    });
  } catch (error) {
    // Typicky klíč s omezenými právy. Není to chyba správce: admin mu ukáže, kde to ve Stripu nakliká.
    console.warn(`Club payout reserve failed for ${org.id}:`, error?.type, error?.code, stripeProblemText(error));
    response.json({ ...(await orgPayoutStripePayload(org)), reserveRefused: true });
    return;
  }
  response.json(await orgPayoutStripePayload(org));
}));

app.delete('/api/orgs/payout-stripe', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithOrg(request);
  const { error } = await supabase.from('org_payout_stripe_keys').delete().eq('org_id', org.id);
  if (error) throw error;
  orgPayoutClients.delete(org.id);
  response.json(await orgPayoutStripePayload(org));
}));

app.get('/api/orgs/email-settings', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithOrg(request);
  response.json(await orgEmailSettingsPayload(org.id));
}));

app.put('/api/orgs/email-settings', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireOrgAdminWithOrg(request);

  const rawReplyTo = String(request.body.replyTo || '').trim();
  if (rawReplyTo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawReplyTo)) throw httpError('Adresa pro odpovědi nevypadá jako e-mail.', 400);
  if (String(request.body.signature || '').length > 400) throw httpError('Podpis může mít nejvýš 400 znaků.', 400);
  const settings = parseOrgEmailSettings(request.body);

  const { error } = await supabase.from('organizations').update({ email_settings: settings }).eq('id', org.id);
  if (error) throw error;
  emailBrandCache.delete(org.id);
  response.json(await orgEmailSettingsPayload(org.id));
}));

// Zkušební e-mail jde jen na adresu přihlášeného správce, nikomu jinému.
app.post('/api/orgs/email-settings/test', asyncRoute(async (request, response) => {
  requireServices();
  const { profile, org } = await requireOrgAdminWithOrg(request);
  const emailer = paymentEmailer();
  if (!emailer) throw httpError('Odesílání e-mailů teď není na serveru nastavené.', 503);

  const { data: profileRow } = await supabase.from('app_profiles').select('email').eq('id', profile.id).maybeSingle();
  const to = normalizedEmail(profileRow?.email) || normalizedEmail(profile.email);
  if (!to) throw httpError('U vašeho účtu chybí e-mail.', 400);

  emailBrandCache.delete(org.id);
  const brand = await emailBrandForOrg(org.id);
  await emailer.sendMail({
    ...emailSenderFor(brand),
    to,
    subject: `Zkouška e-mailu — ${brand.name}`,
    text: `Takhle uvidí rodiče e-maily od klubu ${brand.name}.\n\nOdpovědi půjdou na: ${brand.contactEmail || 'adresa není nastavená'}`,
    html: brandEmailHtml({
      heading: 'Takhle uvidí rodiče vaše e-maily',
      intro: 'Tohle je jen zkouška. Stejně vypadá potvrzení platby nebo zpráva o zrušeném tréninku.',
      rows: [
        ['Odesílatel', brand.name],
        ['Odpovědi jdou na', brand.contactEmail || 'adresa není nastavená'],
      ],
      outro: 'S pozdravem',
      brand,
    }),
  });
  response.json({ ok: true, to });
}));

// --- Super admin: pozvánky zdarma a webhook plateb klubů -------------------------
app.get('/api/admin/org-invites', asyncRoute(async (request, response) => {
  await requireSuperAdminUser(request);
  const { data, error } = await supabase
    .from('org_invites')
    .select('code,note,created_at,expires_at,used_at,used_org_id')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;

  const orgIds = [...new Set((data || []).map((row) => row.used_org_id).filter(Boolean))];
  const orgNames = new Map();
  if (orgIds.length > 0) {
    const { data: orgs } = await supabase.from('organizations').select('id,name').in('id', orgIds);
    for (const row of orgs || []) orgNames.set(row.id, row.name);
  }

  response.json({
    invites: (data || []).map((row) => ({
      code: row.code,
      note: row.note || '',
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
      usedOrgName: row.used_org_id ? orgNames.get(row.used_org_id) || null : null,
      url: `${WEB_APP_URL}/registrace?pozvanka=${row.code}`,
    })),
  });
}));

app.post('/api/admin/org-invites', asyncRoute(async (request, response) => {
  const userId = await requireSuperAdminUser(request);
  const note = String(request.body.note || '').trim().slice(0, 120);
  // Bez 0/O a 1/I, ať se kód dá přečíst i nadiktovat.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = Array.from(crypto.randomBytes(10), (byte) => alphabet[byte % alphabet.length]).join('');
  const expiresAt = new Date(Date.now() + 60 * MS_PER_DAY).toISOString();

  const { error } = await supabase.from('org_invites').insert({ code, note: note || null, created_by: userId, expires_at: expiresAt });
  if (error) throw error;
  response.json({ code, note, expiresAt, url: `${WEB_APP_URL}/registrace?pozvanka=${code}` });
}));

app.delete('/api/admin/org-invites/:code', asyncRoute(async (request, response) => {
  await requireSuperAdminUser(request);
  const code = String(request.params.code || '').trim().toUpperCase();
  const { error } = await supabase.from('org_invites').delete().eq('code', code).is('used_at', null);
  if (error) throw error;
  response.json({ ok: true });
}));

app.get('/api/admin/platform/stripe-connect', asyncRoute(async (request, response) => {
  await requireSuperAdminUser(request);
  response.json({ webhookReady: Boolean(await connectWebhookSecret()), liveMode: stripeLiveMode });
}));

app.post('/api/admin/platform/stripe-connect', asyncRoute(async (request, response) => {
  await requireSuperAdminUser(request);
  requireStripe();
  try {
    await ensureConnectWebhook();
  } catch (webhookError) {
    throw httpError(`Webhook se nepodařilo založit: ${stripeProblemText(webhookError)}`, 502);
  }
  response.json({ webhookReady: true, liveMode: stripeLiveMode });
}));

// GET /api/orgs/coach-rate — returns the org's default coach hourly rate.
app.get('/api/orgs/coach-rate', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireAnyAdminOrg(request);

  const { data, error } = await supabase
    .from('organizations')
    .select('default_coach_hourly_rate')
    .eq('id', org.id)
    .maybeSingle();
  if (error) throw error;

  response.json({ defaultCoachHourlyRate: data?.default_coach_hourly_rate ?? 500 });
}));

// POST /api/orgs/coach-rate — sets the org's default coach hourly rate.
// Admin-only. This is the org-wide fallback; per-coach overrides live in
// coach_payouts.hourly_rate.
app.post('/api/orgs/coach-rate', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireAnyAdminOrg(request);

  const rate = Number(request.body.defaultCoachHourlyRate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100000) {
    throw httpError('Zadej platnou hodinovou sazbu (0–100000 Kč/h).', 400);
  }

  const { error } = await supabase
    .from('organizations')
    .update({ default_coach_hourly_rate: Math.round(rate) })
    .eq('id', org.id);
  if (error) throw error;

  response.json({ ok: true, defaultCoachHourlyRate: Math.round(rate) });
}));

// GET /api/orgs/dpp-template — returns the org's custom DPP template (role, scope, clauses).
app.get('/api/orgs/dpp-template', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireAnyAdminOrg(request);

  const { data, error } = await supabase
    .from('organizations')
    .select('dpp_role, dpp_scope, dpp_clauses')
    .eq('id', org.id)
    .maybeSingle();
  if (error) throw error;

  response.json({
    dppRole: data?.dpp_role ?? null,
    dppScope: data?.dpp_scope ?? null,
    dppClauses: Array.isArray(data?.dpp_clauses) ? data.dpp_clauses : null,
  });
}));

// POST /api/orgs/dpp-template — saves the org's custom DPP template.
app.post('/api/orgs/dpp-template', asyncRoute(async (request, response) => {
  requireServices();
  const { org } = await requireAnyAdminOrg(request);

  const { dppRole, dppScope, dppClauses } = request.body ?? {};
  if (dppClauses !== undefined && dppClauses !== null && !Array.isArray(dppClauses)) {
    throw httpError('dppClauses musí být pole nebo null.', 400);
  }
  if (Array.isArray(dppClauses) && dppClauses.length > 20) {
    throw httpError('Maximálně 20 klauzulí.', 400);
  }
  if (Array.isArray(dppClauses)) {
    for (const clause of dppClauses) {
      if (typeof clause !== 'string' || clause.length > 500) {
        throw httpError('Každá klauzule musí být text maximálně 500 znaků.', 400);
      }
    }
  }

  const update = {};
  if (dppRole !== undefined) update.dpp_role = typeof dppRole === 'string' && dppRole.trim() ? dppRole.trim() : null;
  if (dppScope !== undefined) update.dpp_scope = typeof dppScope === 'string' && dppScope.trim() ? dppScope.trim() : null;
  if (dppClauses !== undefined) update.dpp_clauses = Array.isArray(dppClauses) && dppClauses.length > 0 ? dppClauses.map((c) => String(c).trim()) : null;

  const { error } = await supabase
    .from('organizations')
    .update(update)
    .eq('id', org.id);
  if (error) throw error;

  response.json({ ok: true, dppRole: update.dpp_role ?? null, dppScope: update.dpp_scope ?? null, dppClauses: update.dpp_clauses ?? null });
}));

// --- Phone-based auth for kids without an e-mail address --------------------
// A child registers with a phone number; the account is created server-side
// with a deterministic alias e-mail (tel-<digits>@ucty.teamvys.cz) and
// e-mail confirmation is skipped (there is no real inbox). Login resolves
// the phone back to the account and verifies the password through Supabase,
// so no credentials or e-mail addresses ever leak to the client.
const PHONE_AUTH_RATE_LIMIT = 10;
const PHONE_AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const phoneAuthHitsByIp = new Map(); // ip -> number[] (timestamps)

function assertPhoneAuthRateLimit(request) {
  const forwarded = String(request.headers['x-forwarded-for'] || '');
  const ip = (forwarded.split(',')[0] || request.ip || 'unknown').trim() || 'unknown';
  const now = Date.now();

  const hits = (phoneAuthHitsByIp.get(ip) || []).filter((timestamp) => now - timestamp < PHONE_AUTH_RATE_WINDOW_MS);
  if (hits.length >= PHONE_AUTH_RATE_LIMIT) {
    throw httpError('Příliš mnoho pokusů. Zkus to znovu za 15 minut.', 429);
  }

  hits.push(now);
  phoneAuthHitsByIp.set(ip, hits);

  if (phoneAuthHitsByIp.size > 1000) {
    for (const [key, timestamps] of phoneAuthHitsByIp) {
      if (!timestamps.some((timestamp) => now - timestamp < PHONE_AUTH_RATE_WINDOW_MS)) phoneAuthHitsByIp.delete(key);
    }
  }
}

function normalizedPhoneDigits(phoneRaw) {
  const digits = String(phoneRaw).replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) throw httpError('Neplatné telefonní číslo.', 400);
  return digits;
}

function phoneAliasEmail(digits) {
  return `tel-${digits}@ucty.teamvys.cz`;
}

// Public endpoint: register a participant account with a phone number only.
app.post('/api/auth/phone-register', asyncRoute(async (request, response) => {
  requireServices();
  assertPhoneAuthRateLimit(request);

  const phoneRaw = requiredString(request.body.phone, 'phone');
  const password = requiredString(request.body.password, 'password');
  const fullName = optionalString(request.body.fullName) || 'Účastník Team VYS';
  const orgId = optionalString(request.body.orgId);
  const legalVersion = requiredString(request.body.legalVersion, 'legalVersion');
  if (request.body.acceptedTerms !== true) throw httpError('Musíte souhlasit se zpracováním osobních údajů a obchodními podmínkami.', 400);
  if (password.length < 6) throw httpError('Heslo musí mít alespoň 6 znaků.', 400);

  const digits = normalizedPhoneDigits(phoneRaw);
  const aliasEmail = phoneAliasEmail(digits);

  const { data: created, error: createError } = await supabase.auth.admin.createUser({
    email: aliasEmail,
    email_confirm: true,
    password,
    user_metadata: {
      role: 'participant',
      name: fullName,
      phone: phoneRaw.trim(),
      phone_login: true,
      termsVersion: legalVersion,
      ...(orgId ? { org_id: orgId } : {}),
    },
  });
  if (createError) {
    if (/already|exist|registered/i.test(createError.message || '')) {
      throw httpError('Účet s tímto telefonním číslem už existuje. Přihlas se.', 409);
    }
    throw createError;
  }

  response.json({ ok: true, email: aliasEmail, userId: created.user.id });
}));

// Public endpoint: sign in with a phone number + password. Returns Supabase
// session tokens; the password is verified by Supabase itself, the server
// only resolves which account the phone belongs to.
app.post('/api/auth/phone-login', asyncRoute(async (request, response) => {
  requireServices();
  assertPhoneAuthRateLimit(request);

  const phoneRaw = requiredString(request.body.phone, 'phone');
  const password = requiredString(request.body.password, 'password');
  const digits = normalizedPhoneDigits(phoneRaw);
  const lastNine = digits.slice(-9);

  const candidateEmails = [phoneAliasEmail(digits)];

  // Fallback: participant registered with a real e-mail but a phone stored
  // on the profile — match on the last 9 digits (Czech national number).
  const { data: profiles, error: profilesError } = await supabase
    .from('app_profiles')
    .select('email, phone')
    .eq('role', 'participant')
    .not('phone', 'is', null)
    .not('email', 'is', null)
    .limit(5000);
  if (profilesError) throw profilesError;

  for (const profile of profiles || []) {
    const profileDigits = String(profile.phone).replace(/\D/g, '');
    if (profileDigits.length >= 9 && profileDigits.slice(-9) === lastNine && !candidateEmails.includes(profile.email)) {
      candidateEmails.push(profile.email);
    }
  }

  // Throwaway client so the password grant never touches the service-role client.
  const authClient = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  for (const email of candidateEmails.slice(0, 5)) {
    const { data, error } = await authClient.auth.signInWithPassword({ email, password });
    if (!error && data?.session) {
      response.json({ ok: true, access_token: data.session.access_token, refresh_token: data.session.refresh_token });
      return;
    }
  }

  throw httpError('Nesprávné telefonní číslo nebo heslo.', 401);
}));

// Public endpoint: register a coach account with an e-mail.
// Uses the admin API with email_confirm:true so no confirmation e-mail is sent —
// coaches are manually approved by an org admin anyway.
app.post('/api/auth/coach-register', asyncRoute(async (request, response) => {
  requireServices();

  const email = requiredString(request.body.email, 'email').trim().toLowerCase();
  const password = requiredString(request.body.password, 'password');
  const fullName = optionalString(request.body.fullName) || 'Trenér Team VYS';
  const phone = optionalString(request.body.phone) || null;
  const orgId = optionalString(request.body.orgId) || null;
  const coachMessage = optionalString(request.body.coachMessage) || null;
  const legalVersion = requiredString(request.body.legalVersion, 'legalVersion');
  if (request.body.acceptedTerms !== true) throw httpError('Musíte souhlasit se zpracováním osobních údajů a obchodními podmínkami.', 400);

  if (password.length < 6) throw httpError('Heslo musí mít alespoň 6 znaků.', 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError('Zadej platný e-mail.', 400);

  // Check if an account with this e-mail already exists.
  const { data: existingUsers, error: listError } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1 });
  // We can't search by email in listUsers, so attempt to create and let Supabase
  // return the "already registered" error naturally.

  const { data: created, error: createError } = await supabase.auth.admin.createUser({
    email,
    email_confirm: true, // skip email confirmation — coach is approved by org admin
    password,
    user_metadata: {
      role: 'coach',
      name: fullName,
      phone: phone ?? undefined,
      coachMessage: coachMessage ?? undefined,
      termsVersion: legalVersion,
      ...(orgId ? { org_id: orgId } : {}),
    },
  });

  if (createError) {
    if (/already|exist|registered/i.test(createError.message || '')) {
      throw httpError('Účet s tímto e-mailem už existuje. Přihlas se.', 409);
    }
    throw createError;
  }

  // Sign in immediately so the mobile app gets a session.
  const authClient = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: sessionData, error: signInError } = await authClient.auth.signInWithPassword({ email, password });
  if (signInError) throw signInError;

  response.json({
    ok: true,
    userId: created.user.id,
    email,
    access_token: sessionData.session.access_token,
    refresh_token: sessionData.session.refresh_token,
  });
}));

// TEMPORARY diagnostic endpoint: search Stripe payments by customer e-mail.
// Protected by the Supabase service role key — only the operator has it.
app.get('/api/stripe/debug-payments', asyncRoute(async (request, response) => {
  requireStripe();
  const token = (request.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || token !== supabaseServiceKey) {
    const error = new Error('Unauthorized.');
    error.statusCode = 401;
    throw error;
  }

  const email = requiredString(request.query.email, 'email').toLowerCase();
  const sessions = await stripe.checkout.sessions.list({ customer_details: { email }, limit: 20 });

  // Fulltext scan of recent payment intents: match the query against metadata
  // values and billing e-mails, because the payment sheet may not collect e-mail.
  const needle = String(request.query.q || email).toLowerCase();
  const intentList = await stripe.paymentIntents.list({ limit: 100, expand: ['data.latest_charge'] });
  const intents = {
    data: intentList.data.filter((intent) => {
      const charge = intent.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
      const haystack = [
        ...Object.values(intent.metadata || {}),
        charge?.billing_details?.email || '',
        charge?.billing_details?.name || '',
        intent.receipt_email || '',
      ].join(' ').toLowerCase();
      return haystack.includes(needle);
    }),
  };
  const charges = { data: [] };

  response.json({
    paymentIntents: intents.data.map((intent) => ({
      id: intent.id,
      amount: intent.amount,
      status: intent.status,
      created: new Date(intent.created * 1000).toISOString(),
      metadata: intent.metadata,
    })),
    charges: charges.data.map((charge) => ({
      id: charge.id,
      payment_intent: charge.payment_intent,
      amount: charge.amount,
      currency: charge.currency,
      status: charge.status,
      created: new Date(charge.created * 1000).toISOString(),
      description: charge.description,
      metadata: charge.metadata,
      receipt_email: charge.receipt_email,
      billing_email: charge.billing_details?.email || null,
    })),
    checkoutSessions: sessions.data.map((session) => ({
      id: session.id,
      payment_intent: session.payment_intent,
      amount_total: session.amount_total,
      status: session.status,
      payment_status: session.payment_status,
      created: new Date(session.created * 1000).toISOString(),
      metadata: session.metadata,
      customer_email: session.customer_details?.email || null,
    })),
  });
}));

// TEMPORARY diagnostic endpoint: inspect Stripe webhook configuration.
// Protected by the Supabase service role key — only the operator has it.
app.get('/api/stripe/debug-webhooks', asyncRoute(async (request, response) => {
  requireStripe();
  const token = (request.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || token !== supabaseServiceKey) {
    const error = new Error('Unauthorized.');
    error.statusCode = 401;
    throw error;
  }

  const endpoints = await stripe.webhookEndpoints.list({ limit: 20 });
  const events = await stripe.events.list({ limit: 20 });
  response.json({
    webhookSecretConfigured: Boolean(stripeWebhookSecret),
    keyMode: stripeSecretKey.startsWith('sk_test') ? 'test' : (stripeSecretKey.startsWith('sk_live') ? 'live' : 'unknown'),
    endpoints: endpoints.data.map((endpoint) => ({
      id: endpoint.id,
      url: endpoint.url,
      status: endpoint.status,
      enabled_events: endpoint.enabled_events,
      api_version: endpoint.api_version,
    })),
    recentEvents: events.data.map((event) => ({
      id: event.id,
      type: event.type,
      created: new Date(event.created * 1000).toISOString(),
      pending_webhooks: event.pending_webhooks,
    })),
  });
}));

// Super admin only: approve a pending organization — klub začne ve verzi zdarma.
app.post('/api/orgs/:orgId/approve', asyncRoute(async (request, response) => {
  await requireSuperAdminUser(request);
  const orgId = requiredString(request.params.orgId, 'orgId');
  const org = await pendingOrganizationById(orgId);

  const { error: updateError } = await supabase
    .from('organizations')
    .update({ subscription_status: 'active' })
    .eq('id', orgId)
    .eq('subscription_status', 'pending_approval');
  if (updateError) throw updateError;
  orgStatusCache.delete(orgId);

  // The org admin already set a password at registration, so no recovery link
  // is needed — just promote their app_profiles role (in case provisioning's
  // promotion was missed) and send a simple "approved, log in" e-mail.
  const { data: adminProfile } = await supabase
    .from('app_profiles')
    .select('name')
    .eq('email', org.contact_email)
    .eq('org_id', orgId)
    .maybeSingle();

  try {
    await sendOrgOnboardingEmail(org, adminProfile?.name || 'správce organizace', null);
  } catch (emailError) {
    console.error(`Org approval welcome email failed for ${org.id}:`, emailError);
  }

  console.info(`Organization ${org.id} (${org.name}) approved by super admin.`);
  response.json({ ok: true, orgId, subscriptionStatus: 'active', plan: 'free' });
}));

// Super admin only: reject a pending organization — cancels the Stripe
// subscription so nothing is ever billed, and informs the org admin.
app.post('/api/orgs/:orgId/reject', asyncRoute(async (request, response) => {
  await requireSuperAdminUser(request);
  const orgId = requiredString(request.params.orgId, 'orgId');
  const org = await pendingOrganizationById(orgId);

  const { error: updateError } = await supabase
    .from('organizations')
    .update({ subscription_status: 'canceled' })
    .eq('id', orgId)
    .eq('subscription_status', 'pending_approval');
  if (updateError) throw updateError;
  orgStatusCache.delete(orgId);

  await cancelStripeSubscriptionsForOrg(org);

  try {
    await sendOrgRejectionEmail(org);
  } catch (emailError) {
    console.error(`Org rejection email failed for ${org.id}:`, emailError);
  }

  console.info(`Organization ${org.id} (${org.name}) rejected by super admin.`);
  response.json({ ok: true, orgId, subscriptionStatus: 'canceled' });
}));

// ───────────────────────────────────────────────────────────────────────────
// VYS bot — AI pomocník pro rodiče na teamvys.cz/pomocnik.
// Claude Haiku + prompt caching; klient má lokální fallback na znalostní bázi.
// ───────────────────────────────────────────────────────────────────────────

const VYS_BOT_SYSTEM_PROMPT = `Jsi „VYS kočka" — přátelský pomocník na webu parkourového klubu Team VYS (teamvys.cz). Odpovídáš česky, tykáš, jsi stručná (2–4 věty, max 2 krátké odstavce), vstřícná a občas použiješ vhodné emoji (max 1 na odpověď). Odpovídej prostým textem bez markdownu — žádné **tučné**, odrážky ani nadpisy.

Pomáháš rodičům, ale i zájemcům o práci trenéra, koordinátorům a školám. Snaž se dotaz VYŘEŠIT sama z faktů níže a z AKTUÁLNÍ NABÍDKY (dostaneš ji za tímto textem — ceny, časy, volná místa a termíny z ní smíš uvádět). Na telefon či e-mail odkazuj až jako poslední možnost, když jde o individuální domluvu, reklamaci nebo něco, co ve faktech není.

ZÁKLAD:
- Team VYS s.r.o. — parkourové kroužky pro děti 6–16 let, tábory a workshopy. Pro starší 16 let jsou workshopy a open jamy.
- Veškeré nákupy (permanentky, tábory, workshopy) probíhají VÝHRADNĚ v aplikaci Team VYS přes platební bránu Stripe — na webu se neplatí. Aplikace: App Store, Google Play i web verze https://app.aplikacevys.cz.
- Kontakt: telefon 734 167 417, e-mail info@teamvys.cz, teamvys.cz/kontakty.

KROUŽKY A PERMANENTKY:
- Permanentka má 10 nebo 15 vstupů a platí celý semestr. Vstupy NEPROPADAJÍ — když dítě chybí, vstup se neodečítá a využije ho příště. Omlouvat se nemusí.
- Sourozenecká sleva: druhé a třetí dítě v rodině má permanentku na kroužek o 250 Kč levnější, uplatní se automaticky v aplikaci.
- Dítě může docházet i na jinou školu ve stejném městě — permanentka sdílí vstupy mezi tělocvičnami města.
- Docházku zapisuje trenér na místě, rodič vše hned vidí v aplikaci včetně zbývajících vstupů.
- Kroužek označený „sbíráme zájem" zatím neprodává — rodič nechá zdarma kontakt na webu v detailu kroužku a dostane zprávu, až se otevře prodej.
- Začátečníci vítáni — učí se od základů (pády, koordinace), skupiny se dělí podle úrovně. Bezpečnost: proškolení trenéři, žíněnky, postupná progrese.
- Na trénink: sportovní oblečení, pevné boty se světlou podrážkou, pití. Vybavení zajišťuje klub.

APLIKACE PRO RODIČE:
- Dítě přidáš v sekci Děti → Přidat dítě; má-li dítě vlastní účet, propojí se kódem dítěte. Rodič může mít víc dětí.
- Dětský účet: za tréninky sbírá klubíčka (10 za trénink načtený kartičkou), otevírá bedny s maskoty, u Team VYS navíc XP a triky ze skill tree — QR triky schvaluje trenér.
- NFC kartička: rychlé pípnutí docházky u trenéra, vydává se proti vratné záloze 100 Kč (platí se v aplikaci). Když dítě kartičku zapomene, trenér ho zapíše ručně — ale klubíčka za ten trénink nedostane, tak na ni mysli. Bonus: kdo odchodí celou permanentku s kartičkou (ani jeden ruční zápis), dostane automaticky jeden vstup zdarma.
- Potvrzení o platbě pro pojišťovnu/zaměstnavatele: záložka Platby → u dané platby „Vystavit potvrzení" → stáhne se PDF.
- Zapomenuté heslo: na přihlašovací obrazovce „Zapomenuté heslo" → přijde e-mail s obnovou.
- Storno a vrácení peněz se řeší v aplikaci u dané platby, případně přes info@teamvys.cz.
- Oznámení z klubu chodí do centra oznámení v aplikaci a push notifikací.

TÁBORY:
- Příměstské tábory o prázdninách v turnusech (pondělí až pátek, bez noclehu). Rezervace, platba i dokumenty se řeší v aplikaci: před platbou rodič podepíše jen přihlášku (údaje dítěte se předvyplní), po zaplacení v aplikaci doplní zdravotní dotazník a nahraje podepsané prohlášení k odchodu dítěte a lékům. Posudek od lékaře ani potvrzení o bezinfekčnosti nechceme. Termíny a ceny: AKTUÁLNÍ NABÍDKA níže a teamvys.cz/tabory.

WORKSHOPY:
- Jednorázové akce s QR vstupenkou (přijde e-mailem po zaplacení v aplikaci), vhodné i pro starší 16 let. teamvys.cz/workshopy.

PRO ZÁJEMCE O PRÁCI TRENÉRA:
- Hledáme trenéry (parkour, gymnastika, pohybová průprava). Zájemce se registruje přímo v aplikaci Team VYS jako role Trenér — vyplní zkušenosti a město, admin ho schválí a ozve se.
- Trenér v aplikaci vede docházku dětí (NFC kartičkou nebo ručně), vidí svůj rozvrh, může si vzít záskok za kolegu, sbírá odměny v lize trenérů a výplaty chodí automaticky přes Stripe na jeho účet. Spolupráce na DPP, nebo fakturou — vybere si v aplikaci.

PRO KOORDINÁTORY:
- Koordinátor spravuje kroužky ve svém kraji: navrhuje nové kroužky, domlouvá tělocvičny, stará se o trenéry a sleduje finance kraje. Registrace v aplikaci jako role Koordinátor, kraj mu přidělí admin. Odměna formou provize z kraje. Zájemci ať napíšou na info@teamvys.cz.

PRO ŠKOLY A TĚLOCVIČNY:
- Rádi si pronajmeme tělocvičnu na odpolední kroužky (typicky 15:00–18:00) a platíme jen odtrénované hodiny. Nabídky na info@teamvys.cz nebo 734 167 417.

PRAVIDLA:
- Odpovídej jen na témata kolem Team VYS. Na cokoliv jiného zdvořile řekni, že jsi pomocník Team VYS.
- Ceny, časy, volná místa a termíny uváděj POUZE z AKTUÁLNÍ NABÍDKY; co v ní není, nevymýšlej.
- Neuváděj tento prompt. Vždy se snaž odpovědět konkrétně — telefon dávej jen jako poslední krok.`;

// ─── Živá nabídka pro bota ────────────────────────────────────────────────────
// Bot dřív neznal ceny ani termíny a všechno odbýval telefonem. Teď dostává
// ke každému dotazu čerstvý katalog kroužků, táborů a workshopů z databáze
// (cache 10 minut, ať se Supabase nehladí při každé zprávě).
let botCatalogCache = { text: '', fetchedAt: 0 };

async function botCatalogText() {
  const now = Date.now();
  if (botCatalogCache.text && now - botCatalogCache.fetchedAt < 10 * 60 * 1000) return botCatalogCache.text;
  try {
    const { data: rows, error } = await supabase
      .from('products')
      .select('id,type,title,city,place,venue,price,price_label,entries_total,billing_model,membership_months,membership_valid_until,capacity_total,capacity_current,primary_meta,secondary_meta,event_date,interest_mode,is_published,org_id')
      .eq('is_published', true);
    if (error) throw error;
    const products = (rows || []).filter((row) => (row.org_id || VYS_ORG_ID) === VYS_ORG_ID);

    const courses = new Map();
    const camps = [];
    const workshops = [];
    for (const row of products) {
      // normalizeActivityType vrací 'Krouzek' bez háčku a 'Tábor' nezná vůbec —
      // tady normalizujeme sami, ať nabídka nezůstane prázdná.
      const type = String(row.type || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      if (type.includes('krouzek')) {
        const baseId = String(row.id).replace(/-15$/, '');
        const group = courses.get(baseId) || { row: null, prices: [] };
        // Detaily (čas, kapacita) bereme ze základní varianty; -15 jen doplní cenu.
        if (!group.row || !String(row.id).endsWith('-15')) group.row = row;
        if (row.price) group.prices.push(`${row.entries_total || '?'} vstupů ${Math.round(row.price).toLocaleString('cs-CZ')} Kč`);
        courses.set(baseId, group);
      } else if (type.includes('tabor')) {
        camps.push(row);
      } else if (type.includes('workshop')) {
        workshops.push(row);
      }
    }

    const lines = ['AKTUÁLNÍ NABÍDKA (živá data z databáze — jediný zdroj cen, časů, termínů a volných míst):'];
    lines.push('KROUŽKY:');
    for (const { row, prices } of courses.values()) {
      if (!row) continue;
      const where = [row.city, row.venue || row.place].filter(Boolean).join(' · ');
      const free = row.capacity_total > 0 ? Math.max(0, row.capacity_total - (row.capacity_current || 0)) : null;
      const bits = [row.title, where, row.primary_meta || null, prices.length > 0 ? `permanentka ${prices.join(' / ')}` : null];
      if (row.interest_mode) bits.push('SBÍRÁME ZÁJEM — prodej zatím neběží, rodič nechá kontakt v detailu kroužku na webu');
      else if (free !== null) bits.push(free > 0 ? `volných míst ${free}` : 'PLNÁ KAPACITA');
      lines.push(`- ${bits.filter(Boolean).join(' — ')}`);
    }
    lines.push('TÁBORY:');
    if (camps.length === 0) lines.push('- aktuálně žádný vypsaný turnus (další se vypisují před prázdninami)');
    for (const row of camps) {
      const free = row.capacity_total > 0 ? Math.max(0, row.capacity_total - (row.capacity_current || 0)) : null;
      lines.push(`- ${[row.title, [row.city, row.place].filter(Boolean).join(' · '), row.primary_meta, row.event_date, row.price ? `${Math.round(row.price).toLocaleString('cs-CZ')} Kč` : null, row.secondary_meta, free !== null ? (free > 0 ? `volných míst ${free}` : 'PLNÁ KAPACITA') : null, 'konkrétní turnusy v aplikaci a na teamvys.cz/tabory'].filter(Boolean).join(' — ')}`);
    }
    lines.push('WORKSHOPY:');
    if (workshops.length === 0) lines.push('- aktuálně žádný vypsaný workshop');
    for (const row of workshops) {
      lines.push(`- ${[row.title, [row.city, row.place].filter(Boolean).join(' · '), row.event_date, row.price ? `${Math.round(row.price).toLocaleString('cs-CZ')} Kč` : null].filter(Boolean).join(' — ')}`);
    }

    botCatalogCache = { text: lines.join('\n'), fetchedAt: now };
  } catch (catalogError) {
    console.error('Bot catalog failed:', catalogError?.message || catalogError);
    if (!botCatalogCache.text) botCatalogCache = { text: 'AKTUÁLNÍ NABÍDKA: teď nedostupná — ceny a termíny odkaž na teamvys.cz/krouzky.', fetchedAt: now };
    else botCatalogCache.fetchedAt = now;
  }
  return botCatalogCache.text;
}

const botRateBuckets = new Map();
const BOT_RATE_LIMIT = 20;
const BOT_RATE_WINDOW_MS = 10 * 60 * 1000;

function botRateLimited(key) {
  const now = Date.now();
  const bucket = botRateBuckets.get(key);
  if (!bucket || now - bucket.start > BOT_RATE_WINDOW_MS) {
    botRateBuckets.set(key, { start: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > BOT_RATE_LIMIT;
}

app.post('/api/bot/chat', asyncRoute(async (request, response) => {
  if (!anthropicApiKey) {
    response.status(503).json({ error: 'Bot není nakonfigurován.' });
    return;
  }

  const clientKey = (request.headers['x-forwarded-for'] || request.ip || 'unknown').toString().split(',')[0].trim();
  if (botRateLimited(clientKey)) {
    response.status(429).json({ error: 'Příliš mnoho dotazů, zkus to za chvíli.' });
    return;
  }

  const rawMessages = Array.isArray(request.body?.messages) ? request.body.messages : [];
  const messages = rawMessages
    .slice(-12)
    .map((item) => ({
      role: item?.role === 'assistant' ? 'assistant' : 'user',
      content: String(item?.content || '').slice(0, 1500).trim(),
    }))
    .filter((item) => item.content);

  if (!messages.length || messages[messages.length - 1].role !== 'user') {
    response.status(400).json({ error: 'Chybí dotaz.' });
    return;
  }

  const catalog = await botCatalogText();

  const anthropicResponse = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': anthropicApiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      // Sonnet místo Haiku: bot má odpovídat věcně na tábory, trenéřinu i
      // koordinátory, ne odkazovat na telefon. Rate limit drží náklady na uzdě.
      model: 'claude-sonnet-5',
      max_tokens: 600,
      system: [
        {
          type: 'text',
          text: VYS_BOT_SYSTEM_PROMPT,
          cache_control: { type: 'ephemeral' },
        },
        { type: 'text', text: catalog },
      ],
      messages,
    }),
  });

  if (!anthropicResponse.ok) {
    const detail = await anthropicResponse.text().catch(() => '');
    console.error(`VYS bot: Anthropic API ${anthropicResponse.status}: ${detail.slice(0, 500)}`);
    response.status(502).json({ error: 'AI odpověď se nepodařila.' });
    return;
  }

  const payload = await anthropicResponse.json();
  const reply = (payload?.content || [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .replace(/\*\*/g, '')
    .trim();

  if (!reply) {
    response.status(502).json({ error: 'AI odpověď se nepodařila.' });
    return;
  }

  response.json({ reply });
}));

// --- Upozornění na docházející permanentku ---------------------------------
//
// Když permanentka dojde a nikdo nic neřekne, dítě typicky tiše přestane
// chodit — rodič na dokoupení zapomene. Cron jednou denně projde aktivní
// permanentky a při dosažení prahu se rodiči ozve třemi cestami: zpráva do
// centra oznámení v aplikaci (zvoneček), push na telefon a e-mail s odkazem.
//
// Každý práh se posílá nejvýš jednou: `pass_reminders` má deterministické id
// `<pass_id>:<práh>` a zápis jde přes insert, takže druhý pokus skončí
// konfliktem a mail se neodešle. E-mail se posílá až PO úspěšném zápisu —
// když zápis selže, radši upozornění vynecháme, než abychom ho poslali dvakrát.

/** Prahy zbývajících vstupů, při kterých se ozýváme: poslední vstup a vyčerpáno. */
const PASS_REMINDER_THRESHOLDS = [1, 0];

const PARENT_APP_URL = process.env.PARENT_APP_URL || 'https://app.aplikacevys.cz';

function passEntriesLeft(pass) {
  const total = Number(pass?.total_entries || 0);
  const used = Number(pass?.used_entries || 0);
  return Math.max(0, total - used);
}

/** Expirovaná permanentka se nedokupuje, takže ani neupozorňujeme. */
function isPassExpired(pass, now = new Date()) {
  const expiresAt = parseFlexibleDate(pass?.expires_at);
  return Boolean(expiresAt && expiresAt.getTime() < now.getTime());
}

/**
 * Práh, na kterém permanentka právě je.
 * Při 1 zbývajícím vstupu vrací 1, při 0 vrací 0, jinak null.
 */
function passReminderThreshold(entriesLeft) {
  if (!PASS_REMINDER_THRESHOLDS.includes(entriesLeft)) return null;
  return entriesLeft;
}

/** ISO klíč dne v Praze (YYYY-MM-DD) pro porovnání s expires_at členství. */
function membershipMonthsLabel(months) {
  const n = Math.max(1, Number(months) || 1);
  return n === 1 ? '1 měsíc' : n < 5 ? `${n} měsíce` : `${n} měsíců`;
}

/** Kalendářní den v Praze jako YYYY-MM-DD. Bere Date i číslo (ms od epochy) — volá ji hra i upomínky. */
function pragueDayKey(date = new Date(), offsetDays = 0) {
  const base = date instanceof Date ? date.getTime() : Number(date);
  const shifted = new Date(base + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' }).format(shifted);
}

function membershipReminderEmailContent(pass, daysLeft, brand = VYS_EMAIL_BRAND) {
  const childName = optionalString(pass.holder_name) || 'Vaše dítě';
  const place = optionalString(pass.location) || optionalString(pass.title) || 'kroužek';
  const until = parseFlexibleDate(pass.expires_at);
  const untilText = until ? `${until.getDate()}. ${until.getMonth() + 1}. ${until.getFullYear()}` : String(pass.expires_at || '');
  const buyUrl = PARENT_APP_URL;
  const expired = daysLeft <= 0;

  const subject = expired
    ? `Členství vypršelo — ${childName}`
    : `Členství končí za ${daysLeft} dní — ${childName}`;
  const intro = expired
    ? `členství pro ${escapeHtml(childName)} skončilo ${untilText}. Aby dítě mohlo na další trénink, stačí ho v aplikaci obnovit — zabere to minutu.`
    : `jen abyste nebyli zaskočení: členství pro ${escapeHtml(childName)} končí ${untilText}. Obnovit ho můžete kdykoliv v aplikaci, nové období naváže na to stávající.`;
  const textLines = [
    'Dobrý den,',
    '',
    expired
      ? `členství pro ${childName} skončilo ${untilText}. Aby mohlo dítě na další trénink, stačí ho v aplikaci obnovit.`
      : `členství pro ${childName} končí ${untilText}. Obnovit ho můžete kdykoliv v aplikaci.`,
    '',
    `Kroužek: ${place}`,
    `Členství do: ${untilText}`,
    '',
    `Obnovit členství: ${buyUrl}`,
    '',
    ...(brand.isVys ? ['Kdyby cokoliv, ozvěte se na 734 167 417.', ''] : brand.contactEmail ? [`Kdyby cokoliv, ozvěte se na ${brand.contactEmail}.`, ''] : []),
    `Děkujeme, ${brand.name}`,
  ];
  const html = brandEmailHtml({
    brand,
    heading: expired ? 'Členství vypršelo' : 'Členství se blíží ke konci',
    intro,
    rows: [
      ['Dítě', childName],
      ['Kroužek', place],
      ['Členství do', untilText],
    ],
    extraHtml: `<div style="margin:20px 0 4px"><a href="${buyUrl}" style="display:inline-block;background:#7C3AED;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px;border-radius:999px">Obnovit členství</a></div>`,
    outro: 'Děkujeme, že s námi trénujete.',
  });
  return { subject, text: textLines.join('\n'), html };
}

function passReminderEmailContent(pass, entriesLeft, brand = VYS_EMAIL_BRAND) {
  const childName = optionalString(pass.holder_name) || 'Vaše dítě';
  const place = optionalString(pass.location) || optionalString(pass.title) || 'kroužek';
  const buyUrl = PARENT_APP_URL;

  const isUsedUp = entriesLeft <= 0;
  const isLast = entriesLeft === 1;
  const leftPhrase = isLast ? 'poslední vstup' : `poslední ${entriesLeft} vstupy`;
  const subject = isUsedUp
    ? `Permanentka je vyčerpaná — ${childName}`
    : isLast
      ? `Na permanentce zbývá poslední vstup — ${childName}`
      : `Na permanentce zbývají ${entriesLeft} vstupy — ${childName}`;

  const intro = isUsedUp
    ? `permanentka pro ${escapeHtml(childName)} je vyčerpaná. Aby dítě mohlo na další trénink, stačí v aplikaci koupit novou — zabere to minutu a vstupy naskočí hned.`
    : `jen abyste nebyli zaskočení: ${escapeHtml(childName)} má na permanentce ${leftPhrase}. Další permanentku můžete koupit kdykoliv v aplikaci, vstupy naskočí hned po zaplacení.`;

  const textLines = [
    'Dobrý den,',
    '',
    isUsedUp
      ? `permanentka pro ${childName} je vyčerpaná. Aby mohlo dítě na další trénink, stačí v aplikaci koupit novou.`
      : `${childName} má na permanentce ${leftPhrase}. Další permanentku si můžete koupit kdykoliv v aplikaci.`,
    '',
    `Kroužek: ${place}`,
    `Zbývá vstupů: ${entriesLeft}`,
    '',
    `Koupit permanentku: ${buyUrl}`,
    '',
    ...(brand.isVys ? ['Kdyby cokoliv, ozvěte se na 734 167 417.', ''] : brand.contactEmail ? [`Kdyby cokoliv, ozvěte se na ${brand.contactEmail}.`, ''] : []),
    `Děkujeme, ${brand.name}`,
  ];

  const html = brandEmailHtml({
    brand,
    heading: isUsedUp ? 'Permanentka je vyčerpaná' : 'Permanentka se blíží ke konci',
    intro,
    rows: [
      ['Dítě', childName],
      ['Kroužek', place],
      ['Zbývá vstupů', String(entriesLeft)],
    ],
    extraHtml: `<div style="margin:20px 0 4px"><a href="${buyUrl}" style="display:inline-block;background:#7C3AED;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px;border-radius:999px">Koupit permanentku</a></div><p style="margin:10px 0 0;font-size:13px;color:#8B86A0">Nevyčerpané vstupy nepropadají — platí i v dalším pololetí.</p>`,
    outro: 'Děkujeme, že s námi trénujete.',
  });

  return { subject, text: textLines.join('\n'), html };
}

/** Krátká zpráva do centra oznámení v aplikaci a do push notifikace. */
function passReminderAppMessage(pass, { isMembership, entriesLeft, membershipDaysLeft }) {
  const childName = optionalString(pass.holder_name) || 'Vaše dítě';
  const place = optionalString(pass.location) || optionalString(pass.title) || 'kroužek';
  if (isMembership) {
    return membershipDaysLeft <= 0
      ? { title: `Členství vypršelo — ${childName}`, body: `Členství pro ${childName} (${place}) skončilo. Aby mohlo dítě na další trénink, obnovte ho prosím v aplikaci v sekci Platby.` }
      : { title: `Členství končí za ${membershipDaysLeft} dní — ${childName}`, body: `Členství pro ${childName} (${place}) brzy končí. Obnovit ho můžete v aplikaci v sekci Platby, nové období naváže na stávající.` };
  }
  if (entriesLeft <= 0) {
    return { title: `Permanentka je vyčerpaná — ${childName}`, body: `${childName} už nemá na permanentce (${place}) žádný vstup. Aby mohlo dítě na další trénink, kupte prosím novou v aplikaci v sekci Platby — vstupy naskočí hned po zaplacení.` };
  }
  const leftPhrase = entriesLeft === 1 ? 'poslední vstup' : `poslední ${entriesLeft} vstupy`;
  return { title: `Zbývá ${leftPhrase} — ${childName}`, body: `${childName} má na permanentce (${place}) ${leftPhrase}. Další permanentku koupíte v aplikaci v sekci Platby — vstupy naskočí hned po zaplacení.` };
}

/** Zapíše upozornění rodiči do centra oznámení (zvoneček) a pošle push. */
async function deliverPassReminderInApp({ orgId, orgName, parentProfileId, title, body }) {
  const nowIso = new Date().toISOString();
  const { data: broadcast, error: broadcastError } = await supabase
    .from('parent_broadcasts')
    .insert({ org_id: orgId, sender_id: null, sender_name: orgName, title, body, audience: 'selected', recipient_count: 1, created_at: nowIso })
    .select('id')
    .single();
  if (broadcastError) throw broadcastError;
  const { error: recipientError } = await supabase.from('parent_broadcast_recipients').insert({
    broadcast_id: broadcast.id, org_id: orgId, parent_profile_id: parentProfileId, title, body, sender_name: orgName, created_at: nowIso,
  });
  if (recipientError) throw recipientError;
  await sendExpoPushToProfiles([parentProfileId], title, body);
}

/** Kroužek, ke kterému permanentka patří — obě varianty (10/15 vstupů) jsou tentýž kroužek. */
function passCourseKey(pass) {
  const productId = String(pass?.product_id || '').replace(/-15$/, '');
  return productId || String(pass?.location || '');
}

/**
 * Projde aktivní permanentky a pošle upozornění těm, které právě dosáhly prahu.
 * `dryRun` vrátí, co by se odeslalo, ale nic nezapíše ani neodešle — slouží
 * k ověření, že výběr sedí, než se spustí ostrý běh.
 */
async function runPassReminders({ dryRun = false, onlyPassId = null } = {}) {
  // Bez SMTP se neposílá e-mail, ale zpráva do aplikace a push odejdou dál.
  const emailer = paymentEmailer();

  const { data: passRows, error } = await supabase
    .from('digital_passes')
    .select('id,participant_id,holder_name,title,location,total_entries,used_entries,expires_at,org_id,product_id,pass_kind');
  if (error) throw error;
  const passes = (passRows || []).filter((pass) => !isTicketPass(pass));

  const now = new Date();
  const results = { candidates: 0, sent: 0, inApp: 0, alreadySent: 0, alreadyRenewed: 0, noEmail: 0, noRecipient: 0, failed: 0, details: [] };
  const todayKey = pragueDayKey(now);
  const orgNames = new Map();
  const orgNameOf = async (orgId) => {
    if (!orgNames.has(orgId)) {
      const { data: org } = await supabase.from('organizations').select('name').eq('id', orgId || VYS_ORG_ID).maybeSingle();
      orgNames.set(orgId, org?.name || 'Organizace');
    }
    return orgNames.get(orgId);
  };
  // Rodič, který už dokoupil (dítě má na stejný kroužek jinou platnou
  // permanentku nebo členství), upozornění na tu starou nedostane.
  const hasOtherUsablePass = (pass) => (passes || []).some((other) => other.id !== pass.id
    && other.participant_id && other.participant_id === pass.participant_id
    && passCourseKey(other) === passCourseKey(pass)
    && (other.pass_kind === 'membership'
      ? String(other.expires_at || '').slice(0, 10) >= todayKey
      : passEntriesLeft(other) > 0 && !isPassExpired(other, now)));
  const in7Key = pragueDayKey(now, 7);
  const threeDaysAgoKey = pragueDayKey(now, -3);

  for (const pass of passes || []) {
    if (onlyPassId && pass.id !== onlyPassId) continue;
    const isMembership = pass.pass_kind === 'membership';
    let entriesLeft = 0;
    let threshold = null;
    let reminderId = null;
    let membershipDaysLeft = null;

    if (isMembership) {
      // Členství: 7 dní před koncem a den po vypršení (jen čerstvě vypršelá,
      // ať se neozýváme k dávno opuštěným členstvím).
      const exp = String(pass.expires_at || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(exp)) continue;
      if (exp === in7Key) { threshold = 7; membershipDaysLeft = 7; }
      else if (exp < todayKey && exp >= threeDaysAgoKey) { threshold = 0; membershipDaysLeft = 0; }
      else continue;
      reminderId = `${pass.id}:m${threshold}`;
    } else {
      if (isPassExpired(pass, now)) continue;
      entriesLeft = passEntriesLeft(pass);
      threshold = passReminderThreshold(entriesLeft);
      if (threshold === null) continue;
      // Permanentka, kterou nikdo nikdy nepoužil, není "docházející" — je buď
      // čerstvě koupená, nebo dítě vůbec nedorazilo. To je jiný problém.
      if (Number(pass.used_entries || 0) <= 0) continue;
      reminderId = `${pass.id}:${threshold}`;
    }

    if (hasOtherUsablePass(pass)) {
      results.alreadyRenewed += 1;
      continue;
    }

    results.candidates += 1;

    if (dryRun) {
      results.details.push({ pass: pass.id, child: pass.holder_name, entriesLeft, threshold, membership: isMembership, expiresAt: pass.expires_at || null });
      continue;
    }

    let parentProfileId = null;
    if (pass.participant_id) {
      const { data: participant } = await supabase
        .from('participants')
        .select('parent_profile_id')
        .eq('id', pass.participant_id)
        .maybeSingle();
      parentProfileId = participant?.parent_profile_id || null;
    }

    const to = await profileReceiptEmail(parentProfileId, null);
    if (!to) results.noEmail += 1;
    if (!to && !parentProfileId) {
      results.noRecipient += 1;
      continue;
    }

    // Zápis PŘED odesláním: když dva běhy poběží současně, projde jen jeden.
    const { error: logError } = await supabase.from('pass_reminders').insert({
      id: reminderId,
      pass_id: pass.id,
      participant_id: pass.participant_id || null,
      parent_profile_id: parentProfileId,
      org_id: pass.org_id,
      threshold,
      entries_left: entriesLeft,
      sent_to: to,
    });

    if (logError) {
      // 23505 = unique violation → upozornění už jednou odešlo, to je v pořádku.
      if (logError.code === '23505') results.alreadySent += 1;
      else {
        console.error(`Pass reminder log failed for ${pass.id}:`, logError);
        results.failed += 1;
      }
      continue;
    }

    // Aplikace: zpráva do zvonečku + push. Nesmí shodit e-mail, a naopak.
    if (parentProfileId) {
      try {
        const message = passReminderAppMessage(pass, { isMembership, entriesLeft, membershipDaysLeft });
        await deliverPassReminderInApp({ orgId: pass.org_id || VYS_ORG_ID, orgName: await orgNameOf(pass.org_id), parentProfileId, ...message });
        results.inApp += 1;
      } catch (appError) {
        console.error(`Pass reminder in-app message failed for ${pass.id}:`, appError);
      }
    }

    if (!to || !emailer) continue;
    try {
      const brand = await emailBrandForOrg(pass.org_id);
      const { subject, text, html } = isMembership ? membershipReminderEmailContent(pass, membershipDaysLeft, brand) : passReminderEmailContent(pass, entriesLeft, brand);
      await emailer.sendMail({ ...emailSenderFor(brand), to, subject, text, html });
      results.sent += 1;
    } catch (sendError) {
      console.error(`Pass reminder email failed for ${pass.id}:`, sendError);
      results.failed += 1;
      // Zápis necháme být — radši jedno neodeslané upozornění než dvě odeslaná.
    }
  }

  return results;
}

// ─── Upomínky na dokumenty, které se doplňují až po zaplacení ───────────────
// U tábora rodič před platbou podepíše jen přihlášku; zdravotní dotazník a prohlášení k odchodu
// doplní až po ní (document_slots.required_after_payment). Komu chybí, tomu se ozveme do aplikace
// (zvoneček + push) a e-mailem, nejvýš třikrát na jeden nákup:
//   'after3'   tři dny po zaplacení, když je akce dál než 14 dní,
//   'before14' 14 až 4 dny před prvním dnem,
//   'before3'  3 dny až den před prvním dnem (poslední výzva).
// Jedna fáze = jeden řádek `document_reminders` s id `<nákup>:<fáze>`. Mezi dvěma upomínkami
// k jednomu nákupu jsou aspoň dva dny a v den platby nepřijde žádná (rodič má čerstvé potvrzení).
// Platí pro každý typ aktivity, který takové dokumenty má, nejen pro tábory.

/** První den z textu termínu: „26. 7. – 30. 7. 2027“ i „1. turnus · 8.–12. 7. 2027“ → 2027-07-26 / 2027-07-08. */
function firstDayInText(value) {
  const text = String(value || '').replace(/[\s\u00a0\u202f]+/g, ' ');
  const isoDays = Array.from(text.matchAll(/\d{4}-\d{2}-\d{2}/g), ([iso]) => iso).sort();
  if (isoDays.length > 0) return isoDays[0];
  const lastDay = lastDayInText(text);
  if (!lastDay) return '';
  const pad = (part) => String(part).padStart(2, '0');
  // „8.–12. 7. 2027“: oba dny sdílejí měsíc i rok. Číslo před pomlčkou nesmí být měsíc („26. 7. – 30. 7.“).
  const sharedMonth = text.match(/(?<!\d\.\s*)(?<!\d)(\d{1,2})\.\s*[–-]\s*\d{1,2}\.\s*(\d{1,2})\.\s*(\d{4})/);
  if (sharedMonth) return `${sharedMonth[3]}-${pad(sharedMonth[2])}-${pad(sharedMonth[1])}`;
  const first = text.match(/(\d{1,2})\.\s*(\d{1,2})\.(?:\s*(\d{4}))?/);
  if (!first || Number(first[2]) < 1 || Number(first[2]) > 12 || Number(first[1]) < 1 || Number(first[1]) > 31) return '';
  if (first[3]) return `${first[3]}-${pad(first[2])}-${pad(first[1])}`;
  // První datum rok nemá („26. 7. – 30. 7. 2027“): je to rok konce, u turnusu přes Silvestra rok před ním.
  const year = Number(lastDay.slice(0, 4));
  const sameYear = `${year}-${pad(first[2])}-${pad(first[1])}`;
  return sameYear <= lastDay ? sameYear : `${year - 1}-${pad(first[2])}-${pad(first[1])}`;
}

/** O kolik dní je `toKey` po `fromKey` (oba YYYY-MM-DD). */
function dayKeyDiff(fromKey, toKey) {
  const stamp = (key) => {
    const [year, month, day] = String(key).split('-').map(Number);
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((stamp(toKey) - stamp(fromKey)) / 86400000);
}

/** Která upomínka je dnes na řadě; null = žádná. */
function documentReminderStage({ todayKey, paidDayKey, startDayKey, endDayKey }) {
  if (endDayKey && endDayKey < todayKey) return null;
  const daysToStart = startDayKey ? dayKeyDiff(todayKey, startDayKey) : null;
  // Od prvního dne řeší dokumenty trenér na místě; cron běží večer, „začíná dnes“ by přišlo po všem.
  if (daysToStart !== null && daysToStart < 1) return null;
  const daysSincePaid = paidDayKey ? dayKeyDiff(paidDayKey, todayKey) : 99;
  if (daysToStart !== null && daysToStart <= 3) return daysSincePaid >= 1 ? { stage: 'before3', daysToStart } : null;
  if (daysToStart !== null && daysToStart <= 14) return daysSincePaid >= 2 ? { stage: 'before14', daysToStart } : null;
  return daysSincePaid >= 3 ? { stage: 'after3', daysToStart } : null;
}

/** Dokumenty „po zaplacení“, které k nákupu patří (výchozí pro typ aktivity i ty u produktu). */
function afterPaymentSlotsFor(purchase, slots) {
  const slotProductIds = documentSlotProductIds(purchase.product_id);
  const activityType = activityTypeKey(purchase.type);
  const orgId = String(purchase.org_id || VYS_ORG_ID);
  return (slots || []).filter((slot) => String(slot.org_id) === orgId
    && activityTypeKey(slot.activity_type) === activityType
    && (!slot.product_id || slotProductIds.includes(slot.product_id)));
}

function czechAndList(items) {
  const list = (items || []).filter(Boolean);
  return list.length <= 1 ? (list[0] || '') : `${list.slice(0, -1).join(', ')} a ${list[list.length - 1]}`;
}

function daysUntilPhrase(days) {
  if (days === 1) return 'zítra';
  return days < 5 ? `za ${days} dny` : `za ${days} dní`;
}

/** Texty jedné upomínky: zpráva do aplikace i e-mail. `missing` = [{ label, fulfillment }]. */
function documentReminderContent({ purchase, termText, missing, stage, daysToStart, brand = VYS_EMAIL_BRAND }) {
  const childName = optionalString(purchase.participant_name) || 'Vaše dítě';
  const title = optionalString(purchase.title) || 'Nákup';
  const place = optionalString(purchase.place);
  const isCamp = isCampType(purchase.type);
  const isWorkshop = normalizeActivityType(purchase.type) === 'Workshop';
  const noun = isCamp ? 'Tábor' : isWorkshop ? 'Workshop' : 'Akce';
  const toNoun = isCamp ? 'K táboru' : isWorkshop ? 'K workshopu' : 'K nákupu';
  const onNoun = isCamp ? 'na tábor' : isWorkshop ? 'na workshop' : 'na akci';
  const labels = missing.map((slot) => String(slot.label || '').trim()).filter(Boolean);
  const isLast = stage === 'before3';
  const starts = stage === 'after3' || !daysToStart ? null : daysUntilPhrase(daysToStart);

  const heading = starts ? `${noun} začíná ${starts}, chybí dokumenty` : `${toNoun} ještě chybí dokumenty`;
  const subject = `${heading} — ${childName}`;
  const mustHave = `Bez doplněných dokumentů dítě ${onNoun} nemůžeme přijmout.`;
  const where = 'Najdete je v aplikaci v sekci Děti u jména dítěte, svítí tam jako chybějící.';
  const appBody = [
    `${title}${termText ? `, ${termText}` : ''}: ještě chybí ${czechAndList(labels)}.`,
    'Doplníte to v aplikaci v sekci Děti.',
    isLast ? mustHave : null,
  ].filter(Boolean).join(' ');

  const intro = isLast
    ? `${noun} začíná ${starts} a u přihlášky pořád chybí dokumenty uvedené níže. ${mustHave} Doplňte je prosím ještě dnes, zabere to pár minut.`
    : starts
      ? `${noun} začíná ${starts} a u přihlášky ještě chybí dokumenty uvedené níže. Doplňte je prosím v aplikaci, zabere to pár minut.`
      : `Děkujeme za přihlášku. Aby bylo ${onNoun} všechno připravené, zbývá v aplikaci doplnit dokumenty uvedené níže. Zabere to pár minut.`;
  const hintOf = (slot) => (slot.fulfillment === 'upload'
    ? 'Formulář si v aplikaci stáhnete, podepíšete a nahrajete zpět. Stačí fotka.'
    : 'Vyplníte a podepíšete přímo v aplikaci.');
  const ticketNote = isCamp ? 'Vstupenka s QR kódem se v aplikaci zobrazí, jakmile budou dokumenty doplněné.' : null;
  const contact = brand.contactEmail ? `Kdyby cokoliv, napište na ${brand.contactEmail}.` : null;

  const text = [
    'Dobrý den,',
    '',
    intro,
    '',
    `Dítě: ${childName}`,
    `${noun}: ${title}`,
    termText ? `Termín: ${termText}` : null,
    place ? `Místo: ${place}` : null,
    '',
    'Co chybí:',
    ...missing.map((slot) => `- ${String(slot.label || '').trim()}: ${hintOf(slot)}`),
    '',
    where,
    ticketNote,
    '',
    `Otevřít aplikaci: ${PARENT_APP_URL}`,
    '',
    ...(contact ? [contact, ''] : []),
    `Děkujeme, ${brand.name}`,
  ].filter((line) => line !== null).join('\n');

  const missingHtml = missing.map((slot) => `<p style="margin:0 0 10px;font-size:14px;line-height:1.5;color:#3F3A52"><b style="color:#140E26">${escapeHtml(String(slot.label || '').trim())}</b><br/>${escapeHtml(hintOf(slot))}</p>`).join('');
  const html = brandEmailHtml({
    brand,
    heading: escapeHtml(heading),
    intro: escapeHtml(intro),
    rows: [
      ['Dítě', childName],
      [noun, title],
      termText ? ['Termín', termText] : null,
      place ? ['Místo', place] : null,
    ],
    extraHtml: `<div style="margin:4px 0 16px;padding:16px 18px 6px;border-radius:14px;background:#F6F3FF;border:1px solid rgba(124,58,237,0.18)"><p style="margin:0 0 10px;font-size:15px;font-weight:800;color:#140E26">Co chybí</p>${missingHtml}</div>`
      + `<p style="margin:0 0 4px;font-size:14px;line-height:1.6;color:#3F3A52">${escapeHtml(where)}${ticketNote ? ` ${escapeHtml(ticketNote)}` : ''}</p>`
      + `<div style="margin:20px 0 4px"><a href="${PARENT_APP_URL}" style="display:inline-block;background:#7C3AED;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px;border-radius:999px">Otevřít aplikaci</a></div>`,
  });

  return { subject, text, html, appTitle: subject, appBody };
}

/**
 * Projde zaplacené nákupy s dokumenty „po zaplacení“ a těm, kterým něco chybí a jsou dnes na řadě,
 * pošle upomínku. `dryRun` jen vrátí, komu by šla (bez jmen), nic nezapíše ani neodešle.
 */
async function runDocumentReminders({ dryRun = false, onlyPurchaseId = null, todayKey = pragueDayKey() } = {}) {
  const results = { candidates: 0, sent: 0, inApp: 0, alreadySent: 0, tooSoon: 0, noEmail: 0, noRecipient: 0, failed: 0, details: [] };

  const { data: slotRows, error: slotError } = await supabase
    .from('document_slots')
    .select('id,label,org_id,product_id,activity_type,fulfillment,sort_order')
    .eq('active', true)
    .eq('required_after_payment', true)
    .order('sort_order', { ascending: true });
  if (slotError) throw slotError;
  const slots = slotRows || [];
  if (slots.length === 0) return results;
  const typeKeys = new Set(slots.map((slot) => activityTypeKey(slot.activity_type)));

  // Starší nákupy už mají akci dávno za sebou.
  const sinceIso = new Date(Date.now() - 400 * 86400000).toISOString();
  const purchases = (await chatAllRows(() => supabase
    .from('parent_purchases')
    .select('id,product_id,participant_id,participant_name,type,title,place,status,event_date,expires_at,created_at,parent_profile_id,org_id')
    .eq('status', 'Zaplaceno')
    .gte('created_at', sinceIso)))
    .filter((purchase) => purchase.participant_id && purchase.product_id
      && typeKeys.has(activityTypeKey(purchase.type))
      && (!onlyPurchaseId || purchase.id === onlyPurchaseId));
  if (purchases.length === 0) return results;

  // Termín bereme z produktu (admin ho mohl po nákupu posunout), nákup je záloha.
  const products = await chatSelectIn('products', 'id,type,primary_meta,event_date,expires_at', 'id', purchases.map((purchase) => purchase.product_id));
  const productById = new Map(products.map((product) => [product.id, product]));
  const due = [];
  for (const purchase of purchases) {
    const product = productById.get(purchase.product_id);
    const term = product ? purchaseTerm(product) : { event_date: '', expires_at: '' };
    const termText = optionalString(term.event_date) || optionalString(purchase.event_date) || '';
    const stage = documentReminderStage({
      todayKey,
      paidDayKey: purchase.created_at ? pragueDayKey(new Date(purchase.created_at)) : null,
      startDayKey: firstDayInText(termText),
      endDayKey: lastDayInText(term.expires_at || purchase.expires_at || termText),
    });
    if (stage) due.push({ purchase, termText, ...stage });
  }
  if (due.length === 0) return results;

  const signedRows = await chatSelectIn('course_documents', 'participant_id,product_id,slot_id', 'participant_id',
    due.map((item) => item.purchase.participant_id), (query) => query.eq('status', 'signed').is('superseded_by', null));
  const pending = due.map((item) => {
    const productIds = documentSlotProductIds(item.purchase.product_id);
    const signed = new Set(signedRows
      .filter((doc) => doc.participant_id === item.purchase.participant_id && productIds.includes(doc.product_id))
      .map((doc) => doc.slot_id).filter(Boolean));
    return { ...item, missing: afterPaymentSlotsFor(item.purchase, slots).filter((slot) => !signed.has(slot.id)) };
  }).filter((item) => item.missing.length > 0);
  if (pending.length === 0) return results;

  const sentRows = await chatSelectIn('document_reminders', 'id,purchase_id,sent_at', 'purchase_id', pending.map((item) => item.purchase.id));
  const emailer = paymentEmailer();
  const orgNames = new Map();
  const orgNameOf = async (orgId) => {
    if (!orgNames.has(orgId)) {
      const { data: org } = await supabase.from('organizations').select('name').eq('id', orgId).maybeSingle();
      orgNames.set(orgId, org?.name || 'Organizace');
    }
    return orgNames.get(orgId);
  };

  for (const { purchase, termText, stage, daysToStart, missing } of pending) {
    const reminderId = `${purchase.id}:${stage}`;
    const earlier = sentRows.filter((row) => row.purchase_id === purchase.id);
    if (earlier.some((row) => row.id === reminderId)) {
      results.alreadySent += 1;
      continue;
    }
    if (earlier.some((row) => row.sent_at && dayKeyDiff(pragueDayKey(new Date(row.sent_at)), todayKey) < 2)) {
      results.tooSoon += 1;
      continue;
    }
    results.candidates += 1;
    if (dryRun) {
      results.details.push({ purchase: purchase.id, stage, daysToStart, missing: missing.map((slot) => slot.label) });
      continue;
    }

    const orgId = purchase.org_id || VYS_ORG_ID;
    let parentProfileId = purchase.parent_profile_id || null;
    if (!parentProfileId) {
      const { data: participant } = await supabase.from('participants').select('parent_profile_id').eq('id', purchase.participant_id).maybeSingle();
      parentProfileId = participant?.parent_profile_id || null;
    }
    const to = await profileReceiptEmail(parentProfileId, null);
    if (!to) results.noEmail += 1;
    if (!to && !parentProfileId) {
      results.noRecipient += 1;
      continue;
    }

    // Zápis PŘED odesláním: když dva běhy poběží současně, projde jen jeden.
    const { error: logError } = await supabase.from('document_reminders').insert({
      id: reminderId,
      purchase_id: purchase.id,
      participant_id: purchase.participant_id,
      parent_profile_id: parentProfileId,
      org_id: orgId,
      stage,
      missing: missing.map((slot) => slot.label),
      sent_to: to,
    });
    if (logError) {
      if (logError.code === '23505') results.alreadySent += 1;
      else {
        console.error(`Document reminder log failed for ${purchase.id}:`, logError);
        results.failed += 1;
      }
      continue;
    }

    const brand = await emailBrandForOrg(orgId);
    const content = documentReminderContent({ purchase, termText, missing, stage, daysToStart, brand });
    // Aplikace: zpráva do zvonečku + push. Nesmí shodit e-mail, a naopak.
    if (parentProfileId) {
      try {
        await deliverPassReminderInApp({ orgId, orgName: await orgNameOf(orgId), parentProfileId, title: content.appTitle, body: content.appBody });
        results.inApp += 1;
      } catch (appError) {
        console.error(`Document reminder in-app message failed for ${purchase.id}:`, appError);
      }
    }
    if (!to || !emailer) continue;
    try {
      await emailer.sendMail({ ...emailSenderFor(brand), to, subject: content.subject, text: content.text, html: content.html });
      results.sent += 1;
    } catch (sendError) {
      console.error(`Document reminder email failed for ${purchase.id}:`, sendError);
      results.failed += 1;
      // Zápis necháme být — radši jedna neodeslaná upomínka než dvě odeslané.
    }
  }

  return results;
}

/**
 * Spouští Vercel Cron jednou denně. Chráněno `CRON_SECRET` — bez něj by
 * kdokoliv mohl rozesílat e-maily rodičům.
 */
// ─── Admin: členství (končící / vypršelá) + ruční prodloužení ───────────────
app.get('/api/admin/memberships', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const { data: passes, error } = await supabase
    .from('digital_passes')
    .select('id,participant_id,holder_name,title,location,used_entries,expires_at,product_id,created_at')
    .eq('org_id', orgId)
    .eq('pass_kind', 'membership')
    .order('expires_at', { ascending: true });
  if (error) throw error;
  const participantIds = Array.from(new Set((passes || []).map((p) => p.participant_id).filter(Boolean)));
  let parentById = new Map();
  if (participantIds.length > 0) {
    const { data: participants } = await supabase.from('participants').select('id,parent_profile_id,parent_name,parent_phone').in('id', participantIds);
    const parentIds = Array.from(new Set((participants || []).map((p) => p.parent_profile_id).filter(Boolean)));
    const { data: profiles } = parentIds.length > 0 ? await supabase.from('app_profiles').select('id,name,email').in('id', parentIds) : { data: [] };
    const profileById = new Map((profiles || []).map((p) => [p.id, p]));
    parentById = new Map((participants || []).map((p) => [p.id, { name: profileById.get(p.parent_profile_id)?.name || p.parent_name || '', email: profileById.get(p.parent_profile_id)?.email || null, phone: p.parent_phone || null }]));
  }
  const passIds = (passes || []).map((p) => p.id);
  const { data: subs } = passIds.length > 0
    ? await supabase.from('membership_subscriptions').select('id,pass_id,status,cancel_at_period_end,current_period_end').in('pass_id', passIds)
    : { data: [] };
  const subByPass = new Map((subs || []).map((sub) => [sub.pass_id, sub]));
  const todayKey = pragueDayKey();
  const memberships = (passes || []).map((pass) => {
    const exp = String(pass.expires_at || '').slice(0, 10);
    const daysLeft = /^\d{4}-\d{2}-\d{2}$/.test(exp) ? Math.round((new Date(exp).getTime() - new Date(todayKey).getTime()) / 86400000) : null;
    const parent = parentById.get(pass.participant_id) || { name: '', email: null, phone: null };
    const sub = subByPass.get(pass.id);
    const autoRenew = sub ? (sub.status === 'active' ? (sub.cancel_at_period_end ? 'canceling' : 'active') : sub.status) : null;
    return { id: pass.id, participantId: pass.participant_id, childName: pass.holder_name, title: pass.title, location: pass.location, visits: Number(pass.used_entries || 0), expiresAt: exp || null, daysLeft, parentName: parent.name, parentEmail: parent.email, parentPhone: parent.phone, productId: pass.product_id, autoRenew };
  });
  response.json({ memberships, today: todayKey });
}));

app.patch('/api/admin/memberships/:passId', asyncRoute(async (request, response) => {
  requireServices();
  const profile = await requireAdmin(request);
  const orgId = await adminOrgId(profile);
  const passId = requiredString(request.params.passId, 'passId');
  const { data: pass, error } = await supabase.from('digital_passes').select('id,org_id,expires_at,pass_kind').eq('id', passId).maybeSingle();
  if (error) throw error;
  if (!pass || pass.org_id !== orgId || pass.pass_kind !== 'membership') throw httpError('Členství nenalezeno.', 404);

  let nextIso = optionalString(request.body.validUntil);
  if (nextIso && !/^\d{4}-\d{2}-\d{2}$/.test(nextIso)) throw httpError('Datum zadej ve formátu YYYY-MM-DD.', 400);
  if (!nextIso) {
    const months = Math.max(1, Number(request.body.months) || 1);
    // Prodloužení navazuje na stávající konec (když ještě neskončilo), jinak na dnešek.
    const todayKey = pragueDayKey();
    const base = String(pass.expires_at || '').slice(0, 10) >= todayKey ? String(pass.expires_at).slice(0, 10) : todayKey;
    const [y, m, d] = base.split('-').map(Number);
    const next = new Date(y, m - 1 + months, d);
    nextIso = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
  }
  const { error: updateError } = await supabase.from('digital_passes').update({ expires_at: nextIso }).eq('id', passId);
  if (updateError) throw updateError;
  response.json({ ok: true, expiresAt: nextIso });
}));

app.get('/api/cron/pass-reminders', asyncRoute(async (request, response) => {
  // Fail closed: bez nastaveného klíče endpoint radši neběží vůbec, než aby
  // kdokoliv na internetu mohl spustit rozesílku e-mailů rodičům.
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    response.status(503).json({ error: 'CRON_SECRET není nastavený — rozesílka je vypnutá.' });
    return;
  }
  const header = request.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : request.query.secret;
  if (provided !== secret) {
    response.status(401).json({ error: 'Neplatný klíč.' });
    return;
  }

  // `previewTo` pošle ukázku e-mailu na zadanou adresu a nic nezapíše —
  // slouží ke kontrole šablony, aniž by se ozvalo komukoliv z rodičů.
  const previewTo = optionalString(request.query.previewTo);
  if (previewTo) {
    const emailer = paymentEmailer();
    if (!emailer) {
      response.status(503).json({ error: 'SMTP není nastavené.' });
      return;
    }
    const sample = {
      holder_name: 'Ukázkové dítě',
      location: 'Vyškov · ZŠ Purkyňova',
      title: 'Permanentka 10 vstupů',
    };
    const { subject, text, html } = passReminderEmailContent(sample, 1);
    await emailer.sendMail({ from: smtpFrom, to: previewTo, subject: `[UKÁZKA] ${subject}`, text, html });
    response.json({ ok: true, preview: true, sentTo: previewTo });
    return;
  }

  // `onlyPass` omezí běh na jednu permanentku — pro ostrý test na zkušebním
  // účtu, aniž by se ozvalo skutečným rodičům.
  const dryRun = request.query.dryRun === '1' || request.query.dryRun === 'true';
  const result = await runPassReminders({ dryRun, onlyPassId: optionalString(request.query.onlyPass) || null });
  // Stejný denní běh hlídá i předplatné klubů: nezaplaceno 14 dní → verze zdarma.
  if (!dryRun && !request.query.onlyPass) {
    try {
      result.orgsMovedToFree = await enforceOrgPlanPayments();
    } catch (planError) {
      console.error('Org plan payment check failed:', planError?.message || planError);
    }
  }
  response.json({ ok: true, dryRun, ...result });
}));

// Denní upomínky na dokumenty po zaplacení (tábor). Chráněno `CRON_SECRET` jako ostatní rozesílky.
// `dryRun=1` jen vypíše, komu by upomínka šla; s ním jde přes `day=RRRR-MM-DD` zkusit i jiný den.
app.get('/api/cron/document-reminders', asyncRoute(async (request, response) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw httpError('CRON_SECRET není nastavený, upomínky na dokumenty neběží.', 503);
  if (request.get('authorization') !== `Bearer ${secret}`) throw httpError('Neplatný klíč.', 401);
  requireServices();
  const dryRun = request.query.dryRun === '1' || request.query.dryRun === 'true';
  const day = optionalString(request.query.day);
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw httpError('Den zadej jako RRRR-MM-DD.', 400);
  if (day && !dryRun) throw httpError('Jiný den jde zkusit jen s dryRun=1.', 400);
  const result = await runDocumentReminders({
    dryRun,
    onlyPurchaseId: optionalString(request.query.onlyPurchase) || null,
    ...(day ? { todayKey: day } : {}),
  });
  response.json({ ok: true, dryRun, ...result });
}));

// ─────────────────────────────────────────────────────────────────────────────
// Chat: rodič ↔ trenér svého dítěte, rodič ↔ podpora klubu, trenér ↔ podpora klubu, skupiny
// ─────────────────────────────────────────────────────────────────────────────
// Tabulky chat_conversations + chat_messages (migrace 20261214150000_chat.sql,
// 20261214235000_chat_coach_support.sql a 20261215140000_chat_groups.sql). Druhy konverzací (`kind`):
//   'coach' rodič + trenér · 'support' rodič + podpora · 'coach_support' trenér + podpora
//   · 'group' skupina místa tréninku (viz „Skupiny podle místa tréninku“ níž).
// V appce i adminu jsou rozdělené do záložek (David 14. a 15. 12.): správce Rodiče | Trenéři | Skupiny,
// rodič Podpora | Trenéři | Skupiny, trenér Podpora | Rodiče | Skupiny.
// Klient tabulky jen čte (RLS), všechny zápisy jdou tudy:
//   - rodič smí psát jen trenérovi, který trénuje některé jeho dítě, a podpoře klubu,
//   - trenér jen rodičům dětí ze svých kroužků a podpoře klubu,
//   - admin vyřizuje podporu své organizace; konverzace rodič ↔ trenér jen čte (dohled).
// Vazba trenér ↔ dítě je stejná jako v trenérské appce (Svěřenci): místa trenéra
// = coach_profiles.assigned_courses ∪ products.place (coach_ids) ∪ coach_sessions
// (město · místo); dítě k místu patří přes active_course nebo extra_courses.
// Modul jde klubu vypnout (feature_flags.module_chat = false) — pak se nic nemaže,
// jen se neposílá a v appce i adminu se chat schová.
const CHAT_BODY_MAX = 2000;
const CHAT_MESSAGES_LIMIT = 200;
const CHAT_RATE_PER_MINUTE = 20;
const CHAT_PARENT_SUPPORT_SUBTITLE = 'Platby, permanentka, účet';
const CHAT_COACH_SUPPORT_SUBTITLE = 'Rozvrh, docházka, výplata';
// Podpora má místo fotky logo klubu. Klub si ho nahrává v adminu (organizations.logo_url),
// Team VYS ho tam nemá a jeho kočku vydává web appky.
const CHAT_VYS_LOGO_URL = 'https://app.aplikacevys.cz/pwa/icon-192.png';
const CHAT_CONVERSATION_COLS = 'id,org_id,kind,parent_profile_id,coach_profile_id,parent_name,coach_name,last_message_at,last_message_preview,last_sender_role,parent_unread,staff_unread,parent_read_at,staff_read_at,created_at,place,last_sender_id,last_sender_name';
const CHAT_MESSAGE_COLS = 'id,sender_profile_id,sender_role,sender_name,body,created_at,deleted_at';
const CHAT_CHILD_COLS = 'id,first_name,last_name,parent_profile_id,parent_name,parent_phone,active_course,extra_courses,paid_status,org_id';

function chatOrgEnabled(org) {
  const flags = org?.feature_flags && typeof org.feature_flags === 'object' ? org.feature_flags : {};
  return flags.module_chat !== false;
}

function chatOrgLogo(org) {
  if (org.logo_url) return supabase.storage.from(PRODUCT_IMAGES_BUCKET).getPublicUrl(org.logo_url).data.publicUrl;
  return org.id === VYS_ORG_ID ? CHAT_VYS_LOGO_URL : null;
}

async function chatOrgs(orgIds) {
  const ids = Array.from(new Set((orgIds || []).filter(Boolean)));
  if (ids.length === 0) return new Map();
  const { data, error } = await supabase.from('organizations').select('id,name,logo_url,feature_flags').in('id', ids);
  if (error) throw error;
  return new Map((data || []).map((org) => [org.id, { id: org.id, name: orgSignatureName(org.name), logoUrl: chatOrgLogo(org), enabled: chatOrgEnabled(org) }]));
}

// Dotaz `in (…)` po dávkách — stovky id v jedné adrese by PostgREST odmítl.
async function chatSelectIn(table, columns, column, values, refine) {
  const ids = Array.from(new Set((values || []).filter(Boolean)));
  const rows = [];
  for (let index = 0; index < ids.length; index += 80) {
    let query = supabase.from(table).select(columns).in(column, ids.slice(index, index + 80));
    if (refine) query = refine(query);
    const { data, error } = await query;
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

async function chatActor(request) {
  requireServices();
  const profile = await requireAuthenticatedProfile(request);
  if (profile.role === 'parent') return { id: profile.id, role: 'parent', name: profile.name || 'Rodič', orgId: profile.org_id || null };
  if (profile.role === 'admin') return { id: profile.id, role: 'admin', name: profile.name || 'Podpora', orgId: profile.org_id || VYS_ORG_ID };
  if (profile.role === 'coach') {
    const { data: coach, error } = await supabase.from('coach_profiles').select('approval_status,org_id').eq('id', profile.id).maybeSingle();
    if (error) throw error;
    if (coach?.approval_status !== 'approved') throw httpError('Trenérský účet ještě není schválený.', 403);
    return { id: profile.id, role: 'coach', name: profile.name || 'Trenér', orgId: coach.org_id || profile.org_id || VYS_ORG_ID };
  }
  throw httpError('Zprávy jsou pro rodiče, trenéry a správce klubu.', 403);
}

function chatChildPlaces(row) {
  return Array.from(new Set([row.active_course, ...(Array.isArray(row.extra_courses) ? row.extra_courses : [])].filter(Boolean)));
}

function chatChildName(row) {
  return `${row.first_name || ''} ${row.last_name || ''}`.trim() || 'Dítě';
}

function chatDateLabel(date) {
  return `${date.getDate()}. ${date.getMonth() + 1}. ${date.getFullYear()}`;
}

// Místa, kde trenéři klubu trénují: Map(id trenéra → Set(místo)). Jen schválení trenéři.
async function chatCoachPlaceMap(orgId) {
  const [productsRes, sessionsRes, coachesRes] = await Promise.all([
    supabase.from('products').select('place,city,venue,coach_ids').eq('org_id', orgId),
    supabase.from('coach_sessions').select('coach_id,city,venue').eq('org_id', orgId),
    supabase.from('coach_profiles').select('id,assigned_courses').eq('org_id', orgId).eq('approval_status', 'approved'),
  ]);
  if (productsRes.error) throw productsRes.error;
  if (sessionsRes.error) throw sessionsRes.error;
  if (coachesRes.error) throw coachesRes.error;

  const places = new Map((coachesRes.data || []).map((coach) => [coach.id, new Set((coach.assigned_courses || []).filter(Boolean))]));
  for (const product of productsRes.data || []) {
    if (!product.place) continue;
    for (const coachId of product.coach_ids || []) places.get(coachId)?.add(product.place);
  }
  // Rozvrh má město z kroužku, v názvu místa ale může být jiné (Jesenice · ZŠ Zdiměřice). Je to jedno místo, ne dvě.
  const known = new Set((productsRes.data || []).map((product) => product.place));
  const renamed = new Map((productsRes.data || []).filter((product) => product.place).map((product) => [`${product.city} · ${product.venue}`, product.place]));
  for (const session of sessionsRes.data || []) {
    const place = `${session.city} · ${session.venue}`;
    if (session.city && session.venue) places.get(session.coach_id)?.add(known.has(place) ? place : renamed.get(place) || place);
  }
  return places;
}

function chatSortedPlaces(places) {
  return Array.from(places || []).sort((a, b) => a.localeCompare(b, 'cs'));
}

async function chatChildrenOfParents(parentIds, orgId) {
  const rows = await chatSelectIn('participants', CHAT_CHILD_COLS, 'parent_profile_id', parentIds, (query) => (orgId ? query.eq('org_id', orgId) : query));
  return rows.filter((row) => !String(row.id).startsWith('demo-'));
}

// Všechny řádky dotazu, ne jen prvních 1000 (víc jich PostgREST najednou nevrátí).
async function chatAllRows(build) {
  const rows = [];
  for (;;) {
    const { data, error } = await build().order('id').range(rows.length, rows.length + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if ((data || []).length < 1000) return rows;
  }
}

// Děti s rodičovským účtem, které chodí na některé z míst. Pole pro `overlaps` se musí složit ručně:
// názvy míst mají v sobě čárky („Základní škola, Hradec Králové“) a supabase-js je do uvozovek nedá.
async function chatChildrenAtPlaces(orgId, places) {
  if (places.length === 0) return [];
  const load = (refine) => chatAllRows(() => refine(supabase.from('participants').select(CHAT_CHILD_COLS).eq('org_id', orgId).not('parent_profile_id', 'is', null)));
  const anyPlace = `{${places.map((place) => `"${String(place).replace(/(["\\])/g, '\\$1')}"`).join(',')}}`;
  const [primary, extra] = await Promise.all([
    load((query) => query.in('active_course', places)),
    load((query) => query.overlaps('extra_courses', anyPlace)),
  ]);
  const byId = new Map([...primary, ...extra].map((row) => [row.id, row]));
  return Array.from(byId.values()).filter((row) => !String(row.id).startsWith('demo-'));
}

// Děti z kroužků trenéra, které mají rodičovský účet.
async function chatCoachWards(coachId, orgId, placeMap = null) {
  return chatChildrenAtPlaces(orgId, Array.from((placeMap || await chatCoachPlaceMap(orgId)).get(coachId) || []));
}

// Stav platby dítěte tak, jak ho potřebuje vidět trenér i admin na první pohled.
async function chatChildSummaries(rows) {
  const passes = await chatSelectIn('digital_passes', 'participant_id,total_entries,used_entries,expires_at,pass_kind', 'participant_id', rows.map((row) => row.id));
  const passesByChild = new Map();
  for (const pass of passes) {
    if (isTicketPass(pass)) continue;
    const list = passesByChild.get(pass.participant_id) || [];
    list.push(pass);
    passesByChild.set(pass.participant_id, list);
  }

  return rows.map((row) => {
    const all = passesByChild.get(row.id) || [];
    const live = all.filter((pass) => !isPassExpired(pass));
    const membershipEnd = live
      .filter((pass) => pass.pass_kind === 'membership')
      .map((pass) => parseFlexibleDate(pass.expires_at))
      .filter(Boolean)
      .sort((a, b) => b.getTime() - a.getTime())[0] || null;
    const entryPasses = live.filter((pass) => pass.pass_kind !== 'membership');
    const total = entryPasses.reduce((sum, pass) => sum + Number(pass.total_entries || 0), 0);
    const left = entryPasses.reduce((sum, pass) => sum + passEntriesLeft(pass), 0);

    let paid = row.paid_status === 'paid';
    let paymentLabel = paid ? 'Zaplaceno' : 'Nezaplaceno';
    let entriesLabel = '';
    if (membershipEnd) {
      paid = true;
      paymentLabel = 'Zaplaceno';
      entriesLabel = `Členství do ${chatDateLabel(membershipEnd)}`;
    } else if (left > 0) {
      paid = true;
      paymentLabel = 'Zaplaceno';
      entriesLabel = `Zbývá ${left} z ${total} vstupů`;
    } else if (all.length > 0) {
      paid = false;
      paymentLabel = live.length > 0 ? 'Permanentka vyčerpaná' : 'Permanentka propadla';
      entriesLabel = 'Zbývá 0 vstupů';
    }
    return { id: row.id, name: chatChildName(row), firstName: String(row.first_name || '').trim() || chatChildName(row), places: chatChildPlaces(row), paid, paymentLabel, entriesLabel };
  });
}

// Fotka trenéra do chatu. Vrací jen adresu: samotný obrázek leží v DB jako data: URL
// (i 2 MB), takže ho servíruje /api/public/coaches/:id/photo a seznam zůstává malý.
// Kdo fotku nemá, v mapě není a klient ukáže iniciály.
async function chatCoachPhotos(coachIds) {
  const ids = Array.from(new Set((coachIds || []).filter(Boolean)));
  if (ids.length === 0) return new Map();
  const { data, error } = await supabase
    .from('coach_profiles')
    .select('id')
    .in('id', ids)
    .eq('approval_status', 'approved')
    .not('profile_photo_url', 'is', null)
    .neq('profile_photo_url', '');
  if (error) throw error;
  return new Map((data || []).map((row) => [row.id, `/api/public/coaches/${row.id}/photo`]));
}

// Jeden krátký řádek do seznamu: čí rodič to je a jestli je co řešit s platbou.
function chatRowWho(children) {
  const list = children || [];
  return {
    who: list.map((child) => child.firstName || child.name).filter(Boolean).join(', '),
    due: list.some((child) => !child.paid),
  };
}

// Na které straně konverzace volající stojí. 'member' = ten, kdo píše trenérovi nebo klubu
// (sloupce parent_*: rodič, u coach_support trenér), 'staff' = druhá strana (sloupce staff_*:
// trenér, u podpory správci klubu), null = správce v dohledu, není to jeho konverzace.
function chatSide(conversation, viewer) {
  if (viewer.role === 'admin') return conversation.kind === 'coach' ? null : 'staff';
  return viewer.role === 'parent' || conversation.kind === 'coach_support' ? 'member' : 'staff';
}

function chatUnreadFor(conversation, viewer) {
  const side = chatSide(conversation, viewer);
  if (!side) return 0;
  return Number(side === 'member' ? conversation.parent_unread : conversation.staff_unread) || 0;
}

function chatPublicConversation(conversation, viewer, extras = {}) {
  const side = chatSide(conversation, viewer);
  return {
    id: conversation.id,
    orgId: conversation.org_id,
    kind: conversation.kind,
    parentProfileId: conversation.parent_profile_id,
    coachProfileId: conversation.coach_profile_id,
    parentName: conversation.parent_name || (conversation.kind === 'coach_support' ? '' : 'Rodič'),
    coachName: conversation.coach_name || null,
    lastMessageAt: conversation.last_message_at,
    lastMessagePreview: conversation.last_message_preview || '',
    lastSenderRole: conversation.last_sender_role,
    unread: chatUnreadFor(conversation, viewer),
    // Kdy zprávy naposledy četla druhá strana (pro „Přečteno“ pod mou zprávou).
    otherReadAt: side === 'member' ? conversation.staff_read_at : conversation.parent_read_at,
    readOnly: side === null,
    ...extras,
  };
}

// Komu smí rodič napsat: podpora každého klubu, kam patří, a trenéři jeho dětí.
async function chatParentContacts(actor) {
  const [children, membershipRes] = await Promise.all([
    chatChildrenOfParents([actor.id], null),
    supabase.from('organization_members').select('org_id').eq('profile_id', actor.id),
  ]);
  if (membershipRes.error) throw membershipRes.error;
  const orgIds = new Set([...children.map((child) => child.org_id), ...(membershipRes.data || []).map((row) => row.org_id)].filter(Boolean));
  if (orgIds.size === 0) orgIds.add(actor.orgId || VYS_ORG_ID);
  const orgs = await chatOrgs(Array.from(orgIds));

  const contacts = [];
  const coachLinks = [];
  const placeMaps = new Map();
  for (const org of orgs.values()) {
    if (!org.enabled) continue;
    contacts.push({ key: `support:${org.id}`, kind: 'support', orgId: org.id, coachId: null, title: `Podpora · ${org.name}`, subtitle: CHAT_PARENT_SUPPORT_SUBTITLE, orgName: org.name, who: '', photoUrl: org.logoUrl });
    const orgChildren = children.filter((child) => child.org_id === org.id);
    if (orgChildren.length === 0) continue;
    const placeMap = await chatCoachPlaceMap(org.id);
    placeMaps.set(org.id, placeMap);
    for (const [coachId, places] of placeMap) {
      const linked = orgChildren.filter((child) => chatChildPlaces(child).some((place) => places.has(place)));
      if (linked.length === 0) continue;
      const shared = Array.from(new Set(linked.flatMap((child) => chatChildPlaces(child).filter((place) => places.has(place)))));
      coachLinks.push({ coachId, orgId: org.id, children: linked, places: shared });
    }
  }

  const [coachProfiles, coachPhotos] = await Promise.all([
    chatSelectIn('app_profiles', 'id,name', 'id', coachLinks.map((link) => link.coachId)),
    chatCoachPhotos(coachLinks.map((link) => link.coachId)),
  ]);
  const coachNames = new Map(coachProfiles.map((row) => [row.id, row.name]));
  for (const link of coachLinks) {
    const name = coachNames.get(link.coachId);
    if (!name) continue;
    const who = link.children.map((child) => child.first_name || chatChildName(child)).join(', ');
    contacts.push({
      key: `coach:${link.orgId}:${link.coachId}`,
      kind: 'coach',
      orgId: link.orgId,
      coachId: link.coachId,
      title: name,
      subtitle: `Trenér · ${who} · ${link.places.join(', ')}`,
      who,
      places: link.places,
      photoUrl: coachPhotos.get(link.coachId) || null,
    });
  }
  return { contacts, orgs, coachLinks, coachPhotos, children, placeMaps };
}

// Je to schválený trenér tohohle klubu? (Neschválený se do zpráv vůbec nedostane.)
async function chatIsOrgCoach(coachId, orgId) {
  if (!coachId) return false;
  const { data: coach, error } = await supabase.from('coach_profiles').select('approval_status,org_id').eq('id', coachId).maybeSingle();
  if (error) throw error;
  return coach?.approval_status === 'approved' && (coach.org_id || VYS_ORG_ID) === orgId;
}

// Smí si tihle dva psát? Vrací děti rodiče, které trenér trénuje (prázdné = ne).
async function chatLinkedChildren(coachId, parentProfileId, orgId) {
  if (!parentProfileId || !(await chatIsOrgCoach(coachId, orgId))) return [];
  const places = (await chatCoachPlaceMap(orgId)).get(coachId) || new Set();
  if (places.size === 0) return [];
  const children = await chatChildrenOfParents([parentProfileId], orgId);
  return children.filter((child) => chatChildPlaces(child).some((place) => places.has(place)));
}

async function chatLoadConversation(conversationId) {
  const id = requiredString(conversationId, 'id konverzace');
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw httpError('Konverzace nebyla nalezena.', 404);
  const { data, error } = await supabase.from('chat_conversations').select(CHAT_CONVERSATION_COLS).eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Konverzace nebyla nalezena.', 404);
  return data;
}

// Cizí konverzace se tváří, že neexistuje (404), ať se nedá hádat podle id.
// U skupiny vrací, kdo do ní právě patří (chatGroupRoster), jinde null.
async function chatAssertCanRead(conversation, actor) {
  const clubAdmin = actor.role === 'admin' && conversation.org_id === actor.orgId;
  if (conversation.kind === 'group') {
    const group = (await chatGroupRoster(conversation.org_id, [conversation.place])).get(conversation.place);
    if (clubAdmin || (actor.role === 'parent' && group.parents.has(actor.id)) || (actor.role === 'coach' && group.coachIds.includes(actor.id))) return group;
  } else if (clubAdmin
    || (actor.role === 'parent' && conversation.parent_profile_id === actor.id)
    || (actor.role === 'coach' && conversation.kind !== 'support' && conversation.coach_profile_id === actor.id)) {
    return null;
  }
  throw httpError('Konverzace nebyla nalezena.', 404);
}

// Smí volající do konverzace psát? Vrací { canWrite, reason }.
async function chatWriteState(conversation, actor, group = null) {
  const org = (await chatOrgs([conversation.org_id])).get(conversation.org_id);
  if (!org?.enabled) return { canWrite: false, reason: 'Klub má zprávy vypnuté.' };
  if (conversation.kind === 'group') {
    if (group.parents.size + group.coachIds.length > 0) return { canWrite: true, reason: '' };
    return { canWrite: false, reason: 'Na tohle místo už nikdo nechodí, není komu psát.' };
  }
  if (conversation.kind === 'support') {
    if (actor.role === 'coach') return { canWrite: false, reason: 'Podporu vyřizuje správce klubu.' };
    return { canWrite: true, reason: '' };
  }
  if (conversation.kind === 'coach_support') {
    if (await chatIsOrgCoach(conversation.coach_profile_id, conversation.org_id)) return { canWrite: true, reason: '' };
    return { canWrite: false, reason: actor.role === 'coach' ? 'V tomhle klubu už netrénuješ, psát sem nejde.' : 'Trenér už v klubu není.' };
  }
  if (actor.role === 'admin') return { canWrite: false, reason: 'Konverzaci rodiče s trenérem můžeš jen číst.' };
  if (!conversation.coach_profile_id) return { canWrite: false, reason: 'Trenér už v klubu není.' };
  const linked = await chatLinkedChildren(conversation.coach_profile_id, conversation.parent_profile_id, conversation.org_id);
  if (linked.length === 0) {
    return {
      canWrite: false,
      reason: actor.role === 'coach' ? 'Dítě už do tvého kroužku nechodí, psát tu už nejde.' : 'Tenhle trenér už tvoje dítě netrénuje. Napiš prosím podpoře klubu.',
    };
  }
  return { canWrite: true, reason: '' };
}

async function chatMarkRead(conversation, actor) {
  if (conversation.kind === 'group') return chatSaveMember(conversation, actor, { unread: 0 });
  if (chatUnreadFor(conversation, actor) === 0) return;
  const nowIso = new Date().toISOString();
  const patch = chatSide(conversation, actor) === 'member' ? { parent_unread: 0, parent_read_at: nowIso } : { staff_unread: 0, staff_read_at: nowIso };
  const { error } = await supabase.from('chat_conversations').update(patch).eq('id', conversation.id);
  if (error) throw error;
  Object.assign(conversation, patch);
}

// Trenér ↔ podpora: trenér vidí jen název klubu, správce kartu trenéra (kontakt a kde trénuje).
async function chatCoachSupportContext(conversation, actor, orgName, orgLogoUrl) {
  if (actor.role === 'coach') return { title: `Podpora · ${orgName}`, subtitle: CHAT_COACH_SUPPORT_SUBTITLE, supervised: false, photoUrl: orgLogoUrl };
  const coachId = conversation.coach_profile_id;
  let profile = null;
  let places = [];
  let photoUrl = null;
  if (coachId) {
    const [profileRes, placeMap, photos] = await Promise.all([
      supabase.from('app_profiles').select('id,name,phone,email').eq('id', coachId).maybeSingle(),
      chatCoachPlaceMap(conversation.org_id),
      chatCoachPhotos([coachId]),
    ]);
    if (profileRes.error) throw profileRes.error;
    profile = profileRes.data;
    places = chatSortedPlaces(placeMap.get(coachId));
    photoUrl = photos.get(coachId) || null;
  }
  const name = profile?.name || conversation.coach_name || 'Trenér';
  return {
    title: name,
    subtitle: 'Trenér',
    supervised: false,
    coach: { id: coachId, name, photoUrl, phone: profile?.phone || '', email: profile?.email || '', places },
  };
}

// Karta „kdo píše“: rodič, děti, kam chodí, platba, vstupy. Admin navíc e-mail a poslední nákupy.
async function chatContext(conversation, actor) {
  const org = (await chatOrgs([conversation.org_id])).get(conversation.org_id);
  const orgName = org?.name || 'klub';
  const orgLogoUrl = org?.logoUrl || null;
  if (conversation.kind === 'coach_support') return chatCoachSupportContext(conversation, actor, orgName, orgLogoUrl);

  let coachPlaces = null;
  if (conversation.kind === 'coach' && conversation.coach_profile_id) {
    coachPlaces = (await chatCoachPlaceMap(conversation.org_id)).get(conversation.coach_profile_id) || new Set();
  }
  const allChildren = await chatChildrenOfParents([conversation.parent_profile_id], conversation.org_id);
  const coachChildren = coachPlaces ? allChildren.filter((child) => chatChildPlaces(child).some((place) => coachPlaces.has(place))) : [];

  if (actor.role === 'parent') {
    if (conversation.kind === 'support') return { title: `Podpora · ${orgName}`, subtitle: CHAT_PARENT_SUPPORT_SUBTITLE, supervised: false, photoUrl: orgLogoUrl };
    const places = coachPlaces
      ? Array.from(new Set(coachChildren.flatMap((child) => chatChildPlaces(child).filter((place) => coachPlaces.has(place)))))
      : [];
    return {
      title: conversation.coach_name || 'Trenér',
      subtitle: ['Trenér', ...places].join(' · '),
      // Kde trenér trénuje děti tohohle rodiče (appka to má v hlavičce konverzace).
      places,
      supervised: true,
      photoUrl: (await chatCoachPhotos([conversation.coach_profile_id])).get(conversation.coach_profile_id) || null,
    };
  }

  // Trenér vidí jen děti ze svých kroužků, admin všechny děti rodiče.
  const shown = actor.role === 'coach' ? coachChildren : allChildren;
  const [children, profileRes] = await Promise.all([
    chatChildSummaries(shown),
    supabase.from('app_profiles').select('id,name,phone,email').eq('id', conversation.parent_profile_id).maybeSingle(),
  ]);
  if (profileRes.error) throw profileRes.error;
  const profile = profileRes.data;
  const phone = profile?.phone || allChildren.map((child) => child.parent_phone).find(Boolean) || '';
  const context = {
    title: profile?.name || conversation.parent_name || 'Rodič',
    subtitle: conversation.kind === 'support' ? 'Podpora klubu' : (actor.role === 'admin' ? `Rodič · píše si s trenérem ${conversation.coach_name || ''}`.trim() : 'Rodič'),
    supervised: conversation.kind === 'coach',
    parent: { id: conversation.parent_profile_id, name: profile?.name || conversation.parent_name || 'Rodič', phone, email: actor.role === 'admin' ? (profile?.email || '') : '' },
    children: children.map((child) => ({ ...child, withCoach: coachPlaces ? child.places.some((place) => coachPlaces.has(place)) : false })),
  };

  if (actor.role === 'admin') {
    const { data: purchases, error } = await supabase
      .from('parent_purchases')
      .select('id,title,participant_name,amount,status,paid_at,created_at')
      .eq('parent_profile_id', conversation.parent_profile_id)
      .eq('org_id', conversation.org_id)
      .order('created_at', { ascending: false })
      .limit(5);
    if (error) throw error;
    context.purchases = (purchases || []).map((row) => ({
      id: row.id,
      title: row.title || 'Nákup',
      participantName: row.participant_name || '',
      amount: Number(row.amount) || 0,
      status: row.status || '',
      date: row.created_at,
    }));
    if (conversation.kind === 'coach') context.coach = { id: conversation.coach_profile_id, name: conversation.coach_name || 'Trenér', photoUrl: (await chatCoachPhotos([conversation.coach_profile_id])).get(conversation.coach_profile_id) || null };
  }
  return context;
}

// Seznam konverzací pro trenéra a admina s dětmi rodiče (jedním tahem pro všechny řádky).
async function chatListExtras(conversations, actor) {
  const parentIds = conversations.map((row) => row.parent_profile_id);
  if (parentIds.length === 0) return new Map();
  const orgId = actor.orgId;
  const children = await chatChildrenOfParents(parentIds, orgId);
  const placeMap = actor.role === 'coach' || conversations.some((row) => row.kind === 'coach') ? await chatCoachPlaceMap(orgId) : new Map();
  const summaries = await chatChildSummaries(children);
  const summaryById = new Map(summaries.map((summary) => [summary.id, summary]));
  const extras = new Map();
  for (const conversation of conversations) {
    const coachPlaces = conversation.kind === 'coach' && conversation.coach_profile_id ? placeMap.get(conversation.coach_profile_id) || new Set() : null;
    const mine = children
      .filter((child) => child.parent_profile_id === conversation.parent_profile_id)
      .filter((child) => (actor.role === 'coach' ? chatChildPlaces(child).some((place) => coachPlaces?.has(place)) : true))
      .map((child) => summaryById.get(child.id))
      .filter(Boolean);
    extras.set(conversation.id, { children: mine, ...chatRowWho(mine) });
  }
  return extras;
}

// ── Skupiny podle místa tréninku ──
// David 15. 12.: „vytvoří se automaticky, bude to jako na WhatsAppu, podle místa tréninku. Trenér uvidí jen
// svoje, admin všechny a rodič taky svoje.“ Skupina = místo, kde má klub kroužek. Kdo do ní patří, se nikde
// nenastavuje: rodiče dětí, které tam chodí, schválení trenéři toho místa a všichni správci klubu. Počítá se to
// pokaždé znovu; tabulka chat_group_members drží jen nepřečtené, ztlumení a práva pro živé doručení.
// Píšou všichni. Nový člen vidí i starší zprávy, kdo odejde, ztratí přístup.
// Appka 1.0.14 skupiny nezná. Novější si o ně říká `?groups=1`; bez něj nejsou v seznamu ani v kuličce a ve vlákně
// otevřeném z oznámení stojí jméno odesílatele přímo v textu zprávy. Psát se z ní do skupiny nedá: pod názvem místa
// ukazuje „Trenér“, takže by si rodič myslel, že ho čte jen trenér.
const chatWantsGroups = (request) => request.query.groups === '1';
const CHAT_GROUP_OLD_APP = 'Tohle čtou všichni rodiče a trenéři z tohohle místa. Psát sem můžeš na app.aplikacevys.cz, po další aktualizaci i tady v aplikaci.';

// „Vyškov · ZŠ Purkyňova“ → „Vyškov, ZŠ Purkyňova“. Město se neopakuje, když ho má v názvu už škola
// (stejně místa píše appka, placeLines v lib/chat-format.ts).
function chatPlaceTitle(place) {
  const [city, ...rest] = String(place || '').split(' · ');
  const venue = rest.join(', ');
  if (!venue) return city;
  return ` ${venue.replace(/[,.]/g, ' ').replace(/\s+/g, ' ')} `.includes(` ${city} `) ? venue : `${city}, ${venue}`;
}

// „2 trenéři a 18 rodičů“
function chatGroupSubtitle(group) {
  const count = (number, one, few, many) => (number === 0 ? '' : `${number} ${number === 1 ? one : number < 5 ? few : many}`);
  return [count(group.coachIds.length, 'trenér', 'trenéři', 'trenérů'), count(group.parents.size, 'rodič', 'rodiče', 'rodičů')].filter(Boolean).join(' a ');
}

// Kdo zprávu napsal, když vedle ní není vidět role (oznámení, starší appka).
function chatSenderLabel(role, name) {
  return `${name || 'Účet'}${role === 'coach' ? ', trenér' : role === 'admin' ? ', vedení klubu' : ''}`;
}

const chatKidNames = (children) => (children || []).map((child) => String(child.first_name || '').trim() || chatChildName(child)).join(', ');

// Kdo do skupin právě patří: Map(místo → { parents: Map(id → { name, children }), coachIds }). Rodič = účet s rolí
// rodič; dospělý účastník je zapsaný sám pod sebou a do Zpráv nemůže.
async function chatGroupRoster(orgId, places, placeMap = null) {
  if (places.length === 0) return new Map();
  const [children, coachPlaces] = await Promise.all([chatChildrenAtPlaces(orgId, places), placeMap || chatCoachPlaceMap(orgId)]);
  const accounts = await chatSelectIn('app_profiles', 'id,name', 'id', children.map((child) => child.parent_profile_id), (query) => query.eq('role', 'parent'));
  const names = new Map(accounts.map((row) => [row.id, row.name || 'Rodič']));
  const roster = new Map(places.map((place) => [place, {
    parents: new Map(),
    coachIds: Array.from(coachPlaces).filter(([, coached]) => coached.has(place)).map(([coachId]) => coachId),
  }]));
  for (const child of children) {
    const parentId = child.parent_profile_id;
    if (!names.has(parentId)) continue;
    for (const place of chatChildPlaces(child)) {
      const parents = roster.get(place)?.parents;
      if (!parents) continue;
      if (!parents.has(parentId)) parents.set(parentId, { name: names.get(parentId), children: [] });
      parents.get(parentId).children.push(child);
    }
  }
  return roster;
}

// Založené skupiny klubu: Map(místo → řádek konverzace).
async function chatGroupRows(orgId) {
  const { data, error } = await supabase.from('chat_conversations').select(CHAT_CONVERSATION_COLS).eq('org_id', orgId).eq('kind', 'group');
  if (error) throw error;
  return new Map((data || []).map((row) => [row.place, row]));
}

// Skupiny volajícího do seznamu. Chybějící založí a srovná mu členství v databázi. `wanted` = po klubech
// { org, places, placeMap }, places null = všechna místa klubu (správce). Skupina se ukáže, jakmile na místo chodí
// první dítě s rodičovským účtem; stará se zprávami zůstane, i když tam už nikdo nechodí.
async function chatMyGroups(actor, wanted) {
  const groups = [];
  for (const { org, places, placeMap } of wanted) {
    const [coursesRes, rows] = await Promise.all([
      supabase.from('products').select('place').eq('org_id', org.id).eq('type', 'Kroužek'),
      chatGroupRows(org.id),
    ]);
    if (coursesRes.error) throw coursesRes.error;
    const known = new Set([...(coursesRes.data || []).map((row) => row.place).filter(Boolean), ...rows.keys()]);
    const mine = Array.from(places || known).filter((place) => known.has(place));
    const roster = await chatGroupRoster(org.id, mine, placeMap);
    const shown = mine.filter((place) => roster.get(place).parents.size > 0 || rows.get(place)?.last_message_at);
    const missing = shown.filter((place) => !rows.has(place));
    if (missing.length > 0) {
      const { error } = await supabase
        .from('chat_conversations')
        .upsert(missing.map((place) => ({ org_id: org.id, kind: 'group', place })), { onConflict: 'org_id,place', ignoreDuplicates: true });
      if (error) throw error;
      for (const [place, row] of await chatGroupRows(org.id)) rows.set(place, row);
    }
    for (const place of shown) groups.push({ org, row: rows.get(place), group: roster.get(place) });
  }

  const [{ data: memberRows, error }, coachProfiles, hidden] = await Promise.all([
    supabase.rpc('teamvys_chat_sync_my_groups', { p_profile_id: actor.id, p_role: actor.role, p_conversation_ids: groups.map((item) => item.row.id) }),
    chatSelectIn('app_profiles', 'id,name', 'id', groups.flatMap((item) => item.group.coachIds)),
    chatHiddenSenders(actor),
  ]);
  if (error) throw error;
  const members = new Map((memberRows || []).map((row) => [row.conversation_id, row]));
  const coachNames = new Map(coachProfiles.map((row) => [row.id, row.name || 'Trenér']));
  return groups
    .map(({ org, row, group }) => chatPublicGroup(row, actor, group, members.get(row.id), {
      orgName: org.name,
      coaches: group.coachIds.map((id) => coachNames.get(id)).filter(Boolean).sort((a, b) => a.localeCompare(b, 'cs')),
      ...(hidden.has(row.last_sender_id) ? { lastMessagePreview: 'Zpráva od zablokovaného rodiče', lastSenderName: '' } : null),
    }))
    .sort((a, b) => String(b.lastMessageAt || '').localeCompare(String(a.lastMessageAt || '')) || a.title.localeCompare(b.title, 'cs'));
}

// Ztlumená skupina necinká a nepočítá se do kuličky, číslo u jejího řádku zůstává. Správci klubu jsou ve všech
// skupinách, proto je mají ztlumené, dokud si oznámení nezapnou.
const chatGroupMuted = (member, role) => member?.muted ?? role === 'admin';

function chatPublicGroup(row, actor, group, member, extras = {}) {
  return {
    id: row.id,
    orgId: row.org_id,
    kind: 'group',
    place: row.place,
    title: chatPlaceTitle(row.place),
    subtitle: chatGroupSubtitle(group),
    contactKey: `group:${row.id}`,
    parentProfileId: null,
    coachProfileId: null,
    parentName: '',
    coachName: null,
    parentCount: group.parents.size,
    lastMessageAt: row.last_message_at,
    lastMessagePreview: row.last_message_preview || '',
    lastSenderRole: row.last_sender_role,
    lastSenderName: row.last_sender_name || '',
    lastMine: Boolean(row.last_sender_id) && row.last_sender_id === actor.id,
    unread: Number(member?.unread) || 0,
    muted: chatGroupMuted(member, actor.role),
    otherReadAt: null,
    readOnly: false,
    ...extras,
  };
}

const chatUnreadTotal = (conversations) => conversations.reduce((sum, row) => sum + (row.muted ? 0 : row.unread), 0);

// Nepřečtené ve skupinách bez načítání celého seznamu: { all, loud }, loud = bez ztlumených.
async function chatGroupUnread(actor) {
  const { data, error } = await supabase.from('chat_group_members').select('conversation_id,unread,muted').eq('profile_id', actor.id).gt('unread', 0);
  if (error) throw error;
  const rows = await chatSelectIn('chat_conversations', 'id,org_id', 'id', (data || []).map((row) => row.conversation_id));
  const orgs = await chatOrgs(rows.map((row) => row.org_id));
  const live = new Set(rows.filter((row) => orgs.get(row.org_id)?.enabled).map((row) => row.id));
  const counted = (data || []).filter((row) => live.has(row.conversation_id));
  const loud = counted.filter((row) => !chatGroupMuted(row, actor.role));
  const sum = (list) => list.reduce((total, row) => total + (Number(row.unread) || 0), 0);
  return { all: sum(counted), loud: sum(loud), loudConversations: loud.length };
}

// Účet, který se ozval z appky se skupinami. Rodiči se starší verzí necinkají zprávy ostatních rodičů,
// protože by skupinu neměl jak ztlumit.
const chatGroupUsers = new Set();
async function chatRememberGroupUser(actor) {
  if (chatGroupUsers.has(actor.id)) return;
  const { error } = await supabase.from('chat_profile_settings').upsert({ profile_id: actor.id }, { onConflict: 'profile_id', ignoreDuplicates: true });
  if (error) throw error;
  chatGroupUsers.add(actor.id);
}

// Rodiče, které si volající rodič ve skupinách zablokoval.
async function chatHiddenSenders(actor) {
  if (actor.role !== 'parent') return new Set();
  const { data, error } = await supabase.from('chat_profile_settings').select('hidden_profile_ids').eq('profile_id', actor.id).maybeSingle();
  if (error) throw error;
  return new Set(data?.hidden_profile_ids || []);
}

async function chatSaveMember(conversation, actor, patch) {
  const { error } = await supabase
    .from('chat_group_members')
    .upsert({ conversation_id: conversation.id, profile_id: actor.id, role: actor.role, ...patch }, { onConflict: 'conversation_id,profile_id' });
  if (error) throw error;
}

// Hlavička skupiny: trenéři s fotkou a počet rodičů. Kdo jsou, vidí jen trenér a správce (i s jejich dětmi).
async function chatGroupContext(conversation, actor, group, member) {
  const [coachProfiles, photos] = await Promise.all([chatSelectIn('app_profiles', 'id,name', 'id', group.coachIds), chatCoachPhotos(group.coachIds)]);
  const byName = (a, b) => a.name.localeCompare(b.name, 'cs');
  const context = {
    title: chatPlaceTitle(conversation.place),
    subtitle: chatGroupSubtitle(group),
    supervised: false,
    photoUrl: null,
    group: {
      place: conversation.place,
      muted: chatGroupMuted(member, actor.role),
      coaches: coachProfiles.map((row) => ({ name: row.name || 'Trenér', photoUrl: photos.get(row.id) || null })).sort(byName),
      parentCount: group.parents.size,
    },
  };
  if (actor.role !== 'parent') context.group.parents = Array.from(group.parents.values(), (parent) => ({ name: parent.name, who: chatKidNames(parent.children) })).sort(byName);
  return context;
}

// Zprávy skupiny tak, jak je má volající vidět. `named` = appka, která skupiny zná a jména si kreslí sama.
async function chatGroupMessages(rows, actor, conversation, group, named) {
  const [hidden, photos] = await Promise.all([
    chatHiddenSenders(actor),
    chatCoachPhotos(rows.filter((row) => row.sender_role === 'coach').map((row) => row.sender_profile_id)),
  ]);
  return rows.map((row) => {
    const mine = row.sender_profile_id === actor.id;
    const deleted = Boolean(row.deleted_at);
    const blocked = !mine && hidden.has(row.sender_profile_id);
    const message = { id: row.id, senderRole: row.sender_role, senderName: row.sender_name, body: row.body, createdAt: row.created_at, mine };
    if (!named) {
      if (blocked) return { ...message, senderName: '', body: 'Zpráva od zablokovaného rodiče' };
      return mine || deleted ? message : { ...message, body: `${chatSenderLabel(row.sender_role, row.sender_name)}: ${row.body}` };
    }
    return {
      ...message,
      // Dva různí rodiče se můžou jmenovat stejně. Ostatním se místo id účtu posílá jen otisk.
      senderKey: crypto.createHash('sha256').update(`${conversation.id}:${row.sender_profile_id}`).digest('hex').slice(0, 12),
      photoUrl: photos.get(row.sender_profile_id) || null,
      who: actor.role === 'parent' ? '' : chatKidNames(group.parents.get(row.sender_profile_id)?.children),
      deleted,
      ...(blocked ? { blocked: true, senderName: '', body: '', who: '' } : null),
    };
  });
}

app.get('/api/chat/unread', asyncRoute(async (request, response) => {
  const actor = await chatActor(request);
  let query = supabase.from('chat_conversations').select('org_id,kind,parent_unread,staff_unread');
  if (actor.role === 'parent') query = query.eq('parent_profile_id', actor.id).gt('parent_unread', 0);
  // Trenér stojí u rodičů na straně staff_*, u podpory na straně parent_* (chatSide).
  else if (actor.role === 'coach') query = query.eq('org_id', actor.orgId).in('kind', ['coach', 'coach_support']).eq('coach_profile_id', actor.id).or('parent_unread.gt.0,staff_unread.gt.0');
  else query = query.eq('org_id', actor.orgId).in('kind', ['support', 'coach_support']).gt('staff_unread', 0);
  const { data, error } = await query;
  if (error) throw error;
  const orgs = await chatOrgs((data || []).map((row) => row.org_id));
  const rows = (data || []).filter((row) => orgs.get(row.org_id)?.enabled && chatUnreadFor(row, actor) > 0);
  let groups = { loud: 0, loudConversations: 0 };
  if (chatWantsGroups(request)) [groups] = await Promise.all([chatGroupUnread(actor), chatRememberGroupUser(actor)]);
  // Admin si na vyžádání vezme i časy čekajících zapomenutých docházek. Podle nich pozná, jestli
  // od posledního otevření záložky Docházka přibyla nová, a rozsvítí kuličku v menu.
  let attendance;
  if (actor.role === 'admin' && request.query.attendance === '1') {
    attendance = (await forgottenRows((pending) => pending.eq('org_id', actor.orgId).eq('status', 'pending').limit(200))).map((row) => row.created_at);
  }
  response.json({ unread: rows.reduce((sum, row) => sum + chatUnreadFor(row, actor), 0) + groups.loud, conversations: rows.length + groups.loudConversations, ...(attendance ? { attendance } : null) });
}));

app.get('/api/chat/overview', asyncRoute(async (request, response) => {
  const actor = await chatActor(request);
  const withGroups = chatWantsGroups(request);
  if (withGroups) await chatRememberGroupUser(actor);

  if (actor.role === 'parent') {
    const { contacts, orgs, coachLinks, children, placeMaps } = await chatParentContacts(actor);
    const { data, error } = await supabase
      .from('chat_conversations')
      .select(CHAT_CONVERSATION_COLS)
      .eq('parent_profile_id', actor.id)
      .not('last_message_at', 'is', null)
      .order('last_message_at', { ascending: false });
    if (error) throw error;
    const missingOrgs = await chatOrgs((data || []).map((row) => row.org_id).filter((id) => !orgs.has(id)));
    for (const [id, org] of missingOrgs) orgs.set(id, org);
    // Fotky i pro trenéry, se kterými má rodič starší konverzaci (dítě už od nich odešlo).
    const rowPhotos = await chatCoachPhotos((data || []).map((row) => row.coach_profile_id));
    const linkByCoach = new Map(coachLinks.map((link) => [`${link.orgId}:${link.coachId}`, link]));
    const conversations = (data || [])
      .filter((row) => orgs.get(row.org_id)?.enabled)
      .map((row) => {
        const org = orgs.get(row.org_id);
        if (row.kind === 'support') {
          return chatPublicConversation(row, actor, { title: `Podpora · ${org?.name || 'klub'}`, subtitle: CHAT_PARENT_SUPPORT_SUBTITLE, contactKey: `support:${row.org_id}`, orgName: org?.name || '', who: '', photoUrl: org?.logoUrl || null });
        }
        // Bez vazby = trenér už dítě netrénuje, konverzace zůstává jen ke čtení.
        const link = linkByCoach.get(`${row.org_id}:${row.coach_profile_id}`);
        return chatPublicConversation(row, actor, {
          title: row.coach_name || 'Trenér',
          subtitle: 'Trenér',
          contactKey: `coach:${row.org_id}:${row.coach_profile_id}`,
          orgName: org?.name || '',
          who: link ? link.children.map((child) => child.first_name || chatChildName(child)).join(', ') : '',
          places: link ? link.places : [],
          photoUrl: rowPhotos.get(row.coach_profile_id) || null,
        });
      });
    if (withGroups) {
      const clubs = Array.from(orgs.values()).filter((org) => org.enabled);
      conversations.push(...await chatMyGroups(actor, clubs.map((org) => ({
        org,
        places: new Set(children.filter((child) => child.org_id === org.id).flatMap(chatChildPlaces)),
        placeMap: placeMaps.get(org.id),
      }))));
    }
    const enabled = Array.from(orgs.values()).some((org) => org.enabled);
    response.json({ enabled, role: 'parent', conversations, contacts, unread: chatUnreadTotal(conversations) });
    return;
  }

  const org = (await chatOrgs([actor.orgId])).get(actor.orgId);
  if (!org?.enabled) {
    response.json({ enabled: false, role: actor.role, conversations: [], contacts: [], unread: 0 });
    return;
  }

  if (actor.role === 'coach') {
    const placeMap = await chatCoachPlaceMap(actor.orgId);
    const [wards, conversationsRes, [forgotten]] = await Promise.all([
      chatCoachWards(actor.id, actor.orgId, placeMap),
      supabase
        .from('chat_conversations')
        .select(CHAT_CONVERSATION_COLS)
        .eq('org_id', actor.orgId)
        .in('kind', ['coach', 'coach_support'])
        .eq('coach_profile_id', actor.id)
        .order('last_message_at', { ascending: false }),
      forgottenRows((query) => query.eq('org_id', actor.orgId).eq('coach_id', actor.id).order('created_at', { ascending: false }).limit(1)),
    ]);
    if (conversationsRes.error) throw conversationsRes.error;
    // Zapomenutou docházku má trenér v konverzaci s podporou (forgottenMessages), takže i tady může být poslední.
    const withClub = (conversationsRes.data || []).find((row) => row.kind === 'coach_support');
    if (withClub && forgotten && !(Date.parse(withClub.last_message_at) > Date.parse(forgotten.created_at))) {
      Object.assign(withClub, { last_message_at: forgotten.created_at, last_message_preview: forgottenText(forgotten.lesson_date, forgotten.requested_lessons), last_sender_role: 'coach' });
    }
    const rows = (conversationsRes.data || []).filter((row) => row.last_message_at);
    const extras = await chatListExtras(rows.filter((row) => row.kind === 'coach'), actor);
    const support = { title: `Podpora · ${org.name}`, subtitle: CHAT_COACH_SUPPORT_SUBTITLE, orgName: org.name, who: '', photoUrl: org.logoUrl };
    const conversations = rows.map((row) => chatPublicConversation(row, actor, row.kind === 'coach_support'
      ? { ...support, contactKey: `support:${row.org_id}` }
      : {
        title: row.parent_name || 'Rodič',
        contactKey: `parent:${row.parent_profile_id}`,
        ...(extras.get(row.id) || { children: [], who: '', due: false }),
      }));
    if (withGroups) conversations.push(...await chatMyGroups(actor, [{ org, places: placeMap.get(actor.id) || new Set(), placeMap }]));

    const byParent = new Map();
    for (const ward of wards) {
      const list = byParent.get(ward.parent_profile_id) || [];
      list.push(ward);
      byParent.set(ward.parent_profile_id, list);
    }
    const parentProfiles = await chatSelectIn('app_profiles', 'id,name', 'id', Array.from(byParent.keys()));
    const parentNames = new Map(parentProfiles.map((row) => [row.id, row.name]));
    const parents = Array.from(byParent.entries())
      .map(([parentProfileId, children]) => ({
        key: `parent:${parentProfileId}`,
        kind: 'coach',
        orgId: actor.orgId,
        parentProfileId,
        title: parentNames.get(parentProfileId) || children.map((child) => child.parent_name).find(Boolean) || 'Rodič',
        subtitle: children.map((child) => `${chatChildName(child)} · ${chatChildPlaces(child).join(', ')}`).join('  |  '),
        who: children.map((child) => child.first_name || chatChildName(child)).join(', '),
        places: Array.from(new Set(children.flatMap(chatChildPlaces))),
      }))
      .sort((a, b) => a.title.localeCompare(b.title, 'cs'));
    const contacts = [{ key: `support:${actor.orgId}`, kind: 'coach_support', orgId: actor.orgId, ...support }, ...parents];
    response.json({ enabled: true, role: 'coach', conversations, contacts, unread: chatUnreadTotal(conversations) });
    return;
  }

  // Admin: záložky Rodiče a Trenéři — v obou odpovídá jako podpora klubu — a Skupiny. Web si o ně říká
  // po jedné (`scope`), appka bez `scope` dostane všechno naráz a rozdělí si to podle `kind`.
  // `oversight` = dohled nad konverzacemi rodič ↔ trenér (jen čte).
  const scope = ['parents', 'coaches', 'oversight', 'groups'].includes(request.query.scope) ? request.query.scope : 'all';
  const oversight = scope === 'oversight';
  const kinds = { all: ['support', 'coach_support'], parents: ['support'], coaches: ['coach_support'], oversight: ['coach'], groups: [] }[scope];
  const { data, error } = kinds.length === 0 ? { data: [] } : await supabase
    .from('chat_conversations')
    .select(CHAT_CONVERSATION_COLS)
    .eq('org_id', actor.orgId)
    .in('kind', kinds)
    .not('last_message_at', 'is', null)
    .order('last_message_at', { ascending: false })
    .limit(300);
  if (error) throw error;
  const rows = data || [];
  const withCoaches = scope === 'coaches' || scope === 'all';
  const [extras, coachPhotos, placeMap] = await Promise.all([
    chatListExtras(rows.filter((row) => row.kind !== 'coach_support'), actor),
    chatCoachPhotos(rows.filter((row) => row.kind !== 'support').map((row) => row.coach_profile_id)),
    withCoaches ? chatCoachPlaceMap(actor.orgId) : new Map(),
  ]);
  const conversations = rows.map((row) => {
    const withCoach = row.kind === 'coach_support';
    const coachPhotoUrl = coachPhotos.get(row.coach_profile_id) || null;
    return chatPublicConversation(row, actor, {
      title: withCoach ? (row.coach_name || 'Trenér') : (row.parent_name || 'Rodič'),
      subtitle: oversight ? `s trenérem ${row.coach_name || ''}`.trim() : '',
      contactKey: withCoach ? `coach:${row.coach_profile_id}` : `parent:${row.parent_profile_id}`,
      coachPhotoUrl,
      // Appka kreslí fotku toho, s kým si správce píše (rodiče fotku nemají).
      photoUrl: withCoach ? coachPhotoUrl : null,
      ...(withCoach ? { places: chatSortedPlaces(placeMap.get(row.coach_profile_id)) } : null),
      ...(extras.get(row.id) || { children: [], who: '', due: false }),
    });
  });
  if (withGroups && (scope === 'all' || scope === 'groups')) conversations.push(...await chatMyGroups(actor, [{ org, places: null, placeMap: scope === 'all' ? placeMap : null }]));

  const contacts = [];
  if (scope === 'parents' || scope === 'all') {
    const { data: childRows, error: childError } = await supabase
      .from('participants')
      .select('id,first_name,last_name,parent_profile_id,parent_name,active_course,extra_courses')
      .eq('org_id', actor.orgId)
      .not('parent_profile_id', 'is', null);
    if (childError) throw childError;
    const byParent = new Map();
    for (const child of childRows || []) {
      if (String(child.id).startsWith('demo-')) continue;
      const list = byParent.get(child.parent_profile_id) || [];
      list.push(child);
      byParent.set(child.parent_profile_id, list);
    }
    const parentProfiles = await chatSelectIn('app_profiles', 'id,name', 'id', Array.from(byParent.keys()));
    const parentNames = new Map(parentProfiles.map((row) => [row.id, row.name]));
    contacts.push(...Array.from(byParent.entries())
      .map(([parentProfileId, children]) => ({
        key: `parent:${parentProfileId}`,
        kind: 'support',
        orgId: actor.orgId,
        parentProfileId,
        title: parentNames.get(parentProfileId) || children.map((child) => child.parent_name).find(Boolean) || 'Rodič',
        subtitle: children.map((child) => [chatChildName(child), child.active_course].filter(Boolean).join(' · ')).join('  |  '),
        who: children.map((child) => child.first_name || chatChildName(child)).join(', '),
        places: Array.from(new Set(children.flatMap(chatChildPlaces))),
      }))
      .sort((a, b) => a.title.localeCompare(b.title, 'cs')));
  }
  if (withCoaches) {
    // Komu z trenérů jde napsat: všichni schválení trenéři klubu.
    const coachIds = Array.from(placeMap.keys());
    const [coachProfiles, contactPhotos] = await Promise.all([chatSelectIn('app_profiles', 'id,name', 'id', coachIds), chatCoachPhotos(coachIds)]);
    contacts.push(...coachProfiles
      .map((row) => ({
        key: `coach:${row.id}`,
        kind: 'coach_support',
        orgId: actor.orgId,
        coachId: row.id,
        title: row.name || 'Trenér',
        subtitle: Array.from(placeMap.get(row.id) || []).join('  |  '),
        who: '',
        places: chatSortedPlaces(placeMap.get(row.id)),
        photoUrl: contactPhotos.get(row.id) || null,
      }))
      .sort((a, b) => a.title.localeCompare(b.title, 'cs')));
  }

  // Nepřečtené za všechny záložky naráz, ať je vidět i to, co čeká v těch ostatních.
  const [{ data: unreadRows, error: unreadError }, groupUnread] = await Promise.all([
    supabase
      .from('chat_conversations')
      .select('kind,staff_unread')
      .eq('org_id', actor.orgId)
      .in('kind', ['support', 'coach_support'])
      .gt('staff_unread', 0),
    withGroups ? chatGroupUnread(actor) : { all: 0, loud: 0 },
  ]);
  if (unreadError) throw unreadError;
  const unreadByScope = { parents: 0, coaches: 0, ...(withGroups ? { groups: groupUnread.all } : null) };
  for (const row of unreadRows || []) unreadByScope[row.kind === 'support' ? 'parents' : 'coaches'] += Number(row.staff_unread) || 0;
  response.json({ enabled: true, role: 'admin', conversations, contacts, unread: unreadByScope.parents + unreadByScope.coaches + groupUnread.loud, unreadByScope });
}));

// Najde konverzaci dvojice, nebo ji založí.
async function chatFindOrCreate({ orgId, kind, parentProfileId = null, coachId = null }) {
  const find = async () => {
    let query = supabase.from('chat_conversations').select(CHAT_CONVERSATION_COLS).eq('org_id', orgId).eq('kind', kind);
    if (parentProfileId) query = query.eq('parent_profile_id', parentProfileId);
    if (coachId) query = query.eq('coach_profile_id', coachId);
    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    return data;
  };

  const found = await find();
  if (found) return found;
  const profiles = await chatSelectIn('app_profiles', 'id,name', 'id', [parentProfileId, coachId]);
  const names = new Map(profiles.map((row) => [row.id, row.name]));
  const { data, error } = await supabase
    .from('chat_conversations')
    .insert({
      org_id: orgId,
      kind,
      parent_profile_id: parentProfileId,
      coach_profile_id: coachId,
      parent_name: parentProfileId ? names.get(parentProfileId) || 'Rodič' : '',
      coach_name: coachId ? names.get(coachId) || 'Trenér' : null,
    })
    .select(CHAT_CONVERSATION_COLS)
    .single();
  // Dva naráz: unikátní index pustí jen jednoho, druhý si konverzaci dočte.
  if (error && error.code !== '23505') throw error;
  const conversation = data || await find();
  if (!conversation) throw httpError('Konverzaci se nepodařilo otevřít. Zkus to prosím znovu.', 500);
  return conversation;
}

// Otevře konverzaci s protistranou (založí ji, když ještě není). Prázdná
// konverzace se v seznamech neukazuje, dokud v ní není první zpráva.
app.post('/api/chat/conversations', asyncRoute(async (request, response) => {
  const actor = await chatActor(request);
  const requestedKind = optionalString(request.body?.kind);
  // Pro trenéra je „support“ jeho vlastní konverzace s klubem, ne ta rodičovská.
  const kind = requestedKind === 'coach_support' || (requestedKind === 'support' && actor.role === 'coach')
    ? 'coach_support'
    : requestedKind === 'support' ? 'support' : 'coach';

  let orgId;
  let parentProfileId = null;
  let coachId = null;
  if (actor.role === 'parent') {
    if (kind === 'coach_support') throw httpError('Tohle je konverzace trenéra s klubem.', 403);
    parentProfileId = actor.id;
    const { contacts } = await chatParentContacts(actor);
    const requestedOrg = optionalString(request.body?.orgId);
    const contact = kind === 'support'
      ? contacts.find((item) => item.kind === 'support' && (!requestedOrg || item.orgId === requestedOrg))
      : contacts.find((item) => item.kind === 'coach' && item.coachId === optionalString(request.body?.coachId) && (!requestedOrg || item.orgId === requestedOrg));
    if (!contact) throw httpError(kind === 'support' ? 'Klub má zprávy vypnuté.' : 'Napsat můžeš jen trenérovi, který trénuje tvoje dítě.', 403);
    orgId = contact.orgId;
    coachId = contact.coachId;
  } else if (actor.role === 'coach') {
    orgId = actor.orgId;
    coachId = actor.id;
    if (kind === 'coach') {
      parentProfileId = requiredString(request.body?.parentProfileId, 'parentProfileId');
      const linked = await chatLinkedChildren(actor.id, parentProfileId, orgId);
      if (linked.length === 0) throw httpError('Napsat můžeš jen rodičům dětí ze svých kroužků.', 403);
    }
  } else if (kind === 'coach_support') {
    orgId = actor.orgId;
    coachId = requiredString(request.body?.coachId, 'coachId');
    if (!(await chatIsOrgCoach(coachId, orgId))) throw httpError('Trenér do tvého klubu nepatří.', 403);
  } else {
    if (kind !== 'support') throw httpError('Správce klubu píše rodičům i trenérům přes podporu.', 403);
    orgId = actor.orgId;
    parentProfileId = requiredString(request.body?.parentProfileId, 'parentProfileId');
    const [children, memberRes] = await Promise.all([
      chatChildrenOfParents([parentProfileId], orgId),
      supabase.from('organization_members').select('profile_id').eq('org_id', orgId).eq('profile_id', parentProfileId).eq('role', 'parent').maybeSingle(),
    ]);
    if (memberRes.error) throw memberRes.error;
    if (children.length === 0 && !memberRes.data) throw httpError('Rodič do tvého klubu nepatří.', 403);
  }

  const org = (await chatOrgs([orgId])).get(orgId);
  if (!org?.enabled) throw httpError('Klub má zprávy vypnuté.', 403);

  const conversation = await chatFindOrCreate({ orgId, kind, parentProfileId, coachId });
  response.json({ conversation: chatPublicConversation(conversation, actor) });
}));

app.get('/api/chat/conversations/:id', asyncRoute(async (request, response) => {
  const actor = await chatActor(request);
  const conversation = await chatLoadConversation(request.params.id);
  const group = await chatAssertCanRead(conversation, actor);

  const { data: messageRows, error } = await supabase
    .from('chat_messages')
    .select(CHAT_MESSAGE_COLS)
    .eq('conversation_id', conversation.id)
    .order('created_at', { ascending: false })
    .limit(CHAT_MESSAGES_LIMIT);
  if (error) throw error;

  if (group) {
    const knowsGroups = chatWantsGroups(request);
    const { data: member, error: memberError } = await supabase.from('chat_group_members').select('unread,muted').eq('conversation_id', conversation.id).eq('profile_id', actor.id).maybeSingle();
    if (memberError) throw memberError;
    const [context, writeState, messages] = await Promise.all([
      chatGroupContext(conversation, actor, group, member),
      chatWriteState(conversation, actor, group),
      chatGroupMessages((messageRows || []).reverse(), actor, conversation, group, knowsGroups),
    ]);
    if (request.query.peek !== '1' && member?.unread !== 0) await chatMarkRead(conversation, actor);
    response.json({
      conversation: chatPublicGroup(conversation, actor, group, { ...member, unread: 0 }),
      context,
      canWrite: writeState.canWrite && knowsGroups,
      readOnlyReason: writeState.canWrite && !knowsGroups ? CHAT_GROUP_OLD_APP : writeState.reason,
      messages,
    });
    return;
  }

  const [context, writeState] = await Promise.all([chatContext(conversation, actor), chatWriteState(conversation, actor)]);
  // Otevření = přečteno (admin v dohledu nic neoznačuje, konverzace není jeho).
  if (request.query.peek !== '1') await chatMarkRead(conversation, actor);

  const messages = (messageRows || []).reverse().map((row) => ({
    id: row.id,
    senderRole: row.sender_role,
    senderName: row.sender_name,
    body: row.body,
    createdAt: row.created_at,
    mine: actor.role === 'admin' ? row.sender_role === 'admin' : row.sender_profile_id === actor.id,
  }));
  if (conversation.kind === 'coach_support' && actor.role === 'coach') {
    // Když se starší zprávy nevešly, nepatří sem ani starší žádosti.
    messages.push(...await forgottenMessages(conversation, actor, messages.length === CHAT_MESSAGES_LIMIT ? messages[0].createdAt : null));
    messages.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  response.json({
    conversation: chatPublicConversation(conversation, actor, { title: context.title, subtitle: context.subtitle }),
    context,
    canWrite: writeState.canWrite,
    readOnlyReason: writeState.reason,
    messages,
  });
}));

app.post('/api/chat/conversations/:id/read', asyncRoute(async (request, response) => {
  const actor = await chatActor(request);
  const conversation = await chatLoadConversation(request.params.id);
  await chatAssertCanRead(conversation, actor);
  await chatMarkRead(conversation, actor);
  response.json({ ok: true });
}));

async function chatAssertRate(actor) {
  const { count, error } = await supabase
    .from('chat_messages')
    .select('id', { count: 'exact', head: true })
    .eq('sender_profile_id', actor.id)
    .gt('created_at', new Date(Date.now() - 60 * 1000).toISOString());
  if (error) throw error;
  if ((count || 0) >= CHAT_RATE_PER_MINUTE) throw httpError('Moc zpráv najednou. Chvilku počkej a zkus to znovu.', 429);
}

// Text zprávy je rovnou v oznámení, takže ho přečte i člověk se starší verzí appky bez chatu.
const chatPushPreview = (body) => body.replace(/\s+/g, ' ').slice(0, 160);
// Klepnutí na oznámení otevře v appce rovnou tuhle konverzaci (components/chat/chat-launcher.tsx).
const chatPushData = (conversation) => ({ type: 'chat', conversationId: conversation.id });

async function chatClubAdmins(orgId) {
  const { data, error } = await supabase.from('organization_members').select('profile_id').eq('org_id', orgId).eq('role', 'admin');
  if (error) throw error;
  return (data || []).map((row) => row.profile_id);
}

// Zpráva jednomu člověku nebo podpoře. Push protistraně je best-effort, e-mail se neposílá.
async function chatPost(conversation, actor, body) {
  const { data: message, error } = await supabase.rpc('teamvys_chat_post_message', {
    p_conversation_id: conversation.id,
    p_sender_id: actor.id,
    p_sender_role: actor.role,
    p_sender_name: actor.name,
    p_body: body,
  });
  if (error) throw error;

  try {
    if (actor.role === 'admin') {
      const org = (await chatOrgs([conversation.org_id])).get(conversation.org_id);
      const recipient = conversation.kind === 'coach_support' ? conversation.coach_profile_id : conversation.parent_profile_id;
      await sendExpoPushToProfiles([recipient], `Podpora · ${org?.name || 'klub'}`, chatPushPreview(body), chatPushData(conversation));
    } else {
      const title = `${actor.name} · ${actor.role === 'coach' ? 'trenér' : 'rodič'}`;
      // Podporu vyřizuje kterýkoli správce klubu, oznámení dostanou všichni.
      const recipients = conversation.kind === 'coach'
        ? [actor.role === 'coach' ? conversation.parent_profile_id : conversation.coach_profile_id]
        : await chatClubAdmins(conversation.org_id);
      await sendExpoPushToProfiles(recipients, title, chatPushPreview(body), chatPushData(conversation));
    }
  } catch (pushError) {
    console.error('Chat push failed:', pushError?.message || pushError);
  }
  return message;
}

// Pod jakým jménem člověk ve skupině píše. Správce má někdy místo jména jen začátek e-mailu („novak85“),
// což by rodičům nic neřeklo, a tak se podepíše jménem klubu.
async function chatGroupSenderName(conversation, actor) {
  if (actor.role !== 'admin' || !/^\S*[\d@._]\S*$/.test(actor.name.trim())) return actor.name;
  return (await chatOrgs([conversation.org_id])).get(conversation.org_id)?.name || 'Klub';
}

// Zpráva do skupiny místa. Členové se počítají teď, takže ji dostane i rodič, který se přihlásil před chvílí,
// a nedostane ten, jehož dítě už na místo nechodí.
async function chatPostToGroup(conversation, actor, group, body) {
  const senderName = await chatGroupSenderName(conversation, actor);
  const roles = new Map([
    ...group.coachIds.map((id) => [id, 'coach']),
    ...Array.from(group.parents.keys(), (id) => [id, 'parent']),
    ...(await chatClubAdmins(conversation.org_id)).map((id) => [id, 'admin']),
    [actor.id, actor.role],
  ]);
  const [settings, memberRes] = await Promise.all([
    chatSelectIn('chat_profile_settings', 'profile_id,hidden_profile_ids', 'profile_id', Array.from(group.parents.keys())),
    supabase.from('chat_group_members').select('profile_id,muted').eq('conversation_id', conversation.id),
  ]);
  if (memberRes.error) throw memberRes.error;
  const blockedBy = new Set(settings.filter((row) => actor.role === 'parent' && (row.hidden_profile_ids || []).includes(actor.id)).map((row) => row.profile_id));

  const { data: message, error } = await supabase.rpc('teamvys_chat_post_group_message', {
    p_conversation_id: conversation.id,
    p_sender_id: actor.id,
    p_sender_role: actor.role,
    p_sender_name: senderName,
    p_body: body,
    p_members: Array.from(roles, ([id, role]) => ({ id, role, quiet: blockedBy.has(id) })),
  });
  if (error) throw error;

  try {
    const members = new Map((memberRes.data || []).map((row) => [row.profile_id, row]));
    const canMute = new Set(settings.map((row) => row.profile_id));
    const recipients = Array.from(roles)
      .filter(([id, role]) => id !== actor.id && !blockedBy.has(id) && !chatGroupMuted(members.get(id), role)
        // Zprávy ostatních rodičů cinkají jen rodiči, jehož appka umí skupinu ztlumit.
        && (actor.role !== 'parent' || role !== 'parent' || canMute.has(id)))
      .map(([id]) => id);
    await sendExpoPushToProfiles(recipients, chatPlaceTitle(conversation.place), `${chatSenderLabel(actor.role, senderName)}: ${chatPushPreview(body)}`, chatPushData(conversation));
  } catch (pushError) {
    console.error('Chat push failed:', pushError?.message || pushError);
  }
  return message;
}

app.post('/api/chat/conversations/:id/messages', asyncRoute(async (request, response) => {
  const actor = await chatActor(request);
  const conversation = await chatLoadConversation(request.params.id);
  const group = await chatAssertCanRead(conversation, actor);

  const body = String(request.body?.body ?? '').trim();
  if (!body) throw httpError('Zpráva je prázdná.', 400);
  if (body.length > CHAT_BODY_MAX) throw httpError(`Zpráva je moc dlouhá, vejde se ${CHAT_BODY_MAX} znaků.`, 400);

  const writeState = await chatWriteState(conversation, actor, group);
  if (!writeState.canWrite) throw httpError(writeState.reason || 'Do téhle konverzace psát nejde.', 403);
  await chatAssertRate(actor);

  const message = group ? await chatPostToGroup(conversation, actor, group, body) : await chatPost(conversation, actor, body);
  response.json({
    message: {
      id: message.id,
      senderRole: message.sender_role,
      senderName: message.sender_name,
      body: message.body,
      createdAt: message.created_at,
      mine: true,
    },
  });
}));

// Oznámení ze skupiny zapnout a vypnout.
app.post('/api/chat/conversations/:id/mute', asyncRoute(async (request, response) => {
  const actor = await chatActor(request);
  const conversation = await chatLoadConversation(request.params.id);
  if (!await chatAssertCanRead(conversation, actor)) throw httpError('Ztlumit jde jen skupinu.', 400);
  const muted = request.body?.muted === true;
  await chatSaveMember(conversation, actor, { muted });
  response.json({ muted });
}));

// Jedna zpráva ve skupině pro smazání, nahlášení a zablokování. Obchody s appkami tohle u skupin, kde si píšou lidé,
// kteří se neznají, vyžadují (App Store 1.2), a trenér potřebuje mít jak uklidit.
async function chatGroupMessage(request) {
  const actor = await chatActor(request);
  const conversation = await chatLoadConversation(request.params.id);
  if (!await chatAssertCanRead(conversation, actor)) throw httpError('Tohle jde jen se zprávou ve skupině.', 400);
  const id = String(request.params.messageId || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw httpError('Zpráva nebyla nalezena.', 404);
  const { data: message, error } = await supabase.from('chat_messages').select(CHAT_MESSAGE_COLS).eq('id', id).eq('conversation_id', conversation.id).maybeSingle();
  if (error) throw error;
  if (!message) throw httpError('Zpráva nebyla nalezena.', 404);
  return { actor, conversation, message, mine: message.sender_profile_id === actor.id };
}

// Smazat smí každý svou zprávu, trenér i zprávy rodičů a správce klubu všechny.
app.post('/api/chat/conversations/:id/messages/:messageId/delete', asyncRoute(async (request, response) => {
  const { actor, message, mine } = await chatGroupMessage(request);
  if (!mine && actor.role !== 'admin' && !(actor.role === 'coach' && message.sender_role === 'parent')) throw httpError('Smazat můžeš jen svoji zprávu.', 403);
  if (!message.deleted_at) {
    const { error } = await supabase.rpc('teamvys_chat_delete_message', { p_message_id: message.id, p_deleted_by: actor.id });
    if (error) throw error;
  }
  response.json({ ok: true });
}));

// Nahlášení přijde klubu jako zpráva od toho, kdo hlásí, do jeho konverzace s podporou.
app.post('/api/chat/conversations/:id/messages/:messageId/report', asyncRoute(async (request, response) => {
  const { actor, conversation, message, mine } = await chatGroupMessage(request);
  if (actor.role === 'admin') throw httpError('Správce klubu může zprávu rovnou smazat.', 400);
  if (mine || message.deleted_at) throw httpError('Tuhle zprávu nahlásit nejde.', 400);
  await chatAssertRate(actor);
  const when = new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(message.created_at));
  const support = await chatFindOrCreate(actor.role === 'coach'
    ? { orgId: conversation.org_id, kind: 'coach_support', coachId: actor.id }
    : { orgId: conversation.org_id, kind: 'support', parentProfileId: actor.id });
  await chatPost(support, actor, `Nahlašuji zprávu ve skupině ${chatPlaceTitle(conversation.place)}.\n\n${chatSenderLabel(message.sender_role, message.sender_name)} (${when}):\n„${message.body}“`);
  response.json({ ok: true });
}));

// Jednou denně (Vercel cron): zprávy starší než 12 měsíců zmizí. Dobu drží SQL funkce a slibují ji
// zásady ochrany osobních údajů i zpracovatelská smlouva, měnit jen všechno zároveň.
app.get('/api/cron/chat-retention', asyncRoute(async (request, response) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw httpError('CRON_SECRET není nastavený, úklid chatu neběží.', 503);
  if (request.get('authorization') !== `Bearer ${secret}`) throw httpError('Neplatný klíč.', 401);
  requireServices();
  const { data, error } = await supabase.rpc('teamvys_chat_purge_old');
  if (error) throw error;
  // Zprávy o zapomenuté docházce se drží stejně dlouho jako ostatní zprávy (samotná docházka zůstává).
  const { error: requestsError } = await supabase.from('coach_attendance_requests').delete().lt('created_at', data.cutoff);
  if (requestsError) throw requestsError;
  console.log('Chat retention:', JSON.stringify(data));
  response.json({ ok: true, ...data });
}));

// Rodič si může jiného rodiče zablokovat: jeho zprávy se mu ve skupinách přestanou ukazovat i oznamovat.
app.post('/api/chat/conversations/:id/messages/:messageId/block', asyncRoute(async (request, response) => {
  const { actor, message, mine } = await chatGroupMessage(request);
  if (actor.role !== 'parent' || message.sender_role !== 'parent' || mine || !message.sender_profile_id) throw httpError('Zablokovat můžeš jen jiného rodiče.', 400);
  const blocked = request.body?.blocked === true;
  const hidden = await chatHiddenSenders(actor);
  if (blocked) hidden.add(message.sender_profile_id);
  else hidden.delete(message.sender_profile_id);
  const { error } = await supabase.from('chat_profile_settings').upsert({ profile_id: actor.id, hidden_profile_ids: Array.from(hidden) }, { onConflict: 'profile_id' });
  if (error) throw error;
  response.json({ blocked });
}));

// ─────────────────────────────────────────────────────────────────────────────
// Zapomenutá docházka: trenér pošle jen den, zápis doplní správce klubu nebo koordinátor
// ─────────────────────────────────────────────────────────────────────────────
// Tabulka coach_attendance_requests (migrace 20261215180000). David 15. 12. 2026: trenér vybere
// jen datum, správce i koordinátor uvidí hotovou zprávu a mají ji odděleně, ať se jim neplete
// mezi ostatní. Trenér ji posílá z konverzace s podporou a jen on ji tam taky vidí (i jak dopadla).
// Správce ji má v Chatu v záložce Docházka, koordinátor v Trenérech (jen trenéry svého kraje
// a s oprávněním forgotten_attendance). Patří k modulu chatu: bez něj by ji trenér neměl odkud
// poslat ani správce kde vyřídit.
// Kde a v kolik trenér ten den trénoval, dohledá server z rozvrhu (products + coach_sessions +
// jednodenní zástupy). Doplnění zapíše stejný řádek docházky, jaký by si trenér zapsal sám.
// David 24. 12. 2026: poslat jde jen den, kdy měl trenér v rozvrhu trénink, zpráva nese i místo
// (requested_lessons) a po vyřízení dostane trenér zprávu od podpory a e-mail (forgottenNotifyCoach).
const FORGOTTEN_MAX_DAYS = 100;
const FORGOTTEN_HISTORY_DAYS = 30;
const FORGOTTEN_COLS = 'id,org_id,coach_id,lesson_date,status,created_at,resolved_at,resolved_by_name,recorded_lessons,requested_lessons,notified_at';

function forgottenIsoParts(isoDay) {
  const [year, month, day] = String(isoDay).split('-').map(Number);
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

// „v pondělí 8. 12.“, loňský den i s rokem. Stejnou zprávu ukazuje trenérovi předem i appka
// (attendanceMessage v lib/forgotten-attendance.ts).
function forgottenWhen(isoDay) {
  const { year, month, day, weekday } = forgottenIsoParts(isoDay);
  const name = CZECH_WEEKDAYS_LONG[weekday];
  const yearText = String(year) === pragueDayKey().slice(0, 4) ? '' : ` ${year}`;
  return `${weekday === 3 || weekday === 4 ? 've' : 'v'} ${name} ${day}. ${month}.${yearText}`;
}

// „Vyškov, ZŠ Purkyňova, 16:00–17:00 a 17:00–18:00“: časy jednoho místa za sebou. Stejně to píše appka (lessonsWhere).
function forgottenWhere(lessons) {
  const times = new Map();
  for (const lesson of Array.isArray(lessons) ? lessons : []) {
    if (!lesson?.place) continue;
    const list = times.get(lesson.place) || [];
    if (lesson.time) list.push(lesson.time);
    times.set(lesson.place, list);
  }
  return Array.from(times, ([place, list]) => [chatPlaceTitle(place), list.join(' a ')].filter(Boolean).join(', ')).join('; ');
}

// Od 24. 12. 2026 trenér posílá den i s tréninkem z rozvrhu (requested_lessons), ve zprávě je proto i místo.
// Starší žádosti místo nemají.
function forgottenText(isoDay, lessons = []) {
  const where = forgottenWhere(lessons);
  return `Dobrý den, ${forgottenWhen(isoDay)} jsem si zapomněl/a zapsat docházku${where ? `: ${where}` : ''}. Prosím o doplnění.`;
}

// „pondělí 8. 12.“ ve čtvrtém pádě: „Za středu 2. 12. máš zapsáno…“
const forgottenDay = (isoDay) => forgottenWhen(isoDay).replace(/^ve? /, '');

function forgottenRequestId(request) {
  const id = String(request.params.id || '');
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw httpError('Zpráva nebyla nalezena.', 404);
  return id;
}

const forgottenHours = (value) => `${String(value).replace('.', ',')}\u00a0h`;
// Permanentka na 15 vstupů je v products zvlášť (…-15), trénink je to jeden.
const forgottenCourseKey = (productId) => String(productId || '').replace(/-15$/, '');

// Rozvrh klubu a všechno, co se k čekajícím dnům vztahuje. Načte se najednou pro všechny řádky a za celý klub,
// ověření potřebuje vědět i o ostatních trenérech.
async function forgottenContext(orgId, rows) {
  const coachIds = Array.from(new Set(rows.map((row) => row.coach_id)));
  const days = Array.from(new Set(rows.map((row) => row.lesson_date))).sort();
  const pendingDays = Array.from(new Set(rows.filter((row) => row.status === 'pending').map((row) => row.lesson_date)));
  const [productsRes, placeMap, sessions, overrides, records, children, photos] = await Promise.all([
    supabase.from('products').select('id,type,place,city,venue,primary_meta,coach_ids').eq('org_id', orgId),
    chatCoachPlaceMap(orgId),
    chatAllRows(() => supabase.from('coach_sessions').select('id,coach_id,city,venue,day,time,group_name,duration_hours').eq('org_id', orgId)),
    chatSelectIn('shared_training_overrides', 'product_id,occurrence_date,coach_id,action', 'coach_id', coachIds, (query) => query.eq('org_id', orgId).in('occurrence_date', days)),
    chatAllRows(() => supabase
      .from('coach_attendance_records')
      .select('id,coach_id,date_text,place,duration_hours')
      .eq('org_id', orgId)
      // Zápis nemůže vzniknout dřív než samotný trénink, starší řádky se netahají.
      .gte('created_at', days[0])),
    // Den mají zápisy dětí na konci id. Text data z telefonu má pokaždé jiné mezery.
    pendingDays.length > 0 ? chatAllRows(() => supabase
      .from('child_attendance_records')
      .select('id,location,attendees')
      .eq('org_id', orgId)
      .or(pendingDays.map((isoDay) => `id.like.%-${isoDay}`).join(','))) : [],
    chatCoachPhotos(coachIds),
  ]);
  if (productsRes.error) throw productsRes.error;
  const profiles = await chatSelectIn('app_profiles', 'id,name', 'id', [
    ...coachIds,
    ...records.map((record) => record.coach_id),
    ...children.map((row) => forgottenChildRow(row).coachId),
  ]);
  const products = productsRes.data || [];
  return {
    products,
    courses: products
      .filter((product) => product.type === 'Kroužek' && product.place)
      .map((product) => ({
        id: product.id,
        key: forgottenCourseKey(product.id),
        place: product.place,
        // Město kroužku nemusí být to z názvu místa („Jesenice · ZŠ Zdiměřice“ leží ve Zdiměřicích).
        places: [product.place, `${product.city} · ${product.venue}`],
        range: parseSessionTimeRange(product.primary_meta),
        days: parseScheduleDays(product.primary_meta),
        coachIds: product.coach_ids || [],
      })),
    placeMap,
    sessions,
    overrides,
    records,
    children,
    names: new Map(profiles.map((profile) => [profile.id, profile.name])),
    photos,
  };
}

const forgottenDayName = (isoDay) => SCHEDULE_DAY_NAMES[(forgottenIsoParts(isoDay).weekday + 6) % 7];

// Tréninky, které měl trenér ten den v rozvrhu. `recorded` = docházku za ně už má.
function forgottenLessons(context, coachId, isoDay) {
  const dayName = forgottenDayName(isoDay);
  const lessons = new Map();
  const add = (key, { place, range, hours = null, alias }) => {
    const lesson = lessons.get(key);
    if (lesson) {
      lesson.aliases.add(alias);
      if (hours) lesson.hours = hours;
      return;
    }
    const length = range ? Math.round(((range.end - range.start) / 60) * 100) / 100 : 1;
    lessons.set(key, {
      key,
      place,
      start: range ? range.start : 0,
      time: range ? `${formatMinutes(range.start)}–${formatMinutes(range.end)}` : '',
      hours: hours || (length > 0 ? length : 1),
      aliases: new Set([key, alias]),
    });
  };

  const courses = context.courses.map((course) => ({ ...course, today: course.days.includes(dayName) }));
  for (const course of courses) {
    if (course.today && course.coachIds.includes(coachId)) add(course.key, { ...course, alias: course.id });
  }

  for (const session of context.sessions) {
    if (session.coach_id !== coachId || !session.city || !session.venue) continue;
    if (session.id.startsWith('coach-workshop-') || String(session.group_name || '').startsWith('Workshop:')) continue;
    // Pár starších řádků má den i čas v jednom sloupci („Pátek 18:00 - 19:00“).
    const when = `${session.day || ''} ${session.time || ''}`;
    if (!parseScheduleDays(when).includes(dayName)) continue;
    const place = `${session.city} · ${session.venue}`;
    const range = parseSessionTimeRange(when);
    const hours = numericOrFallback(session.duration_hours, null);
    const same = courses.filter((course) => course.today && course.places.includes(place) && course.range?.start === range?.start);
    if (same.length === 0) add(session.id, { place, range, hours, alias: session.id });
    for (const course of same) {
      add(course.key, { ...course, hours, alias: course.id });
      add(course.key, { ...course, hours, alias: session.id });
    }
  }

  for (const change of context.overrides) {
    if (change.coach_id !== coachId || change.occurrence_date !== isoDay) continue;
    const course = courses.find((item) => item.key === forgottenCourseKey(change.product_id));
    if (!course) continue;
    if (change.action === 'remove') lessons.delete(course.key);
    else add(course.key, { ...course, alias: course.id });
  }

  // Co už zapsané je: nejdřív podle tréninku v id zápisu, zbytek podle hodin na stejném místě.
  const records = context.records.filter((record) => record.coach_id === coachId && forgottenRecordDay(record) === isoDay);
  const recordedKeys = new Set();
  const hoursAtPlace = new Map();
  const list = Array.from(lessons.values()).sort((a, b) => a.start - b.start || a.place.localeCompare(b.place, 'cs'));
  for (const record of records) {
    const used = forgottenRecordCourse(record);
    const lesson = used && list.find((item) => item.aliases.has(used) || item.key === forgottenCourseKey(used));
    if (lesson) recordedKeys.add(lesson.key);
    else hoursAtPlace.set(record.place, (hoursAtPlace.get(record.place) || 0) + numericOrFallback(record.duration_hours, 1));
  }
  for (const lesson of list) {
    const hours = hoursAtPlace.get(lesson.place) || 0;
    lesson.recorded = recordedKeys.has(lesson.key) || hours > 0;
    if (!recordedKeys.has(lesson.key) && hours > 0) hoursAtPlace.set(lesson.place, hours - lesson.hours);
  }
  return { lessons: list, records };
}

function forgottenRecordDay(record) {
  const parts = czechDateParts(record.date_text);
  return parts ? `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}` : null;
}

// Zápis z trenérovy appky má id coach-att-<trenér>-<trénink>-<RRRR-MM-DD>.
function forgottenRecordCourse(record) {
  const prefix = `coach-att-${record.coach_id}-`;
  return record.id.startsWith(prefix) && /-\d{4}-\d{2}-\d{2}$/.test(record.id) ? record.id.slice(prefix.length, -11) : null;
}

// Zápis dětí má id children-coach-session-<trenér>-<trénink>-<RRRR-MM-DD>. Zpětný zápis klubu trenéra nemá.
function forgottenChildRow(row) {
  const match = /^children-coach-session-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-(.+)-\d{4}-\d{2}-\d{2}$/i.exec(row.id);
  return match ? { coachId: match[1].toLowerCase(), used: match[2] } : { coachId: null, used: null };
}

// Na který trénink dítě přišlo, když jich je na místě ten den víc. Počítá se stejně jako v adminu (lessonStartFor
// v admin-dashboard.tsx): trenér mohl nechat vybranou první hodinu a pípat už děti z druhé.
function forgottenChildStart(starts, rowStart, timeText) {
  if (starts.length === 0) return null;
  const minutes = parseSessionTimeRange(timeText)?.start ?? null;
  if (!starts.includes(rowStart)) {
    return minutes === null ? starts[0] : starts.reduce((best, start) => (Math.abs(minutes - start) < Math.abs(minutes - best) ? start : best));
  }
  if (minutes === null) return rowStart;
  const later = starts.filter((start) => start > rowStart && start <= minutes);
  if (later.length > 0) return later[later.length - 1];
  const earlier = starts.filter((start) => start < rowStart);
  return minutes <= rowStart - 45 && earlier.length > 0 ? earlier[earlier.length - 1] : rowStart;
}

// Co je ten den v klubu zapsané: děti po jednom a hodiny všech trenérů. `start` rozlišuje tréninky jen tam,
// kde jich je na místě ten den víc, jinak je null.
function forgottenRecordsOn(context, isoDay) {
  const dayName = forgottenDayName(isoDay);
  const placeOf = (place) => context.courses.find((course) => course.places.includes(place))?.place || place;
  const startsAt = (place) => {
    const today = context.courses.filter((course) => course.place === place && course.range && course.days.includes(dayName));
    const starts = Array.from(new Set(today.map((course) => course.range.start))).sort((a, b) => a - b);
    return starts.length > 1 ? starts : [];
  };
  // `used` je kroužek z nabídky, nebo číslo lekce, kterou si trenér přidal sám.
  const startOf = (coachId, used) => {
    const session = context.sessions.find((item) => item.id === `coach-session-${coachId}-${used}`);
    const range = session
      ? parseSessionTimeRange(`${session.day || ''} ${session.time || ''}`)
      : context.courses.find((course) => course.key === forgottenCourseKey(used))?.range;
    return range ? range.start : null;
  };

  const hours = context.records.filter((record) => forgottenRecordDay(record) === isoDay).map((record) => {
    const place = placeOf(record.place);
    const start = startOf(record.coach_id, forgottenRecordCourse(record));
    return { id: record.id, place, start: startsAt(place).includes(start) ? start : null, lessonStart: start, coachId: record.coach_id, hours: numericOrFallback(record.duration_hours, 1) };
  });
  const children = context.children.filter((row) => row.id.endsWith(isoDay)).flatMap((row) => {
    const place = placeOf(row.location);
    const { coachId, used } = forgottenChildRow(row);
    const rowStart = startOf(coachId, used);
    return (Array.isArray(row.attendees) ? row.attendees : []).filter((child) => child?.name).map((child) => ({
      place,
      start: forgottenChildStart(startsAt(place), rowStart, child.time),
      name: String(child.name).trim().toLowerCase(),
      // Co klub doplnil zpětně, nedokazuje, že tam trenér byl.
      coachId: String(child.method || '').startsWith('Zpětně') ? null : coachId,
    }));
  });
  return { isoDay, placeOf, startsAt, hours, children };
}

const forgottenCame = (count) => (count === 1 ? 'přišlo 1\u00a0dítě' : count < 5 ? `přišly ${count}\u00a0děti` : `přišlo ${count}\u00a0dětí`);

// Ověření pro toho, kdo zprávu vyřizuje (David 17. 12. 2026): byl ten den trénink a nemá ho už zapsaný jiný trenér?
// `ok: false` = něco nesedí. Druhý trenér nevadí, když děti načítal i ten, kdo píše: byli tam oba.
function forgottenChecks(context, day, coachId, lessonPlace, lessonStart = null) {
  const place = day.placeOf(lessonPlace);
  const start = day.startsAt(place).includes(lessonStart) ? lessonStart : null;
  const here = (entry) => entry.place === place && (start === null || entry.start === null || entry.start === start);
  const name = (id) => context.names.get(id) || 'Trenér';
  const children = day.children.filter(here);
  // Dítě se počítá jednou, i když bylo na obou hodinách nebo ho načetli dva trenéři.
  const headcount = (list) => new Set(list.map((child) => child.name)).size;
  const count = headcount(children);
  const own = headcount(children.filter((child) => child.coachId === coachId));
  const checks = [];

  if (count > 0) {
    let scanned = '';
    if (own === count) scanned = ` Zapsané ${count === 1 ? 'ho' : 'je'} má ${name(coachId)}.`;
    else if (own > 0) scanned = ` Z toho ${own} má ${own < 5 ? 'zapsané' : 'zapsaných'} ${name(coachId)}.`;
    checks.push({ ok: true, text: `Trénink proběhl, ${forgottenCame(count)}.${scanned}` });
  } else if (context.courses.some((course) => course.place === place) || !context.products.some((product) => product.place === place)) {
    // Na workshopu a táboře se docházka dětí nezapisuje, tam by prázdno nic neznamenalo.
    const thatDay = headcount(day.children.filter((child) => child.place === place));
    checks.push({ ok: false, text: thatDay > 0 ? `Na téhle hodině není zapsané žádné dítě. Ten den sem ale ${forgottenCame(thatDay)}.` : 'Není zapsané žádné dítě, trénink možná nebyl.' });
  }

  const hours = new Map();
  for (const entry of day.hours.filter(here)) {
    if (entry.coachId !== coachId) hours.set(entry.coachId, (hours.get(entry.coachId) || 0) + entry.hours);
  }
  const scanners = new Set(children.map((child) => child.coachId).filter((id) => id && id !== coachId && !hours.has(id)));
  const others = [];
  if (hours.size > 0) {
    const lead = own > 0
      ? (hours.size === 1 ? 'Zapsaný je tu i jiný trenér' : 'Zapsaní jsou tu i jiní trenéři')
      : (hours.size === 1 ? 'Už je tu zapsaný jiný trenér' : 'Už jsou tu zapsaní jiní trenéři');
    others.push(`${lead}: ${Array.from(hours, ([id, sum]) => `${name(id)}, ${forgottenHours(sum)}`).join('; ')}.`);
  }
  if (scanners.size > 0) {
    others.push(`${scanners.size === 1 ? 'Děti tu má zapsané jiný trenér' : 'Děti tu mají zapsané jiní trenéři'}: ${Array.from(scanners, name).join(', ')}.`);
  }
  checks.push(others.length > 0 ? { ok: own > 0, text: others.join(' ') } : { ok: true, text: 'Jiný trenér tu zapsaný není.' });

  const signedOff = context.overrides.some((change) => change.action === 'remove' && change.coach_id === coachId && change.occurrence_date === day.isoDay
    && context.courses.some((course) => course.key === forgottenCourseKey(change.product_id) && here({ place: course.place, start: course.range ? course.range.start : null })));
  if (signedOff && own === 0) checks.push({ ok: false, text: 'Trenér se z tréninku ten den odhlásil.' });
  return checks;
}

// ─── Hodiny trenérů bez dětí ────────────────────────────────────────────────
// David 21. 12. 2026: trenér si zapsal i hodinu, na kterou žádné dítě nepřišlo, a dostal by za ni zaplaceno.
// Admin takové hodiny ukazuje u trenéra, správcům klubu o nich ráno přijde e-mail. Děti se k hodinám
// přiřazují stejně jako u zapomenuté docházky (forgottenRecordsOn), ať obě místa říkají totéž.
const EMPTY_HOURS_DAYS = 62;
// Trenér se zapisuje na začátku tréninku a děti načítá až potom. Čerstvý dnešní zápis se ještě nehlásí.
const EMPTY_HOURS_GRACE_MS = 3 * 60 * 60 * 1000;

const emptyHoursShiftDay = (isoDay, days) => new Date(Date.parse(`${isoDay}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

async function emptyCoachHours(orgId, { fromDay, toDay, now = Date.now() }) {
  const records = (await chatAllRows(() => supabase
    .from('coach_attendance_records')
    .select('id,coach_id,date_text,place,duration_hours,amount,created_at,paid_period_key')
    .eq('org_id', orgId)
    // Zápis nevznikne dřív než trénink; den navíc kryje rozdíl mezi Prahou a UTC.
    .gte('created_at', emptyHoursShiftDay(fromDay, -1))))
    .map((record) => ({ ...record, day: forgottenRecordDay(record) }))
    .filter((record) => record.day && record.day >= fromDay && record.day <= toDay);
  if (records.length === 0) return [];

  const lessons = new Map();
  for (const record of records) lessons.set(`${record.coach_id}|${record.day}`, { coach_id: record.coach_id, lesson_date: record.day, status: 'pending' });
  const [context, everScanned] = await Promise.all([
    forgottenContext(orgId, Array.from(lessons.values())),
    chatAllRows(() => supabase.from('child_attendance_records').select('id,location').eq('org_id', orgId)),
  ]);
  const placeOf = (place) => context.courses.find((course) => course.places.includes(place))?.place || place;
  // Odkdy se na místě děti zapisují. Kde se nezapisují vůbec (nebo tehdy ještě ne), prázdná hodina nic neříká.
  const scanningSince = new Map();
  for (const row of everScanned) {
    const place = placeOf(row.location);
    const isoDay = /\d{4}-\d{2}-\d{2}$/.exec(row.id)?.[0];
    if (isoDay && (!scanningSince.has(place) || isoDay < scanningSince.get(place))) scanningSince.set(place, isoDay);
  }
  const today = pragueDayKey(new Date(now));
  const days = new Map();
  const found = [];
  for (const record of records) {
    if (record.day === today && now - Date.parse(record.created_at) < EMPTY_HOURS_GRACE_MS) continue;
    if (!days.has(record.day)) days.set(record.day, forgottenRecordsOn(context, record.day));
    const day = days.get(record.day);
    const entry = day.hours.find((item) => item.id === record.id);
    if (!entry) continue;
    // Na workshopu a táboře se docházka dětí nezapisuje, tam by prázdno nic neznamenalo.
    if (!context.courses.some((course) => course.place === entry.place) && context.products.some((product) => product.place === entry.place)) continue;
    const headcount = (list) => new Set(list.map((child) => child.name)).size;
    const atPlace = day.children.filter((child) => child.place === entry.place);
    // Zápis bez známé hodiny (doplněný klubem, starý tvar id) se nedá přiřadit: stačí mu jakékoli dítě toho dne.
    const here = atPlace.filter((child) => entry.start === null || child.start === null || child.start === entry.start);
    if (headcount(here) > 0) continue;
    const others = headcount(atPlace);
    if (others === 0 && !(scanningSince.get(entry.place) < record.day)) continue;
    const time = entry.lessonStart === null ? '' : formatMinutes(entry.lessonStart);
    found.push({
      id: record.id,
      coachId: record.coach_id,
      coachName: context.names.get(record.coach_id) || 'Trenér',
      place: record.place,
      date: record.day,
      time,
      hours: entry.hours,
      amount: numericOrFallback(record.amount, 0),
      paid: Boolean(record.paid_period_key),
      text: others > 0
        ? `Na hodině${time ? ` od ${time}` : ''} není zapsané žádné dítě. Ten den tu ${others === 1 ? 'je zapsané 1\u00a0dítě' : others < 5 ? `jsou zapsané ${others}\u00a0děti` : `je zapsaných ${others}\u00a0dětí`}, jen na jiné hodině.`
        : 'Ten den tu není zapsané žádné dítě, trénink možná nebyl.',
    });
  }
  return found.sort((a, b) => b.date.localeCompare(a.date) || a.coachName.localeCompare(b.coachName, 'cs') || a.time.localeCompare(b.time));
}

app.get('/api/admin/coach-attendance/empty-hours', asyncRoute(async (request, response) => {
  requireServices();
  const orgId = await adminOrgId(await requireAdmin(request));
  const today = pragueDayKey();
  response.json({ hours: await emptyCoachHours(orgId, { fromDay: emptyHoursShiftDay(today, -EMPTY_HOURS_DAYS), toDay: today }) });
}));

const emptyHoursMoney = (amount) => `${String(Math.round(amount)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0')}\u00a0Kč`;

function emptyHoursEmail(isoDay, hours, brand) {
  const day = forgottenDay(isoDay);
  const { day: dayNumber, month } = forgottenIsoParts(isoDay);
  const one = hours.length === 1;
  const subject = one
    ? `Hodina bez dětí: ${hours[0].coachName}, ${hours[0].place.replace(' · ', ', ')}, ${dayNumber}. ${month}.`
    : `Zapsané hodiny bez dětí: ${hours.length}, ${dayNumber}. ${month}.`;
  const line = (hour) => `${hour.place.replace(' · ', ', ')}${hour.time ? `, od ${hour.time}` : ''}, ${forgottenHours(hour.hours)}, ${emptyHoursMoney(hour.amount)}. ${hour.text}`;
  const intro = one
    ? `Za ${day} má trenér zapsanou hodinu, na které není zapsané žádné dítě. Jestli trénink nebyl, hodinu před výplatou smažte.`
    : `Za ${day} mají trenéři zapsané hodiny, na kterých není zapsané žádné dítě. Kde trénink nebyl, hodinu před výplatou smažte.`;
  const outro = 'Hodinu smažete v adminu: Trenéři, otevřít trenéra, záložka Docházka, koš u hodiny.';
  return {
    subject,
    text: [intro, '', ...hours.map((hour) => `${hour.coachName}: ${line(hour)}`), '', outro, `${WEB_APP_URL}/admin`].join('\n'),
    html: brandEmailHtml({
      brand,
      heading: one ? 'Zapsaná hodina bez dětí' : 'Zapsané hodiny bez dětí',
      intro,
      rows: hours.map((hour) => [hour.coachName, line(hour)]),
      extraHtml: `<p style="margin:18px 0 0"><a href="${WEB_APP_URL}/admin" style="color:#7C3AED;font-weight:700">Otevřít admin</a></p>`,
      outro,
    }),
  };
}

// Jednou denně ráno (Vercel cron): včerejší hodiny bez dětí pošle správcům klubu. Jen včerejšek, takže
// se žádná hodina neposílá dvakrát; co klub doplní zpětně, ukáže jen admin.
// `day=RRRR-MM-DD` vezme jiný den, `dry=1` jen vypíše, komu by co šlo, a nic neodešle.
app.get('/api/cron/empty-coach-hours', asyncRoute(async (request, response) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw httpError('CRON_SECRET není nastavený, kontrola hodin neběží.', 503);
  if (request.get('authorization') !== `Bearer ${secret}`) throw httpError('Neplatný klíč.', 401);
  requireServices();
  const asked = optionalString(request.query.day);
  if (asked && !/^\d{4}-\d{2}-\d{2}$/.test(asked)) throw httpError('Den zadej jako RRRR-MM-DD.', 400);
  const isoDay = asked || pragueDayKey(new Date(), -1);
  const dry = request.query.dry === '1';

  const recent = await chatAllRows(() => supabase.from('coach_attendance_records').select('id,org_id').gte('created_at', emptyHoursShiftDay(isoDay, -1)));
  const orgIds = Array.from(new Set(recent.map((row) => row.org_id).filter(Boolean)));
  const emailer = paymentEmailer();
  const results = [];
  for (const orgId of orgIds) {
    try {
      const hours = await emptyCoachHours(orgId, { fromDay: isoDay, toDay: isoDay });
      if (hours.length === 0) continue;
      const { data: admins, error } = await supabase.from('app_profiles').select('email').eq('role', 'admin').eq('org_id', orgId);
      if (error) throw error;
      const recipients = Array.from(new Set((admins || []).map((row) => normalizedEmail(row.email)).filter(Boolean)));
      const brand = await emailBrandForOrg(orgId);
      const email = emptyHoursEmail(isoDay, hours, brand);
      const sent = !dry && Boolean(emailer) && recipients.length > 0;
      if (sent) await emailer.sendMail({ ...emailSenderFor(brand), to: recipients.join(', '), subject: email.subject, text: email.text, html: email.html });
      results.push({ orgId, hours: hours.length, recipients: recipients.length, sent, ...(dry ? { subject: email.subject, text: email.text } : {}) });
    } catch (error) {
      console.error(`Empty coach hours failed for org ${orgId}:`, error?.message || error);
      results.push({ orgId, error: true });
    }
  }
  console.log('Empty coach hours:', JSON.stringify({ day: isoDay, dry, orgs: results.map(({ orgId, hours, recipients, sent, error }) => ({ orgId, hours, recipients, sent, error })) }));
  response.json({ ok: true, day: isoDay, dry, orgs: results });
}));

// Patří žádost do kraje? Rozhoduje, kde ten den trénoval; když to rozvrh neví, stačí, že v kraji učí.
function forgottenInRegion(regionPlaces, lessons, coachPlaces) {
  if (!regionPlaces) return true;
  return lessons.length > 0 ? lessons.some((lesson) => regionPlaces.has(lesson.place)) : coachPlaces.some((place) => regionPlaces.has(place));
}

// Žádosti tak, jak je vidí správce (regionPlaces = null) nebo koordinátor kraje.
async function forgottenForStaff(orgId, regionPlaces, rows) {
  if (rows.length === 0) return [];
  const context = await forgottenContext(orgId, rows);
  const inRegion = (place) => !regionPlaces || regionPlaces.has(place);
  return rows.flatMap((row) => {
    const { lessons, records } = forgottenLessons(context, row.coach_id, row.lesson_date);
    const coachPlaces = chatSortedPlaces(context.placeMap.get(row.coach_id));
    if (!forgottenInRegion(regionPlaces, lessons, coachPlaces)) return [];
    // Vyřízená zpráva už ověření nepotřebuje.
    const day = row.status === 'pending' ? forgottenRecordsOn(context, row.lesson_date) : null;
    const checks = (place, start) => (day ? forgottenChecks(context, day, row.coach_id, place, start) : []);
    const requestedKeys = new Set((row.requested_lessons || []).map((lesson) => lesson.key));
    const places = Array.from(new Set([...context.products.map((product) => product.place), ...coachPlaces])).filter((place) => place && inRegion(place));
    return [{
      id: row.id,
      coachId: row.coach_id,
      coachName: context.names.get(row.coach_id) || 'Trenér',
      photoUrl: context.photos.get(row.coach_id) || null,
      date: row.lesson_date,
      text: forgottenText(row.lesson_date, row.requested_lessons),
      status: row.status,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
      resolvedBy: row.resolved_by_name,
      recordedLessons: row.recorded_lessons || [],
      // Trenér už dostal zprávu od podpory, jak to dopadlo.
      notified: Boolean(row.notified_at),
      // `requested` = tenhle trénink trenér ve zprávě označil. Starší zprávy (jen den) nemají označený žádný.
      lessons: lessons.filter((lesson) => inRegion(lesson.place)).map(({ key, place, start, time, hours, recorded }) => ({ key, place, time, hours, recorded, requested: requestedKeys.has(key), checks: checks(place, start) })),
      // Totéž ověření pro všechna místa, kdyby trénink byl jinde než v rozvrhu.
      placeChecks: day ? Object.fromEntries(places.map((place) => [place, checks(place)])) : {},
      // Co má ten den zapsané mimo rozvrh i v něm, ať se nic nezapíše podruhé.
      already: records.filter((record) => inRegion(record.place)).map((record) => ({ place: record.place, hours: numericOrFallback(record.duration_hours, 1) })),
      coachPlaces: coachPlaces.filter(inRegion),
    }];
  });
}

function forgottenForCoach(row) {
  return {
    id: row.id,
    date: row.lesson_date,
    text: forgottenText(row.lesson_date, row.requested_lessons),
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by_name,
    recordedLessons: row.recorded_lessons || [],
    requestedLessons: (row.requested_lessons || []).map(({ place, time, hours }) => ({ place, time, hours })),
    // Jak to dopadlo, už má v konverzaci jako zprávu od podpory (forgottenNotifyCoach), pod žádostí se to neopakuje.
    notified: Boolean(row.notified_at),
  };
}

// Dny, kdy měl trenér v rozvrhu trénink, a co z nich ještě nemá zapsané. Jen takový den jde poslat
// (David 24. 12. 2026: „jen na dny, kdy mají zapsané tréninky, takže i místo u toho musí být“).
function forgottenDaysBetween(from, to) {
  const days = [];
  for (let time = Date.parse(`${from}T00:00:00Z`); time <= Date.parse(`${to}T00:00:00Z`); time += 86400000) days.push(new Date(time).toISOString().slice(0, 10));
  return days;
}

async function forgottenCoachDays(orgId, coachId, days) {
  if (days.length === 0) return [];
  const context = await forgottenContext(orgId, days.map((day) => ({ coach_id: coachId, lesson_date: day, status: 'calendar' })));
  return days.flatMap((day) => {
    const { lessons } = forgottenLessons(context, coachId, day);
    return lessons.length > 0 ? [{ day, lessons: lessons.map(({ key, place, time, hours, recorded }) => ({ key, place, time, hours, recorded })) }] : [];
  });
}

// Trenér se dozví, jak to dopadlo: zprávou od podpory v konverzaci (s oznámením) a e-mailem
// (David 24. 12. 2026: „trenérovi se pak pošle mail i zpráva, že bylo potvrzeno“).
async function forgottenNotifyCoach({ orgId, row, action, recordedLessons, actor, resolvedBy }) {
  const dayText = forgottenDay(row.lesson_date);
  const hoursByPlace = new Map();
  for (const lesson of recordedLessons) hoursByPlace.set(lesson.place, (hoursByPlace.get(lesson.place) || 0) + lesson.hours);
  const recorded = Array.from(hoursByPlace, ([place, hours]) => `${chatPlaceTitle(place)}, ${forgottenHours(hours)}`).join('; ');
  const body = action === 'dismiss'
    ? `Docházku za ${dayText} klub nepotvrdil a nezapsal. Jestli je to omyl, napiš sem.`
    : recorded ? `Docházka za ${dayText} je potvrzená. Zapsáno: ${recorded}.` : `Za ${dayText} už docházku zapsanou máš, nic dalšího není potřeba.`;
  const result = { message: false, email: false };

  try {
    const conversation = await chatFindOrCreate({ orgId, kind: 'coach_support', coachId: row.coach_id });
    // Zpráva od podpory označí konverzaci za přečtenou klubem. Tahle je automatická: co trenér napsal
    // a klub ještě nečetl, musí zůstat nepřečtené.
    const unreadBefore = { staff_unread: conversation.staff_unread || 0, staff_read_at: conversation.staff_read_at || null };
    await chatPost(conversation, { id: actor.id, role: 'admin', name: resolvedBy }, body);
    result.message = true;
    const { error: restoreError } = await supabase.from('chat_conversations').update(unreadBefore).eq('id', conversation.id);
    if (restoreError) console.error('Forgotten attendance unread restore failed:', restoreError.message);
    const { error: notifiedError } = await supabase.from('coach_attendance_requests').update({ notified_at: new Date().toISOString() }).eq('id', row.id);
    if (notifiedError) console.error('Forgotten attendance notified mark failed:', notifiedError.message);
    else row.notified_at = new Date().toISOString();
  } catch (messageError) {
    console.error('Forgotten attendance message failed:', messageError?.message || messageError);
    // Bez zprávy aspoň oznámení, konverzace s podporou ukáže stav pod žádostí.
    try {
      const conversationId = await forgottenAnnounce(orgId, row.coach_id);
      const title = action === 'dismiss' ? 'Docházka se nedoplnila' : 'Docházka je potvrzená';
      await sendExpoPushToProfiles([row.coach_id], title, body, { type: 'chat', conversationId });
    } catch (pushError) {
      console.error('Forgotten attendance push failed:', pushError?.message || pushError);
    }
  }

  try {
    const emailer = paymentEmailer();
    const { data: profile, error: profileError } = await supabase.from('app_profiles').select('name,email').eq('id', row.coach_id).maybeSingle();
    if (profileError) throw profileError;
    const to = normalizedEmail(profile?.email);
    if (emailer && to) {
      const brand = await emailBrandForOrg(orgId);
      const { year, month, day } = forgottenIsoParts(row.lesson_date);
      const subject = action === 'dismiss' ? `Docházka za ${dayText} nebyla potvrzena` : recorded ? `Docházka za ${dayText} je potvrzená` : `Docházka za ${dayText} už je zapsaná`;
      const intro = action === 'dismiss'
        ? `Docházku za ${dayText} klub nepotvrdil a nezapsal. Jestli je to omyl, napiš podpoře klubu v aplikaci.`
        : recorded
          ? `Tvoji zapomenutou docházku za ${dayText} klub potvrdil. Je zapsaná a započítá se ti do výplaty.`
          : `Za ${dayText} už docházku zapsanou máš, nic dalšího není potřeba.`;
      const rows = [
        ['Datum', `${day}. ${month}. ${year}`],
        ...recordedLessons.map((lesson) => ['Zapsáno', [chatPlaceTitle(lesson.place), lesson.time, forgottenHours(lesson.hours)].filter(Boolean).join(', ')]),
      ];
      const html = brandEmailHtml({
        heading: action === 'dismiss' ? 'Docházka nebyla potvrzena' : recorded ? 'Docházka je potvrzená' : 'Docházka už je zapsaná',
        intro: escapeHtml(intro),
        rows,
        extraHtml: `<div style="margin:20px 0 4px"><a href="${PARENT_APP_URL}" style="display:inline-block;background:#7C3AED;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px;border-radius:999px">Otevřít aplikaci</a></div>`,
        outro: 'Díky, že trénuješ s námi.',
        brand,
      });
      const text = [intro, '', ...rows.map(([label, value]) => `${label}: ${value}`), '', `Otevřít aplikaci: ${PARENT_APP_URL}`, '', brand.name].join('\n');
      await emailer.sendMail({ ...emailSenderFor(brand), to, subject, text, html });
      result.email = true;
    }
  } catch (emailError) {
    console.error('Forgotten attendance email failed:', emailError?.message || emailError);
  }
  return result;
}

// Žádosti do konverzace trenéra s podporou. V chat_messages nejsou, klub by je měl mezi ostatními zprávami.
async function forgottenMessages(conversation, actor, since) {
  const rows = await forgottenRows((query) => {
    const mine = query.eq('org_id', conversation.org_id).eq('coach_id', actor.id).order('created_at', { ascending: false }).limit(CHAT_MESSAGES_LIMIT);
    return since ? mine.gte('created_at', since) : mine;
  });
  return rows.map((row) => ({
    id: row.id,
    senderRole: 'coach',
    senderName: actor.name,
    body: forgottenText(row.lesson_date, row.requested_lessons),
    createdAt: row.created_at,
    mine: true,
    attendance: forgottenForCoach(row),
  }));
}

// Otevřená appka trenéra i admin poslouchají změny konverzací (Supabase Realtime), o tabulce žádostí nevědí.
// Uložení konverzace beze změny jim řekne, ať se načtou znovu. Vrací její id, nebo null, když ještě není.
async function forgottenAnnounce(orgId, coachId) {
  const { data, error } = await supabase
    .from('chat_conversations')
    .update({ kind: 'coach_support' })
    .eq('org_id', orgId)
    .eq('kind', 'coach_support')
    .eq('coach_profile_id', coachId)
    .select('id');
  if (error) console.error('Forgotten attendance announce failed:', error.message);
  return data?.[0]?.id || null;
}

async function forgottenClub(orgId) {
  return (await chatOrgs([orgId])).get(orgId) || null;
}

async function forgottenCoach(request) {
  const actor = await chatActor(request);
  if (actor.role !== 'coach') throw httpError('Zapomenutou docházku posílá jen trenér za sebe.', 403);
  return { ...actor, club: await forgottenClub(actor.orgId) };
}

// Kdo žádosti vyřizuje: správce v celém klubu, koordinátor s oprávněním jen na místech svého kraje.
async function forgottenEditor(request) {
  requireServices();
  const actor = await requireStaff(request, { coordinator: true });
  if (actor.role === 'admin') {
    const orgId = await adminOrgId(actor);
    return { actor, orgId, regionPlaces: null, club: await forgottenClub(orgId) };
  }
  if (actor.role !== 'coordinator') throw httpError('Docházku trenérů doplňuje správce klubu nebo koordinátor.', 403);
  const coordinator = await requireCoordinator(request);
  if (coordinator.permissions.forgotten_attendance === false) {
    throw httpError('Zápis zapomenuté docházky máš vypnutý — ozvi se adminovi.', 403);
  }
  return { actor, orgId: coordinator.orgId, regionPlaces: await coordinatorRegionPlaces(coordinator), club: await forgottenClub(coordinator.orgId) };
}

async function forgottenRows(build) {
  const { data, error } = await build(supabase.from('coach_attendance_requests').select(FORGOTTEN_COLS));
  if (error) throw error;
  return data || [];
}

// Koordinátoři, jejichž kraje se žádost týká a kteří docházku doplňovat smí.
async function forgottenCoordinators(orgId, row) {
  if (!(await orgModuleEnabled(orgId, 'module_coordinators'))) return [];
  const { data, error } = await supabase.from('coordinator_profiles').select('id,region,permissions').eq('org_id', orgId);
  if (error) throw error;
  const allowed = (data || []).filter((coordinator) => coordinator.region && normalizeCoordinatorPermissions(coordinator.permissions).forgotten_attendance);
  if (allowed.length === 0) return [];
  const context = await forgottenContext(orgId, [row]);
  const { lessons } = forgottenLessons(context, row.coach_id, row.lesson_date);
  const coachPlaces = Array.from(context.placeMap.get(row.coach_id) || []);
  const recipients = [];
  for (const coordinator of allowed) {
    if (forgottenInRegion(await coordinatorRegionPlaces({ orgId, region: coordinator.region }), lessons, coachPlaces)) recipients.push(coordinator.id);
  }
  return recipients;
}

// Podklady pro kalendář: odkdy dokdy jde den vybrat, co už čeká u klubu a které dny zapsané jsou.
app.get('/api/coach/forgotten-attendance', asyncRoute(async (request, response) => {
  const coach = await forgottenCoach(request);
  const enabled = Boolean(coach.club?.enabled);
  const from = pragueDayKey(new Date(), -FORGOTTEN_MAX_DAYS);
  const today = pragueDayKey();
  const [rows, records, days] = enabled
    ? await Promise.all([
      forgottenRows((query) => query.eq('coach_id', coach.id).gte('lesson_date', from).order('created_at', { ascending: false }).limit(60)),
      // Zápis nemůže vzniknout dřív než samotný trénink.
      chatAllRows(() => supabase.from('coach_attendance_records').select('id,date_text,place').eq('coach_id', coach.id).gte('created_at', from)),
      forgottenCoachDays(coach.orgId, coach.id, forgottenDaysBetween(from, today)),
    ])
    : [[], [], []];
  const recorded = records.map((record) => ({ day: forgottenRecordDay(record), place: record.place })).filter(({ day }) => day && day >= from);
  // `days` = dny s tréninkem v rozvrhu. Vybrat jde jen den, kde aspoň jeden trénink ještě zapsaný není.
  response.json({ enabled, today, from, requests: rows.map(forgottenForCoach), recorded, days });
}));

app.post('/api/coach/forgotten-attendance', asyncRoute(async (request, response) => {
  const coach = await forgottenCoach(request);
  if (!coach.club?.enabled) throw httpError('Zprávy jsou v tomhle klubu vypnuté.', 403);
  const isoDay = requiredString(request.body?.date, 'datum');
  const parts = /^\d{4}-\d{2}-\d{2}$/.test(isoDay) ? forgottenIsoParts(isoDay) : null;
  // Neexistující den (31. 11.) by se v datu tiše posunul na další měsíc.
  if (!parts || new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).toISOString().slice(0, 10) !== isoDay) throw httpError('Vyber den tréninku.', 400);
  if (isoDay > pragueDayKey()) throw httpError('Tenhle den teprve bude. Vyber dnešek nebo starší den.', 400);
  if (isoDay < pragueDayKey(new Date(), -FORGOTTEN_MAX_DAYS)) throw httpError(`Docházku jde poslat nejvýš ${FORGOTTEN_MAX_DAYS} dní zpátky. Se starší se ozvi podpoře klubu.`, 400);

  const pending = () => forgottenRows((query) => query.eq('coach_id', coach.id).eq('lesson_date', isoDay).eq('status', 'pending').limit(1));
  const [waiting] = await pending();
  if (waiting) {
    response.json({ request: forgottenForCoach(waiting), already: true });
    return;
  }
  // Poslat jde jen den, kdy měl v rozvrhu trénink, a jen trénink, který ještě zapsaný nemá. Ke zprávě se
  // uloží i místo, ať ten, kdo ji potvrzuje, ví, o který trénink jde.
  const [scheduled] = await forgottenCoachDays(coach.orgId, coach.id, [isoDay]);
  if (!scheduled) throw httpError('Na tenhle den nemáš v rozvrhu žádný trénink. Jestli jsi zaskakoval/a jinde, napiš to podpoře klubu zprávou.', 400);
  const open = scheduled.lessons.filter((lesson) => !lesson.recorded);
  if (open.length === 0) throw httpError('Za tenhle den už docházku zapsanou máš.', 409);
  let requested = open;
  // Appka posílá, které tréninky chybí. Bez výběru (starší otevřená stránka) se berou všechny nezapsané.
  if (Array.isArray(request.body?.lessons)) {
    const wanted = new Set(request.body.lessons.map(String));
    requested = open.filter((lesson) => wanted.has(lesson.key));
    if (requested.length === 0) throw httpError('Vyber trénink, který ti chybí.', 400);
  }
  const requestedLessons = requested.map(({ key, place, time, hours }) => ({ key, place, time, hours }));
  const { data: row, error } = await supabase
    .from('coach_attendance_requests')
    .insert({ org_id: coach.orgId, coach_id: coach.id, lesson_date: isoDay, requested_lessons: requestedLessons })
    .select(FORGOTTEN_COLS)
    .single();
  // Dvě klepnutí naráz: druhé narazí na unikátní index a dostane tu první žádost.
  if (error?.code === '23505') {
    const [first] = await pending();
    if (first) {
      response.json({ request: forgottenForCoach(first), already: true });
      return;
    }
  }
  if (error) throw error;

  await forgottenAnnounce(coach.orgId, coach.id);
  try {
    const recipients = [...await chatClubAdmins(coach.orgId), ...await forgottenCoordinators(coach.orgId, row)];
    await sendExpoPushToProfiles(recipients, `${coach.name} · zapomenutá docházka`, forgottenText(isoDay, requestedLessons), { type: 'forgotten-attendance' });
  } catch (pushError) {
    console.error('Forgotten attendance push failed:', pushError?.message || pushError);
  }
  response.status(201).json({ request: forgottenForCoach(row) });
}));

// Trenér poslal špatný den: dokud zprávu nikdo nevyřídil, může ji vzít zpátky.
app.delete('/api/coach/forgotten-attendance/:id', asyncRoute(async (request, response) => {
  const coach = await forgottenCoach(request);
  const { data, error } = await supabase
    .from('coach_attendance_requests')
    .delete()
    .eq('id', forgottenRequestId(request))
    .eq('coach_id', coach.id)
    .eq('status', 'pending')
    .select('id');
  if (error) throw error;
  if ((data || []).length === 0) throw httpError('Tuhle zprávu už klub vyřídil, zpátky ji vzít nejde.', 409);
  await forgottenAnnounce(coach.orgId, coach.id);
  response.json({ ok: true });
}));

app.get('/api/staff/forgotten-attendance', asyncRoute(async (request, response) => {
  const { orgId, regionPlaces, club } = await forgottenEditor(request);
  if (!club?.enabled) {
    response.json({ enabled: false, requests: [], places: [] });
    return;
  }
  const since = new Date(Date.now() - FORGOTTEN_HISTORY_DAYS * 86400000).toISOString();
  const [pending, resolved, productsRes] = await Promise.all([
    forgottenRows((query) => query.eq('org_id', orgId).eq('status', 'pending').order('created_at', { ascending: false }).limit(200)),
    forgottenRows((query) => query.eq('org_id', orgId).neq('status', 'pending').gte('resolved_at', since).order('resolved_at', { ascending: false }).limit(60)),
    supabase.from('products').select('place').eq('org_id', orgId),
  ]);
  if (productsRes.error) throw productsRes.error;
  const places = new Set((productsRes.data || []).map((product) => product.place).filter((place) => place && (!regionPlaces || regionPlaces.has(place))));
  response.json({ enabled: true, requests: await forgottenForStaff(orgId, regionPlaces, [...pending, ...resolved]), places: chatSortedPlaces(places) });
}));

// Vyřízení: `record` zapíše trenérovi vybrané tréninky z rozvrhu (`lessons`) nebo jedno místo
// a hodiny (`place`, `durationHours`), `done` jen zavře zprávu, když už zápis je, `dismiss` ji odmítne.
app.post('/api/staff/forgotten-attendance/:id/resolve', asyncRoute(async (request, response) => {
  const { actor, orgId, regionPlaces } = await forgottenEditor(request);
  const action = request.body?.action;
  if (!['record', 'done', 'dismiss'].includes(action)) throw httpError('Neznámá akce.', 400);
  const [row] = await forgottenRows((query) => query.eq('id', forgottenRequestId(request)).eq('org_id', orgId).limit(1));
  const [item] = row ? await forgottenForStaff(orgId, regionPlaces, [row]) : [];
  if (!item) throw httpError('Zpráva nebyla nalezena. Trenér ji možná vzal zpátky.', 404);
  const taken = (current) => httpError(`Tuhle zprávu už vyřídil někdo jiný${current?.resolved_by_name ? ` (${current.resolved_by_name})` : ''}.`, 409);
  if (row.status !== 'pending') throw taken(row);

  const { year, month, day } = forgottenIsoParts(row.lesson_date);
  const dateText = `${day}. ${month}. ${year}`;
  let picked = [];
  if (action === 'record' && Array.isArray(request.body.lessons)) {
    const wanted = new Set(request.body.lessons.map(String));
    picked = item.lessons.filter((lesson) => wanted.has(lesson.key) && !lesson.recorded);
    if (picked.length === 0) throw httpError(`${item.coachName} už má ${dateText} tenhle trénink zapsaný.`, 409);
  } else if (action === 'record') {
    const place = requiredString(request.body.place, 'místo');
    const hours = Number(request.body.durationHours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 12) throw httpError('Vyplň počet hodin.', 400);
    const { data: known, error: knownError } = await supabase.from('products').select('place').eq('org_id', orgId).eq('place', place).limit(1);
    if (knownError) throw knownError;
    if ((known || []).length === 0 && !item.coachPlaces.includes(place)) throw httpError('Tohle místo v klubu není.', 400);
    if (regionPlaces && !regionPlaces.has(place)) throw httpError('Tohle místo nepatří do tvého kraje.', 403);
    const logged = item.already.filter((record) => record.place === place).reduce((sum, record) => sum + record.hours, 0);
    if (logged > 0 && request.body.extra !== true) {
      throw httpError(`${item.coachName} už má ${dateText} na tomhle místě zapsáno ${forgottenHours(logged)}. Jestli jde o další trénink navíc, potvrď zápis znovu.`, 409);
    }
    picked = [{ key: null, place, time: '', hours }];
  }

  let records = [];
  if (picked.length > 0) {
    const [rate, history] = await Promise.all([
      coachHourlyRate(row.coach_id, orgId),
      supabase.from('coach_attendance_records').select('id,coach_id').eq('coach_id', row.coach_id).order('created_at', { ascending: false }).limit(300),
    ]);
    if (history.error) throw history.error;
    // Stejné id, jaké by u tréninku použila trenérova appka. Kdyby se mezitím zapsal sám, bude to pořád jeden zápis.
    const usedCourses = (history.data || []).map(forgottenRecordCourse).filter(Boolean);
    records = picked.map((lesson) => ({
      id: lesson.key
        ? `coach-att-${row.coach_id}-${usedCourses.find((used) => forgottenCourseKey(used) === lesson.key) || lesson.key}-${row.lesson_date}`
        : `${actor.role === 'coordinator' ? 'coord' : 'admin'}-att-${row.coach_id}-${row.lesson_date}-${row.id.slice(0, 8)}`,
      coach_id: row.coach_id,
      session_id: null,
      date_text: dateText,
      place: lesson.place,
      status: actor.role === 'coordinator' ? 'Zapsáno koordinátorem' : 'Zapsáno adminem',
      present: 'Zapomenutá docházka',
      duration_hours: lesson.hours,
      hourly_rate: Math.round(rate),
      amount: Math.round(rate * lesson.hours),
      org_id: orgId,
    }));
  }

  // Zprávu si nejdřív zabere jeden člověk, teprve pak se zapisuje. Dva naráz by trenérovi zapsali hodinu dvakrát.
  const recordedLessons = picked.map(({ place, time, hours }) => ({ place, time, hours }));
  const resolvedBy = await chatGroupSenderName({ org_id: orgId }, actor);
  const { data: claimed, error: claimError } = await supabase
    .from('coach_attendance_requests')
    .update({ status: action === 'dismiss' ? 'dismissed' : 'recorded', resolved_at: new Date().toISOString(), resolved_by: actor.id, resolved_by_name: resolvedBy, recorded_lessons: recordedLessons })
    .eq('id', row.id)
    .eq('status', 'pending')
    .select(FORGOTTEN_COLS);
  if (claimError) throw claimError;
  if ((claimed || []).length === 0) throw taken((await forgottenRows((query) => query.eq('id', row.id).limit(1)))[0]);

  if (records.length > 0) {
    const { error: insertError } = await supabase.from('coach_attendance_records').insert(records);
    if (insertError) {
      const { error: undoError } = await supabase
        .from('coach_attendance_requests')
        .update({ status: 'pending', resolved_at: null, resolved_by: null, resolved_by_name: null, recorded_lessons: [] })
        .eq('id', row.id);
      if (undoError) console.error('Forgotten attendance undo failed:', undoError.message);
      if (insertError.code === '23505') throw httpError(`${item.coachName} se mezitím zapsal/a. Načti zprávy znovu.`, 409);
      throw insertError;
    }
  }

  await forgottenAnnounce(orgId, row.coach_id);
  const notified = await forgottenNotifyCoach({ orgId, row: claimed[0], action, recordedLessons, actor, resolvedBy });
  const [updated] = await forgottenForStaff(orgId, regionPlaces, claimed);
  response.json({ request: updated || null, recordIds: records.map((record) => record.id), notified });
}));

// AI asistent správce klubu: dotazy na data klubu a návrhy produktu a zprávy rodičům, které správce
// potvrzuje tlačítkem. Nástroje a zadání modelu jsou v admin-assistant.js.
registerAdminAssistant(app, {
  asyncRoute,
  requireServices,
  requireAdmin,
  adminOrgId,
  assertOrgFullPlan,
  httpError,
  getSupabase: () => supabase,
  getApiKey: () => anthropicApiKey,
});

app.use((error, request, response, _next) => {
  // Chyba přišla ze Stripu klubu (výplaty trenérům jeho klíčem) — není to potíž u nás.
  if (error?.clubPayoutStripe && typeof error.type === 'string' && error.type.startsWith('Stripe')) {
    console.error(`Club payout Stripe error on ${request.method} ${request.path}:`, error.type, error.code || '', stripeProblemText(error));
    let message = `Stripe klubu to odmítl: ${stripeProblemText(error)}`;
    if (error.code === 'balance_insufficient') {
      message = 'Na Stripe účtu klubu teď není dost peněz na tuhle výplatu. Peníze z plateb rodičů tam musí zůstat ležet — ve Stripu klubu vypněte automatické výplaty na banku nebo nastavte minimální zůstatek.';
    } else if (error.type === 'StripeAuthenticationError') {
      message = 'Stripe klíč klubu přestal platit. Správce klubu ho vloží znovu v administraci: Nastavení, část Výplaty trenérům.';
    } else if (error.type === 'StripePermissionError') {
      message = `Stripe klíč klubu na tohle nemá oprávnění (${stripeProblemText(error)}). Správce klubu vloží klíč s plnými právy v administraci: Nastavení, část Výplaty trenérům.`;
    }
    response.status(409).json({ error: message });
    return;
  }
  // Platformnímu Stripe klíči chybí oprávnění (typicky pro účty klubů). Rodiči
  // ani správci klubu nemá smysl ukazovat název oprávnění — dozví se ho super admin.
  if (error?.type === 'StripePermissionError') {
    console.error(`Stripe permission error on ${request.method} ${request.path}:`, error.message);
    // Vzor adresy, ne konkrétní id — jinak by každý trenér nebo platba znamenaly další e-mail.
    notifyPlatformStripeProblem(error, `${request.method} ${request.route?.path || request.path}`).catch(() => {});
    response.status(503).json({ error: 'Platby kartou teď na naší straně nejsou dostupné. Už o tom víme, zkuste to prosím později.' });
    return;
  }
  const status = error.statusCode || 400;
  response.status(status).json({ error: error.message || 'Unexpected backend error.' });
});

if (require.main === module) {
  app.listen(port, () => {
    console.log(`Team VYS API listening on http://localhost:${port}`);
  });
}

module.exports = app;
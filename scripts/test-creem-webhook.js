import crypto from 'crypto';
import fs from 'fs';
import { Readable } from 'stream';
import admin from 'firebase-admin';

// Mock-only test suite for api/webhook.js and api/_creem.js.
// Does NOT connect to Firestore, Firebase Auth, or Creem APIs.

const CREEM_SECRET = 'test-creem-webhook-secret-example';
const PROD = {
  monthly: 'prod_monthly_example',
  yearly: 'prod_yearly_example',
  lifetime: 'prod_lifetime_example'
};

function setEnv({
  mode = 'prod',
  secret = CREEM_SECRET,
  products = PROD,
  grantUids = '',
  apiKey = 'creem_key_mock',
  apiBase = mode === 'test' ? 'https://test-api.creem.io' : 'https://api.creem.io'
} = {}) {
  const set = (k, v) => {
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  };
  set('CREEM_WEBHOOK_SECRET', secret);
  set('CREEM_EXPECTED_MODE', mode);
  set('CREEM_API_KEY', apiKey);
  set('CREEM_API_BASE', apiBase);
  set('CREEM_PRODUCT_MONTHLY', products?.monthly);
  set('CREEM_PRODUCT_YEARLY', products?.yearly);
  set('CREEM_PRODUCT_LIFETIME', products?.lifetime);
  set('CREEM_TEST_GRANT_UIDS', grantUids);
}

if (!admin.apps.length) admin.initializeApp({ projectId: 'starter-mock-test' });

const store = new Map();
const authUsers = new Map();
const liveSubs = new Map(); // subId -> live subscription object returned by GET /v1/subscriptions/{id}
let writeCount = 0;
let txCommitCount = 0;
let txHook = null;
let txQueue = Promise.resolve();
let fetchCalls = 0;
let lastFetch = null;
let fetchFailure = null; // optional Error or { status, body }
let fallbackLiveSub = null; // defaults to incoming event's subscription snapshot unless liveSubs has an override

globalThis.fetch = async (url, opts = {}) => {
  fetchCalls++;
  lastFetch = { url, method: opts.method || 'GET', headers: opts.headers || {} };
  const parsed = new URL(String(url));
  // Strictly accept GET /v1/subscriptions?subscription_id=<id>; reject the old path form.
  if (opts.method !== 'GET' || parsed.pathname !== '/v1/subscriptions' || !parsed.searchParams.has('subscription_id')) {
    throw new Error(`Unexpected outbound fetch: ${opts.method} ${url}`);
  }
  if (fetchFailure instanceof Error) throw fetchFailure;
  if (fetchFailure) {
    return {
      ok: fetchFailure.status >= 200 && fetchFailure.status < 300,
      status: fetchFailure.status,
      json: async () => fetchFailure.body
    };
  }
  const subId = parsed.searchParams.get('subscription_id');
  const live = liveSubs.get(subId) || fallbackLiveSub;
  if (!live) {
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  }
  return { ok: true, status: 200, json: async () => live };
};

function resetMock() {
  store.clear();
  authUsers.clear();
  liveSubs.clear();
  writeCount = 0;
  txCommitCount = 0;
  txHook = null;
  txQueue = Promise.resolve();
  fetchCalls = 0;
  lastFetch = null;
  fetchFailure = null;
  fallbackLiveSub = null;
}

function seed(path, data) {
  store.set(path, JSON.parse(JSON.stringify(data)));
}

function seedAuth(user) {
  const u = { emailVerified: true, ...user };
  authUsers.set(u.uid, u);
  if (u.email) authUsers.set(u.email.toLowerCase(), u);
}

function getDoc(path) {
  return store.get(path) || null;
}

function listDocs(col) {
  return [...store.keys()].filter((k) => k.startsWith(col + '/'));
}

function snapshot(col, id) {
  const key = `${col}/${id}`;
  const ref = {
    id,
    _key: key,
    _col: col,
    set: async (d, opts) => {
      writeCount++;
      const cur = store.get(key) || {};
      store.set(key, opts?.merge ? { ...cur, ...d } : { ...d });
    },
    update: async (d) => {
      writeCount++;
      const cur = store.get(key);
      if (!cur) throw new Error('NOT_FOUND');
      store.set(key, { ...cur, ...d });
    },
    delete: async () => {
      writeCount++;
      store.delete(key);
    }
  };
  return { id, exists: store.has(key), ref, data: () => store.get(key) || {} };
}

function runMockTransaction(fn) {
  const exec = async () => {
    const staged = [];
    const tx = {
      get: async (ref) => {
        if (txHook) await txHook('get', ref._key);
        return snapshot(ref._col, ref.id);
      },
      set: (ref, d, opts) => staged.push({ op: 'set', key: ref._key, data: d, opts }),
      update: (ref, d) => staged.push({ op: 'update', key: ref._key, data: d }),
      delete: (ref) => staged.push({ op: 'delete', key: ref._key })
    };
    const result = await fn(tx);
    const backup = new Map(store);
    try {
      for (const s of staged) {
        if (txHook) await txHook(s.op, s.key);
        if (s.op === 'set') {
          const cur = store.get(s.key) || {};
          store.set(s.key, s.opts?.merge ? { ...cur, ...s.data } : { ...s.data });
        } else if (s.op === 'update') {
          const cur = store.get(s.key);
          if (!cur) throw new Error('NOT_FOUND');
          store.set(s.key, { ...cur, ...s.data });
        } else if (s.op === 'delete') {
          store.delete(s.key);
        }
        writeCount++;
      }
      if (staged.length > 0) txCommitCount++;
    } catch (err) {
      store.clear();
      for (const [k, v] of backup.entries()) store.set(k, v);
      throw err;
    }
    return result;
  };
  const next = txQueue.then(exec, exec);
  txQueue = next.catch(() => {});
  return next;
}

Object.defineProperty(admin, 'auth', {
  value: () => ({
    getUser: async (uid) => {
      if (authUsers.has(uid)) return authUsers.get(uid);
      const e = new Error('not found');
      e.code = 'auth/user-not-found';
      throw e;
    },
    getUserByEmail: async (email) => {
      const k = String(email || '').toLowerCase().trim();
      if (authUsers.has(k)) return authUsers.get(k);
      const e = new Error('not found');
      e.code = 'auth/user-not-found';
      throw e;
    }
  }),
  configurable: true
});

Object.defineProperty(admin, 'firestore', {
  value: () => ({
    runTransaction: runMockTransaction,
    collection: (col) => ({
      doc: (id) => {
        const s = snapshot(col, id);
        return {
          id,
          _key: s.ref._key,
          _col: s.ref._col,
          ref: s.ref,
          get: async () => snapshot(col, id),
          set: s.ref.set,
          update: s.ref.update,
          delete: s.ref.delete
        };
      },
      where: (field, _op, val) => ({
        get: async () => {
          const out = [];
          for (const [key, data] of store.entries()) {
            if (key.startsWith(col + '/') && data && data[field] === val) {
              out.push(snapshot(col, key.slice(col.length + 1)));
            }
          }
          return { size: out.length, empty: out.length === 0, forEach: (cb) => out.forEach(cb) };
        }
      })
    })
  }),
  configurable: true
});
admin.firestore.FieldValue = { serverTimestamp: () => new Date().toISOString() };

const { default: handler } = await import('../api/webhook.js');

const UID = 'uid_buyer_example';
const EMAIL = 'buyer@example.com';
const BASE_MS = Date.parse('2026-11-01T10:00:00.000Z');
const at = (mins) => BASE_MS + mins * 60_000;
const isoAt = (mins) => new Date(at(mins)).toISOString();

function seedUser(extra = {}) {
  seed(`users/${UID}`, { uid: UID, email: EMAIL, plan: 'free', ...extra });
  seedAuth({ uid: UID, email: EMAIL });
}

function user() {
  return getDoc(`users/${UID}`);
}

function subObj(overrides = {}) {
  return {
    id: 'sub_example_1',
    object: 'subscription',
    mode: 'prod',
    status: 'active',
    product: { id: PROD.monthly },
    customer: { id: 'cust_example_1', email: EMAIL },
    metadata: { uid: UID },
    current_period_end_date: '2099-01-01T00:00:00.000Z',
    next_transaction_date: '2099-01-01T00:00:00.000Z',
    ...overrides
  };
}

function checkoutObj(overrides = {}) {
  return {
    id: 'chk_example_1',
    object: 'checkout',
    mode: 'prod',
    product: { id: PROD.lifetime },
    order: { id: 'ord_example_1', status: 'paid' },
    customer: { id: 'cust_example_1', email: EMAIL },
    metadata: { uid: UID },
    ...overrides
  };
}

function evt(eventType, obj, mins = 10, id = `evt_${eventType}_${mins}_${Math.random().toString(36).slice(2, 6)}`) {
  return { id, eventType, created_at: at(mins), object: obj };
}

function sign(raw, secret = CREEM_SECRET) {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

async function send(payload, { signature, omitSignature = false, rawOverride } = {}) {
  const raw = rawOverride !== undefined ? rawOverride : JSON.stringify(payload);
  // When a test does not pin a custom live state via liveSubs.set(), echo the event's own
  // subscription snapshot so existing lifecycle tests continue to reflect their scenario.
  if (payload?.eventType?.startsWith('subscription.') && payload?.object && typeof payload.object === 'object') {
    fallbackLiveSub = payload.object;
  } else {
    fallbackLiveSub = null;
  }
  const req = Readable.from([Buffer.from(raw)]);
  req.method = 'POST';
  req.headers = {};
  if (!omitSignature) req.headers['creem-signature'] = signature !== undefined ? signature : sign(raw);

  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    send(data) { this.body = data; return this; },
    json(data) { this.body = data; return this; },
    end(data) { if (data !== undefined) this.body = data; return this; }
  };

  await handler(req, res);
  return { status: res.statusCode, body: res.body };
}

let passed = 0;
let failed = 0;

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function test(name, fn) {
  resetMock();
  setEnv();
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}\n        ${err.message}`);
  }
}

console.log('\n--- Creem Webhook Starter Tests (Mocked Firestore/Auth) ---');

await test('1. Fails closed (503) when CREEM_WEBHOOK_SECRET or CREEM_EXPECTED_MODE is missing', async () => {
  seedUser();
  setEnv({ secret: '' });
  const r1 = await send(evt('subscription.active', subObj()));
  eq(r1.status, 503, 'missing secret returns 503');

  setEnv({ mode: '' });
  const r2 = await send(evt('subscription.active', subObj()));
  eq(r2.status, 503, 'missing mode returns 503');
  eq(user().plan, 'free', 'user unchanged');
});

await test('2. Rejects missing/invalid HMAC signature (401)', async () => {
  seedUser();
  const r1 = await send(evt('subscription.active', subObj()), { omitSignature: true });
  eq(r1.status, 401, 'missing signature returns 401');

  const r2 = await send(evt('subscription.active', subObj()), { signature: 'deadbeef' });
  eq(r2.status, 401, 'wrong signature returns 401');
  eq(user().plan, 'free', 'user unchanged');
});

await test('3. Rejects payload mode mismatch (400)', async () => {
  seedUser();
  setEnv({ mode: 'prod' });
  const r = await send(evt('subscription.active', subObj({ mode: 'test' })));
  eq(r.status, 400, 'mode mismatch returns 400');
  eq(r.body.error, 'mode_mismatch', 'error code');
  eq(user().plan, 'free', 'user unchanged');
  eq(listDocs('creem_processed_events').length, 0, 'not recorded as processed');
});

await test('4. Grants monthly Pro on subscription.active without legacy generic ID fields', async () => {
  seedUser();
  const r = await send(evt('subscription.active', subObj(), 10, 'evt_act_1'));
  eq(r.status, 200, 'status 200');
  eq(user().plan, 'pro', 'plan upgraded');
  eq(user().planSource, 'creem', 'planSource');
  eq(user().billingProvider, 'creem', 'billingProvider');
  eq(user().billingCycle, 'monthly', 'billingCycle');
  eq(user().creemSubscriptionId, 'sub_example_1', 'creemSubscriptionId set');
  eq(user().creemCustomerId, 'cust_example_1', 'creemCustomerId set');
  eq(user().subscriptionId, undefined, 'no legacy subscriptionId');
  eq(user().customerId, undefined, 'no legacy customerId');
  eq(user().orderId, undefined, 'no legacy orderId');
});

await test('5. Grants lifetime on checkout.completed (without subscription object)', async () => {
  seedUser();
  const r = await send(evt('checkout.completed', checkoutObj(), 10, 'evt_life_1'));
  eq(r.status, 200, 'status 200');
  eq(user().plan, 'pro', 'plan pro');
  eq(user().status, 'lifetime', 'status lifetime');
  eq(user().creemOrderId, 'ord_example_1', 'order ID stored');
});

await test('6. subscription.canceled keeps Pro until future current_period_end_date; downgrades if past', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_c1' }), 10, 'evt_c1_act'));
  await send(evt('subscription.canceled', subObj({ id: 'sub_c1', status: 'canceled', current_period_end_date: '2099-02-01T00:00:00.000Z' }), 20, 'evt_c1_can'));
  eq(user().plan, 'pro', 'keeps Pro until endsAt');
  eq(user().status, 'cancelled', 'status cancelled');
  eq(user().cancelAtPeriodEnd, true, 'cancelAtPeriodEnd true');

  await send(evt('subscription.canceled', subObj({ id: 'sub_c1', status: 'canceled', current_period_end_date: '2020-01-01T00:00:00.000Z' }), 30, 'evt_c1_exp'));
  eq(user().plan, 'free', 'downgrades when period end is past');
  eq(user().status, 'expired', 'status expired');
});

await test('7. Partial refund ignored; full refund and dispute downgrade to free', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_r1' }), 10, 'evt_r1_act'));
  await send(evt('refund.created', {
    id: 'ref_partial',
    mode: 'prod',
    status: 'succeeded',
    subscription: { id: 'sub_r1' },
    transaction: { amount_paid: 1000, refunded_amount: 500, status: 'partially_refunded' }
  }, 20, 'evt_r1_part'));
  eq(user().plan, 'pro', 'partial refund keeps Pro');

  await send(evt('refund.created', {
    id: 'ref_full',
    mode: 'prod',
    status: 'succeeded',
    subscription: { id: 'sub_r1' },
    transaction: { amount_paid: 1000, refunded_amount: 1000, status: 'refunded' }
  }, 30, 'evt_r1_full'));
  eq(user().plan, 'free', 'full refund downgrades');
  eq(user().status, 'refunded', 'status refunded');
});

await test('8. manual_override ignores old sub/order events, applies genuinely new purchase ID', async () => {
  seedUser({
    plan: 'pro',
    status: 'active',
    planSource: 'manual_override',
    creemSubscriptionId: 'sub_old',
    creemOrderId: 'ord_old',
    creemEventAt: isoAt(10),
    creemLastEventId: 'evt_seed'
  });
  await send(evt('subscription.unpaid', subObj({ id: 'sub_old', status: 'unpaid' }), 20, 'evt_old_unpaid'));
  eq(user().plan, 'pro', 'manual_override ignores old sub unpaid');
  eq(user().planSource, 'manual_override', 'planSource preserved');

  await send(evt('subscription.active', subObj({ id: 'sub_old', status: 'active' }), 25, 'evt_old_act'));
  eq(user().planSource, 'manual_override', 'manual_override ignores old sub reactivation');

  await send(evt('subscription.active', subObj({ id: 'sub_new_99', status: 'active' }), 30, 'evt_new_act'));
  eq(user().plan, 'pro', 'new purchase granted');
  eq(user().planSource, 'creem', 'planSource updated to creem');
  eq(user().creemSubscriptionId, 'sub_new_99', 'new sub ID saved');
});

await test('9. Test mode defaults to dry-run without raw email and respects CREEM_TEST_GRANT_UIDS', async () => {
  seedUser();
  setEnv({ mode: 'test', grantUids: '' });
  const e1 = evt('subscription.active', subObj({ mode: 'test' }), 10, 'evt_test_dry');
  const r1 = await send(e1);
  eq(r1.status, 200, 'status 200');
  eq(r1.body.dryRun, true, 'dryRun true');
  eq(user().plan, 'free', 'user unchanged in dryRun');
  const rec = getDoc(`creem_test_events/${e1.id}`);
  assert(Boolean(rec), 'recorded in creem_test_events');
  eq(rec.emailDomain, 'example.com', 'only emailDomain stored');
  assert(!JSON.stringify(rec).includes(EMAIL), 'no raw email stored');

  setEnv({ mode: 'test', grantUids: UID });
  const r2 = await send(evt('subscription.active', subObj({ mode: 'test' }), 11, 'evt_test_apply'));
  eq(r2.body.dryRun, false, 'allowlisted test uid applied');
  eq(user().plan, 'pro', 'user upgraded with creem_test');
  eq(user().planSource, 'creem_test', 'planSource creem_test');
});

await test('10. Replayed event ID is skipped even after newer event overwrote creemLastEventId', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_rp1' }), 10, 'evt_rp_1'));
  await send(evt('subscription.unpaid', subObj({ id: 'sub_rp1', status: 'unpaid' }), 20, 'evt_rp_2'));
  eq(user().plan, 'free', 'downgraded by evt_rp_2');
  eq(user().creemLastEventId, 'evt_rp_2', 'last event id moved');

  const writesBefore = writeCount;
  const rReplay = await send(evt('subscription.active', subObj({ id: 'sub_rp1' }), 99, 'evt_rp_1'));
  eq(rReplay.status, 200, 'replay returns 200');
  eq(rReplay.body.skipped, 'duplicate_event', 'replay skipped');
  eq(user().plan, 'free', 'replay did not re-grant Pro');
  eq(writeCount, writesBefore, 'zero writes on replay');
});

await test('11. Older out-of-order event does not mutate user and is recorded as applied: false', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_ooo1' }), 20, 'evt_ooo_new'));
  const rOld = await send(evt('subscription.unpaid', subObj({ id: 'sub_ooo1', status: 'unpaid' }), 5, 'evt_ooo_old'));
  eq(rOld.status, 200, 'older returns 200');
  eq(user().plan, 'pro', 'user stays pro');
  const rec = getDoc('creem_processed_events/evt_ooo_old');
  eq(rec.applied, false, 'marked applied: false');
  eq(rec.outcomes[0].reason, 'out_of_order', 'reason recorded');
});

await test('12. Concurrent duplicate deliveries apply exactly once inside runTransaction', async () => {
  seedUser();
  const payload = evt('subscription.active', subObj({ id: 'sub_dup1' }), 10, 'evt_conc_dup');
  const results = await Promise.all([send(payload), send(payload), send(payload), send(payload), send(payload)]);
  const skipped = results.filter((r) => r.body.skipped === 'duplicate_event').length;
  eq(skipped, 4, '4 of 5 skipped as duplicate_event');
  eq(txCommitCount, 1, 'exactly 1 transaction committed');
  eq(listDocs('creem_processed_events').length, 1, 'exactly 1 processed event doc');
});

await test('13. Concurrent distinct older and newer events converge to newer state', async () => {
  seedUser();
  liveSubs.set('sub_race1', {
    id: 'sub_race1',
    status: 'active',
    product: { id: PROD.monthly },
    current_period_end_date: '2099-01-01T00:00:00.000Z',
    next_transaction_date: '2099-01-01T00:00:00.000Z'
  });
  const newer = evt('subscription.active', subObj({ id: 'sub_race1' }), 20, 'evt_race_new');
  const older = evt('subscription.unpaid', subObj({ id: 'sub_race1', status: 'unpaid' }), 10, 'evt_race_old');
  await Promise.all([send(newer), send(older)]);
  eq(user().plan, 'pro', 'final plan pro');
  eq(user().status, 'active', 'final status active');
  eq(user().creemEventAt, isoAt(20), 'monotonic creemEventAt preserved');
  assert(Boolean(getDoc('creem_processed_events/evt_race_new')), 'newer ID stored');
  assert(Boolean(getDoc('creem_processed_events/evt_race_old')), 'older ID stored');
});

await test('14. Failed transaction write rolls back user doc and does NOT mark event processed; retry succeeds', async () => {
  seedUser();
  txHook = (op, key) => {
    if (op === 'set' && key === 'creem_processed_events/evt_fail_1') {
      throw new Error('SIMULATED_WRITE_FAILURE');
    }
  };
  const payload = evt('subscription.active', subObj({ id: 'sub_f1' }), 15, 'evt_fail_1');
  const rFail = await send(payload);
  eq(rFail.status, 500, 'failure returns 500');
  eq(user().plan, 'free', 'user update rolled back');
  eq(getDoc('creem_processed_events/evt_fail_1'), null, 'event not marked processed');

  txHook = null;
  const rRetry = await send(payload);
  eq(rRetry.status, 200, 'retry succeeds');
  eq(user().plan, 'pro', 'user upgraded on retry');
  eq(getDoc('creem_processed_events/evt_fail_1').applied, true, 'event recorded on retry');
});

await test('15. Unmatched live grant saves PII-free creem_unmatched_events atomically, returns 500 on failure, and applies on resend after signup', async () => {
  const payload = evt('checkout.completed', {
    ...checkoutObj(),
    customer: { id: 'cust_guest_1', email: 'guest@example.com' },
    metadata: {}
  }, 10, 'evt_unmatched_1');

  // 1. Failure saving to creem_unmatched_events returns 500 and writes nothing.
  txHook = (op, key) => {
    if (op === 'set' && key === 'creem_unmatched_events/evt_unmatched_1') {
      throw new Error('SIMULATED_UNMATCHED_FAILURE');
    }
  };
  const rFail = await send(payload);
  eq(rFail.status, 500, 'save failure returns 500');
  eq(getDoc('users/guest@example.com'), null, 'no placeholder created');
  eq(getDoc('creem_unmatched_events/evt_unmatched_1'), null, 'unmatched doc not saved on failure');
  eq(getDoc('creem_processed_events/evt_unmatched_1'), null, 'not marked processed');

  // 2. First successful unmatched delivery records in creem_unmatched_events (no PII), returns 200.
  txHook = null;
  const rUnmatched1 = await send(payload);
  eq(rUnmatched1.status, 200, 'unmatched returns 200');
  eq(rUnmatched1.body.skipped, 'no_user_found', 'skipped reason no_user_found');
  eq(getDoc('users/guest@example.com'), null, 'no placeholder created');
  eq(getDoc('creem_processed_events/evt_unmatched_1'), null, 'NOT marked in creem_processed_events');
  const rec = getDoc('creem_unmatched_events/evt_unmatched_1');
  assert(Boolean(rec), 'recorded in creem_unmatched_events');
  eq(rec.eventId, 'evt_unmatched_1', 'eventId stored');
  eq(rec.eventType, 'checkout.completed', 'eventType stored');
  eq(rec.customerId, 'cust_guest_1', 'customerId stored');
  eq(rec.orderId, 'ord_example_1', 'orderId stored');
  eq(rec.productId, PROD.lifetime, 'productId stored');
  assert(Boolean(rec.receivedAt) && Boolean(rec.eventAt), 'dates stored');
  assert(!JSON.stringify(rec).toLowerCase().includes('guest@example.com'), 'no email stored');
  assert(!('email' in rec) && !('emailDomain' in rec), 'no email/emailDomain fields');

  // 3. Duplicate unmatched delivery does not create a duplicate doc or fail.
  const writesBefore = writeCount;
  const rUnmatched2 = await send(payload);
  eq(rUnmatched2.status, 200, 'duplicate unmatched returns 200');
  eq(listDocs('creem_unmatched_events').length, 1, 'no duplicate unmatched doc');
  eq(writeCount, writesBefore, 'zero writes on duplicate unmatched event');

  // 4. Buyer signs up with the matching email; resending the event now applies it and records in creem_processed_events.
  seed('users/uid_new_buyer', { uid: 'uid_new_buyer', email: 'guest@example.com', plan: 'free' });
  seedAuth({ uid: 'uid_new_buyer', email: 'guest@example.com' });
  const rResend = await send(payload);
  eq(rResend.status, 200, 'resend returns 200');
  eq(getDoc('users/uid_new_buyer').plan, 'pro', 'user upgraded on resend after signup');
  eq(getDoc('users/uid_new_buyer').status, 'lifetime', 'lifetime status applied');
  eq(getDoc('creem_processed_events/evt_unmatched_1').applied, true, 'now recorded in creem_processed_events');
});

await test('16. Outbound fetch is limited to GET /v1/subscriptions?subscription_id={id}; lifetime makes zero calls', async () => {
  seedUser();
  fetchCalls = 0;
  await send(evt('checkout.completed', checkoutObj()));
  eq(fetchCalls, 0, 'lifetime checkout.completed makes zero fetch calls');

  await send(evt('subscription.active', subObj({ id: 'sub/fetch check' })));
  eq(fetchCalls, 1, 'subscription.* makes 1 fetch call');
  eq(lastFetch.method, 'GET', 'uses GET');
  assert(lastFetch.url.endsWith('/v1/subscriptions?subscription_id=sub%2Ffetch%20check'), 'encodes subscription_id in query param');
  eq(lastFetch.headers['x-api-key'], 'creem_key_mock', 'sends x-api-key header');

  const src = fs.readFileSync(new URL('../api/_creem.js', import.meta.url), 'utf8');
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert(!/resend|lemonsqueezy|funding_/i.test(codeOnly), 'clean _creem.js');
});

// ── Dispute, Refund, Renewal, Unpaid, and Scheduled Cancel parity tests ──────

await test('17. dispute.created downgrades to free/disputed, stores creemDisputeId, and blocks resurrection (A22)', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_disp_1' }), 10, 'evt_d_act'));
  const r = await send(evt('dispute.created', {
    id: 'disp_xyz_1',
    mode: 'prod',
    subscription: { id: 'sub_disp_1' },
    order: { id: 'ord_disp_1' }
  }, 20, 'evt_d_disp'));
  eq(r.status, 200, 'dispute 200');
  eq(user().plan, 'free', 'downgraded to free');
  eq(user().status, 'disputed', 'status disputed');
  eq(user().creemDisputeId, 'disp_xyz_1', 'creemDisputeId stored');

  await send(evt('subscription.active', subObj({ id: 'sub_disp_1' }), 30, 'evt_d_resurrect'));
  eq(user().plan, 'free', 'same sub cannot resurrect after dispute');
});

await test('18. refund.created for a different subscription is ignored (A20)', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_keep_1' }), 10, 'evt_ref_keep'));
  await send(evt('refund.created', {
    id: 'ref_other',
    mode: 'prod',
    status: 'succeeded',
    subscription: { id: 'sub_other_999' },
    transaction: { status: 'refunded', amount_paid: 1000, refunded_amount: 1000 }
  }, 20, 'evt_ref_other'));
  eq(user().plan, 'pro', 'Pro preserved for unrelated subscription refund');
  eq(user().status, 'active', 'status stays active');
});

await test('19. refund.created for lifetime order downgrades to free/refunded (A21)', async () => {
  seedUser();
  await send(evt('checkout.completed', checkoutObj({ order: { id: 'ord_life_ref', status: 'paid' } }), 10, 'evt_lr_buy'));
  eq(user().status, 'lifetime', 'lifetime granted');
  await send(evt('refund.created', {
    id: 'ref_life_1',
    mode: 'prod',
    status: 'succeeded',
    order: { id: 'ord_life_ref' },
    transaction: { status: 'refunded', amount_paid: 9900, refunded_amount: 9900 }
  }, 20, 'evt_lr_ref'));
  eq(user().plan, 'free', 'lifetime downgraded on full refund');
  eq(user().status, 'refunded', 'status refunded');
});

await test('20. New subscription after refund grants Pro; same sub blocked after refund/cancel (B4/B5/F7)', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_ref_old' }), 10, 'evt_b4_1'));
  await send(evt('refund.created', {
    id: 'ref_b4',
    mode: 'prod',
    status: 'succeeded',
    subscription: { id: 'sub_ref_old' },
    transaction: { status: 'refunded', amount_paid: 1000, refunded_amount: 1000 }
  }, 20, 'evt_b4_2'));
  eq(user().plan, 'free', 'refunded');

  // Same sub cannot resurrect via subscription.paid or subscription.active.
  await send(evt('subscription.paid', subObj({ id: 'sub_ref_old', status: 'active' }), 30, 'evt_b5_paid'));
  eq(user().plan, 'free', 'same sub blocked for subscription.paid after refund');
  await send(evt('subscription.active', subObj({ id: 'sub_ref_old', status: 'active' }), 35, 'evt_f7_act'));
  eq(user().plan, 'free', 'same sub blocked for subscription.active after refund');

  // Expired sub blocks subscription.paid & older subscription.active.
  seedUser({ plan: 'free', status: 'expired', creemSubscriptionId: 'sub_exp_1', creemEventAt: isoAt(40) });
  await send(evt('subscription.paid', subObj({ id: 'sub_exp_1', status: 'active' }), 50, 'evt_f7_exp_paid'));
  eq(user().plan, 'free', 'expired sub blocks subscription.paid');
  await send(evt('subscription.active', subObj({ id: 'sub_exp_1', status: 'active' }), 30, 'evt_f7_exp_old'));
  eq(user().plan, 'free', 'expired sub blocks older subscription.active');

  // New subscription ID after refund grants Pro again.
  await send(evt('subscription.active', subObj({ id: 'sub_ref_new' }), 60, 'evt_b4_new'));
  eq(user().plan, 'pro', 'new subscription grants Pro after refund');
  eq(user().creemSubscriptionId, 'sub_ref_new', 'new sub ID stored');
});

await test('21. Trial conversion & subscription.paid renewal advance renewsAt/creemEventAt (A4/A5)', async () => {
  seedUser();
  await send(evt('subscription.trialing', subObj({
    id: 'sub_tr_1',
    status: 'trialing',
    current_period_end_date: '2099-01-10T00:00:00.000Z'
  }), 10, 'evt_tr_start'));
  eq(user().plan, 'pro', 'trial grants Pro');
  eq(user().status, 'on_trial', 'status on_trial');
  eq(user().trialEndsAt, '2099-01-10T00:00:00.000Z', 'trialEndsAt stored');

  await send(evt('subscription.paid', subObj({
    id: 'sub_tr_1',
    status: 'active',
    next_transaction_date: '2099-02-10T00:00:00.000Z',
    current_period_end_date: '2099-02-10T00:00:00.000Z'
  }), 20, 'evt_tr_paid'));
  eq(user().status, 'active', 'converted to active');
  eq(user().renewsAt, '2099-02-10T00:00:00.000Z', 'renewsAt set on conversion');

  await send(evt('subscription.paid', subObj({
    id: 'sub_tr_1',
    status: 'active',
    next_transaction_date: '2099-03-10T00:00:00.000Z',
    current_period_end_date: '2099-03-10T00:00:00.000Z'
  }), 30, 'evt_tr_renew'));
  eq(user().plan, 'pro', 'renewal keeps Pro');
  eq(user().renewsAt, '2099-03-10T00:00:00.000Z', 'renewsAt advanced');
  eq(user().creemEventAt, isoAt(30), 'creemEventAt advanced');
});

await test('22. Renewal resolves by creemSubscriptionId without metadata.uid or matching email (B6)', async () => {
  seedUser({ plan: 'pro', status: 'active', creemSubscriptionId: 'sub_match_id', creemEventAt: isoAt(10) });
  const r = await send(evt('subscription.paid', subObj({
    id: 'sub_match_id',
    status: 'active',
    customer: { id: 'cust_other', email: 'different@example.com' },
    metadata: {},
    next_transaction_date: '2099-04-01T00:00:00.000Z'
  }), 20, 'evt_b6_renew'));
  eq(r.status, 200, 'status 200');
  eq(user().plan, 'pro', 'still Pro');
  eq(user().renewsAt, '2099-04-01T00:00:00.000Z', 'renewsAt updated via subId lookup');
});

await test('23. Direct subscription.unpaid downgrades with downgradeReason; newer subscription.paid recovers (A12/A13)', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_up_1' }), 10, 'evt_up_act'));
  await send(evt('subscription.unpaid', subObj({ id: 'sub_up_1', status: 'unpaid' }), 20, 'evt_up_unpaid'));
  eq(user().plan, 'free', 'downgraded to free');
  eq(user().status, 'unpaid', 'status unpaid');
  eq(user().downgradeReason, 'creem:live_unpaid', 'downgradeReason recorded');

  await send(evt('subscription.paid', subObj({ id: 'sub_up_1', status: 'active' }), 30, 'evt_up_recover'));
  eq(user().plan, 'pro', 'recovered to Pro');
  eq(user().status, 'active', 'status active');
  eq(user().downgradeReason, null, 'downgradeReason cleared');
});

await test('24. subscription.scheduled_cancel lifecycle: future, past, resume, final cancel, and out-of-order (A6/A6b/A7/A8/B3)', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_sc_1' }), 10, 'evt_sc_act'));

  // A6: future endsAt keeps Pro with cancelAtPeriodEnd true and renewsAt null.
  await send(evt('subscription.scheduled_cancel', subObj({
    id: 'sub_sc_1',
    status: 'scheduled_cancel',
    current_period_end_date: '2099-05-01T00:00:00.000Z'
  }), 20, 'evt_sc_fut'));
  eq(user().plan, 'pro', 'keeps Pro until endsAt');
  eq(user().status, 'cancelled', 'status cancelled');
  eq(user().cancelAtPeriodEnd, true, 'cancelAtPeriodEnd true');
  eq(user().renewsAt, null, 'renewsAt cleared');
  eq(user().endsAt, '2099-05-01T00:00:00.000Z', 'endsAt set');

  // B3: older scheduled_cancel is skipped.
  await send(evt('subscription.scheduled_cancel', subObj({
    id: 'sub_sc_1',
    status: 'scheduled_cancel',
    current_period_end_date: '2099-04-01T00:00:00.000Z'
  }), 15, 'evt_sc_ooo'));
  eq(user().endsAt, '2099-05-01T00:00:00.000Z', 'older scheduled_cancel skipped');

  // A7/F4: resume clears cancelAtPeriodEnd & endsAt.
  await send(evt('subscription.active', subObj({ id: 'sub_sc_1', status: 'active' }), 25, 'evt_sc_resume'));
  eq(user().plan, 'pro', 'still Pro after resume');
  eq(user().status, 'active', 'status active after resume');
  eq(user().cancelAtPeriodEnd, false, 'cancelAtPeriodEnd cleared');
  eq(user().endsAt, null, 'endsAt cleared');

  // A8: final subscription.canceled at period end downgrades to free/expired.
  await send(evt('subscription.canceled', subObj({
    id: 'sub_sc_1',
    status: 'canceled',
    current_period_end_date: isoAt(30)
  }), 30, 'evt_sc_final'));
  eq(user().plan, 'free', 'downgraded at period end');
  eq(user().status, 'expired', 'status expired');

  // F5: resubscribe after period-end expiry restores Pro and clears downgradeReason.
  await send(evt('subscription.active', subObj({ id: 'sub_sc_1', status: 'active' }), 40, 'evt_sc_resub_after_exp'));
  eq(user().plan, 'pro', 'restored to Pro after expiry');
  eq(user().status, 'active', 'status active');
  eq(user().downgradeReason, null, 'downgradeReason cleared');

  // A6b: scheduled_cancel with past endsAt downgrades immediately.
  await send(evt('subscription.scheduled_cancel', subObj({
    id: 'sub_sc_1',
    status: 'scheduled_cancel',
    current_period_end_date: '2020-01-01T00:00:00.000Z'
  }), 50, 'evt_sc_past'));
  eq(user().plan, 'free', 'past scheduled_cancel downgrades');
  eq(user().status, 'expired', 'status expired');
});

await test('25. Delayed subscription.canceled & mapper boundaries (F3/F6)', async () => {
  seedUser();
  await send(evt('subscription.active', subObj({ id: 'sub_bnd_1' }), 10, 'evt_bnd_act'));

  // F3: end > created_at, but end <= nowMs -> expires immediately.
  const pastCreated = new Date(Date.now() - 120_000).toISOString();
  const pastEnd = new Date(Date.now() - 60_000).toISOString();
  await send({
    id: 'evt_bnd_delayed',
    eventType: 'subscription.canceled',
    created_at: pastCreated,
    object: subObj({ id: 'sub_bnd_1', status: 'canceled', current_period_end_date: pastEnd })
  });
  // Event timestamp is older than seeded isoAt(10) only if Date.now() < 2026-11-01; handle deterministically:
  const { mapCreemEvent, getCreemConfig } = await import('../api/_creem.js');
  const cfg = getCreemConfig();
  const eqEnd = mapCreemEvent({
    id: 'evt_eq',
    eventType: 'subscription.canceled',
    created_at: isoAt(30),
    object: subObj({ id: 'sub_bnd_1', status: 'canceled', current_period_end_date: isoAt(30) })
  }, cfg);
  eq(eqEnd.kind, 'downgrade', 'end === created_at downgrades');

  const missingEnd = mapCreemEvent({
    id: 'evt_miss',
    eventType: 'subscription.canceled',
    created_at: isoAt(30),
    object: subObj({ id: 'sub_bnd_1', status: 'canceled', current_period_end_date: null })
  }, cfg);
  eq(missingEnd.kind, 'downgrade', 'missing end downgrades');

  const pastSched = mapCreemEvent({
    id: 'evt_ps',
    eventType: 'subscription.scheduled_cancel',
    created_at: isoAt(30),
    object: subObj({ id: 'sub_bnd_1', status: 'scheduled_cancel', current_period_end_date: isoAt(20) })
  }, cfg);
  eq(pastSched.kind, 'downgrade', 'scheduled_cancel with past end downgrades');

  // Re-test F3 directly with a clean user doc whose creemEventAt is in the past relative to Date.now().
  resetMock();
  setEnv();
  seedUser({ plan: 'pro', status: 'active', creemSubscriptionId: 'sub_del_1', creemEventAt: new Date(Date.now() - 180_000).toISOString() });
  await send({
    id: 'evt_del_1',
    eventType: 'subscription.canceled',
    created_at: pastCreated,
    object: subObj({ id: 'sub_del_1', status: 'canceled', current_period_end_date: pastEnd })
  });
  eq(user().plan, 'free', 'delayed cancel expires immediately when end <= now');
  eq(user().status, 'expired', 'status expired');
});

await test('26. Test-mode refund, dispute, and cancel are dry-run only for non-allowlisted accounts (D7)', async () => {
  seedUser({ plan: 'pro', status: 'active', billingMode: 'test', planSource: 'creem_test', creemSubscriptionId: 'sub_t_1', creemEventAt: isoAt(10) });
  setEnv({ mode: 'test', grantUids: '' });

  const r1 = await send(evt('refund.created', {
    id: 'ref_t1', mode: 'test', status: 'succeeded',
    subscription: { id: 'sub_t_1' },
    transaction: { status: 'refunded', amount_paid: 1000, refunded_amount: 1000 }
  }, 20, 'evt_d7_ref'));
  eq(r1.body.dryRun, true, 'test refund dryRun');

  const r2 = await send(evt('dispute.created', {
    id: 'disp_t1', mode: 'test', subscription: { id: 'sub_t_1' }
  }, 21, 'evt_d7_disp'));
  eq(r2.body.dryRun, true, 'test dispute dryRun');

  const r3 = await send(evt('subscription.canceled', subObj({
    id: 'sub_t_1', mode: 'test', status: 'canceled', current_period_end_date: '2020-01-01T00:00:00.000Z'
  }), 22, 'evt_d7_can'));
  eq(r3.body.dryRun, true, 'test cancel dryRun');

  eq(user().plan, 'pro', 'non-allowlisted test account unchanged');
  eq(user().status, 'active', 'status unchanged');
  eq(listDocs('creem_test_events').length, 3, 'all 3 logged to creem_test_events');
});

// ── Manual resend tests (NEW event id + NEW created_at) ──────────────────────

await test('27. Resent stale subscription.paid (trialing) with NEW id/created_at after cancel does NOT restore on_trial (live & test)', async () => {
  // Live path
  seedUser({ plan: 'pro', status: 'cancelled', cancelAtPeriodEnd: true, endsAt: '2099-06-01T00:00:00.000Z', creemSubscriptionId: 'sub_resend_1', creemEventAt: isoAt(10) });
  liveSubs.set('sub_resend_1', {
    id: 'sub_resend_1',
    status: 'scheduled_cancel',
    product: { id: PROD.monthly },
    current_period_end_date: '2099-06-01T00:00:00.000Z'
  });
  const rLive = await send(evt('subscription.paid', subObj({ id: 'sub_resend_1', status: 'trialing' }), 99, 'evt_resend_new_id_live'));
  eq(rLive.status, 200, 'live resend 200');
  eq(user().plan, 'pro', 'live keeps Pro until endsAt');
  eq(user().status, 'cancelled', 'live status stays cancelled, NOT on_trial');
  eq(user().cancelAtPeriodEnd, true, 'cancelAtPeriodEnd preserved');
  assert(lastFetch.url.startsWith('https://api.creem.io/v1/subscriptions?subscription_id=sub_resend_1'), 'live uses prod API base');

  // Test path
  resetMock();
  setEnv({ mode: 'test', grantUids: UID });
  seedUser({ plan: 'pro', status: 'cancelled', billingMode: 'test', planSource: 'creem_test', cancelAtPeriodEnd: true, endsAt: '2099-06-01T00:00:00.000Z', creemSubscriptionId: 'sub_resend_t1', creemEventAt: isoAt(10) });
  liveSubs.set('sub_resend_t1', {
    id: 'sub_resend_t1',
    status: 'scheduled_cancel',
    product: { id: PROD.monthly },
    current_period_end_date: '2099-06-01T00:00:00.000Z'
  });
  const rTest = await send(evt('subscription.paid', subObj({ id: 'sub_resend_t1', mode: 'test', status: 'trialing' }), 99, 'evt_resend_new_id_test'));
  eq(rTest.status, 200, 'test resend 200');
  eq(user().status, 'cancelled', 'test status stays cancelled, NOT on_trial');
  eq(user().cancelAtPeriodEnd, true, 'test cancelAtPeriodEnd preserved');
  assert(lastFetch.url.startsWith('https://test-api.creem.io/v1/subscriptions?subscription_id=sub_resend_t1'), 'test uses test API base');
});

await test('28. Refunded account does NOT regain access on resend even if live API returns active; new sub still grants', async () => {
  seedUser({ plan: 'free', status: 'refunded', creemSubscriptionId: 'sub_ref_live', creemEventAt: isoAt(10) });
  liveSubs.set('sub_ref_live', {
    id: 'sub_ref_live',
    status: 'active',
    product: { id: PROD.monthly },
    current_period_end_date: '2099-06-01T00:00:00.000Z'
  });
  await send(evt('subscription.active', subObj({ id: 'sub_ref_live', status: 'active' }), 99, 'evt_ref_resend_act'));
  eq(user().plan, 'free', 'refunded blocks resent subscription.active');
  eq(user().status, 'refunded', 'status stays refunded');

  await send(evt('subscription.paid', subObj({ id: 'sub_ref_live', status: 'active' }), 100, 'evt_ref_resend_paid'));
  eq(user().plan, 'free', 'refunded blocks resent subscription.paid');

  // Genuinely new subscription ID still grants.
  liveSubs.set('sub_brand_new', {
    id: 'sub_brand_new',
    status: 'active',
    product: { id: PROD.monthly },
    current_period_end_date: '2099-07-01T00:00:00.000Z'
  });
  await send(evt('subscription.active', subObj({ id: 'sub_brand_new', status: 'active' }), 101, 'evt_ref_new_sub'));
  eq(user().plan, 'pro', 'new subscription grants after refund');
  eq(user().creemSubscriptionId, 'sub_brand_new', 'new sub ID saved');
});

await test('29. Disputed account does NOT regain access on resend even if live API returns active', async () => {
  seedUser({ plan: 'free', status: 'disputed', creemSubscriptionId: 'sub_disp_live', creemEventAt: isoAt(10) });
  liveSubs.set('sub_disp_live', {
    id: 'sub_disp_live',
    status: 'active',
    product: { id: PROD.monthly },
    current_period_end_date: '2099-06-01T00:00:00.000Z'
  });
  await send(evt('subscription.active', subObj({ id: 'sub_disp_live', status: 'active' }), 99, 'evt_disp_resend_act'));
  eq(user().plan, 'free', 'disputed blocks resent subscription.active');
  eq(user().status, 'disputed', 'status stays disputed');
});

await test('30. Expired account does NOT regain access when resent subscription.active sees live canceled', async () => {
  seedUser({ plan: 'free', status: 'expired', creemSubscriptionId: 'sub_exp_live', creemEventAt: isoAt(10) });
  liveSubs.set('sub_exp_live', {
    id: 'sub_exp_live',
    status: 'canceled',
    product: { id: PROD.monthly },
    current_period_end_date: '2020-01-01T00:00:00.000Z'
  });
  await send(evt('subscription.active', subObj({ id: 'sub_exp_live', status: 'active' }), 99, 'evt_exp_resend_act'));
  eq(user().plan, 'free', 'expired stays free when live sub is canceled');
  eq(user().status, 'expired', 'status stays expired');
});

await test('31. Resubscribed active account is NOT downgraded by resent stale subscription.canceled or unpaid', async () => {
  seedUser({ plan: 'pro', status: 'active', creemSubscriptionId: 'sub_resub_live', creemEventAt: isoAt(10) });
  liveSubs.set('sub_resub_live', {
    id: 'sub_resub_live',
    status: 'active',
    product: { id: PROD.monthly },
    current_period_end_date: '2099-08-01T00:00:00.000Z',
    next_transaction_date: '2099-08-01T00:00:00.000Z'
  });
  await send(evt('subscription.canceled', subObj({ id: 'sub_resub_live', status: 'canceled', current_period_end_date: '2020-01-01T00:00:00.000Z' }), 99, 'evt_stale_cancel'));
  eq(user().plan, 'pro', 'stays Pro on stale cancel resend');
  eq(user().status, 'active', 'stays active');

  await send(evt('subscription.unpaid', subObj({ id: 'sub_resub_live', status: 'unpaid' }), 100, 'evt_stale_unpaid'));
  eq(user().plan, 'pro', 'stays Pro on stale unpaid resend');
  eq(user().status, 'active', 'stays active');
});

await test('32. Creem fetch failure returns 500, changes nothing, and does not mark processed (live & test)', async () => {
  seedUser({ plan: 'pro', status: 'cancelled', cancelAtPeriodEnd: true, endsAt: '2099-06-01T00:00:00.000Z', creemSubscriptionId: 'sub_err_1', creemEventAt: isoAt(10) });
  fetchFailure = { status: 500, body: {} };
  const r500 = await send(evt('subscription.paid', subObj({ id: 'sub_err_1' }), 20, 'evt_fetch_500'));
  eq(r500.status, 500, 'HTTP 500 from Creem returns 500');
  eq(user().status, 'cancelled', 'user unchanged');
  eq(getDoc('creem_processed_events/evt_fetch_500'), null, 'not marked processed');

  fetchFailure = new Error('AbortError: timeout');
  const rTimeout = await send(evt('subscription.paid', subObj({ id: 'sub_err_1' }), 21, 'evt_fetch_timeout'));
  eq(rTimeout.status, 500, 'timeout returns 500');
  eq(getDoc('creem_processed_events/evt_fetch_timeout'), null, 'not marked processed on timeout');

  // Test path fetch failure also returns 500 and writes nothing to creem_test_events.
  setEnv({ mode: 'test', grantUids: UID });
  const rTestErr = await send(evt('subscription.paid', subObj({ id: 'sub_err_1', mode: 'test' }), 22, 'evt_fetch_test_err'));
  eq(rTestErr.status, 500, 'test fetch failure returns 500');
  eq(listDocs('creem_test_events').length, 0, 'no test event recorded on failure');

  // Missing API config fails closed with 503.
  fetchFailure = null;
  setEnv({ mode: 'prod', apiKey: '', apiBase: '' });
  const r503 = await send(evt('subscription.paid', subObj({ id: 'sub_err_1' }), 23, 'evt_fetch_no_cfg'));
  eq(r503.status, 503, 'missing CREEM_API_KEY/BASE returns 503');
  eq(getDoc('creem_processed_events/evt_fetch_no_cfg'), null, 'not marked processed on 503');
});

await test('33. Unmatched subscription grant resend where live sub is canceled does NOT grant or record unmatched grant', async () => {
  liveSubs.set('sub_unm_can', {
    id: 'sub_unm_can',
    status: 'canceled',
    product: { id: PROD.monthly },
    current_period_end_date: '2020-01-01T00:00:00.000Z'
  });
  const r = await send(evt('subscription.active', subObj({
    id: 'sub_unm_can',
    customer: { id: 'cust_unm', email: 'ghost@example.com' },
    metadata: {}
  }), 50, 'evt_unm_can_resend'));
  eq(r.status, 200, 'returns 200');
  eq(r.body.skipped, 'no_user_found', 'skipped no_user_found');
  eq(listDocs('creem_unmatched_events').length, 0, 'canceled sub not recorded as unmatched grant');
  eq(getDoc('users/ghost@example.com'), null, 'no placeholder created');
});

console.log(`\nWebhook tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

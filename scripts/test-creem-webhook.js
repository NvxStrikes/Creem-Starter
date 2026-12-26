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

function setEnv({ mode = 'prod', secret = CREEM_SECRET, products = PROD, grantUids = '' } = {}) {
  const set = (k, v) => {
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  };
  set('CREEM_WEBHOOK_SECRET', secret);
  set('CREEM_EXPECTED_MODE', mode);
  set('CREEM_PRODUCT_MONTHLY', products?.monthly);
  set('CREEM_PRODUCT_YEARLY', products?.yearly);
  set('CREEM_PRODUCT_LIFETIME', products?.lifetime);
  set('CREEM_TEST_GRANT_UIDS', grantUids);
}

if (!admin.apps.length) admin.initializeApp({ projectId: 'starter-mock-test' });

const store = new Map();
const authUsers = new Map();
let writeCount = 0;
let txCommitCount = 0;
let txHook = null;
let txQueue = Promise.resolve();
let fetchCalls = 0;

globalThis.fetch = async () => {
  fetchCalls++;
  throw new Error('Unexpected outbound fetch during webhook handling');
};

function resetMock() {
  store.clear();
  authUsers.clear();
  writeCount = 0;
  txCommitCount = 0;
  txHook = null;
  txQueue = Promise.resolve();
  fetchCalls = 0;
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

await test('15. Signed-out placeholder creation is atomic and rolls back on failure', async () => {
  txHook = (op, key) => {
    if (op === 'set' && key === 'creem_processed_events/evt_ph_1') {
      throw new Error('SIMULATED_PLACEHOLDER_FAILURE');
    }
  };
  const payload = evt('checkout.completed', { ...checkoutObj(), customer: { email: 'guest@example.com' }, metadata: {} }, 10, 'evt_ph_1');
  const rFail = await send(payload);
  eq(rFail.status, 500, 'failure returns 500');
  eq(getDoc('users/guest@example.com'), null, 'placeholder not created');
  eq(getDoc('creem_processed_events/evt_ph_1'), null, 'event not marked processed');

  txHook = null;
  const rRetry = await send(payload);
  eq(rRetry.status, 200, 'retry succeeds');
  eq(getDoc('users/guest@example.com').plan, 'pro', 'placeholder created on retry');
  eq(getDoc('creem_processed_events/evt_ph_1').applied, true, 'event recorded on retry');
});

await test('16. Zero outbound network calls during webhook handling', async () => {
  seedUser();
  await send(evt('subscription.active', subObj()));
  await send(evt('checkout.completed', checkoutObj()));
  eq(fetchCalls, 0, 'no fetch calls');
  const src = fs.readFileSync(new URL('../api/_creem.js', import.meta.url), 'utf8');
  assert(!/fetch\(|resend|lemonsqueezy|funding_/i.test(src), 'clean _creem.js');
});

console.log(`\nWebhook tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

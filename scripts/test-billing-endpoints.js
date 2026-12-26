import { Readable } from 'stream';
import admin from 'firebase-admin';

// Mock-only test suite for api/billing.js (CORS, auth, status, create-checkout, portal-link).
// Does NOT connect to Firestore, Firebase Auth, or Creem APIs.

const ORIGIN_OK = 'https://app.example.com';
const ORIGIN_BAD = 'https://evil.example.net';
const UID = 'uid_user_1';
const EMAIL = 'user@example.com';

if (!admin.apps.length) admin.initializeApp({ projectId: 'starter-billing-mock' });

const store = new Map();
let lastFetchCall = null;
let mockFetchResponse = { ok: true, status: 200, body: {} };

globalThis.fetch = async (url, opts) => {
  lastFetchCall = { url, opts, json: opts?.body ? JSON.parse(opts.body) : null };
  return {
    ok: mockFetchResponse.ok,
    status: mockFetchResponse.status,
    json: async () => mockFetchResponse.body
  };
};

function setEnv(overrides = {}) {
  const defaults = {
    FIREBASE_SERVICE_ACCOUNT: '{"project_id":"mock"}',
    ALLOWED_ORIGINS: `${ORIGIN_OK},http://localhost:3000`,
    CREEM_API_KEY: 'creem_test_key_placeholder',
    CREEM_API_BASE: 'https://test-api.creem.io',
    CREEM_EXPECTED_MODE: 'test',
    CREEM_PRODUCT_MONTHLY: 'prod_m_example',
    CREEM_PRODUCT_YEARLY: 'prod_y_example',
    CREEM_PRODUCT_LIFETIME: 'prod_l_example',
    CREEM_SUCCESS_URL: 'https://app.example.com/billing/success'
  };
  for (const [k, v] of Object.entries({ ...defaults, ...overrides })) {
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  }
}

function resetMock() {
  store.clear();
  lastFetchCall = null;
  mockFetchResponse = { ok: true, status: 200, body: {} };
  setEnv();
}

function snapshot(col, id) {
  const key = `${col}/${id}`;
  const ref = {
    id,
    set: async (d, opts) => {
      const cur = store.get(key) || {};
      store.set(key, opts?.merge ? { ...cur, ...d } : { ...d });
    },
    update: async (d) => {
      const cur = store.get(key);
      if (!cur) throw new Error('NOT_FOUND');
      store.set(key, { ...cur, ...d });
    }
  };
  return { id, exists: store.has(key), ref, data: () => store.get(key) || {} };
}

Object.defineProperty(admin, 'auth', {
  value: () => ({
    verifyIdToken: async (token) => {
      if (token === 'valid-token') return { uid: UID, email: EMAIL, email_verified: true };
      throw new Error('invalid token');
    }
  }),
  configurable: true
});

Object.defineProperty(admin, 'firestore', {
  value: () => ({
    collection: (col) => ({
      doc: (id) => {
        const s = snapshot(col, id);
        return { id, ref: s.ref, get: async () => snapshot(col, id), set: s.ref.set, update: s.ref.update };
      }
    })
  }),
  configurable: true
});
admin.firestore.FieldValue = { serverTimestamp: () => new Date().toISOString() };

const { default: handler } = await import('../api/billing.js');

async function call({ method = 'GET', url = '/api/billing', token = 'valid-token', origin = ORIGIN_OK, body } = {}) {
  const raw = body !== undefined ? JSON.stringify(body) : '';
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  req.method = method;
  req.url = url;
  req.headers = {};
  if (token) req.headers.authorization = `Bearer ${token}`;
  if (origin) req.headers.origin = origin;

  const res = {
    statusCode: 200,
    headers: {},
    rawBody: '',
    setHeader(k, v) { this.headers[k] = v; },
    end(chunk) { if (chunk !== undefined) this.rawBody = String(chunk); return this; }
  };

  await handler(req, res);
  let json = null;
  try { json = res.rawBody ? JSON.parse(res.rawBody) : null; } catch {}
  return { status: res.statusCode, headers: res.headers, body: json };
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
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}\n        ${err.message}`);
  }
}

console.log('\n--- Billing Endpoints Starter Tests (Mocked Firestore/Auth/Creem) ---');

await test('1. CORS allows configured origin, denies unknown origin, never uses wildcard *', async () => {
  const okPre = await call({ method: 'OPTIONS', origin: ORIGIN_OK });
  eq(okPre.status, 204, 'allowed preflight 204');
  eq(okPre.headers['Access-Control-Allow-Origin'], ORIGIN_OK, 'echoes exact allowed origin');
  eq(okPre.headers.Vary, 'Origin', 'sets Vary: Origin');

  const badPre = await call({ method: 'OPTIONS', origin: ORIGIN_BAD });
  eq(badPre.status, 403, 'disallowed preflight 403');
  eq(badPre.headers['Access-Control-Allow-Origin'], undefined, 'no ACAO header for disallowed origin');

  const badReq = await call({ method: 'GET', url: '/api/billing?action=status', origin: ORIGIN_BAD });
  eq(badReq.status, 403, 'disallowed GET 403');
});

await test('2. Unauthenticated request returns 401', async () => {
  const r = await call({ method: 'GET', url: '/api/billing?action=status', token: null });
  eq(r.status, 401, '401 without token');
});

await test('3. GET status downgrades expired cancelled Creem user to free/expired', async () => {
  store.set(`users/${UID}`, {
    uid: UID,
    email: EMAIL,
    plan: 'pro',
    status: 'cancelled',
    billingProvider: 'creem',
    cancelAtPeriodEnd: true,
    endsAt: '2020-01-01T00:00:00.000Z'
  });
  const r = await call({ method: 'GET', url: '/api/billing?action=status' });
  eq(r.status, 200, 'status 200');
  eq(r.body.plan, 'free', 'effective plan free');
  eq(r.body.status, 'expired', 'downgraded to expired');
  eq(store.get(`users/${UID}`).plan, 'free', 'persisted downgrade');
});

await test('4. POST create-checkout creates session and writes pendingCheckouts', async () => {
  mockFetchResponse = { ok: true, status: 200, body: { id: 'chk_123', checkout_url: 'https://checkout.creem.io/session/123' } };
  const r = await call({
    method: 'POST',
    url: '/api/billing?action=create-checkout',
    body: { plan: 'monthly' }
  });
  eq(r.status, 200, '200 OK');
  eq(r.body.checkout_url, 'https://checkout.creem.io/session/123', 'returns checkout_url');
  eq(lastFetchCall.url, 'https://test-api.creem.io/v1/checkouts', 'calls /v1/checkouts');
  eq(lastFetchCall.json.product_id, 'prod_m_example', 'sends configured product_id');
  eq(lastFetchCall.json.metadata.uid, UID, 'attaches caller uid in metadata');
  const pending = [...store.keys()].filter((k) => k.startsWith('pendingCheckouts/'));
  eq(pending.length, 1, 'wrote pendingCheckouts doc');
});

await test('5. POST create-checkout rejects invalid plan (400), missing config (503), and active Pro (409)', async () => {
  const rBad = await call({ method: 'POST', url: '/api/billing?action=create-checkout', body: { plan: 'enterprise' } });
  eq(rBad.status, 400, 'invalid plan 400');

  setEnv({ CREEM_API_KEY: '' });
  const rCfg = await call({ method: 'POST', url: '/api/billing?action=create-checkout', body: { plan: 'monthly' } });
  eq(rCfg.status, 503, 'missing api key 503');

  setEnv();
  store.set(`users/${UID}`, { uid: UID, email: EMAIL, plan: 'pro', status: 'active' });
  const rConflict = await call({ method: 'POST', url: '/api/billing?action=create-checkout', body: { plan: 'monthly' } });
  eq(rConflict.status, 409, 'active subscription returns 409');
});

await test('6. POST portal-link validates creemCustomerId (404), returns link (200), handles Creem error (502)', async () => {
  const rMissing = await call({ method: 'POST', url: '/api/billing?action=portal-link' });
  eq(rMissing.status, 404, '404 without creemCustomerId');

  store.set(`users/${UID}`, { uid: UID, email: EMAIL, plan: 'pro', status: 'active', creemCustomerId: 'cust_abc' });
  mockFetchResponse = { ok: true, status: 200, body: { customer_portal_link: 'https://portal.creem.io/abc' } };
  const rOk = await call({ method: 'POST', url: '/api/billing?action=portal-link' });
  eq(rOk.status, 200, '200 OK');
  eq(rOk.body.customer_portal_link, 'https://portal.creem.io/abc', 'returns portal link');
  eq(lastFetchCall.json.customer_id, 'cust_abc', 'sends server-stored creemCustomerId');

  mockFetchResponse = { ok: false, status: 500, body: {} };
  const rErr = await call({ method: 'POST', url: '/api/billing?action=portal-link' });
  eq(rErr.status, 502, '502 on Creem API failure');
});

console.log(`\nBilling endpoint tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

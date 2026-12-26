import crypto from 'crypto';
import { applyCors } from './_cors.js';
import { getCreemConfig } from './_creem.js';
import { effectivePlan, expireCancelledCreemDocIfNeeded } from './_billing.js';
import { normalizeEmail } from './_email.js';
import { admin, ensureAdminInit, verifyCallerToken } from './_firebase.js';

const CREEM_API_TIMEOUT_MS = 10_000;
const BLOCKING_STATUSES = new Set(['active', 'on_trial', 'past_due']);
const CHECKOUT_PLANS = new Set(['monthly', 'yearly', 'lifetime']);

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  return res.end(JSON.stringify(body));
}

function getAction(req) {
  let action = req.query?.action;
  if (!action && req.url) {
    try {
      action = new URL(req.url, 'http://localhost').searchParams.get('action');
    } catch {}
  }
  return typeof action === 'string' ? action.trim() : '';
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function callCreemApi(path, body, config) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CREEM_API_TIMEOUT_MS);
  try {
    const res = await fetch(`${config.apiBase}${path}`, {
      method: 'POST',
      headers: {
        'x-api-key': config.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  const cors = applyCors(req, res, { methods: 'GET, POST, OPTIONS' });
  if (req.method === 'OPTIONS') {
    res.statusCode = cors.allowed ? 204 : 403;
    return res.end();
  }
  if (!cors.allowed) {
    return sendJson(res, 403, { error: 'Origin not allowed' });
  }

  if (!ensureAdminInit()) {
    return sendJson(res, 500, { error: 'Server configuration error' });
  }

  const action = getAction(req);
  const caller = await verifyCallerToken(req, admin);
  if (!caller) {
    return sendJson(res, 401, { error: 'Authentication required' });
  }

  const db = admin.firestore();

  // ── GET ?action=status ─────────────────────────────────────────────────────
  if (action === 'status' || (!action && req.method === 'GET')) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method Not Allowed' });
    const ref = db.collection('users').doc(caller.uid);
    const snap = await ref.get();
    if (!snap.exists) {
      return sendJson(res, 200, { plan: 'free', status: null, billingCycle: null, cancelAtPeriodEnd: false, endsAt: null });
    }
    const data = snap.data() || {};
    await expireCancelledCreemDocIfNeeded(ref, data);
    const freshSnap = await ref.get();
    const fresh = freshSnap.exists ? (freshSnap.data() || {}) : data;
    return sendJson(res, 200, {
      plan: effectivePlan(fresh),
      status: fresh.status || null,
      billingCycle: fresh.billingCycle || null,
      cancelAtPeriodEnd: fresh.cancelAtPeriodEnd === true,
      endsAt: fresh.endsAt || null
    });
  }

  // ── POST ?action=create-checkout ───────────────────────────────────────────
  if (action === 'create-checkout') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    const config = getCreemConfig();
    if (!config.apiKey || !config.apiBase || !config.successUrl) {
      return sendJson(res, 503, { error: 'Creem checkout is not configured' });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }

    const plan = String(body?.plan || '').trim().toLowerCase();
    if (!CHECKOUT_PLANS.has(plan)) {
      return sendJson(res, 400, { error: 'Invalid plan' });
    }

    const productId = config.products[plan];
    if (!productId) {
      return sendJson(res, 503, { error: `Product ID for plan "${plan}" is not configured` });
    }

    const userSnap = await db.collection('users').doc(caller.uid).get();
    const userData = userSnap.exists ? (userSnap.data() || {}) : null;
    if (userData && effectivePlan(userData) === 'pro' && (userData.status === 'lifetime' || BLOCKING_STATUSES.has(userData.status))) {
      return sendJson(res, 409, { error: 'An active subscription or lifetime plan already exists for this account.' });
    }

    const normalizedEmail = normalizeEmail(caller.email || userData?.email || '');
    if (!normalizedEmail) {
      return sendJson(res, 400, { error: 'Account email is required to start checkout' });
    }

    const requestId = `req_${crypto.randomBytes(16).toString('hex')}`;
    let creemRes;
    try {
      creemRes = await callCreemApi('/v1/checkouts', {
        product_id: productId,
        request_id: requestId,
        customer: { email: normalizedEmail },
        metadata: { uid: caller.uid },
        success_url: config.successUrl
      }, config);
    } catch (err) {
      console.error('[billing:create-checkout] Creem API error:', err.message);
      return sendJson(res, 502, { error: 'Failed to create checkout session' });
    }

    const checkoutUrl = typeof creemRes.data?.checkout_url === 'string'
      ? creemRes.data.checkout_url.trim()
      : '';
    if (!creemRes.ok || !checkoutUrl.startsWith('https://')) {
      return sendJson(res, 502, { error: 'Failed to create checkout session' });
    }

    await db.collection('pendingCheckouts').doc(requestId).set({
      requestId,
      uid: caller.uid,
      plan,
      productId,
      checkoutId: creemRes.data?.id ? String(creemRes.data.id) : null,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return sendJson(res, 200, { checkout_url: checkoutUrl });
  }

  // ── POST ?action=portal-link ───────────────────────────────────────────────
  if (action === 'portal-link') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    const config = getCreemConfig();
    if (!config.apiKey || !config.apiBase) {
      return sendJson(res, 503, { error: 'Creem billing portal is not configured' });
    }

    const userSnap = await db.collection('users').doc(caller.uid).get();
    const userData = userSnap.exists ? (userSnap.data() || {}) : null;
    const creemCustomerId = typeof userData?.creemCustomerId === 'string'
      ? userData.creemCustomerId.trim()
      : '';
    if (!creemCustomerId) {
      return sendJson(res, 404, { error: 'No Creem billing account found for this user.' });
    }

    let creemRes;
    try {
      creemRes = await callCreemApi('/v1/customers/billing', {
        customer_id: creemCustomerId
      }, config);
    } catch (err) {
      console.error('[billing:portal-link] Creem API error:', err.message);
      return sendJson(res, 502, { error: 'Failed to create customer portal link' });
    }

    const portalLink = typeof creemRes.data?.customer_portal_link === 'string'
      ? creemRes.data.customer_portal_link.trim()
      : '';
    if (!creemRes.ok || !portalLink.startsWith('https://')) {
      return sendJson(res, 502, { error: 'Failed to create customer portal link' });
    }

    return sendJson(res, 200, { customer_portal_link: portalLink });
  }

  return sendJson(res, 400, { error: 'Unknown action' });
}

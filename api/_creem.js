import crypto from 'crypto';
import { isExpiredCancelledCreemUser } from './_billing.js';
import { normalizeEmail } from './_email.js';

/**
 * Creem webhook handler with atomic Firestore transactions and a server-only
 * processed-event ledger (`creem_processed_events`).
 *
 * Environment variables (no defaults; missing required values fail closed):
 *   CREEM_WEBHOOK_SECRET      HMAC-SHA256 secret for verifying `creem-signature`
 *   CREEM_EXPECTED_MODE       'prod' or 'test'
 *   CREEM_API_KEY             Creem API key (used by checkout & portal endpoints)
 *   CREEM_API_BASE            Creem API base URL (e.g. https://test-api.creem.io)
 *   CREEM_PRODUCT_MONTHLY     Creem product ID for monthly plan
 *   CREEM_PRODUCT_YEARLY      Creem product ID for yearly plan
 *   CREEM_PRODUCT_LIFETIME    Creem product ID for one-time lifetime plan
 *   CREEM_SUCCESS_URL         https:// redirect URL after checkout completes
 *   CREEM_TEST_GRANT_UIDS     comma-separated Firebase UIDs allowed to receive writes from test events
 */

const LOG = '[Creem Webhook]';
const CREEM_SUB_FETCH_TIMEOUT_MS = 5_000;

// Server-only Firestore collections (explicitly denied in firestore.rules).
// Every processed live Creem event ID is checked and written inside the same runTransaction
// as the user document write(s).
export const CREEM_PROCESSED_EVENTS_COLLECTION = 'creem_processed_events';
// Live grant events that match no user are recorded here (without PII) and NOT in
// creem_processed_events, so resending after the buyer signs up can still apply them.
export const CREEM_UNMATCHED_EVENTS_COLLECTION = 'creem_unmatched_events';

export const CREEM_TERMINATED_STATUSES = ['expired', 'unpaid', 'refunded', 'disputed'];

const ACTIVATION_EVENTS = new Set([
  'checkout.completed',
  'subscription.active',
  'subscription.trialing',
  'subscription.paid'
]);

const STATUS_MAP = {
  active: 'active',
  trialing: 'on_trial',
  paused: 'paused',
  past_due: 'past_due',
  unpaid: 'unpaid',
  scheduled_cancel: 'cancelled',
  canceled: 'expired',
  expired: 'past_due' // Not final in Creem: payment retries may still succeed.
};

function getEventDocRef(db, collectionName, eventId) {
  const id = String(eventId || '').trim();
  if (!id) return null;
  const safeDocId = id.includes('/') ? encodeURIComponent(id) : id;
  return db.collection(collectionName).doc(safeDocId);
}

function getProcessedEventRef(db, eventId) {
  return getEventDocRef(db, CREEM_PROCESSED_EVENTS_COLLECTION, eventId);
}

function getUnmatchedEventRef(db, eventId) {
  return getEventDocRef(db, CREEM_UNMATCHED_EVENTS_COLLECTION, eventId);
}

// ── Config ───────────────────────────────────────────────────────────────────

export function getCreemConfig(env = process.env) {
  const t = (v) => String(v == null ? '' : v).trim();
  const mode = t(env.CREEM_EXPECTED_MODE).toLowerCase();
  const rawBase = t(env.CREEM_API_BASE).replace(/\/+$/, '');
  const rawSuccessUrl = t(env.CREEM_SUCCESS_URL);
  return {
    apiKey: t(env.CREEM_API_KEY),
    apiBase: /^https:\/\/[^/\s]+/i.test(rawBase) ? rawBase : '',
    successUrl: /^https:\/\/[^/\s]+/i.test(rawSuccessUrl) ? rawSuccessUrl : '',
    webhookSecret: t(env.CREEM_WEBHOOK_SECRET),
    expectedMode: mode === 'prod' || mode === 'test' ? mode : null,
    products: {
      monthly: t(env.CREEM_PRODUCT_MONTHLY),
      yearly: t(env.CREEM_PRODUCT_YEARLY),
      lifetime: t(env.CREEM_PRODUCT_LIFETIME)
    },
    testGrantUids: new Set(
      t(env.CREEM_TEST_GRANT_UIDS).split(',').map((s) => s.trim()).filter(Boolean)
    )
  };
}

/** Returns 'monthly' | 'yearly' | 'lifetime' | null. Never matches an empty/unset env value. */
export function resolveCreemPlanKey(productId, config) {
  const id = String(productId || '').trim();
  if (!id) return null;
  for (const key of ['monthly', 'yearly', 'lifetime']) {
    if (config.products[key] && config.products[key] === id) return key;
  }
  return null;
}

// ── Signature ────────────────────────────────────────────────────────────────

/** HMAC-SHA256 hex digest of rawBody compared against `creem-signature`. Fails closed. */
export function verifyCreemSignature(rawBody, signature, secret) {
  if (!secret || !signature || typeof signature !== 'string') return false;
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(signature.trim().toLowerCase());
  const b = Buffer.from(digest);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// ── Payload helpers ──────────────────────────────────────────────────────────

const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const idOf = (v) => {
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim() || null;
  if (v && typeof v === 'object' && (typeof v.id === 'string' || typeof v.id === 'number')) {
    return String(v.id).trim() || null;
  }
  return null;
};

function toIso(v) {
  if (v == null || v === '') return null;
  const d = typeof v === 'number' ? new Date(v) : new Date(String(v));
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export function extractCreemContext(payload) {
  const eventType = String(payload?.eventType || '');
  const obj = asObj(payload?.object) || {};
  const objType = String(obj.object || '');

  const sub = objType === 'subscription' || eventType.startsWith('subscription.')
    ? (asObj(obj.subscription) || (objType === 'subscription' || !obj.object ? obj : null))
    : asObj(obj.subscription);
  const order = asObj(obj.order) || (objType === 'order' ? obj : null);
  const transaction = asObj(obj.transaction) || (objType === 'transaction' ? obj : null);
  const lastTransaction = asObj(sub?.last_transaction) || transaction;
  const customer = asObj(obj.customer) || asObj(sub?.customer) || asObj(order?.customer);
  const metadata = asObj(obj.metadata) || asObj(sub?.metadata) || asObj(order?.metadata) || {};

  const rawEmail = String(customer?.email || '').trim();
  const rawMode = String(obj.mode ?? payload?.mode ?? '').trim().toLowerCase();
  const payloadMode = rawMode === 'prod' || rawMode === 'test' ? rawMode : null;

  return {
    eventType,
    obj,
    sub,
    order,
    transaction,
    lastTransaction,
    payloadMode,
    identity: {
      uid: typeof metadata.uid === 'string' ? metadata.uid.trim() || null : null,
      email: normalizeEmail(rawEmail) || null,
      rawEmail: rawEmail ? rawEmail.toLowerCase() : null,
      customerId: idOf(obj.customer) || idOf(sub?.customer) || idOf(order?.customer),
      subscriptionId: idOf(sub) || idOf(obj.subscription),
      orderId: idOf(order) || idOf(obj.order) || idOf(lastTransaction?.order),
      productId: idOf(obj.product) || idOf(sub?.product) || idOf(order?.product)
    }
  };
}

// ── Event mapper (pure) ──────────────────────────────────────────────────────

export function mapCreemEvent(payload, config) {
  const ctx = extractCreemContext(payload);
  const { eventType, sub, order, transaction, identity } = ctx;

  const eventAtIso = toIso(payload?.created_at);
  const result = {
    eventId: payload?.id ? String(payload.id) : '',
    eventType,
    eventAtIso: eventAtIso || new Date().toISOString(),
    eventAtMissing: !eventAtIso,
    payloadMode: ctx.payloadMode,
    identity,
    isActivation: ACTIVATION_EVENTS.has(eventType),
    productKey: resolveCreemPlanKey(identity.productId, config),
    kind: 'ignore',
    reason: 'unhandled_event',
    fields: {}
  };

  const ignore = (reason) => ({ ...result, kind: 'ignore', reason, fields: {} });

  const base = () => {
    const f = {
      billingProvider: 'creem',
      billingMode: ctx.payloadMode,
      creemEventAt: result.eventAtIso,
      creemLastEventId: result.eventId
    };
    if (identity.customerId) f.creemCustomerId = identity.customerId;
    if (identity.subscriptionId) f.creemSubscriptionId = identity.subscriptionId;
    if (identity.productId) f.creemProductId = identity.productId;
    if (identity.orderId) f.creemOrderId = identity.orderId;
    return f;
  };

  const periodEnd = toIso(sub?.current_period_end_date);
  const nextTx = toIso(sub?.next_transaction_date);

  switch (eventType) {
    case 'checkout.completed': {
      if (sub) return ignore('handled_by_subscription_events');
      if (result.productKey !== 'lifetime') {
        return ignore(result.productKey ? 'recurring_product_without_subscription' : 'unknown_product');
      }
      if (order?.status && order.status !== 'paid') return ignore('order_not_paid');
      return {
        ...result,
        kind: 'grant',
        reason: 'lifetime_purchase',
        fields: {
          ...base(),
          status: 'lifetime',
          billingCycle: 'lifetime',
          cancelAtPeriodEnd: false,
          renewsAt: null,
          endsAt: null
        }
      };
    }

    case 'subscription.active':
    case 'subscription.trialing':
    case 'subscription.paid': {
      if (!result.productKey || result.productKey === 'lifetime') return ignore('unknown_product');
      let status;
      if (eventType === 'subscription.trialing') status = 'on_trial';
      else if (eventType === 'subscription.active') status = 'active';
      else status = STATUS_MAP[String(sub?.status || 'active')] || null;

      if (!['active', 'on_trial', 'cancelled', 'paused', 'past_due'].includes(status)) {
        return ignore('unexpected_subscription_status');
      }

      const cancelling = status === 'cancelled';
      const fields = {
        ...base(),
        status,
        billingCycle: result.productKey,
        cancelAtPeriodEnd: cancelling,
        renewsAt: cancelling ? null : (nextTx || periodEnd),
        endsAt: cancelling ? periodEnd : null
      };
      if (status === 'on_trial') fields.trialEndsAt = periodEnd;
      const tx = idOf(ctx.lastTransaction);
      if (tx) fields.creemLastTransactionId = tx;
      return { ...result, kind: 'grant', reason: eventType.replace('subscription.', 'subscription_'), fields };
    }

    case 'subscription.scheduled_cancel':
    case 'subscription.canceled': {
      const periodEndMs = periodEnd ? Date.parse(periodEnd) : NaN;
      const eventAtMs = Date.parse(result.eventAtIso);
      const hasFuturePeriodEnd = !isNaN(periodEndMs) && !isNaN(eventAtMs) && periodEndMs > eventAtMs;

      if (hasFuturePeriodEnd) {
        return {
          ...result,
          kind: 'cancel_scheduled',
          reason: eventType === 'subscription.canceled' ? 'canceled_period_end' : 'scheduled_cancel',
          fields: {
            ...base(),
            status: 'cancelled',
            cancelAtPeriodEnd: true,
            renewsAt: null,
            endsAt: periodEnd,
            ...(result.productKey && result.productKey !== 'lifetime' ? { billingCycle: result.productKey } : {})
          }
        };
      }

      return {
        ...result,
        kind: 'downgrade',
        reason: eventType === 'subscription.canceled' ? 'subscription_canceled' : 'scheduled_cancel_past_ends_at',
        downgradeReason: `creem:${eventType}`,
        fields: {
          ...base(),
          status: 'expired',
          cancelAtPeriodEnd: false,
          renewsAt: null,
          endsAt: periodEnd || toIso(sub?.canceled_at) || result.eventAtIso
        }
      };
    }

    case 'subscription.unpaid': {
      return {
        ...result,
        kind: 'downgrade',
        reason: 'subscription_unpaid',
        downgradeReason: 'creem:subscription.unpaid',
        fields: { ...base(), status: 'unpaid', cancelAtPeriodEnd: false, renewsAt: null }
      };
    }

    case 'subscription.paused': {
      return {
        ...result,
        kind: 'pause',
        reason: 'paused_pro_preserved',
        fields: { status: 'paused', creemEventAt: result.eventAtIso, creemLastEventId: result.eventId }
      };
    }

    case 'subscription.past_due':
      return ignore('past_due_retrying');

    case 'subscription.expired':
      return ignore('expired_retry_possible');

    case 'subscription.update': {
      const fields = { creemEventAt: result.eventAtIso, creemLastEventId: result.eventId };
      if (identity.productId) fields.creemProductId = identity.productId;
      if (result.productKey && result.productKey !== 'lifetime') fields.billingCycle = result.productKey;
      if (String(sub?.status || '') === 'active') fields.renewsAt = nextTx || periodEnd;
      return { ...result, kind: 'update', reason: 'subscription_update', fields };
    }

    case 'refund.created':
    case 'dispute.created': {
      const isDispute = eventType === 'dispute.created';
      if (!isDispute) {
        if (ctx.obj.status && ctx.obj.status !== 'succeeded') return ignore('refund_not_succeeded');
        const paid = Number(transaction?.amount_paid);
        const refunded = Number(transaction?.refunded_amount);
        const fullByStatus = transaction?.status === 'refunded';
        const fullByAmount = Number.isFinite(paid) && Number.isFinite(refunded) && paid > 0 && refunded >= paid;
        if (!fullByStatus && !fullByAmount) return ignore('partial_refund');
      }
      return {
        ...result,
        kind: 'downgrade',
        reason: isDispute ? 'dispute' : 'full_refund',
        downgradeReason: isDispute ? 'creem:dispute.created' : 'creem:refund.created',
        fields: {
          ...base(),
          status: isDispute ? 'disputed' : 'refunded',
          cancelAtPeriodEnd: false,
          renewsAt: null,
          ...(isDispute && ctx.obj.id ? { creemDisputeId: String(ctx.obj.id) } : {}),
          ...(!isDispute && ctx.obj.id ? { creemRefundId: String(ctx.obj.id) } : {})
        }
      };
    }

    default:
      return ignore('unhandled_event');
  }
}

// ── Guards (pure) ────────────────────────────────────────────────────────────

function isOlder(existingIso, incomingIso) {
  if (!existingIso || !incomingIso) return false;
  const a = new Date(existingIso).getTime();
  const b = new Date(incomingIso).getTime();
  if (isNaN(a) || isNaN(b)) return false;
  return b < a;
}

function isStrictlyNewer(existingIso, incomingIso) {
  const a = new Date(existingIso || 0).getTime();
  const b = new Date(incomingIso || 0).getTime();
  return b > a;
}

function monotonicEventAt(docData, incomingIso) {
  const existing = docData?.creemEventAt;
  if (!existing) return incomingIso;
  return isOlder(existing, incomingIso) ? existing : incomingIso;
}

/**
 * Decides what to do for one user document snapshot.
 * Returns { action: 'skip', reason } or { action: 'apply', variant: 'normal' | 'expire_now' }.
 */
export function decideCreemWrite(docData, m, nowMs = Date.now()) {
  const d = docData || {};
  const skip = (reason) => ({ action: 'skip', reason });
  const t = m.eventType;

  if (t.startsWith('subscription.') && d.plan === 'pro' && d.status === 'lifetime') {
    return skip('ignored_for_lifetime');
  }
  if (d.creemLastEventId && d.creemLastEventId === m.eventId) {
    return skip('duplicate_event');
  }

  const docSub = String(d.creemSubscriptionId || '').trim();
  const inSub = String(m.identity.subscriptionId || '').trim();
  const docOrder = String(d.creemOrderId || '').trim();
  const inOrder = String(m.identity.orderId || '').trim();
  const sameSub = Boolean(docSub && inSub && docSub === inSub);
  const orderMatch = Boolean(docOrder && inOrder && docOrder === inOrder);
  const terminated = CREEM_TERMINATED_STATUSES.includes(d.status);
  const older = isOlder(d.creemEventAt, m.eventAtIso);
  const isProtected = String(d.planSource || '') === 'manual_override';

  if (m.isActivation) {
    if (t === 'checkout.completed' && d.status === 'lifetime' && orderMatch) return skip('duplicate_order');
    if (sameSub) {
      if (isProtected) return skip('protected_plan_source_same_id');
      // Refunded and disputed subscriptions must never regain access from a resend or live status fetch.
      if (d.status === 'refunded' || d.status === 'disputed') return skip('resurrect_blocked');
      if (older) return skip('out_of_order');
      const canResurrect =
        (d.status === 'unpaid' && isStrictlyNewer(d.creemEventAt, m.eventAtIso))
        || (d.status === 'expired' && t === 'subscription.active' && isStrictlyNewer(d.creemEventAt, m.eventAtIso));
      if (terminated && !canResurrect) return skip('resurrect_blocked');
    }
    if (isProtected && orderMatch) return skip('protected_plan_source_same_id');
    // A different subscription/order ID is a new purchase and may grant.
    return { action: 'apply', variant: 'normal' };
  }

  const moneyBack = t === 'refund.created' || t === 'dispute.created';
  if (!(sameSub || (moneyBack && orderMatch))) return skip('mismatched_subscription');
  if (isProtected) return skip('protected_plan_source');

  switch (m.kind) {
    case 'downgrade':
      if (moneyBack) return { action: 'apply', variant: 'normal' };
      if (older) return skip('out_of_order');
      if (d.status === 'refunded' || d.status === 'disputed') return skip('already_terminal');
      return { action: 'apply', variant: 'normal' };

    case 'cancel_scheduled': {
      if (older) return skip('out_of_order');
      if (d.plan !== 'pro' || terminated) return skip('not_active_pro');
      const endsMs = m.fields.endsAt ? new Date(m.fields.endsAt).getTime() : NaN;
      if (!isNaN(endsMs) && endsMs <= nowMs) return { action: 'apply', variant: 'expire_now' };
      return { action: 'apply', variant: 'normal' };
    }

    case 'pause':
    case 'update':
      if (d.plan !== 'pro' || terminated || isExpiredCancelledCreemUser(d, nowMs)) {
        return skip('blocked_write_not_active_pro');
      }
      if (older) return skip('out_of_order');
      return { action: 'apply', variant: 'normal' };

    default:
      return skip('no_action');
  }
}

/** Builds the Firestore update payload for an 'apply' decision. */
export function buildCreemUpdate(docData, m, decision, { planSource }) {
  const now = new Date().toISOString();
  const eventAt = monotonicEventAt(docData, m.eventAtIso);
  let payload;

  if (m.kind === 'grant' || (m.kind === 'cancel_scheduled' && decision.variant === 'normal')) {
    payload = { plan: 'pro', planSource, planUpdatedAt: now, ...m.fields };
    if (m.kind === 'grant' && docData?.downgradeReason) {
      payload.downgradeReason = null;
    }
  } else if (m.kind === 'cancel_scheduled' && decision.variant === 'expire_now') {
    payload = {
      plan: 'free',
      planSource,
      planUpdatedAt: now,
      downgradeReason: `creem:${m.eventType}_past_ends_at`,
      ...m.fields,
      status: 'expired',
      cancelAtPeriodEnd: false
    };
  } else if (m.kind === 'downgrade') {
    payload = {
      plan: 'free',
      planSource,
      planUpdatedAt: now,
      downgradeReason: m.downgradeReason,
      ...m.fields
    };
  } else {
    payload = { planUpdatedAt: now, ...m.fields };
  }

  payload.creemEventAt = eventAt;
  for (const k of Object.keys(payload)) {
    if (payload[k] === undefined) delete payload[k];
  }
  return payload;
}

// ── Target user resolution ───────────────────────────────────────────────────

/**
 * Resolves the users/* documents a Creem event applies to.
 * Order:
 *   1. Existing Creem IDs stored on a user doc (server-only fields in firestore.rules)
 *   2. metadata.uid (verified against Firebase Auth)
 *   3. Customer email (Firebase Auth + email-keyed placeholder docs; never used for test events)
 */
export async function resolveCreemTargetUsers(
  { db, admin },
  identity,
  { allowMetadataUid = false, allowEmail = true, createUidDocIfMissing = false, planSource = 'creem' } = {}
) {
  const uidDocs = new Map();
  const placeholderDocs = new Map();
  let authUser = null;
  let matchedBy = null;

  const addDoc = (d) => {
    if (String(d.id).includes('@')) placeholderDocs.set(d.id, d);
    else uidDocs.set(d.id, d);
  };

  for (const [field, value] of [
    ['creemSubscriptionId', identity.subscriptionId],
    ['creemOrderId', identity.orderId],
    ['creemCustomerId', identity.customerId]
  ]) {
    if (!value || uidDocs.size > 0 || placeholderDocs.size > 0) continue;
    try {
      const snap = await db.collection('users').where(field, '==', value).get();
      snap.forEach(addDoc);
      if (uidDocs.size > 0 || placeholderDocs.size > 0) matchedBy = field;
    } catch (e) {
      console.warn(`${LOG} id lookup error (${field}):`, e.message);
    }
  }
  if (uidDocs.size > 0 || placeholderDocs.size > 0) {
    return {
      uidDocs: [...uidDocs.values()],
      placeholderDocs: [...placeholderDocs.values()],
      authUserExists: true,
      customUidEmailMismatch: false,
      matchedBy
    };
  }

  const makeUidDoc = async (ref, user) => {
    const nowIso = new Date().toISOString();
    await ref.set({
      uid: user.uid,
      email: normalizeEmail(user.email || identity.email),
      name: user.displayName || '',
      plan: 'free',
      planSource,
      planUpdatedAt: nowIso,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return ref.get();
  };

  if (allowMetadataUid && identity.uid && !identity.uid.includes('@')) {
    try {
      const ref = db.collection('users').doc(identity.uid);
      const snap = await ref.get();
      try { authUser = await admin.auth().getUser(identity.uid); } catch { authUser = null; }
      if (snap.exists) {
        uidDocs.set(snap.id, snap);
      } else if (authUser && createUidDocIfMissing) {
        const created = await makeUidDoc(ref, authUser);
        uidDocs.set(created.id, created);
      }
      if (uidDocs.has(identity.uid)) {
        matchedBy = 'metadata.uid';
        const accountEmail = normalizeEmail(authUser?.email || snap.data?.()?.email);
        const mismatch = Boolean(accountEmail && identity.email && accountEmail !== identity.email);
        return {
          uidDocs: [...uidDocs.values()],
          placeholderDocs: [],
          authUserExists: true,
          customUidEmailMismatch: mismatch,
          matchedBy
        };
      }
    } catch (e) {
      console.warn(`${LOG} metadata.uid lookup error:`, e.message);
    }
  }

  if (!allowEmail) {
    return { uidDocs: [], placeholderDocs: [], authUserExists: false, customUidEmailMismatch: false, matchedBy: null };
  }

  let hasVerifiedAuthUser = false;
  if (identity.email) {
    try {
      authUser = await admin.auth().getUserByEmail(identity.email);
      if (authUser?.uid) {
        hasVerifiedAuthUser = true;
        const ref = db.collection('users').doc(authUser.uid);
        const snap = await ref.get();
        if (snap.exists) uidDocs.set(snap.id, snap);
        else if (createUidDocIfMissing) {
          const created = await makeUidDoc(ref, authUser);
          uidDocs.set(created.id, created);
        }
      }
    } catch (e) {
      if (e.code !== 'auth/user-not-found') {
        console.warn(`${LOG} Auth email lookup error:`, e.message);
      }
    }

    for (const candidate of new Set([identity.email, identity.rawEmail].filter(Boolean))) {
      try {
        const snap = await db.collection('users').where('email', '==', candidate).get();
        snap.forEach(addDoc);
      } catch (e) {
        console.warn(`${LOG} users email query error:`, e.message);
      }
    }
    if (uidDocs.size > 0) matchedBy = 'email';
  }

  for (const candidate of new Set([identity.email, identity.rawEmail].filter((c) => c && c.includes('@')))) {
    try {
      const ph = await db.collection('users').doc(candidate).get();
      if (ph.exists) placeholderDocs.set(ph.id, ph);
    } catch (e) {
      console.warn(`${LOG} placeholder lookup error:`, e.message);
    }
  }
  if (!matchedBy && (uidDocs.size > 0 || placeholderDocs.size > 0)) matchedBy = 'email';

  return {
    uidDocs: [...uidDocs.values()],
    placeholderDocs: [...placeholderDocs.values()],
    authUserExists: hasVerifiedAuthUser,
    customUidEmailMismatch: false,
    matchedBy
  };
}

const safeId = (id) => (String(id || '').includes('@') ? 'placeholder' : String(id || ''));

// ── Webhook handler ──────────────────────────────────────────────────────────

function buildProcessedEventRecord(m, nowMs, applied, outcomes) {
  return {
    eventId: m.eventId,
    eventType: m.eventType,
    mode: m.payloadMode,
    processedAt: new Date(nowMs).toISOString(),
    eventAt: m.eventAtIso,
    applied: Boolean(applied),
    outcomes
  };
}

async function applyToDocInTransaction(db, docRef, m, planSource, nowMs) {
  return db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(docRef);
    if (!freshSnap.exists) return { applied: false, reason: 'doc_missing' };
    const docData = freshSnap.data() || {};
    const decision = decideCreemWrite(docData, m, nowMs);
    if (decision.action === 'skip') {
      console.log(`${LOG} Event: ${m.eventType} | DocID: ${safeId(freshSnap.id)} | Action: SKIPPED | Reason: ${decision.reason}`);
      return { applied: false, reason: decision.reason };
    }
    const payload = buildCreemUpdate(docData, m, decision, { planSource });
    tx.update(freshSnap.ref, payload);
    console.log(`${LOG} Event: ${m.eventType} | DocID: ${safeId(freshSnap.id)} | Action: APPLIED (${m.kind}/${decision.variant}) | Mode: ${m.payloadMode}`);
    return { applied: true, reason: m.reason };
  });
}

export async function fetchLiveCreemSubscription(subscriptionId, config, { timeoutMs = CREEM_SUB_FETCH_TIMEOUT_MS } = {}) {
  const url = `${config.apiBase}/v1/subscriptions?subscription_id=${encodeURIComponent(subscriptionId)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'x-api-key': config.apiKey },
      signal: controller.signal
    });
    if (!res.ok) {
      console.error(`${LOG} Creem subscription fetch failed | status=${res.status}`);
      throw new Error(`Creem subscription fetch failed with HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data || typeof data !== 'object' || typeof data.status !== 'string' || !data.status.trim()) {
      throw new Error('Creem subscription fetch returned invalid payload');
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Rewrites a mapped subscription.* event using the authoritative live subscription
 * returned by GET /v1/subscriptions?subscription_id={id} so stale snapshots and manual resends
 * (which carry a new event id and created_at) cannot revert current state.
 */
export function applyLiveSubscriptionState(m, liveSub, config, nowMs = Date.now()) {
  const liveStatus = String(liveSub?.status || '').trim().toLowerCase();
  const periodEnd = toIso(liveSub?.current_period_end_date);
  const nextTx = toIso(liveSub?.next_transaction_date);
  const productId = idOf(liveSub?.product) || m.identity.productId;
  const productKey = resolveCreemPlanKey(productId, config) || m.productKey;

  const base = {
    billingProvider: 'creem',
    billingMode: m.payloadMode,
    creemEventAt: m.eventAtIso,
    creemLastEventId: m.eventId
  };
  if (m.identity.customerId) base.creemCustomerId = m.identity.customerId;
  if (m.identity.subscriptionId) base.creemSubscriptionId = m.identity.subscriptionId;
  if (productId) base.creemProductId = productId;
  if (m.identity.orderId) base.creemOrderId = m.identity.orderId;

  const nextIdentity = { ...m.identity, productId: productId || null };

  switch (liveStatus) {
    case 'active': {
      if (!productKey || productKey === 'lifetime') {
        return { ...m, identity: nextIdentity, productKey, isActivation: false, kind: 'ignore', reason: 'unknown_product', fields: {} };
      }
      return {
        ...m,
        identity: nextIdentity,
        productKey,
        isActivation: true,
        kind: 'grant',
        reason: 'live_active',
        fields: {
          ...base,
          status: 'active',
          billingCycle: productKey,
          cancelAtPeriodEnd: false,
          renewsAt: nextTx || periodEnd,
          endsAt: null
        }
      };
    }

    case 'trialing': {
      if (!productKey || productKey === 'lifetime') {
        return { ...m, identity: nextIdentity, productKey, isActivation: false, kind: 'ignore', reason: 'unknown_product', fields: {} };
      }
      return {
        ...m,
        identity: nextIdentity,
        productKey,
        isActivation: true,
        kind: 'grant',
        reason: 'live_trialing',
        fields: {
          ...base,
          status: 'on_trial',
          billingCycle: productKey,
          cancelAtPeriodEnd: false,
          renewsAt: nextTx || periodEnd,
          endsAt: null,
          trialEndsAt: periodEnd
        }
      };
    }

    case 'scheduled_cancel':
    case 'canceled': {
      const periodEndMs = periodEnd ? Date.parse(periodEnd) : NaN;
      if (!isNaN(periodEndMs) && periodEndMs > nowMs) {
        return {
          ...m,
          identity: nextIdentity,
          productKey,
          isActivation: false,
          kind: 'cancel_scheduled',
          reason: 'live_scheduled_cancel',
          fields: {
            ...base,
            status: 'cancelled',
            cancelAtPeriodEnd: true,
            renewsAt: null,
            endsAt: periodEnd,
            ...(productKey && productKey !== 'lifetime' ? { billingCycle: productKey } : {})
          }
        };
      }
      return {
        ...m,
        identity: nextIdentity,
        productKey,
        isActivation: false,
        kind: 'downgrade',
        reason: 'live_canceled',
        downgradeReason: 'creem:live_canceled',
        fields: {
          ...base,
          status: 'expired',
          cancelAtPeriodEnd: false,
          renewsAt: null,
          endsAt: periodEnd || toIso(liveSub?.canceled_at) || m.eventAtIso
        }
      };
    }

    case 'unpaid':
      return {
        ...m,
        identity: nextIdentity,
        productKey,
        isActivation: false,
        kind: 'downgrade',
        reason: 'live_unpaid',
        downgradeReason: 'creem:live_unpaid',
        fields: { ...base, status: 'unpaid', cancelAtPeriodEnd: false, renewsAt: null }
      };

    case 'paused':
      return {
        ...m,
        identity: nextIdentity,
        productKey,
        isActivation: false,
        kind: 'pause',
        reason: 'live_paused',
        fields: { ...base, status: 'paused' }
      };

    case 'past_due':
    case 'incomplete':
      return {
        ...m,
        identity: nextIdentity,
        productKey,
        isActivation: false,
        kind: 'ignore',
        reason: `live_${liveStatus}`,
        fields: {}
      };

    default:
      return {
        ...m,
        identity: nextIdentity,
        productKey,
        isActivation: false,
        kind: 'ignore',
        reason: 'live_unknown_status',
        fields: {}
      };
  }
}

export async function handleCreemWebhook({ req, res, rawBody, admin, db, env = process.env }) {
  const config = getCreemConfig(env);

  if (!config.webhookSecret || !config.expectedMode) {
    console.error(`${LOG} Rejected: CREEM_WEBHOOK_SECRET or CREEM_EXPECTED_MODE is not configured`);
    return res.status(503).send('Creem webhook not configured');
  }

  const signature = req.headers?.['creem-signature'] || req.headers?.['Creem-Signature'] || '';
  if (!verifyCreemSignature(rawBody, signature, config.webhookSecret)) {
    console.error(`${LOG} Rejected: invalid or missing creem-signature`);
    return res.status(401).send('Invalid signature');
  }

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return res.status(400).send('Invalid JSON'); }
  if (!payload?.id || !payload?.eventType) return res.status(400).send('Invalid event');

  let m = mapCreemEvent(payload, config);

  if (m.payloadMode !== config.expectedMode) {
    console.warn(`${LOG} Rejected event ${m.eventId} (${m.eventType}): payload mode "${payload?.object?.mode ?? payload?.mode ?? 'missing'}" does not match expected "${config.expectedMode}"`);
    return res.status(400).json({ error: 'mode_mismatch' });
  }

  if (m.eventAtMissing) console.warn(`${LOG} Event ${m.eventId} has no created_at; using receive time`);

  if (m.kind === 'ignore') {
    console.log(`${LOG} Event: ${m.eventType} | Action: IGNORED | Reason: ${m.reason}`);
    if (m.payloadMode === 'test') {
      await recordTestEvent(db, m, { outcome: 'ignored', reason: m.reason, applied: [] });
    }
    return res.status(200).json({ received: true, skipped: m.reason });
  }

  try {
    // Fast-path replay check for live events before making an outbound API call.
    if (m.payloadMode === 'prod') {
      const eventRef = getProcessedEventRef(db, m.eventId);
      if (!eventRef) return res.status(400).send('Invalid event');
      const existingEvent = await eventRef.get();
      if (existingEvent.exists) {
        console.log(`${LOG} Event: ${m.eventType} | Action: SKIPPED | Reason: duplicate_event`);
        return res.status(200).json({ received: true, skipped: 'duplicate_event' });
      }
    }

    // For subscription.* events (live and test), fetch authoritative state from Creem
    // so manual resends (new event id + new created_at) cannot apply stale snapshots.
    if (m.eventType.startsWith('subscription.') && m.identity.subscriptionId) {
      if (!config.apiKey || !config.apiBase) {
        console.error(`${LOG} Rejected: CREEM_API_KEY or CREEM_API_BASE is not configured for subscription fetch`);
        return res.status(503).send('Creem webhook API not configured');
      }
      const liveSub = await fetchLiveCreemSubscription(m.identity.subscriptionId, config);
      m = applyLiveSubscriptionState(m, liveSub, config, Date.now());
      if (m.kind === 'ignore') {
        console.log(`${LOG} Event: ${m.eventType} | Action: IGNORED (live state) | Reason: ${m.reason}`);
        if (m.payloadMode === 'test') {
          await recordTestEvent(db, m, { outcome: 'ignored', reason: m.reason, applied: [] });
        }
        return res.status(200).json({ received: true, skipped: m.reason });
      }
    }

    if (m.payloadMode === 'test') {
      return await handleTestEvent({ res, db, admin, m, config });
    }
    return await handleLiveEvent({ res, db, admin, m });
  } catch (err) {
    console.error(`${LOG} Error processing event ${m.eventId}:`, err.message);
    return res.status(500).send('Internal error');
  }
}

async function handleLiveEvent({ res, db, admin, m }) {
  const nowMs = Date.now();
  const isGrant = m.kind === 'grant';
  const eventRef = getProcessedEventRef(db, m.eventId);
  if (!eventRef) return res.status(400).send('Invalid event');

  const existingEvent = await eventRef.get();
  if (existingEvent.exists) {
    console.log(`${LOG} Event: ${m.eventType} | Action: SKIPPED | Reason: duplicate_event`);
    return res.status(200).json({ received: true, skipped: 'duplicate_event' });
  }

  const resolved = await resolveCreemTargetUsers(
    { db, admin },
    m.identity,
    {
      allowMetadataUid: isGrant || m.kind === 'cancel_scheduled',
      allowEmail: true,
      createUidDocIfMissing: isGrant,
      planSource: 'creem'
    }
  );

  const { uidDocs, placeholderDocs, authUserExists, customUidEmailMismatch } = resolved;
  const targets = m.kind === 'downgrade'
    ? [...uidDocs, ...placeholderDocs]
    : (uidDocs.length > 0 ? uidDocs : placeholderDocs);

  if (targets.length === 0) {
    if (isGrant) {
      const unmatchedRef = getUnmatchedEventRef(db, m.eventId);
      if (!unmatchedRef) return res.status(400).send('Invalid event');
      const unmatchedResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(unmatchedRef);
        if (snap.exists) return { created: false };
        // Strictly no email or other personal data.
        tx.set(unmatchedRef, {
          eventId: m.eventId,
          eventType: m.eventType,
          receivedAt: new Date(nowMs).toISOString(),
          eventAt: m.eventAtIso,
          subscriptionId: m.identity.subscriptionId || null,
          customerId: m.identity.customerId || null,
          productId: m.identity.productId || null,
          orderId: m.identity.orderId || null
        });
        return { created: true };
      });
      console.warn(
        `${LOG} Event: ${m.eventType} | ID: ${m.eventId} | Action: UNMATCHED_GRANT | ` +
        `Reason: no user document found (${unmatchedResult.created ? 'recorded' : 'already recorded'} in ${CREEM_UNMATCHED_EVENTS_COLLECTION})`
      );
      return res.status(200).json({ received: true, skipped: 'no_user_found' });
    }
    console.warn(`${LOG} Event: ${m.eventType} | Action: SKIPPED | Reason: no user document found`);
    return res.status(200).json({ received: true, skipped: 'no_user_found' });
  }

  const deletePlaceholders = isGrant && uidDocs.length > 0 && placeholderDocs.length > 0 && !customUidEmailMismatch;
  const placeholderRefs = deletePlaceholders ? placeholderDocs.map((p) => p.ref) : [];

  const txResult = await db.runTransaction(async (tx) => {
    const eventSnap = await tx.get(eventRef);
    if (eventSnap.exists) return { duplicate: true, appliedAny: false, outcomes: [] };

    const freshSnaps = await Promise.all(targets.map((doc) => tx.get(doc.ref)));
    const freshPlaceholders = placeholderRefs.length > 0
      ? await Promise.all(placeholderRefs.map((ref) => tx.get(ref)))
      : [];

    let appliedAny = false;
    const pendingUpdates = [];
    const outcomes = [];

    for (const freshSnap of freshSnaps) {
      if (!freshSnap.exists) {
        outcomes.push({ docId: safeId(freshSnap.id), applied: false, reason: 'doc_missing' });
        continue;
      }
      const docData = freshSnap.data() || {};
      const decision = decideCreemWrite(docData, m, nowMs);
      if (decision.action === 'skip') {
        outcomes.push({ docId: safeId(freshSnap.id), applied: false, reason: decision.reason });
        continue;
      }
      const payload = buildCreemUpdate(docData, m, decision, { planSource: 'creem' });
      pendingUpdates.push({ ref: freshSnap.ref, id: freshSnap.id, variant: decision.variant, payload });
      outcomes.push({ docId: safeId(freshSnap.id), applied: true, reason: m.reason });
      appliedAny = true;
    }

    for (const u of pendingUpdates) tx.update(u.ref, u.payload);
    if (appliedAny && freshPlaceholders.length > 0) {
      for (const pSnap of freshPlaceholders) {
        if (pSnap.exists) tx.delete(pSnap.ref);
      }
    }
    tx.set(eventRef, buildProcessedEventRecord(m, nowMs, appliedAny, outcomes));

    return {
      duplicate: false,
      appliedAny,
      outcomes,
      pendingUpdates,
      deletedPlaceholders: appliedAny && freshPlaceholders.length > 0
    };
  });

  if (txResult.duplicate) {
    console.log(`${LOG} Event: ${m.eventType} | Action: SKIPPED | Reason: duplicate_event`);
    return res.status(200).json({ received: true, skipped: 'duplicate_event' });
  }

  for (const o of txResult.outcomes) {
    if (!o.applied) {
      console.log(`${LOG} Event: ${m.eventType} | DocID: ${o.docId} | Action: SKIPPED | Reason: ${o.reason}`);
    }
  }
  for (const u of txResult.pendingUpdates || []) {
    console.log(`${LOG} Event: ${m.eventType} | DocID: ${safeId(u.id)} | Action: APPLIED (${m.kind}/${u.variant}) | Mode: ${m.payloadMode}`);
  }
  if (txResult.deletedPlaceholders) console.log(`${LOG} Action: DELETED_PLACEHOLDER`);

  return res.status(200).json({ received: true });
}

async function handleTestEvent({ res, db, admin, m, config }) {
  const nowMs = Date.now();
  const resolved = await resolveCreemTargetUsers(
    { db, admin },
    m.identity,
    { allowMetadataUid: true, allowEmail: false, createUidDocIfMissing: false, planSource: 'creem_test' }
  );
  const candidates = resolved.uidDocs;
  const allowed = candidates.filter((d) => config.testGrantUids.has(d.id));

  const applied = [];
  const outcomes = [];
  for (const doc of allowed) {
    const data = doc.data() || {};
    const isRealPro = data.plan === 'pro' && data.billingMode !== 'test' && data.planSource !== 'creem_test';
    if (isRealPro) {
      outcomes.push({ uid: String(doc.id).slice(0, 6), reason: 'refusing_to_overwrite_real_pro' });
      continue;
    }
    const r = await applyToDocInTransaction(db, doc.ref, m, 'creem_test', nowMs);
    outcomes.push({ uid: String(doc.id).slice(0, 6), reason: r.reason, applied: r.applied });
    if (r.applied) applied.push(String(doc.id).slice(0, 6));
  }

  const dryRunReason = allowed.length === 0
    ? (candidates.length === 0 ? 'no_allowlisted_target' : 'uid_not_in_CREEM_TEST_GRANT_UIDS')
    : null;

  await recordTestEvent(db, m, {
    outcome: applied.length > 0 ? 'applied' : 'dry_run',
    reason: dryRunReason || outcomes.map((o) => o.reason).join(','),
    applied
  });
  console.log(`${LOG} TEST event ${m.eventType}: ${applied.length > 0 ? 'APPLIED to allowlisted test uid' : 'DRY_RUN'} (${dryRunReason || 'allowlisted'})`);
  return res.status(200).json({ received: true, test: true, dryRun: applied.length === 0 });
}

async function recordTestEvent(db, m, { outcome, reason, applied }) {
  if (!m.eventId) return;
  const nowMs = Date.now();
  await db.collection('creem_test_events').doc(m.eventId).set({
    eventId: m.eventId,
    eventType: m.eventType,
    mode: m.payloadMode,
    receivedAt: new Date(nowMs).toISOString(),
    expireAt: new Date(nowMs + 14 * 24 * 60 * 60 * 1000),
    outcome,
    reason: reason || '',
    wouldBeKind: m.kind,
    wouldBeReason: m.reason,
    wouldWrite: m.fields,
    appliedToUidPrefixes: applied || [],
    subscriptionId: m.identity.subscriptionId || null,
    customerId: m.identity.customerId || null,
    productId: m.identity.productId || null,
    orderId: m.identity.orderId || null,
    emailDomain: m.identity.email ? m.identity.email.split('@')[1] || null : null,
    metadataUidPrefix: m.identity.uid ? m.identity.uid.slice(0, 6) : null
  });
}

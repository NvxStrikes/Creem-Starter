function toMillis(val) {
  if (!val) return NaN;
  if (typeof val.toMillis === 'function') return val.toMillis();
  if (typeof val.toDate === 'function') return val.toDate().getTime();
  if (typeof val.seconds === 'number') return val.seconds * 1000;
  return new Date(val).getTime();
}

/**
 * Computes the effective plan ('pro' or 'free') for a user document snapshot or data object.
 *
 * Returns 'free' if:
 *  - docOrData is null/undefined or plan !== 'pro'
 *  - status is in ['expired', 'unpaid', 'refunded', 'disputed']
 *  - status === 'cancelled' and endsAt is at or before nowMs
 *  - proExpiresAt is set and before nowMs
 * Otherwise returns 'pro'.
 */
export function effectivePlan(docOrData, nowMs = Date.now()) {
  const data = (docOrData && typeof docOrData.data === 'function')
    ? (docOrData.data() || {})
    : (docOrData || {});

  if (data.plan !== 'pro') return 'free';

  const status = data.status;
  if (status === 'expired' || status === 'unpaid' || status === 'refunded' || status === 'disputed') {
    return 'free';
  }

  if (status === 'cancelled' && data.endsAt) {
    const endsAtMs = toMillis(data.endsAt);
    if (!isNaN(endsAtMs) && endsAtMs <= nowMs) return 'free';
  }

  if (data.proExpiresAt != null) {
    const expiresMs = toMillis(data.proExpiresAt);
    if (!isNaN(expiresMs) && expiresMs < nowMs) return 'free';
  }

  return 'pro';
}

/**
 * Returns true when a Creem-managed account has a cancelled billing period that has ended.
 * Skips accounts protected by planSource === 'manual_override'.
 */
export function isExpiredCancelledCreemUser(docOrData, nowMs = Date.now()) {
  const data = (docOrData && typeof docOrData.data === 'function')
    ? (docOrData.data() || {})
    : (docOrData || {});

  if (data.billingProvider !== 'creem') return false;
  if (data.plan !== 'pro') return false;
  if (data.status !== 'cancelled') return false;
  if (String(data.planSource || '') === 'manual_override') return false;

  if (!data.endsAt) return false;
  const endsAtMs = toMillis(data.endsAt);
  if (isNaN(endsAtMs)) return false;

  return endsAtMs <= nowMs;
}

/**
 * Downgrades an expired cancelled Creem user doc to free/expired while preserving
 * billing identifiers so out-of-order guards and later resubscribes still work.
 */
export async function expireCancelledCreemDocIfNeeded(docRef, docData, nowMs = Date.now()) {
  if (!isExpiredCancelledCreemUser(docData, nowMs)) return false;
  await docRef.update({
    plan: 'free',
    status: 'expired',
    cancelAtPeriodEnd: false,
    renewsAt: null,
    downgradeReason: 'creem:cancelled_period_ended',
    planUpdatedAt: new Date(nowMs).toISOString()
  });
  return true;
}

import admin from 'firebase-admin';

/** Initializes Firebase Admin SDK once per warm instance using FIREBASE_SERVICE_ACCOUNT. */
export function ensureAdminInit(env = process.env) {
  if (admin.apps.length > 0) return true;
  const raw = env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return false;
  try {
    let serviceAccount = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (typeof serviceAccount === 'string') serviceAccount = JSON.parse(serviceAccount);
    if (serviceAccount.private_key && typeof serviceAccount.private_key === 'string') {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    return admin.apps.length > 0;
  } catch (err) {
    console.error('[firebase] Admin SDK init failed:', err.message);
    return false;
  }
}

/**
 * Verifies a Firebase ID token from `Authorization: Bearer <token>`.
 * Returns { uid, email, emailVerified } or null.
 */
export async function verifyCallerToken(req, adminInstance = admin) {
  const authHeader = String(req.headers?.authorization || req.headers?.Authorization || '').trim();
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const decoded = await adminInstance.auth().verifyIdToken(token);
    if (!decoded?.uid) return null;
    return {
      uid: decoded.uid,
      email: typeof decoded.email === 'string' ? decoded.email : '',
      emailVerified: decoded.email_verified === true
    };
  } catch {
    return null;
  }
}

export { admin };

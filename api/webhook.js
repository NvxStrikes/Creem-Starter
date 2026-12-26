import { handleCreemWebhook } from './_creem.js';
import { admin, ensureAdminInit } from './_firebase.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).send('Method not allowed');
  }

  if (!ensureAdminInit()) {
    console.error('[webhook] Firebase Admin SDK not initialized — check FIREBASE_SERVICE_ACCOUNT');
    return res.status(500).send('Server configuration error');
  }

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString();

  return handleCreemWebhook({
    req,
    res,
    rawBody,
    admin,
    db: admin.firestore()
  });
}

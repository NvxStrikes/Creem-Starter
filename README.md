# Creem + Firebase Billing Starter

Minimal Vercel serverless starter for Creem billing backed by Firebase Auth and Cloud Firestore.

## Included

- **`api/_creem.js` + `api/webhook.js`** — Creem webhook endpoint with:
  - HMAC-SHA256 verification against `creem-signature` (timing-safe comparison; fails closed if unconfigured or mismatched).
  - Strict payload mode check (`CREEM_EXPECTED_MODE`: `'test'` or `'prod'`).
  - Atomic Firestore `runTransaction` updates with a server-only processed-event ledger (`creem_processed_events`). Failed writes roll back and return HTTP `500` so Creem retries; the event is not marked processed on failure.
  - Signed-out / unmatched live grants are **never** auto-granted to placeholder docs: they are recorded without PII in `creem_unmatched_events` (atomic, deduplicated, returns `200`, or `500` if saving fails) and are **not** written to `creem_processed_events`, so resending after the buyer signs up can still apply them.
  - Out-of-order protection via monotonic `creemEventAt` and `manual_override` protection for old subscription/order events.
  - Test-mode safety: test webhooks default to `dryRun: true` (logged to `creem_test_events` without raw email) unless the target UID is listed in `CREEM_TEST_GRANT_UIDS`.
  - No outbound network calls or inline emails during webhook handling.
- **`api/billing.js`** (rewritten to `/api/create-checkout`, `/api/portal-link`, `/api/billing-status` in `vercel.json`):
  - `POST /api/create-checkout` — verifies Firebase ID token, blocks duplicate active/lifetime plans (`409`), calls Creem `POST /v1/checkouts`, records `pendingCheckouts/{requestId}`.
  - `POST /api/portal-link` — verifies Firebase ID token, reads server-only `creemCustomerId` from `users/{uid}`, calls Creem `POST /v1/customers/billing`.
  - `GET /api/billing-status` — returns effective plan status using `effectivePlan()` and downgrades expired cancelled Creem accounts.
- **`api/_cors.js`** — exact-match CORS allowlist driven by `ALLOWED_ORIGINS` (no wildcard `*`).
- **`api/_billing.js`**, **`api/_email.js`**, **`api/_firebase.js`** — minimal shared auth and data helpers.
- **`firestore.rules`** — locks all billing and Creem fields on `users/{uid}` and denies all client access to `creem_processed_events`, `creem_unmatched_events`, `creem_test_events`, and `pendingCheckouts`.

## Buyers Must Sign In Before Checkout

This starter does **not** create signed-out placeholder user documents. Buyers must authenticate with Firebase Auth before calling `/api/create-checkout` so their Firebase `uid` is attached in checkout metadata.

If a live grant webhook still arrives without a matching user:
1. No plan is granted and nothing is written to `users/*` or `creem_processed_events`.
2. The event is recorded atomically (without duplicates, and without email or other personal data) in the server-only `creem_unmatched_events` collection (`eventId`, `eventType`, `receivedAt`, `eventAt`, `subscriptionId`, `customerId`, `productId`, `orderId`).
3. The handler logs a warning and returns `200` (or `500` if saving the unmatched record fails).
4. **How to handle an unmatched payment:** First confirm in the Creem dashboard that the payment has not been refunded, disputed, or cancelled. Once the buyer has an account with a **verified email** matching the payment (or you link the purchase IDs manually), resend the webhook event from the Creem dashboard. Because it was never marked in `creem_processed_events`, the resend will process and apply normally.

## Environment Variables

Copy `.env.example` to `.env` for local use or configure in your Vercel project settings. Missing required values fail closed.

| Variable | Purpose |
| :--- | :--- |
| `FIREBASE_SERVICE_ACCOUNT` | Single-line Firebase Admin SDK service account JSON |
| `CREEM_WEBHOOK_SECRET` | HMAC-SHA256 webhook signing secret |
| `CREEM_API_KEY` | Creem API key (`creem_test_...` for test mode) |
| `CREEM_API_BASE` | Creem API base URL (`https://test-api.creem.io` for test mode) |
| `CREEM_EXPECTED_MODE` | `'test'` or `'prod'` (rejects mismatched payloads with `400`) |
| `CREEM_PRODUCT_MONTHLY` | Creem product ID for `monthly` plan |
| `CREEM_PRODUCT_YEARLY` | Creem product ID for `yearly` plan |
| `CREEM_PRODUCT_LIFETIME` | Creem product ID for `lifetime` one-time plan |
| `CREEM_SUCCESS_URL` | `https://` redirect URL after checkout completes |
| `CREEM_TEST_GRANT_UIDS` | Comma-separated Firebase UIDs allowed to receive writes from test-mode webhooks |
| `ALLOWED_ORIGINS` | Comma-separated allowed browser origins for CORS (e.g. `https://app.example.com,http://localhost:3000`) |

## Test-Mode Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. In your Creem dashboard (Test Mode):
   - Create test products and copy their IDs into `CREEM_PRODUCT_MONTHLY`, `CREEM_PRODUCT_YEARLY`, and/or `CREEM_PRODUCT_LIFETIME`.
   - Create a test API key and set `CREEM_API_KEY` and `CREEM_API_BASE=https://test-api.creem.io`.
   - Add a webhook endpoint pointing to `https://<your-deployment>/api/webhook` and copy the signing secret into `CREEM_WEBHOOK_SECRET`.
3. Set `CREEM_EXPECTED_MODE=test`.
4. To leave test webhooks read-only on `users/*`, keep `CREEM_TEST_GRANT_UIDS` empty (events are logged to `creem_test_events` with `dryRun: true`). Add your own test Firebase UID to `CREEM_TEST_GRANT_UIDS` to allow test writes to that account.
5. Deploy `firestore.rules` to your Firebase project so billing fields and server-only collections cannot be modified by clients.

## Running Tests

```bash
npm test
```

**Important:** All included tests (`scripts/test-creem-webhook.js` and `scripts/test-billing-endpoints.js`) use **in-memory mocks** for Firestore, Firebase Auth, and `fetch`. They verify handler logic, HMAC signatures, CORS allowlisting, transaction rollback/retry behavior, replay/out-of-order/concurrency handling, and request payloads—they do **not** run against live Creem APIs, live Firebase services, or deployed Firestore rules.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Hamayl Shahbaz.

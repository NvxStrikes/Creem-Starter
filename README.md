# Creem + Firebase Billing Starter

Minimal Vercel serverless starter for Creem billing backed by Firebase Auth and Cloud Firestore.

Extracted from [OpenQR](https://openqr.tech)'s billing code. A fuller kit is coming soon at [Baycord](https://baycord.novastrikes.com/?ref=creem-starter).

Independent project, not affiliated with, sponsored or endorsed by Creem.

## What Is Included

- **`api/_creem.js` + `api/webhook.js`** — Creem webhook endpoint (`POST /api/webhook`):
  - Verifies `creem-signature` with timing-safe HMAC-SHA256 against `CREEM_WEBHOOK_SECRET` (fails closed).
  - Enforces exact payload mode match against `CREEM_EXPECTED_MODE` (`'test'` or `'prod'`).
  - Applies live events atomically in a Firestore `runTransaction` alongside the server-only `creem_processed_events` ledger. If any write fails, the transaction rolls back and returns `500` so Creem retries; the event is not marked processed.
  - Never creates signed-out placeholder user documents. Unmatched live grant events are recorded atomically (without duplicates and without email or other personal data) in `creem_unmatched_events` and are **not** marked in `creem_processed_events`, so resending after the buyer signs up can still apply them. Returns `200`, or `500` if saving fails.
  - Protects against out-of-order events (`creemEventAt` is monotonic) and protects `planSource: 'manual_override'` accounts from old subscription/order events.
  - Test-mode events default to `dryRun: true` (logged to `creem_test_events` without raw email) unless the target UID is in `CREEM_TEST_GRANT_UIDS`.
  - For `subscription.*` events (both live and test paths), calls `GET /v1/subscriptions?subscription_id={id}` (5s timeout) using `CREEM_API_KEY` and `CREEM_API_BASE` and uses the live subscription's status and dates instead of the event's snapshot—so manual resends (which get a new event `id` and `created_at`) cannot revert current state. If the fetch fails, nothing is changed, the event is not marked processed, and the handler returns `500`. Lifetime `checkout.completed` events make no outbound call. No inline emails are sent.
- **`api/billing.js`** (rewritten in `vercel.json`):
  - `POST /api/create-checkout` — requires Firebase ID token, blocks duplicate active/lifetime plans (`409`), calls Creem `POST /v1/checkouts`, writes `pendingCheckouts/{requestId}`.
  - `GET /api/billing-status` — requires Firebase ID token, computes `effectivePlan()`, and downgrades expired cancelled Creem accounts (`plan: 'free'`, `status: 'expired'`).
  - `POST /api/portal-link` — requires Firebase ID token, reads server-only `creemCustomerId` from `users/{uid}`, calls Creem `POST /v1/customers/billing`.
- **`api/_cors.js`** — exact-match CORS allowlist driven by `ALLOWED_ORIGINS` (no wildcard `*`).
- **`api/_billing.js`**, **`api/_email.js`**, **`api/_firebase.js`** — minimal shared auth and data helpers.
- **`firestore.rules`** — locks all billing and `creem*` fields on `users/{uid}` and denies all client access to `creem_processed_events`, `creem_unmatched_events`, `creem_test_events`, and `pendingCheckouts`.
- **`scripts/minify-service-account.mjs`** — zero-dependency helper to convert a Firebase service account JSON file into a single line.

## Buyers Must Sign In Before Checkout

This starter does **not** create signed-out placeholder user documents. Buyers must authenticate with Firebase Auth before calling `/api/create-checkout` so their Firebase `uid` is attached in checkout metadata.

If a live grant webhook still arrives without a matching user:
1. No plan is granted and nothing is written to `users/*` or `creem_processed_events`.
2. The event is recorded atomically (without duplicates, and without email or other personal data) in the server-only `creem_unmatched_events` collection (`eventId`, `eventType`, `receivedAt`, `eventAt`, `subscriptionId`, `customerId`, `productId`, `orderId`).
3. The handler logs a warning and returns `200` (or `500` if saving the unmatched record fails).
4. **How to handle an unmatched payment:** First confirm in the Creem dashboard that the payment has not been refunded, disputed, or cancelled. Once the buyer has an account with a **verified email** matching the payment (or you link the purchase IDs manually), resend the webhook event from the Creem dashboard. Because it was never marked in `creem_processed_events`, the resend will process and apply normally.

---

## Step-by-Step Setup (Windows PowerShell)

All commands below assume Windows PowerShell and Node.js 18+ (required for built-in `fetch` used in `api/billing.js`).

### Step 1: Clone and install dependencies

```powershell
git clone https://github.com/NvxStrikes/Creem-Starter.git
cd Creem-Starter
npm install
```

### Step 2: Set up Firebase

1. Create a Firebase project (in Firebase Console). *(Exact Firebase Console button labels are not verified from code.)*
2. Enable **Authentication → Sign-in method → Email/Password**.
3. Create a **Cloud Firestore** database.
4. Copy your project's **Web API Key** from Firebase project settings (you will need it in Step 6 to get a test ID token).
5. Deploy `firestore.rules` to your Firebase project so clients cannot edit billing/`creem*` fields or read server-only collections:
   ```powershell
   npx firebase-tools login
   npx firebase-tools deploy --only firestore:rules --project <YOUR_FIREBASE_PROJECT_ID>
   ```
   *(You can also paste the contents of `firestore.rules` directly into the Firebase Console Rules editor and publish.)*
6. Download a Firebase Admin **service account JSON** key from Firebase Console (**Project settings → Service accounts → Generate new private key**).
   > **WARNING:** Store the downloaded JSON file **outside** this project folder (for example, in a private folder outside the repo). Vercel can serve files inside the project root publicly as static assets, and a renamed JSON key could bypass `.vercelignore` / `.gitignore` patterns and expose your Firebase Admin credentials. Never commit it.

### Step 3: Turn the service account JSON into one line

Use the included zero-dependency helper script to validate and minify the JSON directly to your clipboard (nothing is written to disk or printed to git):

```powershell
node scripts/minify-service-account.mjs "C:\path\to\service-account.json" | Set-Clipboard
```

The script checks that `type`, `project_id`, `private_key`, and `client_email` are present strings and writes a single-line JSON string suitable for `FIREBASE_SERVICE_ACCOUNT`.

> **Public files note:** `.vercelignore` blocks `.env*`, service account JSON patterns (`*firebase-adminsdk*.json`, `*service-account*.json`, `*service_account*.json`), `*.pem`, `*.key`, `scripts/`, `firestore.rules`, `README.md`, `LICENSE`, and `.gitignore` from being uploaded or served publicly by Vercel while keeping `api/`, `package.json`, `package-lock.json`, and `vercel.json` so all API routes work.

### Step 4: Create Creem test products, API key, and webhook

*(Exact Creem dashboard menu labels and URLs are not verified from code; confirm them inside your Creem Test Mode dashboard.)*

1. Switch your Creem dashboard to **Test Mode**.
2. Create products for the plans you want to offer and copy each product ID:
   - Monthly recurring → `CREEM_PRODUCT_MONTHLY`
   - Yearly recurring → `CREEM_PRODUCT_YEARLY`
   - One-time lifetime → `CREEM_PRODUCT_LIFETIME`
   *(Unused plan env vars may be left blank; `api/billing.js` returns `503` if a caller requests a plan whose product ID is empty.)*
3. Create a **test API key** (`CREEM_API_KEY`). Use `https://test-api.creem.io` for `CREEM_API_BASE`.
   - Note: `api/_creem.js` requires `CREEM_API_BASE` to start with `https://` and strips trailing slashes.
4. Create a **webhook endpoint** in Creem Test Mode pointing to:
   ```text
   https://<YOUR_VERCEL_DOMAIN>/api/webhook
   ```
   Copy the signing secret into `CREEM_WEBHOOK_SECRET`.

### Step 5: Deploy to Vercel and set environment variables

1. Deploy the project to Vercel (via Vercel dashboard import or `npx vercel` from this folder).
2. Add these exact environment variables in Vercel project settings (see `.env.example`):

   | Variable | Required for | Example / Notes |
   | :--- | :--- | :--- |
   | `FIREBASE_SERVICE_ACCOUNT` | All endpoints | Paste the single-line JSON from Step 3 |
   | `CREEM_WEBHOOK_SECRET` | `POST /api/webhook` | Signing secret from Creem |
   | `CREEM_EXPECTED_MODE` | `POST /api/webhook` | `test` (for Test Mode) or `prod` (Production) |
   | `CREEM_API_KEY` | `POST /api/webhook` (`subscription.*`), `create-checkout`, `portal-link` | Creem API key (must match Test vs Prod mode) |
   | `CREEM_API_BASE` | `POST /api/webhook` (`subscription.*`), `create-checkout`, `portal-link` | `https://test-api.creem.io` for test mode, `https://api.creem.io` for prod (must be `https://`) |
   | `CREEM_PRODUCT_MONTHLY` | `create-checkout`, webhook | Monthly product ID (leave empty if unused) |
   | `CREEM_PRODUCT_YEARLY` | `create-checkout`, webhook | Yearly product ID (leave empty if unused) |
   | `CREEM_PRODUCT_LIFETIME` | `create-checkout`, webhook | Lifetime product ID (leave empty if unused) |
   | `CREEM_SUCCESS_URL` | `create-checkout` | `https://your-app.example.com/billing/success` (must be `https://`) |
   | `CREEM_TEST_GRANT_UIDS` | Test webhooks | Comma-separated Firebase UIDs allowed to receive writes from test-mode webhooks. Leave empty for dry-run only |
   | `ALLOWED_ORIGINS` | Browser requests to `api/billing.js` | Comma-separated origins with **no wildcard** (e.g. `https://your-app.example.com,http://localhost:3000`). Server-to-server requests with no `Origin` header are allowed |

3. **Redeploy after changing environment variables.** Vercel does not apply updated env vars to an already-deployed build. Trigger a redeploy in the Vercel dashboard (or run `npx vercel --prod`) whenever you add or change:
   - `FIREBASE_SERVICE_ACCOUNT`
   - Any `CREEM_*` variable (including `CREEM_TEST_GRANT_UIDS` and `CREEM_PRODUCT_*`)
   - `ALLOWED_ORIGINS`

### Step 6: Create a test user and get a Firebase ID token and UID

Replace `<FIREBASE_WEB_API_KEY>`, email, and password with your own test values:

```powershell
$webApiKey = "<FIREBASE_WEB_API_KEY>"
$email = "test-buyer@example.com"
$password = "ReplaceWithStrongTestPassword123!"

# Create the test user (skip this call and use signInWithPassword below if it already exists)
$auth = Invoke-RestMethod -Method Post `
  -Uri "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=$webApiKey" `
  -ContentType "application/json" `
  -Body (@{ email = $email; password = $password; returnSecureToken = $true } | ConvertTo-Json)

# Or sign in to an existing test user:
# $auth = Invoke-RestMethod -Method Post `
#   -Uri "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=$webApiKey" `
#   -ContentType "application/json" `
#   -Body (@{ email = $email; password = $password; returnSecureToken = $true } | ConvertTo-Json)

$idToken = $auth.idToken
$uid = $auth.localId
Write-Host "UID: $uid"
```

*(Firebase Auth ID tokens expire after about 1 hour; re-run `signInWithPassword` if you get `401`.)*

If you want test-mode webhooks to actually update this test user's `users/{uid}` document:
1. Create a `users/<UID>` document in Firestore (e.g., `{ "uid": "<UID>", "email": "test-buyer@example.com", "plan": "free" }`). **Test-mode webhooks do not create missing `users/{uid}` documents** (`handleTestEvent` sets `createUidDocIfMissing: false`; only live grant events create a missing doc for an existing Firebase Auth user).
2. Add `$uid` to `CREEM_TEST_GRANT_UIDS` in Vercel and **redeploy**.

### Step 7: Test the three billing endpoints from PowerShell

Set your deployed base URL and auth header:

```powershell
$baseUrl = "https://<YOUR_VERCEL_DOMAIN>"
$headers = @{ Authorization = "Bearer $idToken" }
```

#### 7a. `POST /api/create-checkout`

Valid `plan` values in `api/billing.js`: `"monthly"`, `"yearly"`, or `"lifetime"`.

```powershell
$checkout = Invoke-RestMethod -Method Post `
  -Uri "$baseUrl/api/create-checkout" `
  -Headers $headers `
  -ContentType "application/json" `
  -Body (@{ plan = "monthly" } | ConvertTo-Json)

$checkout
# Expected: @{ checkout_url = "https://..." }
```

**Check in Firestore:**
- A new document appears in `pendingCheckouts/req_<32 hex chars>` with `requestId`, `uid` (matches `$uid`), `plan`, `productId`, `checkoutId`, and `createdAt`.
- If you complete the returned `checkout_url` in Creem Test Mode, Creem sends webhook(s) to `/api/webhook`.
  - If `CREEM_TEST_GRANT_UIDS` is **empty**: check `creem_test_events/<eventId>` (`outcome: "dry_run"`, `emailDomain` only, no raw email); `users/{uid}` stays unchanged.
  - If `CREEM_TEST_GRANT_UIDS` **contains `$uid`**: check `creem_test_events/<eventId>` (`outcome: "applied"`) and `users/{uid}` (`plan: "pro"`, `planSource: "creem_test"`, `billingMode: "test"`, `creemCustomerId`, `creemSubscriptionId` or `creemOrderId`, `creemEventAt`, `creemLastEventId`).

#### 7b. `GET /api/billing-status`

```powershell
Invoke-RestMethod -Method Get `
  -Uri "$baseUrl/api/billing-status" `
  -Headers $headers
# Expected shape:
# @{ plan = "free"|"pro"; status = ...; billingCycle = ...; cancelAtPeriodEnd = $false|$true; endsAt = ... }
```

**Check in Firestore:**
- No write occurs for free, active, lifetime, or future-dated cancelled accounts.
- If `users/{uid}` has `billingProvider: "creem"`, `plan: "pro"`, `status: "cancelled"`, and `endsAt` in the past (and `planSource` is not `"manual_override"`), this call updates `users/{uid}` to `plan: "free"`, `status: "expired"`, `cancelAtPeriodEnd: false`, `renewsAt: null`, `downgradeReason: "creem:cancelled_period_ended"`, `planUpdatedAt`.

#### 7c. `POST /api/portal-link`

```powershell
Invoke-RestMethod -Method Post `
  -Uri "$baseUrl/api/portal-link" `
  -Headers $headers
# Expected: @{ customer_portal_link = "https://..." }
```

**Check in Firestore:**
- Read-only on `users/{uid}` (reads `creemCustomerId`). No documents are written.
- Requires `users/{uid}.creemCustomerId` to have been set by a webhook first (otherwise returns `404`).

### Step 8: What to check in Firestore for live webhooks (`CREEM_EXPECTED_MODE=prod`)

- `users/{uid}` — updated atomically with `plan`, `planSource: "creem"`, `billingProvider: "creem"`, `billingMode: "prod"`, `status`, `billingCycle`, `creemEventAt`, `creemLastEventId`, and Creem IDs (`creemCustomerId`, `creemSubscriptionId`, `creemOrderId`, `creemProductId`).
- `creem_processed_events/{eventId}` — written in the **same transaction** with `eventId`, `eventType`, `mode`, `processedAt`, `eventAt`, `applied` (`true`/`false`), and `outcomes`.
- `creem_unmatched_events/{eventId}` — only populated if a live grant event matches no user (no email/PII stored; not written to `creem_processed_events`).

---

## Common Errors & Fixes (from code)

| Endpoint | Status | Exact Response Body | Cause & Fix |
| :--- | :---: | :--- | :--- |
| `billing.js` | `403` | `{"error":"Origin not allowed"}` | Browser `Origin` header is not in `ALLOWED_ORIGINS`. Add the exact origin (scheme + host + port, no trailing slash) and redeploy. |
| `billing.js` | `401` | `{"error":"Authentication required"}` | Missing/malformed `Authorization: Bearer <idToken>` header, or expired Firebase ID token. Re-run `signInWithPassword`. |
| `billing.js` / `webhook.js` | `500` | `Server configuration error` | `FIREBASE_SERVICE_ACCOUNT` is missing or invalid JSON. Re-run `scripts/minify-service-account.mjs`, update Vercel env var, and redeploy. |
| `create-checkout` | `503` | `{"error":"Creem checkout is not configured"}` | One or more of `CREEM_API_KEY`, `CREEM_API_BASE` (must start with `https://`), or `CREEM_SUCCESS_URL` (must start with `https://`) is missing or invalid. |
| `create-checkout` | `400` | `{"error":"Invalid plan"}` | `plan` must be `"monthly"`, `"yearly"`, or `"lifetime"`. |
| `create-checkout` | `503` | `{"error":"Product ID for plan \"...\" is not configured"}` | The corresponding `CREEM_PRODUCT_MONTHLY`, `CREEM_PRODUCT_YEARLY`, or `CREEM_PRODUCT_LIFETIME` env var is empty. |
| `create-checkout` | `409` | `{"error":"An active subscription or lifetime plan already exists for this account."}` | `users/{uid}` already has `effectivePlan === 'pro'` and status `lifetime`, `active`, `on_trial`, or `past_due`. |
| `create-checkout` | `400` | `{"error":"Account email is required to start checkout"}` | Neither the Firebase ID token nor `users/{uid}` contains an email address. |
| `create-checkout` / `portal-link` | `502` | `{"error":"Failed to create checkout session"}` / `{"error":"Failed to create customer portal link"}` | Creem API returned non-2xx, timed out (10s), or omitted an `https://` URL. Check `CREEM_API_KEY`, `CREEM_API_BASE`, and product/customer IDs match Test vs Prod mode. |
| `portal-link` | `503` | `{"error":"Creem billing portal is not configured"}` | `CREEM_API_KEY` or `CREEM_API_BASE` is missing or invalid. |
| `portal-link` | `404` | `{"error":"No Creem billing account found for this user."}` | `users/{uid}.creemCustomerId` is not set yet (no completed webhook has applied to this user). |
| `webhook.js` | `405` | `Method not allowed` | Webhook only accepts `POST`. |
| `webhook.js` | `503` | `Creem webhook not configured` | `CREEM_WEBHOOK_SECRET` or `CREEM_EXPECTED_MODE` (`test` or `prod`) is missing/invalid. |
| `webhook.js` | `503` | `Creem webhook API not configured` | `CREEM_API_KEY` or `CREEM_API_BASE` is missing/invalid when handling a `subscription.*` event. |
| `webhook.js` | `401` | `Invalid signature` | Missing or wrong `creem-signature` HMAC-SHA256 header. Confirm `CREEM_WEBHOOK_SECRET` matches the Creem endpoint secret and no middleware modified the raw body. |
| `webhook.js` | `400` | `{"error":"mode_mismatch"}` | Payload `mode` (`test`/`prod`) does not match `CREEM_EXPECTED_MODE`. |
| `webhook.js` | `500` | `Internal error` | Unexpected Firestore/transaction error or `GET /v1/subscriptions?subscription_id={id}` failure/timeout (5s). Nothing is changed and the event is not marked processed so Creem retries. Check Vercel function logs (upstream HTTP status is logged without keys or personal data). |

---

## Running Automated Tests

```powershell
npm test
```

**Important:** All included tests (`scripts/test-creem-webhook.js` and `scripts/test-billing-endpoints.js`) use **in-memory mocks** for Firestore, Firebase Auth, and `fetch`. They verify handler logic, HMAC signatures, CORS allowlisting, transaction rollback/retry behavior, replay/out-of-order/concurrency handling, unmatched-event handling, and lifecycle transitions—they do **not** run against live Creem APIs, live Firebase services, or deployed Firestore rules.

## Unverified Items

- Exact Firebase Console and Creem Test Mode dashboard UI labels/navigation.
- Live behavior of Creem API endpoints (`/v1/checkouts`, `/v1/customers/billing`), Vercel deployments, and published `firestore.rules` (only mock-based tests were executed here).

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Hamayl Shahbaz.

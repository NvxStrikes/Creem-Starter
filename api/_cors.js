/**
 * Env-driven CORS helper (no wildcard '*').
 * Set ALLOWED_ORIGINS as a comma-separated list, e.g.:
 *   ALLOWED_ORIGINS=https://app.example.com,http://localhost:3000
 */
export function parseAllowedOrigins(env = process.env) {
  return new Set(
    String(env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );
}

/**
 * Applies CORS headers if the request Origin is in ALLOWED_ORIGINS.
 * Returns { allowed: boolean, origin: string | null }.
 * Requests without an Origin header (e.g. server-to-server) are allowed without ACAO header.
 */
export function applyCors(req, res, { methods = 'GET, POST, OPTIONS', env = process.env } = {}) {
  const rawOrigin = req.headers?.origin || req.headers?.Origin || '';
  const origin = String(rawOrigin).trim().replace(/\/+$/, '');
  const allowedOrigins = parseAllowedOrigins(env);

  res.setHeader('Vary', 'Origin');

  if (!origin) {
    return { allowed: true, origin: null };
  }

  if (!allowedOrigins.has(origin)) {
    return { allowed: false, origin };
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  return { allowed: true, origin };
}

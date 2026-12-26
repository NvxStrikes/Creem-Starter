export function normalizeEmail(value) {
  return String(value || '').normalize('NFKC').trim().toLowerCase();
}

import fs from 'fs';

// Zero-dependency helper: converts a Firebase service account JSON file to a
// single-line JSON string on stdout (suitable for Vercel's FIREBASE_SERVICE_ACCOUNT env var).
//
// Usage (Windows PowerShell):
//   node scripts/minify-service-account.mjs C:\path\to\service-account.json | Set-Clipboard
//
// Do NOT commit the JSON file or paste its output into git.

const filePath = process.argv[2];
if (!filePath) {
  console.error('Usage: node scripts/minify-service-account.mjs <path-to-service-account.json>');
  process.exit(1);
}

let parsed;
try {
  const raw = fs.readFileSync(filePath, 'utf8');
  parsed = JSON.parse(raw);
} catch (err) {
  console.error('Failed to read or parse JSON file:', err.message);
  process.exit(1);
}

for (const key of ['type', 'project_id', 'private_key', 'client_email']) {
  if (!parsed?.[key] || typeof parsed[key] !== 'string') {
    console.error(`Missing or invalid required service account field: ${key}`);
    process.exit(1);
  }
}

process.stdout.write(JSON.stringify(parsed));

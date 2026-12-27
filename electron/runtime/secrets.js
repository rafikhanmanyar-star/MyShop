// WP-03: secrets are generated on this PC at provisioning (never in the repo or in resources/) and written once to
// %ProgramData%\MyShop\config\.env. An existing value is never overwritten, so re-provisioning (repair, upgrade) keeps
// the shop's database password and sign-in secret.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const randomSecret = (bytes = 48) => crypto.randomBytes(bytes).toString('base64url');

function readEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

/** Adds the missing keys (from `defaults`, values or functions) and returns the full set. Never changes existing ones. */
function ensureEnv(file, defaults) {
  const current = readEnv(file);
  const added = {};
  for (const [k, v] of Object.entries(defaults)) {
    if (current[k] === undefined || current[k] === '') added[k] = typeof v === 'function' ? v(current) : v;
  }
  if (Object.keys(added).length) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = Object.entries(added).map(([k, v]) => `${k}=${v}`);
    const prefix = fs.existsSync(file) && !fs.readFileSync(file, 'utf8').endsWith('\n') ? '\n' : '';
    fs.appendFileSync(file, prefix + lines.join('\n') + '\n', { encoding: 'utf8' });
  }
  return { ...current, ...added, __added: Object.keys(added) };
}

module.exports = { randomSecret, readEnv, ensureEnv };

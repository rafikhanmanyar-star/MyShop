// node --test scripts/check-secrets.test.mjs — the fake secrets are assembled at runtime so this file never trips the scanner itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mask, scanText } from './check-secrets.mjs';

const j = (...p) => p.join('');
const fakePw = j('Zq8', 'vKpL', '2mWx', 'N4rT', '9yB');

test('finds a password inside a Postgres URL and never returns it', () => {
  const hits = scanText(j('DATABASE_URL=post', 'gresql://shop_user:', fakePw, '@dpg-abc-a.oregon-postgres.render.com/shop'), '.env.example');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, 'postgres-url-password');
  assert.ok(!hits[0].preview.includes(fakePw));
  assert.match(hits[0].preview, /^Zq8…9yB|^Zq8…yB/);
});

test('ignores placeholders and env references', () => {
  for (const line of [
    j('DATABASE_URL=post', 'gresql://USER:PASSWORD@HOST/DBNAME'),
    j('url = `post', 'gresql://${user}:${pass}@${host}/db`'),
    j('JWT', '_SECRET=change-me'),
    j('JWT', '_SECRET=${JWT_SECRET}'),
    j('const key = import.meta.env.VITE_', 'API_KEY'),
  ]) {
    assert.deepEqual(scanText(line, 'x.ts'), [], line);
  }
});

test('finds JWT secrets, API keys and private keys', () => {
  assert.equal(scanText(j('JWT', '_SECRET=', fakePw, 'extra1234'), 'server/.env')[0].rule, 'jwt-secret');
  assert.equal(scanText(j('key: "AI', 'za', 'SyA1234567890abcdefghijklmnopqrstuv"'), 'a.js')[0].rule, 'google-api-key');
  assert.equal(scanText(j('-----BEGIN RSA ', 'PRIVATE KEY-----'), 'id_rsa')[0].rule, 'private-key-block');
});

test('an inline allow marker and binary paths are skipped', () => {
  assert.deepEqual(scanText(j('JWT', '_SECRET=', fakePw, 'extra1234 // secret-scan: allow'), 'a.ts'), []);
  assert.deepEqual(scanText('anything', 'logo.png'), []);
});

test('mask keeps only 3 + 2 characters', () => {
  assert.equal(mask('abcdefghij'), 'abc…ij (10 chars)');
  assert.equal(mask('abc'), '***');
});

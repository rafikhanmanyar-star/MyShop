import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { request, type Server } from 'node:http';
import { once } from 'node:events';
import { generateKeyPair, exportJWK, SignJWT, type JWTPayload } from 'jose';
import { cloudRouting } from './cloudRouting.js';
import { platformJwtMiddleware } from './platformAdminMiddleware.js';

const control = 'control.example.test';
const api = 'api.example.test';
const issuer = 'https://example.cloudflareaccess.com';
const audience = 'a'.repeat(64);
const config = {
  MYSHOP_CONTROL_HOST: control, MYSHOP_API_HOST: api,
  CF_ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com', CF_ACCESS_AUD: audience,
  CORS_ORIGIN: 'https://pos.example.test',
};
let pair: Awaited<ReturnType<typeof generateKeyPair>>;
let server: Server;
let port: number;
let keys: object;

beforeAll(async () => {
  pair = await generateKeyPair('RS256');
  keys = { keys: [{ ...await exportJWK(pair.publicKey), kid: 'key1', alg: 'RS256' }] };
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
});
async function token(overrides: JWTPayload = {}, key = pair.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer, aud: [audience], exp: now + 120, iat: now, type: 'app',
    email: 'owner@example.test', sub: 'owner', ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: 'key1' }).sign(key);
}

async function start(extra = {}) {
  vi.stubEnv('PLATFORM_ADMIN_SECRET', 'test-only');
  vi.stubGlobal('fetch', async (url: URL) => {
    if (String(url) !== issuer + '/cdn-cgi/access/certs') throw new Error('Unexpected key URL');
    return Response.json(keys);
  });
  const app = express();
  app.use(cloudRouting({ ...config, ...extra })!);
  app.use('/api/platform/tenants', platformJwtMiddleware);
  // A sentinel success means the routing middleware allowed the request through.
  app.use((_req, res) => { res.sendStatus(204); });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  port = address.port;
}
function call(host: string, path: string, assertion = '', method = 'GET', extra = {}) {
  return new Promise<number>((resolve, reject) => {
    const r = request({ hostname: '127.0.0.1', port, path, method, agent: false,
      headers: { Host: host, 'Cf-Access-Jwt-Assertion': assertion, ...extra },
    }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode!));
    });
    r.on('error', reject);
    r.end();
  });
}

describe('Cloud host separation', () => {
  it('keeps local development working and rejects incomplete production settings', () => {
    expect(cloudRouting({})).toBeUndefined();
    expect(() => cloudRouting({ NODE_ENV: 'production' })).toThrow();
    expect(() => cloudRouting({ MYSHOP_API_HOST: api })).toThrow();
    expect(() => cloudRouting({ ...config, MYSHOP_API_HOST: control })).toThrow();
    expect(() => cloudRouting({ ...config, CF_ACCESS_TEAM_DOMAIN: 'invalid.example.test' })).toThrow();
    expect(() => cloudRouting({ ...config, CF_ACCESS_AUD: '' })).toThrow();
    expect(() => cloudRouting({ ...config, MYSHOP_API_MODE: 'typo' })).toThrow();
  });
  it('defaults to health checks on the API and internal aliases', async () => {
    await start();
    for (const host of [api, 'localhost:3000', 'internal_backend']) {
      expect(await call(host, '/api/health')).toBe(204);
      expect(await call(host, '/api/health', '', 'POST')).toBe(404);
      expect(await call(host, '/api/auth/organizations')).toBe(404);
      expect(await call(host, '/api/shop/products')).toBe(404);
    }
  });
  it('requires the Access assertion and then the application session', async () => {
    await start();
    const valid = await token();
    expect(await call(control, '/')).toBe(403);
    expect(await call(control, '/', valid)).toBe(302);
    expect(await call(control + ':443', '/platform-admin/', valid)).toBe(204);
    expect(await call(control, '/api/platform/auth/login', valid, 'POST')).toBe(204);
    expect(await call(control, '/api/platform/tenants', valid)).toBe(401);
    expect(await call(control, '/api/platform/tenants', valid, 'GET', { 'X-Platform-Admin-Secret': 'test-only' })).toBe(401);
    expect(await call(control, '/api/health', valid)).toBe(404);
    expect(await call(control, '/api/shop/products', valid)).toBe(404);
    expect(await call(control, '/api/platform/auth/login', valid, 'POST', { Origin: 'https://pos.example.test' })).toBe(403);
  });
  it('denies invalid signatures, application, identity, timing or issuer', async () => {
    await start();
    const other = await generateKeyPair('RS256');
    for (const bad of ['invalid', await token({}, other.privateKey), await token({ aud: 'other' }),
      await token({ iss: 'https://other.cloudflareaccess.com' }), await token({ exp: 1 }),
      await token({ exp: undefined }), await token({ email: undefined }), await token({ type: 'org' })]) {
      expect(await call(control, '/platform-admin/', bad)).toBe(403);
    }
  });
  it('keeps control unavailable when signing keys cannot be retrieved', async () => {
    await start();
    vi.stubGlobal('fetch', async () => { throw new Error('Offline'); });
    expect(await call(control, '/platform-admin/', await token())).toBe(403);
    expect(await call(api, '/api/health')).toBe(204);
  });
  it('keeps control routes off every other host even after enabling clients', async () => {
    await start({ MYSHOP_API_MODE: 'clients' });
    const valid = await token();
    for (const host of [api, 'unknown.example.test', 'localhost:3000']) {
      for (const path of ['/platform-admin/', '/platform-admin/companies.html', '/platform-admin/index.html',
        '/api/platform/tenants', '/api/platform/auth/login', '/API/Platform/auth/login', '/api/test']) {
        for (const method of ['GET', 'POST', 'OPTIONS']) {
          expect(await call(host, path, valid, method, { 'X-Forwarded-Host': control })).toBe(404);
        }
      }
    }
  });
  it('only opens selected client routes on the specified API host', async () => {
    await start({ MYSHOP_API_MODE: 'clients' });
    for (const path of ['/api/auth/login', '/api/shop/products', '/api/mobile/items',
      '/api/rider/orders', '/uploads/image.jpg', '/api/app-version']) {
      expect(await call(api, path)).toBe(204);
      expect(await call('unrelated.example.test', path)).toBe(404);
    }
    expect(await call(api, '/api/shop-test')).toBe(404);
    expect(await call(api, '/api/auth/login', '', 'POST', { Origin: 'https://pos.example.test' })).toBe(204);
    expect(await call(api, '/api/auth/login', '', 'POST', { Origin: 'https://unrelated.example.test' })).toBe(403);
  });
});

import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
vi.mock('../../services/categories/categoryService.js', () => ({
  getCategoryService: () =>
    new Proxy(
      {},
      {
        get: (_t, name: string) => async () => {
          calls.push(name);
          return name === 'list' ? [] : { ok: true };
        },
      }
    ),
}));

let server: Server;
let base = '';

beforeAll(async () => {
  const { default: categoriesRoutes } = await import('./categories.js');
  const app = express();
  app.use(express.json());
  // Stand-in for tenantMiddleware: role + tenant from headers.
  app.use((req: any, _res, next) => {
    req.user = { role: req.header('x-role') };
    req.tenantId = 'tenant-1';
    next();
  });
  app.use('/api/shop/categories', categoriesRoutes);
  server = await new Promise<Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shop/categories`;
});

afterAll(() => new Promise((r) => server.close(r)));

const send = (method: string, path: string, role: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { 'x-role': role, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });

const writes: [string, string, unknown?][] = [
  ['POST', '/', { name: 'Baby care' }],
  ['PUT', '/c1', { name: 'Renamed' }],
  ['PUT', '/c1', { parentId: 'c2' }],
  ['POST', '/c1/merge', { intoId: 'c2' }],
  ['POST', '/c1/archive', { moveItemsTo: 'uncategorised' }],
  ['POST', '/c1/restore'],
  ['POST', '/assign', { productIds: ['p1'], categoryId: 'c2' }],
  ['DELETE', '/c1'],
];

describe('category permissions (owner decision 2, all editions)', () => {
  it.each(['accountant', 'pos_cashier'])('%s can read categories', async (role) => {
    expect((await send('GET', '/', role)).status).toBe(200);
    expect((await send('GET', '/overview', role)).status).toBe(200);
  });

  it.each(['accountant', 'pos_cashier'])('%s cannot create, rename, move, merge, archive, restore, assign or delete', async (role) => {
    for (const [method, path, body] of writes) {
      const res = await send(method, path, role, body);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('admin can perform every write', async () => {
    for (const [method, path, body] of writes) {
      const res = await send(method, path, 'admin', body);
      expect(res.status, `${method} ${path}`).toBeLessThan(300);
    }
    expect(calls).toEqual(expect.arrayContaining(['create', 'update', 'merge', 'archive', 'restore', 'assign', 'remove']));
  });

  it('stats are for owner and accountant only', async () => {
    expect((await send('GET', '/c1/stats', 'accountant')).status).toBe(200);
    expect((await send('GET', '/c1/stats', 'pos_cashier')).status).toBe(403);
  });
});

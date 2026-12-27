/**
 * Owner decision 2026-09-28: whole-database backup and restore are unavailable to Cloud shop users (404), and that
 * must not disable any authorised, tenant-scoped export: Data import / export (Excel, built from the shop's own
 * lists) and the queued report exports. Real PostgreSQL, Cloud edition, two shops in the test's own database.
 * Needs TEST_DATABASE_URL (a server where the test may CREATE DATABASE).
 */
import pg from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const dbName = `cloud_exports_${Date.now()}`;

describe.skipIf(!url)('Cloud: no whole-database backup/restore; tenant exports keep working (real PostgreSQL)', () => {
  let server: Server;
  let base = '';
  let admin: pg.Client;
  let A = '';
  let B = '';
  let cwd = '';
  const saved = { ...process.env };
  const savedCwd = process.cwd();
  const call = async (token: string, method: string, p: string, body?: unknown) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* file download */ }
    return { status: r.status, body: json, text };
  };
  const register = async (name: string) => {
    const r = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, email: `${name.toLowerCase()}@example.invalid`, username: `${name.toLowerCase()}-owner`, password: 'owner-pass-123', companyName: name }) });
    expect(r.status).toBeLessThan(300);
    return (await r.json()).token as string;
  };

  beforeAll(async () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    u.pathname = `/${dbName}`;
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-exports-'));
    process.chdir(cwd); // report export files are written under the working directory
    Object.assign(process.env, { DATABASE_URL: u.toString(), MYSHOP_EDITION: 'cloud' });
    process.env.JWT_SECRET = randomBytes(24).toString('hex'); // random per run; secret-scan: allow
    delete process.env.BACKUP_DIR;
    const { runMigrations } = await import('../../scripts/run-migrations.js');
    await runMigrations();
    const { createApp } = await import('../../api/app.js');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    A = await register('Alpha');
    B = await register('Bravo');
  }, 180_000);

  afterAll(async () => {
    server?.close();
    process.chdir(savedCwd);
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    fs.rmSync(cwd, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }, 60_000);

  it('whole-database backup and restore: 404 for a Cloud shop owner, and nothing is written', async () => {
    for (const [m, p, body] of [
      ['GET', '/api/shop/data/backups'], ['POST', '/api/shop/data/backups'], ['GET', '/api/shop/data/backups/status'],
      ['GET', '/api/shop/data/backups/settings'], ['PUT', '/api/shop/data/backups/settings', { dailyTime: '23:30' }],
      ['POST', '/api/shop/data/backups/restore', { filename: 'x.dump', shopName: 'Alpha', password: 'owner-pass-123' }],
    ] as [string, string, unknown?][]) {
      expect((await call(A, m, p, body)).status, `${m} ${p}`).toBe(404);
    }
    expect(fs.existsSync(path.join(cwd, 'backups'))).toBe(false);
  });

  it('Data import (owner, Excel rows) works and stays in the importing shop', async () => {
    const r = await call(A, 'POST', '/api/shop/data/import/skus', { rows: [{ Name: 'Alpha Tea', SKU: 'A-TEA', 'Retail Price': 120, 'Cost Price': 80 }] });
    expect(r.status).toBe(200);
    const aProducts = (await call(A, 'GET', '/api/shop/products')).body;
    const bProducts = (await call(B, 'GET', '/api/shop/products')).body;
    const list = (x: any) => (Array.isArray(x) ? x : x?.data ?? x?.products ?? []);
    expect(list(aProducts).some((p: any) => p.sku === 'A-TEA')).toBe(true);
    expect(list(bProducts).some((p: any) => p.sku === 'A-TEA')).toBe(false);
  });

  it('Data export sources (items, stock) answer for the shop itself only', async () => {
    const inv = await call(A, 'GET', '/api/shop/inventory');
    expect(inv.status).toBe(200);
    const invB = await call(B, 'GET', '/api/shop/inventory');
    expect(JSON.stringify(invB.body)).not.toContain('A-TEA');
  });

  it('queued report export: created, processed and downloaded by its own shop; invisible to another shop', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const q = await call(A, 'POST', '/api/shop/reports/exports', { format: 'csv', reportCategory: 'sales', reportSlug: 'daily-sales-report', from: today, to: today });
    expect(q.status).toBe(202);
    const id = q.body.id ?? q.body.jobId;
    expect(id).toBeTruthy();
    const { processOneReportExportJob } = await import('../reporting/reportExportWorker.js');
    await processOneReportExportJob();
    const st = await call(A, 'GET', `/api/shop/reports/exports/${id}`);
    expect(st.status).toBe(200);
    expect(st.body.status, st.body.errorMessage).toBe('completed');
    const dl = await call(A, 'GET', `/api/shop/reports/exports/${id}/download`);
    expect(dl.status).toBe(200);
    expect(dl.text.length).toBeGreaterThan(0);
    expect((await call(B, 'GET', `/api/shop/reports/exports/${id}`)).status).toBe(404);
    expect((await call(B, 'GET', `/api/shop/reports/exports/${id}/download`)).status).toBe(404);
  }, 60_000);
});

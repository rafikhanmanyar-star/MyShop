// Run after npm run build with node --test scripts/test-cloud-auth.mjs.
// Exercise the built auth code with a fake query boundary. No live connections.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.DATABASE_URL = 'postgres://localhost.invalid/unused';
const { getDatabaseService } = await import('../dist/services/databaseService.js');
const db = getDatabaseService();
const { getCurrentTenantId: scope } = await import('../dist/services/tenantContext.js');
const { AuthService } = await import('../dist/services/authService.js');
const { tenantMiddleware } = await import('../dist/middleware/tenantMiddleware.js');
const { mobileAuthMiddleware } = await import('../dist/middleware/mobileMiddleware.js');
const { riderAuthMiddleware } = await import('../dist/middleware/riderMiddleware.js');
const { RiderAuthService } = await import('../dist/services/riderAuthService.js');
const { resolveTenantFromShopSlug } = await import('../dist/services/tenantResolver.js');
const password = randomBytes(16).toString('hex');
const hash = await bcrypt.hash(password, 4);
const shops = [{ id: 'one', slug: 'north' }, { id: 'two', slug: 'south' }];
const sessions = new Map();
const auth = new AuthService();
const credentials = { username: 'shared', password };

db.query = async (sql, args = []) => {
  await new Promise(resolve => setImmediate(resolve));
  if (sql.includes('FROM tenants')) {
    if (!args.length) return shops;
    return shops.filter(s => s.id === args[0] || s.slug === args[0]);
  }
  const id = scope();
  if (!id) throw new Error('Unscoped query');
  if (sql.includes('LEFT JOIN user_sessions')) {
    assert.equal(args[2], id);
    const user = 'user-' + id;
    return [{ is_active: true, user_tenant_id: id,
      session_user_id: sessions.get(id) === args[1] ? user : null, expires_at: Date.now() + 60000 }];
  }
  if (sql.includes('FROM users')) {
    assert.deepEqual(args, ['shared', id]);
    assert.match(sql, /tenant_id = \$2/);
    return [{ id: 'user-' + id, username: 'shared', password: hash, role: 'admin',
      tenant_id: id, is_active: true }];
  }
  if (sql.includes('DELETE FROM user_sessions')) {
    assert.equal(args[1], id);
    if (sessions.get(id) !== args[2]) return [];
    sessions.delete(id);
    return [{ id: 'removed' }];
  }
  if (sql.includes('FROM shop_branches')) {
    assert.equal(id, args[0]);
    return [{ id: 'branch-' + id }];
  }
  if (sql.includes('FROM shop_terminals')) return [{ id: 't-' + id }];
  if (sql.includes('SELECT pos_terminal_id FROM user_sessions')) return [];
  if (sql.includes('FROM riders')) {
    assert.equal(id, 'one');
    return [{ id: 'r1', phone_number: '555', password_hash: hash, is_active: true }];
  }
  if (sql.includes('FROM mobile_customers')) {
    assert.equal(id, args[1]);
    return [{ id: args[0], is_blocked: false }];
  }
  throw new Error('Unexpected query ' + sql);
};
db.execute = async (sql, args) => {
  const id = scope();
  assert.ok(id);
  if (sql.includes('INSERT INTO user_sessions')) {
    assert.equal(id, args[2]);
    sessions.set(id, args[3]);
  } else {
    assert.ok(args.includes(id));
  }
};
db.transaction = async callback => {
  assert.ok(scope());
  return callback(db);
};

async function request(middleware, token, tenantId) {
  const res = Object.assign(new EventEmitter(), {
    status(n) { this.statusCode = n; return this; },
    json(body) { this.body = body; this.emit('finish'); return this; },
  });
  await middleware(db)({ headers: { authorization: 'Bearer ' + token }, tenantId }, res, () => {
    res.calledWith = scope();
    res.emit('finish');
  });
  assert.equal(scope(), undefined);
  return res;
}

test('requires a company for multiple shops and rejects unknown or incorrect credentials', async () => {
  await assert.rejects(auth.login(credentials), /Select your company/);
  await assert.rejects(auth.login({ ...credentials, orgId: 'missing' }), /Invalid username/);
  await assert.rejects(auth.login({ ...credentials, orgId: 'one', password: 'wrong' }), /Invalid username/);
  assert.equal(sessions.size, 0);
});

test('concurrent logins with the same username stay scoped to the selected ID or slug', async () => {
  const results = await Promise.all(['one','south'].map(orgId => auth.login({ ...credentials, orgId })));
  assert.deepEqual(results.map(r => r.tenantId), ['one','two']);
  for (const r of results) {
    assert.equal((await request(tenantMiddleware, r.token)).calledWith, r.tenantId);
  }
});

test('a replaced token cannot take over or log out a newer session', async () => {
  const { token: old } = await auth.login({ ...credentials, orgId: 'one' });
  const { token } = await auth.login({ ...credentials, orgId: 'one' });
  assert.notEqual(old, token);
  assert.equal((await request(tenantMiddleware, old)).statusCode, 401);
  await auth.logout('user-one', 'one', old);
  assert.equal(sessions.get('one'), token);
  await auth.logout('user-one', 'one', token);
  assert.equal((await request(tenantMiddleware, token)).statusCode, 401);
  assert.equal(sessions.has('one'), false);
});

test('customer session is bound to the verified shop and cannot authorize a POS request', async () => {
  const token = jwt.sign({ type: 'mobile_customer', customerId: 'c1', tenantId: 'one' }, process.env.JWT_SECRET);
  assert.equal((await request(mobileAuthMiddleware, token)).calledWith, 'one');
  assert.equal((await request(mobileAuthMiddleware, token, 'two')).statusCode, 403);
  assert.equal((await request(tenantMiddleware, token)).statusCode, 401);
});

test('shop slug, rider login and rider session share the same tenant', async () => {
  assert.equal((await resolveTenantFromShopSlug(db, 'north')).branchId, 'branch-one');
  const { token } = await new RiderAuthService().login('north', '555', password);
  assert.equal((await request(riderAuthMiddleware, token)).calledWith, 'one');
  assert.equal((await request(riderAuthMiddleware, token, 'two')).statusCode, 403);
});

test('single company POS fallback chooses a terminal in the same company', async () => {
  const second = shops.pop();
  try {
    const result = await auth.login({ ...credentials, posClient: true });
    assert.equal(result.tenantId, 'one');
    assert.equal(result.posTerminalId, 't-one');
  } finally {
    shops.push(second);
  }
});

test('an inactive or missing account never starts a new session', async () => {
  const original = db.query;
  const before = new Map(sessions);
  try {
    for (const rows of [[], [{ tenant_id: 'one', is_active: false, password: hash }]]) {
      db.query = (sql, args) => sql.includes('FROM users') ? Promise.resolve(rows) : original(sql, args);
      await assert.rejects(auth.login({ ...credentials, orgId: 'one' }), /Invalid username/);
    }
    assert.deepEqual(sessions, before);
  } finally {
    db.query = original;
  }
});

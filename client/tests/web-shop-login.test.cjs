// From client/ with Playwright and Chromium installed:
// VITE_SHOP_CODE_LOGIN=true VITE_API_URL=https://api.example.test/api npm run build
// node --test tests/web-shop-login.test.cjs
// Test only local production assets. Intercept all network traffic with synthetic data.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const dist = join(__dirname, '../dist');
const origin = 'https://web.example.test';
const api = 'https://api.example.test';
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
});
after(async () => { await browser?.close(); });

async function open(t, { query = '', desktop = false, stale = false, mobile = false } = {}) {
  const page = await browser.newPage({
    serviceWorkers: 'block',
    viewport: mobile ? { width: 375, height: 720 } : { width: 1440, height: 900 },
  });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const requests = [];
  await page.addInitScript(({ desktop, stale }) => {
    if (desktop) window.electronAPI = {};
    if (stale) {
      localStorage.setItem('app_org_id', 'old-shop');
      localStorage.setItem('app_branch_id', 'old-branch');
      localStorage.setItem('tenant_id', 'old-shop');
      localStorage.setItem('auth_token', 'expired');
    }
  }, { desktop, stale });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (url.origin === origin && !path.startsWith('/api/')) {
      return route.fulfill({ path: join(dist, path === '/' ? 'index.html' : path) });
    }
    if (!path.startsWith('/api/')) return route.abort();
    const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, GET',
      'Access-Control-Allow-Headers': 'content-type, authorization, x-org-id, x-branch-id' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    requests.push(req);
    if (process.env.TRACE_PATHS) console.log(req.method(), path);
    if (path === '/api/auth/login') {
      const { username } = req.postDataJSON();
      if (username === 'incomplete') return route.fulfill({ headers, json: {} });
      if (username !== 'tester') return route.fulfill({ headers, status: 401, json: { error: 'Rejected' } });
      return route.fulfill({ headers, json: {
        username, userId: 'user-1', role: 'admin', name: 'Sample User',
        tenantId: 'tenant-1', token: 'sample-session',
      } });
    }
    if (path === '/api/auth/organizations') return route.fulfill({ headers, json: [] });
    if (path === '/api/auth/logout') return route.fulfill({ headers, json: { success: true } });
    // Simulate the test route while dashboard endpoints remain closed.
    return route.fulfill({ headers, status: 403, json: { error: 'Restricted' } });
  });
  await page.goto(origin + '/' + query);
  await page.getByLabel('Username', { exact: true }).waitFor();
  return { page, requests, code: page.getByLabel('Shop code'), submit: page.getByRole('button', { name: 'Sign In' }) };
}

test('web login has no directory, lookup or registration and fits a narrow display', async t => {
  const { page, requests, code } = await open(t, { mobile: true, query: '?org=Demo-Store&branch=demo' });
  assert.equal(await code.inputValue(), 'demo-store');
  assert.equal(await page.getByText('Create one').count(), 0);
  assert.equal(await page.locator('select').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.evaluate(() => localStorage.getItem('app_org_id')), null);
  assert.equal(requests.length, 0);
});

test('blank and malformed codes cannot submit credentials', async t => {
  const { page, requests, code, submit } = await open(t, { stale: true });
  assert.equal(await code.inputValue(), '');
  await page.getByLabel('Username').fill('tester');
  await page.getByLabel('Password', { exact: true }).fill('fixture');
  await submit.click();
  assert.equal(await code.evaluate(field => field.validity.valueMissing), true);
  for (const invalid of ['   ', 'a--b', 'two words', 'a'.repeat(49)]) {
    await code.fill(invalid);
    await submit.click();
    assert.match(await page.getByRole('alert').innerText(), /shop code/);
  }
  assert.equal(requests.length, 0);
});

test('login sends the edited code without stale context and rejects invalid responses', async t => {
  const { page, requests, code, submit } = await open(t, { query: '?org_id=other-store', stale: true });
  assert.equal(await code.inputValue(), 'other-store');
  await code.fill('  Sample-Store  ');
  await page.getByLabel('Username').fill('rejected');
  await page.getByLabel('Password', { exact: true }).fill('fixture');
  await submit.click();
  await page.getByText('Check your shop code, username and password.').waitFor();
  assert.equal(requests.length, 1);
  const [login] = requests;
  assert.equal(login.url(), api + '/api/auth/login');
  assert.equal(login.method(), 'POST');
  assert.deepEqual(login.postDataJSON(), {
    username: 'rejected', password: 'fixture', org_id: 'sample-store', pos_client: false,
  });
  for (const header of ['authorization', 'x-org-id', 'x-branch-id']) assert.equal(login.headers()[header], undefined);
  await page.getByLabel('Username').fill('incomplete');
  await submit.click();
  await page.getByText(/incomplete sign-in/).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('app_org_id')), 'old-shop');
});

test('uses authenticated tenant, drops stale branch and logs out even with dashboard APIs blocked', async t => {
  const { page, requests, code, submit } = await open(t, { stale: true });
  await code.fill('sample-store');
  await page.getByLabel('Username').fill('tester');
  await page.getByLabel('Password', { exact: true }).fill('fixture');
  await submit.click();
  await page.waitForFunction(() => localStorage.getItem('app_org_id') === 'tenant-1');
  assert.equal(await page.evaluate(() => localStorage.getItem('app_branch_id')), null);
  await page.getByText('Sample User', { exact: true }).first().click();
  const logout = page.waitForRequest(api + '/api/auth/logout');
  await page.getByText('Log Out', { exact: true }).click();
  assert.equal((await logout).headers().authorization, 'Bearer sample-session');
  await code.waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('auth_token')), null);
  assert.ok(requests.every(req => !req.url().includes('/auth/organization')));
});

test('desktop still uses its original company picker', async t => {
  const { page, requests, code } = await open(t, { desktop: true });
  await page.getByText('Create one').waitFor();
  await page.getByText(/No companies are registered/).waitFor();
  assert.equal(await code.count(), 0);
  assert.ok(requests.some(req => req.url() === api + '/api/auth/organizations'));
});

test('shop-code build does not cache API or upload responses in its service worker', () => {
  assert.doesNotMatch(readFileSync(join(dist, 'sw.js'), 'utf8'), /api-cache|image-cache/);
});

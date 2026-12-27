// RELEASE GUARD — "the Dashboard ends where its content ends" (physical 1.2.13: scrolling down ran into a large blank area below the Dashboard).
// Run before any release candidate is built:  npm run test:layout
//
// Cause (proven in headless Edge): a visually hidden label (`.sr-only` = position:absolute, e.g. the "Remind" column header of the Dashboard's Khata table)
// has no positioned ancestor, so the app shell's `overflow:hidden` and the page's own scrollers did NOT clip it; it stretched the DOCUMENT to the full
// height of the Dashboard content and the window scrollbar ran into blank space below the app. Fix: the shell is the containing block (`relative`).
//
// What it does (real server, real database, real client bundle, real browser; a private data folder; nothing of any installed MyShop is touched):
//   at 1366x768, 1440x900, 1920x1080 and a narrow 1000x700 window (also RESIZED live, wide -> narrow -> wide):
//   1. the document is exactly the window tall (no page-level scroll area behind the app)
//   2. a hidden absolutely-positioned element injected at the END of the Dashboard's content (the bug class) does not grow the document either
//   3. the Dashboard's own scroller reaches its last card and ends within a normal bottom padding of it (no blank screen-length block)
//   4. no horizontal overflow, sidebar and top bar stay in place, KPI tiles + the two daily numbers are visible
// Needs: Microsoft Edge (or Chrome), the bundled runtime (build/runtime), server/dist, client/dist (npm run build:standalone).
// Skips LOUDLY when one of them is missing - a skipped guard is not a pass.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const lib = require('../offline-guard/lib.cjs');

const edge = lib.findEdge();
const { missing } = lib.layout();
const skip = !edge ? 'no Edge/Chrome found (set MYSHOP_EDGE)' : missing.length ? `runtime not built: ${missing.join(', ')}` : false;
if (skip) console.warn(`\n!!! LAYOUT GUARD SKIPPED: ${skip}\n`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class CDP {
  constructor(url) { this.id = 0; this.pending = new Map(); this.ws = new WebSocket(url); this.ready = new Promise((r, j) => { this.ws.onopen = r; this.ws.onerror = j; }); this.ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && this.pending.has(d.id)) { const { res, rej } = this.pending.get(d.id); this.pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); } }; }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((res, rej) => this.pending.set(id, { res, rej })); }
}
const list = (port) => new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/json/list' }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject); });

// The Dashboard's own scroll area: the nearest scrolling ancestor of the KPI section.
const SCROLLER = `(() => { const kpi = document.querySelector('section[aria-label="Key figures"]'); if (!kpi) return null; let e = kpi.parentElement; while (e && !/(auto|scroll)/.test(getComputedStyle(e).overflowY)) e = e.parentElement; return e; })()`;
const MEASURE = `(() => {
  const sc = ${SCROLLER};
  const doc = document.scrollingElement;
  const out = { vw: innerWidth, vh: innerHeight, docScrollH: doc.scrollHeight, docScrollW: doc.scrollWidth, hasKpi: !!document.querySelector('section[aria-label="Key figures"]'), hasDaily: !!document.querySelector('[data-testid="kpi-daily-activity"]'), sidebar: !!document.querySelector('nav, aside') };
  if (sc) {
    sc.scrollTop = sc.scrollHeight;
    const sr = sc.getBoundingClientRect();
    const cards = [...sc.querySelectorAll('.card, section')].filter((e) => e.getBoundingClientRect().height > 0);
    const lastBottom = Math.max(...cards.map((e) => e.getBoundingClientRect().bottom));
    out.scroller = { clientH: sc.clientHeight, scrollH: sc.scrollHeight, atBottom: Math.abs(sc.scrollTop + sc.clientHeight - sc.scrollHeight) <= 2, blankBelowLastCard: Math.round(sr.bottom - lastBottom) };
    sc.scrollTop = 0;
  }
  return out;
})()`;
// the bug class: a hidden, absolutely positioned label at the very end of the Dashboard's content
const INJECT = `(() => { const sc = ${SCROLLER}; if (!sc) return false; const s = document.createElement('span'); s.className = 'sr-only'; s.id = 'guard-sr-only'; s.textContent = 'guard'; sc.appendChild(s); return true; })()`;
const DOC_H = `document.scrollingElement.scrollHeight`;

test('Dashboard layout: ends with its content, no blank scroll area, at every supported size and when the window is resized', { skip, timeout: 900_000 }, async (t) => {
  const env = await lib.startEnv({ apiPort: 3194 });
  const port = 9600 + Math.floor(Math.random() * 90);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-layout-edge-'));
  const proc = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  try {
    let target = null; for (let i = 0; i < 40 && !target; i++) { await sleep(500); try { target = (await list(port)).find((x) => x.type === 'page'); } catch { /* starting */ } }
    assert.ok(target, 'browser started');
    const cdp = new CDP(target.webSocketDebuggerUrl); await cdp.ready;
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    const ev = async (expr) => { const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r.result && r.result.value; };
    const size = (w, h) => cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });

    await size(1366, 768);
    await cdp.send('Page.navigate', { url: env.origin + '/' }); await sleep(4500);
    const form = await ev(`(async()=>{const u=document.querySelector('input[autocomplete=username],input[name=username],input[type=text],input[type=email]');const p=document.querySelector('input[type=password]');if(!u||!p)return 'no-form';const set=(el,v)=>{const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));};set(u,${JSON.stringify(env.user)});set(p,${JSON.stringify(env.pass)});const b=[...document.querySelectorAll('button')].find(x=>/sign in|log ?in|continue/i.test(x.innerText))||document.querySelector('button[type=submit]');if(!b)return 'no-button';b.click();return 'submitted';})()`);
    assert.equal(form, 'submitted');
    await sleep(6000);

    const openDashboard = async () => {
      await cdp.send('Page.navigate', { url: env.origin + '/' });
      for (let i = 0; i < 40; i++) { await sleep(1000); if (await ev(`!!document.querySelector('section[aria-label="Key figures"]') && !document.querySelector('[aria-busy]')`)) break; }
      await sleep(2500);
    };
    const checkHere = async (label) => {
      const m = await ev(MEASURE);
      assert.ok(m.hasKpi, `${label}: the Dashboard rendered`);
      assert.ok(m.hasDaily, `${label}: the "Today's activity" tile (Sales today / Unique customers) is on the Dashboard`);
      assert.equal(m.docScrollH, m.vh, `${label}: the page behind the app is exactly the window tall (was ${m.docScrollH} px for a ${m.vh} px window)`);
      assert.ok(m.docScrollW <= m.vw + 1, `${label}: no horizontal scroll (${m.docScrollW} > ${m.vw})`);
      assert.ok(await ev(INJECT), `${label}: could inject the hidden label`);
      await sleep(250);
      assert.equal(await ev(DOC_H), m.vh, `${label}: a hidden absolutely positioned label at the end of the content does not stretch the page either`);
      await ev(`document.getElementById('guard-sr-only').remove()`);
      assert.ok(m.scroller && m.scroller.atBottom, `${label}: the Dashboard's own scroller reaches its end`);
      assert.ok(m.scroller.blankBelowLastCard >= 0 && m.scroller.blankBelowLastCard <= 48, `${label}: the Dashboard ends right after its last card (${m.scroller.blankBelowLastCard} px below it)`);
      assert.ok(m.sidebar, `${label}: the sidebar is still there`);
      return m;
    };

    for (const [w, h] of [[1366, 768], [1440, 900], [1920, 1080], [1000, 700]]) {
      await t.test(`${w}x${h}`, async () => { await size(w, h); await openDashboard(); await checkHere(`${w}x${h}`); });
    }
    await t.test('resizing the window live (1920x1080 -> 1000x700 -> 1366x768) keeps it right', async () => {
      await size(1920, 1080); await openDashboard();
      await checkHere('before resize');
      await size(1000, 700); await sleep(800);
      await checkHere('narrow after resize');
      await size(1366, 768); await sleep(800);
      await checkHere('wide again');
    });
    await t.test('other main pages do not grow the document either', async () => {
      await size(1366, 768);
      for (const route of ['/inventory', '/khata', '/sales-returns', '/accounting']) {
        await cdp.send('Page.navigate', { url: env.origin + route }); await sleep(3500);
        const h = await ev(`({ vh: innerHeight, doc: ${DOC_H} })`);
        assert.equal(h.doc, h.vh, `${route}: document ${h.doc} px for a ${h.vh} px window`);
      }
    });
    try { await cdp.send('Browser.close'); } catch { /* closing */ }
  } finally {
    try { proc.kill(); } catch { /* gone */ }
    await sleep(700);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* temp */ }
    lib.stopEnvSync(env);
  }
});

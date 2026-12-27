// Offline guard — library: a private Standalone test environment and a browser session that can "disconnect the Internet".
//
//  * startEnv()   : a PRIVATE data folder (never %ProgramData%\MyShop), the bundled PostgreSQL in user mode, the bundled Node running the real API
//                   with an outbound-connection trap, a seeded test shop. Own ports; any other MyShop on the PC is untouched.
//  * runSession() : Edge driven over the DevTools protocol. "Internet disconnected" = what a real disconnect does to the renderer:
//                   navigator.onLine === false (+ the 'offline' event) AND every non-loopback request fails (Fetch.failRequest). Loopback keeps working.
//  One browser session per few pages: the browser keeps one connection per open page for the realtime stream, and a long single session exhausts its
//  6 connections per host, which distorts request counts (found while building this).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rt = (m) => require(path.join(REPO, 'electron', 'runtime', m));

function findEdge() {
  const c = [process.env.MYSHOP_EDGE, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].filter(Boolean);
  return c.find((p) => fs.existsSync(p)) || null;
}

/** Packaged layout (MYSHOP_GUARD_RESOURCES = ...\resources) or the development layout (build/runtime + server/dist + client/dist). */
function layout() {
  const { runtimePaths } = rt('paths');
  const res = process.env.MYSHOP_GUARD_RESOURCES;
  const paths = res ? runtimePaths({ isPackaged: true, resourcesPath: res, appPath: res, env: {} }) : runtimePaths({ isPackaged: false, resourcesPath: null, appPath: REPO, env: {} });
  if (process.env.MYSHOP_GUARD_CLIENT_DIST) paths.clientDist = process.env.MYSHOP_GUARD_CLIENT_DIST;
  const missing = [paths.nodeExe, path.join(paths.pgBin, 'initdb.exe'), paths.serverMain, path.join(paths.clientDist, 'index.html')].filter((p) => !fs.existsSync(p));
  return { paths, missing };
}

const httpGet = (port, p) => new Promise((resolve) => { const r = http.get({ host: '127.0.0.1', port, path: p, timeout: 3000 }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }); r.on('error', () => resolve(null)); r.on('timeout', () => { r.destroy(); resolve(null); }); });
const httpPost = (port, p, json) => new Promise((resolve) => { const data = JSON.stringify(json); const r = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }); r.on('error', (e) => resolve({ status: 0, body: String(e) })); r.end(data); });

async function startEnv({ apiPort = 3191 } = {}) {
  const { paths, missing } = layout();
  if (missing.length) throw Object.assign(new Error(`missing: ${missing.join(', ')}`), { code: 'MISSING_RUNTIME' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-offline-guard-'));
  // the ONLY data folder this guard uses
  const base = { ...paths, dataRoot: root, pgdata: path.join(root, 'pgdata'), config: path.join(root, 'config'), envFile: path.join(root, 'config', '.env'), runtimeJson: path.join(root, 'config', 'runtime.json'), backups: path.join(root, 'backups'), logs: path.join(root, 'logs'), uploads: path.join(root, 'uploads') };
  const { provision } = rt('provision');
  await provision(base, { userMode: true, appVersion: '0.0.0-guard', log: () => {} });
  const { readEnv } = rt('secrets'); const { readRuntime } = rt('config'); const { apiEnv } = rt('apiProcess');
  const runtime = readRuntime(base.runtimeJson);
  const outboundLog = path.join(root, 'outbound.jsonl');
  const env = { ...apiEnv({ paths: base, env: readEnv(base.envFile), runtime, port: apiPort, appVersion: '0.0.0-guard' }), MYSHOP_OUTBOUND_LOG: outboundLog, NODE_OPTIONS: `--require "${path.join(__dirname, 'outbound-trap.cjs').replace(/\\/g, '/')}"` };
  const out = fs.openSync(path.join(root, 'api.out.log'), 'a');
  const child = spawn(base.nodeExe, [base.serverMain], { cwd: root, env, detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
  let ok = null; for (let i = 0; i < 120 && !(ok && ok.status === 200); i++) { await sleep(1000); ok = await httpGet(apiPort, '/api/health'); }
  if (!ok || ok.status !== 200) { stopEnvSync({ root, apiPid: child.pid, pgBin: base.pgBin, pgdata: base.pgdata }); throw new Error('API did not start: ' + fs.readFileSync(path.join(root, 'api.out.log'), 'utf8').slice(-1200)); }
  const user = 'owner1'; const pass = 'Offline-Guard-1';
  const init = await httpPost(apiPort, '/api/setup/initialize', { shop: { name: 'Offline Guard Shop', currency: 'PKR', timezone: 'Asia/Karachi' }, admin: { name: 'Guard Owner', username: user, password: pass }, receipt: {}, device: {} });
  if (init.status !== 201) { stopEnvSync({ root, apiPid: child.pid, pgBin: base.pgBin, pgdata: base.pgdata }); throw new Error(`setup failed: ${init.status} ${init.body}`); }
  return { root, apiPort, apiPid: child.pid, pgBin: base.pgBin, pgdata: base.pgdata, user, pass, origin: `http://localhost:${apiPort}`, outboundLog, clientDist: base.clientDist };
}

function stopEnvSync(env) {
  try { spawnSync('taskkill.exe', ['/PID', String(env.apiPid), '/T', '/F'], { windowsHide: true }); } catch { /* gone */ }
  try { spawnSync(path.join(env.pgBin, 'pg_ctl.exe'), ['stop', '-D', env.pgdata, '-m', 'fast', '-w', '-t', '60'], { windowsHide: true, stdio: 'ignore' }); } catch { /* gone */ }
  try { fs.rmSync(env.root, { recursive: true, force: true }); } catch { /* temp */ }
}

const isLoopback = (u) => { try { const h = new URL(u).hostname; return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'; } catch { return true; } };
const isInert = (u) => /^(data|blob|about|chrome-extension|devtools):/i.test(u);

class CDP {
  constructor(url) { this.id = 0; this.pending = new Map(); this.handlers = []; this.ws = new WebSocket(url); this.ready = new Promise((r, j) => { this.ws.onopen = r; this.ws.onerror = j; }); this.ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && this.pending.has(d.id)) { const { res, rej } = this.pending.get(d.id); this.pending.delete(d.id); if (d.error) rej(new Error(d.error.message)); else res(d.result); } else if (d.method) for (const h of this.handlers) h(d); }; }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((res, rej) => this.pending.set(id, { res, rej })); }
  on(h) { this.handlers.push(h); }
}

const OFFLINE_SCRIPT = "Object.defineProperty(Navigator.prototype,'onLine',{get:function(){return false},configurable:true});setTimeout(function(){window.dispatchEvent(new Event('offline'))},0);";

/**
 * One browser session. phase: 'online' | 'offline'. Logs in (always while the Internet is "up"), then, for 'offline', disconnects and visits each route.
 * Returns { rows: [{route, apiOk, apiBad, apiUrls, text, external, exceptions}], externalAll }.
 * `importFile` (optional): after the routes, imports that .xlsx through Settings -> Data and returns the visible result.
 */
async function runSession({ env, phase, routes, importFile, settleMaxMs = 14000 }) {
  const edge = findEdge();
  const port = 9360 + Math.floor(Math.random() * 100);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'myshop-guard-edge-'));
  const proc = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1366,900', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  const list = () => new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/json/list' }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); }).on('error', reject); });
  try {
    let target = null; for (let i = 0; i < 40 && !target; i++) { await sleep(500); try { target = (await list()).find((t) => t.type === 'page'); } catch { /* starting */ } }
    if (!target) throw new Error('browser did not start');
    const cdp = new CDP(target.webSocketDebuggerUrl); await cdp.ready;
    for (const d of ['Page', 'Network', 'Runtime', 'DOM']) await cdp.send(`${d}.enable`);
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    let internetUp = true; const reqs = new Map(); let bucket;
    const fresh = () => ({ apiOk: 0, apiBad: [], apiUrls: [], external: [], exceptions: [], inflight: 0, lastActivity: Date.now() });
    bucket = fresh();
    cdp.on((d) => {
      const p = d.params || {};
      if (d.method === 'Fetch.requestPaused') {
        const u = p.request.url;
        if (!isLoopback(u) && !isInert(u)) {
          bucket.external.push({ url: u.replace(/\?.*/, '').slice(0, 140), blocked: !internetUp, type: p.resourceType });
          if (!internetUp) { cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'InternetDisconnected' }).catch(() => {}); return; }
        }
        cdp.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
      } else if (d.method === 'Network.requestWillBeSent') {
        const u = p.request.url; if (isInert(u)) return;
        const isApi = /\/api\//.test(u) && !/\/realtime\/stream/.test(u);
        reqs.set(p.requestId, { url: u, api: isApi }); if (isApi) { bucket.inflight += 1; bucket.lastActivity = Date.now(); }
      } else if (d.method === 'Network.responseReceived') {
        const r = reqs.get(p.requestId);
        if (r && r.api) { if (p.response.status < 400) { bucket.apiOk += 1; bucket.apiUrls.push(r.url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*/, '')); } else bucket.apiBad.push(`${p.response.status} ${r.url.replace(/^https?:\/\/[^/]+/, '')}`); }
      } else if (d.method === 'Network.loadingFinished' || d.method === 'Network.loadingFailed') {
        const r = reqs.get(p.requestId); if (r && r.api) { bucket.inflight = Math.max(0, bucket.inflight - 1); bucket.lastActivity = Date.now(); }
      } else if (d.method === 'Runtime.exceptionThrown') {
        bucket.exceptions.push(String((p.exceptionDetails.exception && (p.exceptionDetails.exception.description || p.exceptionDetails.exception.value)) || p.exceptionDetails.text || '').slice(0, 300));
      }
    });
    const evalJs = async (expr) => { const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r.result && r.result.value; };
    const settle = async () => { const t0 = Date.now(); await sleep(1500); while (Date.now() - t0 < settleMaxMs) { if (bucket.inflight === 0 && Date.now() - bucket.lastActivity > 1500) return; await sleep(250); } };
    const goto = async (url) => { await cdp.send('Page.navigate', { url: 'about:blank' }); await sleep(800); bucket = fresh(); reqs.clear(); await cdp.send('Page.navigate', { url }); await settle(); };

    await cdp.send('Page.navigate', { url: env.origin + '/' }); await sleep(4500);
    const form = await evalJs(`(async()=>{const u=document.querySelector('input[autocomplete=username],input[name=username],input[type=text],input[type=email]');const p=document.querySelector('input[type=password]');if(!u||!p)return 'no-form';const set=(el,v)=>{const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;s.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}));};set(u,${JSON.stringify(env.user)});set(p,${JSON.stringify(env.pass)});const b=[...document.querySelectorAll('button')].find(x=>/sign in|log ?in|continue/i.test(x.innerText))||document.querySelector('button[type=submit]');if(!b)return 'no-button';b.click();return 'submitted';})()`);
    if (form !== 'submitted') throw new Error('login form: ' + form);
    await sleep(5000);
    if (phase === 'offline') { internetUp = false; await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: OFFLINE_SCRIPT }); await evalJs(OFFLINE_SCRIPT); }

    const rows = []; const externalAll = [];
    for (const route of routes) {
      await goto(env.origin + route);
      const text = ((await evalJs('document.body.innerText')) || '').replace(/\s+/g, ' ');
      rows.push({ route, navigatorOnLine: await evalJs('navigator.onLine'), apiOk: bucket.apiOk, apiBad: bucket.apiBad, apiUrls: [...new Set(bucket.apiUrls)], text, external: bucket.external, exceptions: bucket.exceptions });
      externalAll.push(...bucket.external);
    }
    let imported = null;
    if (importFile) {
      await goto(env.origin + '/settings/data');
      const doc = await cdp.send('DOM.getDocument', { depth: 1 });
      const q = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file][aria-label="Import Excel — items"]' });
      if (!q.nodeId) imported = { error: 'file input not found' };
      else {
        await cdp.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [importFile] });
        await sleep(2500); await settle();
        const t = ((await evalJs('document.body.innerText')) || '').replace(/\s+/g, ' ');
        imported = { text: (t.match(/Imported \d+ row\(s\)\.|Import failed[^.]*\.|[^.]*could not[^.]*\./i) || [''])[0], onLine: await evalJs('navigator.onLine') };
      }
    }
    try { await cdp.send('Browser.close'); } catch { /* closing */ }
    return { rows, externalAll, imported };
  } finally {
    try { proc.kill(); } catch { /* gone */ }
    await sleep(700);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

module.exports = { REPO, findEdge, layout, startEnv, stopEnvSync, runSession };

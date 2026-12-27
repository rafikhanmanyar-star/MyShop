// WP-04 (Part A, counter stub until WP-05 pairing): a Network counter keeps no shop data. It loads the app from the
// Main computer's MyShop service. Before saving the address, and at every start, the Main computer is checked: it
// must answer as a Shop Network Main PC.
'use strict';
const http = require('http');

// 3001 in every shop; MYSHOP_MAIN_PORT only for development/tests on one PC.
const MAIN_PORT = Number(process.env.MYSHOP_MAIN_PORT) || 3001;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,98}[A-Za-z0-9])?$/;

function validMainHost(host) {
  return typeof host === 'string' && HOST_RE.test(host.trim());
}

/** { ok, edition, mode, appVersion } when the address answers as a Network Main PC; { ok:false, reason } otherwise. */
function probeMain(host, { port = MAIN_PORT, timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    if (!validMainHost(host)) return resolve({ ok: false, reason: 'Type the Main computer’s name or IP address.' });
    const req = http.get({ host: host.trim(), port, path: '/api/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        let b = null;
        try { b = JSON.parse(body); } catch { /* not MyShop */ }
        if (!b || !b.edition) return resolve({ ok: false, reason: `${host} answered, but it is not a MyShop computer.` });
        if (b.edition !== 'network' || b.mode !== 'network-main') {
          return resolve({ ok: false, reason: `${host} runs MyShop ${b.edition === 'simple' ? 'Simple POS' : b.edition}, not a Shop Network Main computer.` });
        }
        if (b.status !== 'healthy') return resolve({ ok: false, reason: `The Main computer ${host} is on, but its database is not ready. Try again in a moment.` });
        resolve({ ok: true, edition: b.edition, mode: b.mode, appVersion: b.appVersion || null });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, reason: `No answer from ${host}:${port}. Check that the Main computer is on and on the same network.` }); });
    req.on('error', (e) => resolve({ ok: false, reason: `Cannot reach ${host}:${port} (${e.code || e.message}). Check that the Main computer is on and on the same network.` }));
  });
}

module.exports = { probeMain, validMainHost, MAIN_PORT };

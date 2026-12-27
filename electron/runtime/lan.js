// WP-05 Shop Network, desktop side.
//   Counter: pair with the Main computer (request → code on screen → owner approves → token collected once, kept
//            encrypted with Windows DPAPI via Electron safeStorage), then every request to the Main PC carries
//            X-MyShop-Device-Id / X-MyShop-Device-Token, and a heartbeat every 20 s keeps it "online".
//   Main PC: its own requests carry X-MyShop-Device-Id (recognised on loopback only); it announces itself on the
//            shop LAN with a small UDP beacon (no secrets) so counters can pick it from a list.
'use strict';
const dgram = require('dgram');
const http = require('http');
const os = require('os');

const BEACON_PORT = 41234;
const BEACON_EVERY_MS = 3000;
const HEARTBEAT_MS = 20000;

function request(method, host, port, path, { body, headers = {}, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ method, host, port, path, timeout: timeoutMs, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { /* not json */ } resolve({ status: res.statusCode, body: j }); });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null }); });
    req.on('error', () => resolve({ status: 0, body: null }));
    if (data) req.write(data);
    req.end();
  });
}

function deviceHeaders(deviceId, token) {
  return { 'X-MyShop-Device-Id': deviceId, ...(token ? { 'X-MyShop-Device-Token': token } : {}) };
}

async function requestPairing(host, port, { deviceId, deviceName = os.hostname(), appVersion }) {
  const r = await request('POST', host, port, '/api/lan/pair-request', { body: { deviceId, deviceName, appVersion } });
  if (r.status === 201 && r.body && r.body.requestId) return { ok: true, requestId: r.body.requestId, code: r.body.code };
  return { ok: false, reason: (r.body && r.body.error) || (r.status ? `The Main computer answered ${r.status}.` : 'The Main computer did not answer.') };
}

async function pairStatus(host, port, requestId, deviceId) {
  const r = await request('GET', host, port, `/api/lan/pair-request/${encodeURIComponent(requestId)}?deviceId=${encodeURIComponent(deviceId)}`);
  if (r.status === 200 && r.body) return r.body;
  return { status: r.status === 404 ? 'gone' : 'unreachable' };
}

/** 'ok' | 'revoked' (the Main PC no longer knows this counter) | 'unreachable'. */
async function whoAmI(host, port, deviceId, token) {
  const r = await request('GET', host, port, '/api/lan/me', { headers: deviceHeaders(deviceId, token) });
  if (r.status === 200) return { state: 'ok', terminalName: r.body && r.body.terminalName };
  if (r.status === 401) return { state: 'revoked' };
  return { state: 'unreachable' };
}

function startHeartbeat(host, port, deviceId, token, appVersion, onRevoked) {
  const beat = async () => {
    const r = await request('POST', host, port, '/api/lan/heartbeat', { body: { appVersion }, headers: deviceHeaders(deviceId, token) });
    if (r.status === 401) onRevoked();
  };
  void beat();
  const id = setInterval(beat, HEARTBEAT_MS);
  return () => clearInterval(id);
}

/** Main PC: broadcast { app, v, shopName, host, port, deviceId } every 3 s. Returns stop(). */
function startBeacon(info) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let timer = null;
  sock.on('error', () => { /* no network: nothing to announce */ });
  sock.bind(() => {
    try { sock.setBroadcast(true); } catch { /* ignore */ }
    const send = () => {
      const msg = Buffer.from(JSON.stringify({ app: 'myshop', v: 1, shopName: info.shopName || null, host: os.hostname(), port: info.port, deviceId: info.deviceId, appVersion: info.appVersion }));
      sock.send(msg, BEACON_PORT, '255.255.255.255', () => {});
    };
    send();
    timer = setInterval(send, BEACON_EVERY_MS);
  });
  return () => { if (timer) clearInterval(timer); try { sock.close(); } catch { /* closed */ } };
}

/** Counter: listen for Main PC beacons; onFound({ address, host, port, shopName, deviceId }). Returns stop(). */
function listenForMains(onFound) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', () => { /* port busy / no network */ });
  sock.on('message', (msg, rinfo) => {
    try {
      const b = JSON.parse(String(msg));
      if (b && b.app === 'myshop' && b.v === 1 && Number.isInteger(b.port)) {
        onFound({ address: rinfo.address, host: String(b.host || '').slice(0, 64), port: b.port, shopName: b.shopName ? String(b.shopName).slice(0, 120) : null, deviceId: b.deviceId || null });
      }
    } catch { /* not ours */ }
  });
  sock.bind(BEACON_PORT);
  return () => { try { sock.close(); } catch { /* closed */ } };
}

module.exports = { BEACON_PORT, deviceHeaders, requestPairing, pairStatus, whoAmI, startHeartbeat, startBeacon, listenForMains, request };

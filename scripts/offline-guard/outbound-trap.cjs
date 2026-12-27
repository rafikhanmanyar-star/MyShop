// Loaded into the Standalone API process (NODE_OPTIONS=--require ...): records every attempt to reach a NON-loopback destination
// (sockets, DNS lookups, fetch) as a JSON line in MYSHOP_OUTBOUND_LOG. It only records; it never blocks. Used by the offline guard test.
'use strict';
const fs = require('fs');
const net = require('net');
const dns = require('dns');
const out = process.env.MYSHOP_OUTBOUND_LOG;
const isLoopback = (h) => !h || h === 'localhost' || /^127\./.test(h) || h === '::1' || h === '[::1]' || h === '::ffff:127.0.0.1' || h === '0.0.0.0' || h === '::';
function record(kind, host, extra) {
  if (!out || isLoopback(String(host || ''))) return;
  try { fs.appendFileSync(out, JSON.stringify({ kind, host: String(host), ...extra, from: (new Error().stack || '').split('\n').slice(2, 6).map((s) => s.trim()).join(' <- ') }) + '\n'); } catch { /* recording must never break the server */ }
}
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patchedConnect(...args) {
  const o = args[0];
  let host; let port;
  if (o && typeof o === 'object') { host = o.host; port = o.port; } else { port = o; host = typeof args[1] === 'string' ? args[1] : undefined; }
  record('connect', host, { port });
  return origConnect.apply(this, args);
};
const origLookup = dns.lookup;
dns.lookup = function patchedLookup(hostname, ...rest) { record('dns.lookup', hostname); return origLookup.call(this, hostname, ...rest); };
if (typeof globalThis.fetch === 'function') {
  const origFetch = globalThis.fetch;
  globalThis.fetch = function patchedFetch(input, init) {
    try { const u = new URL(typeof input === 'string' ? input : input && input.url ? input.url : String(input)); record('fetch', u.hostname, { url: u.origin + u.pathname }); } catch { /* relative */ }
    return origFetch.call(this, input, init);
  };
}

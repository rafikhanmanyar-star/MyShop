// WP-03 / WP-04: %ProgramData%\MyShop\config\runtime.json — how this PC runs (brief §2.2):
//   { mode, pgPort, dbName, createdAt, appVersion, lastRunVersion, provisionedAt, deviceId, serviceMode }
// `mode` is written by the first-run mode picker (WP-04); until then a provisioned PC is "simple".
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function readRuntime(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function writeRuntime(file, patch) {
  const cur = readRuntime(file) || {};
  const next = { ...cur, ...patch };
  if (!next.deviceId) next.deviceId = crypto.randomUUID();
  if (!next.createdAt) next.createdAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, file);
  return next;
}
const editionOfMode = (mode) => (mode === 'network-main' || mode === 'network-terminal' ? 'network' : mode === 'cloud' ? 'cloud' : 'simple');

module.exports = { readRuntime, writeRuntime, editionOfMode };

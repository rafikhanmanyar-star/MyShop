// WP-13: electron-builder never copies node_modules through extraResources, so the standalone package gets the staged
// production dependencies (build/server-prod/node_modules, from scripts/stage-server-prod.mjs) here.
const fs = require('fs');
const path = require('path');

exports.default = async function afterPackStandalone(context) {
  const src = path.join(context.packager.projectDir, 'build', 'server-prod', 'node_modules');
  const dest = path.join(context.appOutDir, 'resources', 'server', 'node_modules');
  if (!fs.existsSync(src)) throw new Error('build/server-prod/node_modules is missing: run scripts/stage-server-prod.mjs');
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true, dereference: true });
  for (const mod of ['better-sqlite3', 'sharp', 'pg', 'express']) {
    if (!fs.existsSync(path.join(dest, mod))) throw new Error(`packaged server is missing ${mod}`);
  }
  console.log(`  • standalone: server production node_modules copied to ${path.relative(context.packager.projectDir, dest)}`);
  // The Microsoft Visual C++ Redistributable the installer runs before provisioning: it must be EXACTLY the pinned file (electron/runtime/prereq.pin.json).
  const pin = JSON.parse(fs.readFileSync(path.join(context.packager.projectDir, 'electron', 'runtime', 'prereq.pin.json'), 'utf8')).vcRedist;
  const pkg = path.join(context.appOutDir, 'resources', 'prereq', pin.fileName);
  if (!fs.existsSync(pkg)) throw new Error('resources/prereq/' + pin.fileName + ' is missing: run node scripts/fetch-prereq.mjs');
  const got = require('crypto').createHash('sha256').update(fs.readFileSync(pkg)).digest('hex');
  if (got !== pin.sha256) throw new Error('resources/prereq/' + pin.fileName + ' does not match the pinned SHA-256 (' + got + ')');
  console.log('  • standalone: pinned ' + pin.name + ' ' + pin.version + ' verified (sha256 ' + got.slice(0, 12) + '...)');
};

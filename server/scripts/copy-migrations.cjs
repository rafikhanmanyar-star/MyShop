const fs = require('fs');
const path = require('path');
const src = path.join(__dirname, '..', 'migrations');
const dst = path.join(__dirname, '..', 'dist', 'migrations');
if (fs.existsSync(dst)) {
  fs.rmSync(dst, { recursive: true, force: true });
}
fs.mkdirSync(dst, { recursive: true });
fs.readdirSync(src)
  .filter(f => f.endsWith('.sql'))
  .forEach(f => fs.copyFileSync(path.join(src, f), path.join(dst, f)));
console.log('Copied migration files to dist/migrations/');
// Full Shop Backup/Restore data files (ownership graph) are read at run time, next to the compiled code.
const dataSrc = path.join(__dirname, '..', 'services', 'backup', 'full', 'data');
const dataDst = path.join(__dirname, '..', 'dist', 'services', 'backup', 'full', 'data');
if (fs.existsSync(dataSrc)) {
  fs.mkdirSync(dataDst, { recursive: true });
  fs.readdirSync(dataSrc).forEach(f => fs.copyFileSync(path.join(dataSrc, f), path.join(dataDst, f)));
  console.log('Copied full-backup data files to dist/services/backup/full/data/');
}

// Shared financial checks for PostgreSQL desktop upgrades.
const controls = path.join(__dirname, '..', 'dist', 'cloud');
fs.mkdirSync(controls, { recursive: true });
for (const file of ['manifest.json', 'check.json', 'financial-check.sql']) {
  fs.copyFileSync(path.join(__dirname, '..', 'cloud', file), path.join(controls, file));
}

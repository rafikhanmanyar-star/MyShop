// Launched by the existing disposable WP05 runner. The clone uses a dedicated
// non-superuser owner. No connected application or original database is restored.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { env } = process
const mode = env.MYSHOP_EDITION
const scratch = env.GA_TLS_DIR
const home = 'group_a_' + mode
const clone = home + '_backup_test'
const owner = 'backup_owner_' + mode
const child = (exe, args) => execFileSync(exe, args, { windowsHide: true, encoding: 'utf8', timeout: 60000 }).trim()
const sql = (database, text) => child('psql', ['-X', '-w', '-qAt', '-d', database, '-v', 'ON_ERROR_STOP=1', '-c', text])
const q = text => sql(clone, text)
let step = 'fixture'
async function check() {
  assert.match(mode, /^(simple|network)$/)
  assert.equal(env.PGUSER, 'proof_root')
  assert.equal(env.PGHOST, '127.0.0.1')
  assert.match(path.basename(scratch), /^myshop-hybrid-synth-[a-f0-9]{32}$/)
  assert.equal(path.resolve(sql(home, 'show data_directory')), path.resolve(scratch, 'db'))
  assert.equal(path.resolve(env.PROOF_DATA_DIR), path.resolve(scratch, 'db'))
  const folder = path.join(scratch, 'backup-' + mode)
  fs.mkdirSync(folder)
  process.chdir(folder)
  const password = crypto.randomBytes(24).toString('hex')
  const { Client } = require('pg')
  const admin = new Client({ database: home })
  await admin.connect()
  try {
    await admin.query("CREATE ROLE " + owner + " LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '" + password + "'")
    await admin.query('GRANT hybrid_worker TO ' + owner + ' WITH INHERIT FALSE, SET TRUE')
  } finally { await admin.end() }
  child('createdb', ['-w', '-O', owner, clone])
  child('pg_dump', ['-Fc', '-w', '-d', home, '-f', 'seed.dump'])
  child('pg_restore', ['-w', '--role', owner, '--no-owner', '--exit-on-error', '--single-transaction', '-d', clone, 'seed.dump'])
  const privileges = () => q("SELECT has_schema_privilege('hybrid_worker','hybrid','USAGE'), has_table_privilege('hybrid_worker','hybrid.site','SELECT'), has_table_privilege('hybrid_editor','hybrid.mapping','SELECT'), has_table_privilege('hybrid_editor','hybrid.receipts','UPDATE'), (SELECT relowner::regrole FROM pg_class WHERE oid='hybrid.site'::regclass)")
  assert.equal(privileges(), 't|t|t|f|' + owner)
  const state = () => q("SELECT (SELECT count(*) FROM shop_sales), (SELECT count(*) FROM journal_entries), (SELECT count(*) FROM hybrid.events), (SELECT count(*) FROM hybrid.receipts), (SELECT coalesce(sum(amount),0) FROM hybrid.receipts)")
  const before = state()
  Object.assign(env, {
    DATABASE_URL: 'postgresql://' + owner + ':' + password + '@127.0.0.1:' + env.PGPORT + '/' + clone,
    BACKUP_DIR: path.join(folder, 'original'), MYSHOP_APP_VERSION: '1.2.15-uat'
  })
  const service = (await import(pathToFileURL(path.join(__dirname, '../dist/services/backupService.js')).href)).getBackupService()
  step = 'backup'
  const backup = await service.createBackup('manual')
  const pass = crypto.randomBytes(32).toString('hex')
  const full = path.join(folder, 'roundtrip.myshopbackup')
  await service.exportFull(backup.filename, full, pass)
  env.BACKUP_DIR = path.join(folder, 'imported')
  fs.mkdirSync(env.BACKUP_DIR)
  const imported = await service.importFull(full, pass)
  const file = path.join(env.BACKUP_DIR, imported.filename)
  const original = fs.readFileSync(file)
  const sidecar = file + '.json'
  const meta = fs.readFileSync(sidecar)
  // A valid older dump has rows but no access-control entries.
  child('pg_dump', ['-Fc', '-w', '--no-acl', '-d', clone, '-f', file])
  const old = JSON.parse(meta)
  old.sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  old.sizeBytes = fs.statSync(file).size
  fs.writeFileSync(sidecar, JSON.stringify(old))
  await assert.rejects(service.restoreBackup(imported.filename), { code: 'HYBRID_BACKUP_ACCESS' })
  assert.equal(privileges(), 't|t|t|f|' + owner)
  fs.writeFileSync(file, original)
  fs.writeFileSync(sidecar, meta)
  q('REVOKE SELECT ON hybrid.mapping FROM hybrid_editor')
  await assert.rejects(service.restoreBackup(imported.filename), { code: 'HYBRID_BACKUP_ACCESS' })
  assert.equal(privileges(), 't|t|f|f|' + owner)
  q('GRANT SELECT ON hybrid.mapping TO hybrid_editor')
  step = 'restore'
  const result = await service.restoreBackup(imported.filename)
  assert.ok(result.preRestore)
  assert.equal(privileges(), 't|t|t|f|' + owner)
  assert.equal(state(), before)
  step = 'retry'
  await service.restoreBackup(imported.filename)
  assert.equal(privileges(), 't|t|t|f|' + owner)
  assert.equal(state(), before)
  assert.equal(q('BEGIN READ ONLY; SET LOCAL ROLE hybrid_worker; SELECT count(*) FROM hybrid.site; ROLLBACK'), '0')
  console.log('PASS Hybrid encrypted restore, role and owner, missing and changed grants refused', mode)
}
check().then(() => process.exit(0)).catch(error => {
  console.error(step, error.code || error.name, String(error.message).replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]').slice(0, 400))
  process.exit(1)
})


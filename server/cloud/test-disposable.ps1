# Run from a clean build of server/ with PostgreSQL 18 binaries on PATH.
# Never use a persistent cluster. No service registration, inherited PG variables or external addresses.
$ErrorActionPreference='Stop'
if ((initdb --version) -notmatch 'PostgreSQL\) 18\.') { throw 'Requires PG18' }
if (!(Test-Path "$PSScriptRoot\..\dist\api\app.js")) { throw 'Build the server first' }
if (Test-Path (Join-Path $PSScriptRoot '.env')) { throw 'Use a clean test directory' }
Push-Location $PSScriptRoot
$original=@{}
Get-ChildItem Env: | Where-Object Name -Match '^(PG|MYSHOP_|DATABASE_URL|JWT_SECRET|CF_ACCESS_|CORS_ORIGIN|NODE_ENV|DISABLE_MIGRATIONS)' | ForEach-Object { $original[$_.Name]=$_.Value;Remove-Item -LiteralPath ('Env:'+$_.Name) }
try {

$dir=Join-Path $env:TEMP ('myshop-synth-'+[guid]::NewGuid());New-Item -ItemType Directory $dir | Out-Null
$port=Get-Random -Minimum 52000 -Maximum 63900

$env:PGPASSWORD=[guid]::NewGuid().ToString('N')
$env:PGOPTIONS='-c client_min_messages=warning -c timezone=UTC'
Set-Content -LiteralPath "$dir\key" -Value $env:PGPASSWORD -Encoding ascii
function Invoke-AuditSql([string]$sql,[string]$db='myshop'){
$sql | psql -qXAtw -h 127.0.0.1 -p $port -U audit_root -d $db -v ON_ERROR_STOP=1
if($LASTEXITCODE){throw 'sql failed'}
}
try {
initdb -D "$dir\db" -U audit_root -A scram-sha-256 --pwfile="$dir\key" --locale=C -E UTF8 --no-sync | Out-Null
if($LASTEXITCODE){throw 'initdb'}
Remove-Item -LiteralPath "$dir\key"
pg_ctl -D "$dir\db" -l "$dir\log" -o "-h 127.0.0.1 -p $port" -w start
if($LASTEXITCODE){throw 'start'}
Invoke-AuditSql "CREATE ROLE myshop_migrator;CREATE ROLE myshop_api;CREATE DATABASE myshop OWNER myshop_migrator;" postgres

$env:PGPORT="$port"; $env:PGHOST='127.0.0.1'; $env:PGUSER='audit_root';$env:PGDATABASE='myshop'


node test-migrations.cjs
if($LASTEXITCODE){throw 'migration or isolation regression'}
node test-api.cjs
if($LASTEXITCODE){throw 'API regression'}
foreach($edition in 'simple','network'){
 node test-offline.cjs $edition
 if($LASTEXITCODE){throw "Offline migration failure $edition"}
}
} finally {
if(Test-Path "$dir\db\postmaster.pid"){pg_ctl -D "$dir\db" -m fast -w stop}
if(!(Test-Path "$dir\db\postmaster.pid") -and (Resolve-Path $dir).Path.StartsWith((Join-Path $env:TEMP 'myshop-synth-'))){Remove-Item -Recurse -Force -LiteralPath $dir}
}
} finally {
 foreach ($key in @('PGPASSWORD','PGOPTIONS','PGPORT','PGHOST','PGUSER','PGDATABASE')) {
  [Environment]::SetEnvironmentVariable($key,$null,'Process')
 }
 foreach($key in $original.Keys){[Environment]::SetEnvironmentVariable($key,$original[$key],'Process')}
 Pop-Location
}

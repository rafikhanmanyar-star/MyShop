param([ValidateRange(1,5)][int]$Phase=1,[ValidateSet("drawer","warehouse","orders","scale","r1","r2","startup","scheduled","tax","delivery")][string]$Suite="orders",[ValidateSet("both","simple","network")][string]$Edition="both",[ValidateRange(0,3)][int]$Finding=0,[int]$WorkerParent=0,[guid]$RunId=[guid]::Empty)
# Run in a separate PowerShell 7 process. No inherited database settings, URLs or dotenv files.
$ErrorActionPreference = 'Stop'
# Keep the CLI synchronous. Give native tools one private, hidden console to
# inherit (including pg_ctl's cmd and Vitest's child processes).
$root = [IO.Path]::GetFullPath($env:TEMP)
if (!$WorkerParent) {
  $RunId = [guid]::NewGuid()
  $log = Join-Path $root ('myshop-qualification-' + $RunId.ToString('N'))
  $params = @('-NoLogo','-NoProfile','-NonInteractive','-File',('"' + $PSCommandPath + '"'),
    '-Phase',$Phase,'-Suite',$Suite,'-Edition',$Edition,'-Finding',$Finding,'-WorkerParent',$PID,'-RunId',$RunId.ToString('N'))
  $child = $null
  try {
    $child = Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') -WindowStyle Hidden -PassThru -ArgumentList $params -RedirectStandardOutput "$log.out" -RedirectStandardError "$log.err"
    while (!$child.WaitForExit(500)) { }
    $child.WaitForExit()
    Get-Content -LiteralPath "$log.out" -Encoding utf8
    Get-Content -LiteralPath "$log.err" -Encoding utf8 | ForEach-Object { [Console]::Error.WriteLine($_) }
    if ($child.ExitCode) { throw "Qualification failed ($($child.ExitCode))" }
  } finally {
    if ($child -and !$child.HasExited) { $child.Kill($true); $child.WaitForExit() }
    if ($child) { $child.Dispose() }
    # If an interrupted worker never reached its finally block, the private job
    # closes its processes. Only reclaim the exact directory assigned to it.
    $owned = Join-Path $root ('myshop-hybrid-synth-' + $RunId.ToString('N'))
    if ((Test-Path -LiteralPath $owned) -and (Resolve-Path -LiteralPath $owned).Path -eq $owned -and
        (Split-Path $owned -Parent) -eq $root.TrimEnd('\') -and
        !((Get-Item -LiteralPath $owned).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      $stale = Join-Path $owned 'db\postmaster.pid'
      if (Test-Path -LiteralPath $stale) {
        $info = Get-Content -LiteralPath $stale -TotalCount 4
        if ($info[1].Replace('/','\') -ne "$owned\db" -or $info[0] -notmatch '^\d+$' -or
            (Get-Process -Id ([int]$info[0]) -ErrorAction SilentlyContinue)) {
          throw "Cannot verify stopped test cluster at $owned"
        }
      }
      Remove-Item -LiteralPath $owned -Recurse -Force
    }
    Remove-Item -LiteralPath "$log.out","$log.err" -ErrorAction SilentlyContinue
  }
  return
}
if ($RunId -eq [guid]::Empty -or $WorkerParent -ne (Get-Process -Id $PID).Parent.Id) { throw 'Invalid qualification worker' }

# The handle is deliberately held until this dedicated worker exits. Even an
# abnormal exit then closes its own Postgres, Vitest and Chromium descendants.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.ComponentModel;
public static class QualificationJob {
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security,string name);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int info,byte[] data,uint length);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  public static bool Visible() { return IsWindowVisible(GetConsoleWindow()); }
  public static void Attach() {
    var job = CreateJobObject(IntPtr.Zero,null);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags
    var limits = new byte[IntPtr.Size==8 ? 144 : 112];
    BitConverter.GetBytes(0x2000u).CopyTo(limits,16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if(job==IntPtr.Zero || !SetInformationJobObject(job,9,limits,(uint)limits.Length) ||
       !AssignProcessToJobObject(job,System.Diagnostics.Process.GetCurrentProcess().Handle))
      throw new Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@
[QualificationJob]::Attach()
if ([QualificationJob]::Visible()) { throw 'Expected a hidden qualification console' }
Write-Output 'Qualification worker hidden, child lifetime limited to this run'
# One Windows user, one disposable qualification cluster at a time, also across worktrees.
$gate = Join-Path $root 'myshop-hybrid-qualification.lock'
while ($true) {
  try {
    $lock = [IO.FileStream]::new($gate,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,
      [IO.FileShare]::None,1,[IO.FileOptions]::DeleteOnClose)
    break
  } catch [IO.IOException] {
    if (($_.Exception.HResult -band 0xffff) -ne 32) { throw }
    if (!(Get-Process -Id $WorkerParent -ErrorAction SilentlyContinue)) { throw 'Runner exited' }
    Start-Sleep -Milliseconds 500
  }
}
try {
  $bin = Split-Path (Get-Command initdb -CommandType Application | Select-Object -First 1).Source
  if ((& "$bin\initdb.exe" --version) -notmatch 'PostgreSQL\) 18\.') {throw 'Requires PostgreSQL 18'}
  if ((node -v) -notmatch '^v24\.') {throw 'Use Node 24'}
  Set-Location (Join-Path $PSScriptRoot '..')
  if(Test-Path -LiteralPath '.env'){ throw 'Use an environment-free scratch checkout' }
  Get-ChildItem Env: | Where-Object Name -Match '^(PG|TEST_DATABASE_URL|DISABLE_MIGRATIONS|DATABASE_URL|MYSHOP_|NODE_OPTIONS)' | ForEach-Object {
    Remove-Item -LiteralPath ('Env:' + $_.Name)
  }
  $dir = Join-Path $root ('myshop-hybrid-synth-' + $RunId.ToString('N'))
  New-Item -ItemType Directory -Path $dir | Out-Null
  $env:PGHOST = '127.0.0.1'
  $env:PGPORT = [string](Get-Random -Minimum 52000 -Maximum 63900)
  $env:PGUSER = 'proof_root'
  $env:PGDATABASE = 'postgres'
  $env:PGPASSWORD = [guid]::NewGuid().ToString('N')
  $env:PGOPTIONS = '-c timezone=UTC -c statement_timeout=15000 -c lock_timeout=4000'
  $env:PROOF_DATA_DIR = Join-Path $dir 'db'
  try {
    Set-Content -LiteralPath "$dir\key" -Value $env:PGPASSWORD -Encoding ascii
    & "$bin\initdb.exe" -D "$dir\db" -U proof_root -A scram-sha-256 --pwfile="$dir\key" --locale=C -E UTF8 --no-sync | Out-Null
    if ($LASTEXITCODE) {throw 'initdb failed'}
    Remove-Item -LiteralPath "$dir\key"
    & "$bin\pg_ctl.exe" -D "$dir\db" -l "$dir\log" -o "-h 127.0.0.1 -p $env:PGPORT" -w start
    if ($LASTEXITCODE) {throw 'Cluster startup failed'}
    $identity = Get-Content -LiteralPath "$dir\db\postmaster.pid" -TotalCount 4
    if ($identity[1].Replace('/','\') -ne $env:PROOF_DATA_DIR -or $identity[3] -ne $env:PGPORT) { throw 'Unexpected postmaster identity' }
    $master = Get-Process -Id ([int]$identity[0]) -ErrorAction Stop
    $null = $master.Handle
    Write-Output "Disposable database started for phase $Phase ($Suite), PID $($master.Id)"
    # A single file per invocation needs one isolated fork, regardless of CPU count.
    $workers = @('--maxWorkers=1','--minWorkers=1','--no-file-parallelism')
    $env:GA_PHASE="$Phase"
    $drawerFailed=@()
    foreach($mode in 'simple','network'){
      $env:MYSHOP_EDITION=$mode
      & "$bin\createdb.exe" "group_a_$mode"
      if ($LASTEXITCODE) {throw 'create db'}
      $env:GA_TEST_DB="group_a_$mode"
      if ($Phase -eq 5) {continue}
      $target=if($Suite -eq 'drawer'){'drawer'}else{'baseline'}
      node node_modules/vitest/vitest.mjs run @workers hybrid-tests/$target.test.ts --testTimeout=30000 --hookTimeout=50000 --silent
      if($LASTEXITCODE){throw 'baseline'}
      if($env:PGHOST -ne '127.0.0.1' -or $env:GA_TEST_DB -notmatch '^group_a_(simple|network)$' -or $env:PROOF_DATA_DIR -notmatch 'myshop-hybrid-synth-[a-f0-9]{32}'){throw 'disposable only'}
      $env:TEST_DATABASE_URL="postgresql://proof_root:$($env:PGPASSWORD)@127.0.0.1:$($env:PGPORT)/$($env:GA_TEST_DB)"
      $extra=@('--testTimeout=50000','--hookTimeout=50000','--silent','--reporter=verbose')
      node node_modules/vitest/vitest.mjs run @workers services/corrections/test/payments.integration.test.ts services/corrections/test/readers.integration.test.ts services/corrections/test/returnKhata.integration.test.ts services/corrections/test/bill.integration.test.ts services/corrections/test/consumed.integration.test.ts services/corrections/test/engine.integration.test.ts services/corrections/test/reportsNet.integration.test.ts services/corrections/test/sale.integration.test.ts services/corrections/test/salesReturn.integration.test.ts services/corrections/test/shiftSnapshot.integration.test.ts services/corrections/test/signRules17b.integration.test.ts services/corrections/test/timeBoundaries.integration.test.ts @extra
      if($LASTEXITCODE){$drawerFailed+=$mode}
      if($mode -eq 'simple'){
        $env:PG_BIN_DIR=$bin
        $env:BACKUP_DIR=Join-Path $dir 'isolated-backups'
        $env:RECON_OUT="$env:R2_SALES.safe.json"
        node node_modules/vitest/vitest.mjs run @workers services/test/safeReconciliation.integration.test.ts services/test/posControls.integration.test.ts services/test/posPermissionMatrix.integration.test.ts services/test/openingCash.integration.test.ts services/test/simpleDay.integration.test.ts services/test/dailyActivity.integration.test.ts services/test/returnBatchesAudit.integration.test.ts services/test/returnRestock.integration.test.ts @extra
        if($LASTEXITCODE){$drawerFailed+='joint'}
        node node_modules/vitest/vitest.mjs run @workers services/test/backupRestore.integration.test.ts @extra
        if($LASTEXITCODE){$drawerFailed+='wp12'}
        $env:MYSHOP_EDITION='cloud'
        node node_modules/vitest/vitest.mjs run @workers services/corrections/test/payments.integration.test.ts services/corrections/test/readers.integration.test.ts services/corrections/test/returnKhata.integration.test.ts @extra
        if($LASTEXITCODE){$drawerFailed+='cloud'}
        $env:MYSHOP_EDITION=$mode
      }
      Write-Output "Failed suites so far: $drawerFailed"
      if ($LASTEXITCODE -and !$drawerFailed) {if ($Suite -eq "drawer") {$drawerFailed+=$mode} else {throw "WP01 $mode"}}
    }
    if($drawerFailed){throw "Drawer $drawerFailed"}
    if($Suite -eq 'drawer' -and $Phase -eq 1){
      foreach($mode in 'simple','network'){
        $source="group_a_$mode"
        $target="rehearsal_$mode"
        $archive=Join-Path $dir "$source.dump"
        $actual=& "$bin\psql.exe" -XAt -d $source -c 'SHOW data_directory'
        if($LASTEXITCODE -or $actual.Replace('/','\') -ne $env:PROOF_DATA_DIR){throw 'Unexpected rehearsal cluster'}
        & "$bin\pg_dump.exe" -Fc -f $archive -d $source
        if($LASTEXITCODE){throw "Synthetic backup $mode"}
        & "$bin\createdb.exe" $target
        if($LASTEXITCODE){throw 'Synthetic restore target'}
        & "$bin\pg_restore.exe" --exit-on-error --single-transaction -d $target $archive
        if($LASTEXITCODE){throw "Synthetic restore $mode"}
        foreach($table in 'hybrid.receipts','cashier_shifts','shop_bank_accounts','ledger_entries','journal_entries','shop_sales','shop_sale_items','shop_products'){
          $query="SELECT count(*),md5(string_agg(data,'|' ORDER BY data)) FROM (SELECT row_to_json(t)::text data FROM $table t) s"
          $before=& "$bin\psql.exe" -XAt -d $source -c $query
          if($LASTEXITCODE -or !$before){throw "Source evidence $table"}
          $after=& "$bin\psql.exe" -XAt -d $target -c $query
          if($LASTEXITCODE -or $after -ne $before){throw "Mismatch $table"}
          "PASS D02-14 $mode $table $after"
        }
      }
    }
    if ($Phase -ge 2) {
      $env:MYSHOP_EDITION='cloud'
      $env:GA_TEST_DB='group_a_host'
      & "$bin\createdb.exe" group_a_host
      if ($LASTEXITCODE) {throw 'bridge db'}
      $env:GA_TLS_DIR=$dir
      $env:GA_OPENSSL=if(Get-Command openssl -ErrorAction SilentlyContinue){(Get-Command openssl).Source}else{"$env:ProgramFiles\Git\usr\bin\openssl.exe"}
      if($Phase -eq 5 -and $Suite -eq 'delivery'){$env:WP5_REPLACEMENT='1'}
      node hybrid-tests/pairing.mjs
      if ($LASTEXITCODE) {throw 'WP02'}
    }
    if ($Phase -eq 3) {
      & "$bin\createdb.exe" group_a_old
      if ($LASTEXITCODE) {throw 'sync host'}
      foreach($mode in 'simple','network'){
        $env:MYSHOP_EDITION=$mode
        node node_modules/vitest/vitest.mjs run @workers hybrid-tests/sync.test.ts --testTimeout=90000 --hookTimeout=50000 --silent
        if ($LASTEXITCODE) {throw "WP03 $mode"}
      }
    }
    if ($Phase -eq 4) {
      & "$bin\createdb.exe" group_a_old
      if ($LASTEXITCODE) {throw 'catalogue host'}
      foreach($mode in 'simple','network'){
        $env:MYSHOP_EDITION=$mode
        node node_modules/vitest/vitest.mjs run @workers hybrid-tests/catalogue.test.ts --testTimeout=120000 --hookTimeout=60000 --silent
        if ($LASTEXITCODE) {throw "WP04 $mode"}
      }
    }
    if ($Phase -eq 5) {
      & "$bin\createdb.exe" group_a_old
      if ($LASTEXITCODE) {throw 'host'}
      $failed=@()
      foreach($mode in 'simple','network'){
        if($Edition -ne 'both' -and $mode -ne $Edition){continue}
        $env:MYSHOP_EDITION=$mode
        $env:WP5_SUITE=$Suite
        $file=if ($Suite -in 'scale','r1','r2','startup','scheduled','tax','delivery'){'orders'}else{$Suite}
        $filter='.*'
        if($Suite -eq 'delivery' -and $env:WP5_CONTINUOUS -eq '1'){
          if($env:WP5_EXAMPLE -or $env:WP5_CLOCK){throw 'Separate cash fixture required'}
          $filter='Round 2 continuous cash only'
        }
        if($Suite -eq 'delivery' -and $env:WP5_NATIVE_REVIEW -eq '1'){
          if($env:WP5_EXAMPLE -ne '610' -or $env:UNIFIED_CLOUD_BROWSER -ne '1' -or $env:WP5_CLOCK -or $env:WP5_CONTINUOUS){throw 'Native browser review requires a separate fixture'}
          $filter='checks native Cloud settlement'
        }
        # Isolate the fixed-basket clock scenarios from the other ordered stock fixtures.
        if($Suite -eq 'delivery' -and $env:WP5_CLOCK -eq '1'){
          if($env:WP5_EXAMPLE){throw 'Clock qualification requires the default synthetic identity'}
          $filter='maps a distinct warehouse|qualifies delivery clock|holds the midnight sale|preserves Hybrid access'
        }
        if($Suite -in 'r1','r2'){
          $prefix=$Suite.ToUpperInvariant()
          $filter="maps a distinct warehouse|$prefix\."
          if($Finding){$filter+="$Finding "}
        }
        node node_modules/vitest/vitest.mjs run @workers "hybrid-tests/$file.test.ts" -t $filter --testTimeout=600000 --hookTimeout=120000 --reporter=verbose
        if ($LASTEXITCODE) {$failed+=$mode}
      }
      if($failed){throw "WP05 $Suite $failed"}
    }
  } finally {
    Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    $verified = (Resolve-Path -LiteralPath $dir).Path
    if ($verified -ne $dir -or (Split-Path $verified -Parent) -ne $root.TrimEnd('\') -or
        (Split-Path $verified -Leaf) -notmatch '^myshop-hybrid-synth-[0-9a-f]{32}$' -or
        ((Get-Item -LiteralPath $verified).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe test directory' }
    $pidFile = Join-Path $verified 'db\postmaster.pid'
    if (Test-Path -LiteralPath $pidFile) {
      $owner = Get-Content -LiteralPath $pidFile -TotalCount 4
      if ($owner[1].Replace('/','\') -ne $env:PROOF_DATA_DIR -or $owner[3] -ne $env:PGPORT -or
          ($master -and $owner[0] -ne $master.Id)) { throw 'Refusing to stop an unrelated cluster' }
      & "$bin\pg_ctl.exe" -D $env:PROOF_DATA_DIR -m fast -w -t 60 stop
      if ($LASTEXITCODE) { throw "Test cluster shutdown failed in $verified" }
    }
    if (($master -and !$master.WaitForExit(15000)) -or (Test-Path -LiteralPath $pidFile)) {
      throw "Test postmaster still present in $verified"
    }
    for ($attempt=0; $attempt -lt 10 -and (Test-Path -LiteralPath $verified); $attempt++) {
      try { Remove-Item -Recurse -Force -LiteralPath $verified -ErrorAction Stop }
      catch [IO.IOException] { Start-Sleep -Milliseconds 300 }
    }
    if (Test-Path -LiteralPath $verified) { throw "Test cleanup failed in $verified" }
    Write-Output 'Disposable postmaster stopped and test directory removed'
  }
} finally {
  $lock.Dispose()
}

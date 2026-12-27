// Re-run MyShop POS elevated (Windows permission prompt) and learn what happened — without ever mistaking "the person
// said No" for "it worked".
//
// Found by the independent QA review: the previous script was `$p = Start-Process ... -Verb RunAs -Wait -PassThru; exit
// $p.ExitCode`. When the prompt is declined Start-Process fails, $p is $null, `$null.ExitCode` is $null and `exit $null`
// is exit code 0: the caller believed the elevated run had finished (and the Repair flow believed provisioning worked).
// Now: any failure to start the elevated program — a declined prompt, a blocked program, a missing file — exits 1223.
'use strict';
const { spawn } = require('child_process');

const quote = (x) => "'" + String(x).replace(/'/g, "''") + "'";

/** The PowerShell text. Exit code = the elevated program's exit code, or 1223 when it could not be started. */
function elevateScript(exe, args) {
  const list = args.map((x) => quote(String(x).includes(' ') ? '"' + x + '"' : x)).join(',');
  const withArgs = list ? ` -ArgumentList ${list}` : '';
  return `try { $p = Start-Process -FilePath ${quote(exe)}${withArgs} -Verb RunAs -Wait -PassThru -ErrorAction Stop; if ($null -eq $p) { exit 1223 }; exit $p.ExitCode } catch { exit 1223 }`;
}

/** Resolves to the elevated program's exit code; 1223 = permission not given / could not start; -1 = PowerShell failed. */
function runElevated(exe, args, { timeoutMs = 30 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve(code); } };
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', elevateScript(exe, args)], { windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(-1); }, timeoutMs);
    child.on('exit', (code) => finish(code === null ? -1 : code));
    child.on('error', () => finish(-1));
  });
}

module.exports = { elevateScript, runElevated, DECLINED: 1223 };

// The guarantee that a command-line run of MyShop POS (--provision, --verify, --backup-now, --remove-service…) always ends.
//
// NSIS' own `nsExec /TIMEOUT` is only a second line of defence: measured on this branch, the SAME compiled installer
// honours it when launched from Node (no console parent) and ignores it when launched from PowerShell / cmd — which is how
// a person, a script or the old test kit starts it. So the limit that actually matters lives here, inside the program the
// installer is waiting for: after `ms` it logs, and exits non-zero. The installer then fails and rolls back.
'use strict';

/** How long a command may run: install-time check 5 min, an interactive verify 10 min, everything else 20 min. */
function watchdogMs(argv) {
  if (argv.includes('--verify')) return argv.includes('--install-check') ? 5 * 60 * 1000 : 10 * 60 * 1000;
  return 20 * 60 * 1000;
}

/** Starts the timer; returns a function that stops it. `exit`, `log` and the timer functions are injectable for tests. */
function startWatchdog({ ms, log = () => {}, exit, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const t = setTimer(() => {
    try { log(`[error] this command took longer than ${Math.round(ms / 60000)} minute(s) and was stopped`); } catch { /* nothing more to do */ }
    exit(1);
  }, ms);
  return () => clearTimer(t);
}

module.exports = { watchdogMs, startWatchdog };

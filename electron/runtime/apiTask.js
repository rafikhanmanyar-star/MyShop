// Multi-user fix (release gate): on an installed PC the MyShop API is not started by whoever is signed in. It runs as
// NT AUTHORITY\NetworkService from a Windows scheduled task "MyShop POS API" that starts at boot and restarts after a
// failure; a small supervisor (supervisor.js, bundled node) keeps the API running and restarts it when the owner
// changes how the PC is used. So any Windows user of the PC can open MyShop, and no Windows user needs to read the
// database password (config\.env is readable by administrators, SYSTEM and NetworkService only).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TASK = 'MyShop POS API';

const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function supervisorPath(paths) {
  // Packaged: electron/runtime is unpacked next to app.asar (asarUnpack), because node.exe cannot read inside the asar.
  return path.join(path.dirname(paths.serverDir), 'app.asar.unpacked', 'electron', 'runtime', 'supervisor.js');
}

function taskXml(paths, appVersion) {
  const args = `"${supervisorPath(paths)}" --app-version ${appVersion}`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>MyShop POS service: the shop's API for this PC and, on a Main computer, its counters.</Description></RegistrationInfo>
  <Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>S-1-5-20</UserId><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(paths.nodeExe)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
      <WorkingDirectory>${xmlEscape(paths.dataRoot)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

function schtasks(args) {
  const r = spawnSync('schtasks.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

/** 'MISSING' | 'Running' | 'Ready' | 'Disabled' | … (from schtasks /query). */
function apiTaskState() {
  const r = schtasks(['/query', '/tn', TASK, '/fo', 'csv', '/nh']);
  if (r.code !== 0) return 'MISSING';
  const cols = (r.out.split(/\r?\n/)[0] || '').split('","').map((c) => c.replace(/"/g, ''));
  return cols[2] || 'UNKNOWN';
}

/** Elevated: (re)register the task for this installation and start it. Idempotent. */
function ensureApiTask(paths, appVersion) {
  const file = path.join(os.tmpdir(), `myshop-api-task-${process.pid}.xml`);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(paths, appVersion), 'utf16le')]));
  try {
    endApiTask(paths);
    const r = schtasks(['/create', '/tn', TASK, '/xml', file, '/f']);
    if (r.code !== 0) throw new Error(`schtasks /create failed: ${r.out}`);
  } finally {
    fs.rmSync(file, { force: true });
  }
  const run = schtasks(['/run', '/tn', TASK]);
  if (run.code !== 0) throw new Error(`schtasks /run failed: ${run.out}`);
  return apiTaskState();
}

/** Stop the task and any MyShop API or supervisor process of this installation (upgrade, repair, uninstall). */
function endApiTask(paths) {
  if (apiTaskState() !== 'MISSING') schtasks(['/end', '/tn', TASK]);
  const { pidsOfExecutable } = require('./maintenance');
  for (const pid of pidsOfExecutable(paths.nodeExe)) spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
}

function removeApiTask(paths) {
  endApiTask(paths);
  if (apiTaskState() !== 'MISSING') schtasks(['/delete', '/tn', TASK, '/f']);
  return apiTaskState();
}

module.exports = { TASK, taskXml, supervisorPath, apiTaskState, ensureApiTask, endApiTask, removeApiTask };

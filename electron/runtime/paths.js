// WP-03: where the standalone runtime lives (brief §3).
//  - Shipped files: resources/{node,pgsql,server,client/dist} when packaged; build/runtime + the repo in development.
//  - Shop data: %ProgramData%\MyShop\{pgdata,config,backups,logs,uploads} (MYSHOP_DATA_ROOT overrides it, for tests and
//    for the user-mode development cluster, which needs no elevation).
'use strict';
const path = require('path');

function runtimePaths({ isPackaged, resourcesPath, appPath, env = process.env }) {
  const res = isPackaged ? resourcesPath : null;
  const repo = isPackaged ? null : appPath;
  const dataRoot = env.MYSHOP_DATA_ROOT
    ? path.resolve(env.MYSHOP_DATA_ROOT)
    : path.join(env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData', 'MyShop');
  return {
    nodeExe: isPackaged ? path.join(res, 'node', 'node.exe') : path.join(repo, 'build', 'runtime', 'node', 'node.exe'),
    pgBin: isPackaged ? path.join(res, 'pgsql', 'bin') : path.join(repo, 'build', 'runtime', 'pgsql', 'bin'),
    serverDir: isPackaged ? path.join(res, 'server') : path.join(repo, 'server'),
    serverMain: isPackaged ? path.join(res, 'server', 'dist', 'api', 'index.js') : path.join(repo, 'server', 'dist', 'api', 'index.js'),
    clientDist: isPackaged ? path.join(res, 'client', 'dist') : path.join(repo, 'client', 'dist'),
    // The pinned Microsoft Visual C++ Redistributable that setup runs before provisioning (see prereq.js).
    prereqDir: isPackaged ? path.join(res, 'prereq') : path.join(repo, 'build', 'prereq'),
    dataRoot,
    pgdata: path.join(dataRoot, 'pgdata'),
    config: path.join(dataRoot, 'config'),
    envFile: path.join(dataRoot, 'config', '.env'),
    runtimeJson: path.join(dataRoot, 'config', 'runtime.json'),
    backups: path.join(dataRoot, 'backups'),
    logs: path.join(dataRoot, 'logs'),
    uploads: path.join(dataRoot, 'uploads'),
  };
}

module.exports = { runtimePaths };

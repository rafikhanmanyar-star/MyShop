/** WP-03: backups use the bundled PostgreSQL tools (PG_BIN_DIR) before PATH. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pgTool } from '../backupService.js';

const saved = process.env.PG_BIN_DIR;
afterEach(() => { if (saved === undefined) delete process.env.PG_BIN_DIR; else process.env.PG_BIN_DIR = saved; });

describe('pgTool', () => {
  it('uses PG_BIN_DIR when the tool is there, else PATH', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgbin-'));
    const exe = path.join(dir, process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump');
    fs.writeFileSync(exe, '');
    process.env.PG_BIN_DIR = dir;
    expect(pgTool('pg_dump')).toBe(exe);
    expect(pgTool('psql')).toBe('psql'); // not in that folder
    delete process.env.PG_BIN_DIR;
    expect(pgTool('pg_dump')).toBe('pg_dump');
  });
});

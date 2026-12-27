import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { getDatabaseService } from './databaseService.js';

/**
 * WP-05 Shop Network: counters (terminals) are machines, identified by their deviceId and a device token.
 *   pending --approve--> approved --counter collects the token once--> collected
 *   pending --reject---> rejected         (requests older than 24 h without a decision expire)
 * Only the token's SHA-256 is stored. A revoked terminal is refused at once (checked on every request).
 * The Main PC's own terminal (created by the first-run setup with its deviceId) is recognised on loopback only.
 */
export const ONLINE_MS = 60_000;
const REQUEST_TTL_H = 24;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class LanError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');
const safeEqualHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
function pairCode(): string {
  const b = randomBytes(6);
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}
const isLoopback = (ip?: string | null) => !!ip && /^(127\.|::1$|::ffff:127\.)/.test(ip);

export interface DeviceContext {
  terminalId: string;
  terminalName: string;
  deviceId: string;
  kind: 'main' | 'counter';
}

export class LanService {
  private db = getDatabaseService();

  private async tenantId(): Promise<string> {
    const rows = await this.db.query('SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1');
    if (!rows.length) throw new LanError(409, 'NOT_SET_UP', 'The Main computer has not been set up yet.');
    return rows[0].id;
  }

  /** A counter asks to join. One open request per device (a repeat returns the same request and code). */
  async createPairRequest(input: { deviceId?: string; deviceName?: string; appVersion?: string }, ip: string | null) {
    const deviceId = String(input.deviceId ?? '').trim();
    const deviceName = String(input.deviceName ?? '').trim().slice(0, 60) || 'Counter';
    if (!UUID.test(deviceId)) throw new LanError(400, 'BAD_DEVICE', 'Invalid device id.');
    const tenantId = await this.tenantId();
    // A device that was a counter before (e.g. reinstalled) asks again; the owner approves again.
    const main = await this.db.query("SELECT 1 FROM shop_terminals WHERE tenant_id = $1 AND device_id = $2 AND code = 'T-MAIN-01'", [tenantId, deviceId]);
    if (main.length) throw new LanError(409, 'IS_MAIN', 'This computer is the Main computer.');
    await this.db.execute(
      `UPDATE terminal_pair_requests SET status = 'expired'
        WHERE tenant_id = $1 AND status = 'pending' AND created_at < NOW() - INTERVAL '${REQUEST_TTL_H} hours'`,
      [tenantId]
    );
    const open = await this.db.query(
      `SELECT id, code FROM terminal_pair_requests WHERE tenant_id = $1 AND device_id = $2 AND status IN ('pending', 'approved') ORDER BY created_at DESC LIMIT 1`,
      [tenantId, deviceId]
    );
    if (open.length) return { requestId: open[0].id as string, code: open[0].code as string };
    const id = randomUUID();
    const code = pairCode();
    await this.db.execute(
      `INSERT INTO terminal_pair_requests (id, tenant_id, device_id, device_name, app_version, code, requester_ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, tenantId, deviceId, deviceName, String(input.appVersion ?? '').slice(0, 40) || null, code, ip]
    );
    return { requestId: id, code };
  }

  /**
   * The counter polls its request. After approval the FIRST poll from the same device gets the device token (once);
   * the request is then "collected" and later polls never see a token again.
   */
  async pairStatus(requestId: string, deviceId: string) {
    return this.db.transaction(async (tx: any) => {
      const rows = await tx.query(
        `SELECT r.*, t.name AS terminal_name FROM terminal_pair_requests r LEFT JOIN shop_terminals t ON t.id = r.terminal_id
          WHERE r.id = $1 FOR UPDATE OF r`,
        [requestId]
      );
      const r = rows[0];
      if (!r || r.device_id !== deviceId) throw new LanError(404, 'NOT_FOUND', 'Pair request not found.');
      if (r.status === 'approved') {
        const token = randomBytes(32).toString('base64url');
        await tx.execute(
          'UPDATE shop_terminals SET device_token_hash = $1, device_id = $2, revoked_at = NULL, updated_at = NOW() WHERE id = $3',
          [hashToken(token), r.device_id, r.terminal_id]
        );
        await tx.execute("UPDATE terminal_pair_requests SET status = 'collected', collected_at = NOW() WHERE id = $1", [r.id]);
        return { status: 'approved' as const, terminalId: r.terminal_id as string, terminalName: r.terminal_name as string, deviceToken: token };
      }
      if (r.status === 'collected') return { status: 'collected' as const, terminalId: r.terminal_id as string, terminalName: r.terminal_name as string };
      return { status: r.status as 'pending' | 'rejected' | 'expired' };
    });
  }

  async listPairRequests(tenantId: string) {
    return this.db.query(
      `SELECT id, device_id AS "deviceId", device_name AS "deviceName", app_version AS "appVersion", code, requester_ip AS "ip",
              status, created_at AS "createdAt"
         FROM terminal_pair_requests
        WHERE tenant_id = $1 AND status = 'pending' AND created_at > NOW() - INTERVAL '${REQUEST_TTL_H} hours'
        ORDER BY created_at ASC`,
      [tenantId]
    );
  }

  /** Approve: a new terminal named `name` (or the device's existing terminal), in the main branch. */
  async approve(tenantId: string, requestId: string, opts: { name?: string; decidedBy: string }) {
    return this.db.transaction(async (tx: any) => {
      const rows = await tx.query('SELECT * FROM terminal_pair_requests WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [requestId, tenantId]);
      const r = rows[0];
      if (!r) throw new LanError(404, 'NOT_FOUND', 'Pair request not found.');
      if (r.status !== 'pending') throw new LanError(409, 'NOT_PENDING', 'This request was already decided.');
      const name = String(opts.name ?? '').trim().slice(0, 60) || r.device_name;
      const existing = await tx.query('SELECT id FROM shop_terminals WHERE tenant_id = $1 AND device_id = $2', [tenantId, r.device_id]);
      let terminalId: string;
      if (existing.length) {
        terminalId = existing[0].id;
        await tx.execute('UPDATE shop_terminals SET name = $1, device_token_hash = NULL, revoked_at = NULL, updated_at = NOW() WHERE id = $2', [name, terminalId]);
      } else {
        const branch = await tx.query(`SELECT id, code FROM shop_branches WHERE tenant_id = $1 ORDER BY (code = 'MAIN') DESC, created_at ASC LIMIT 1`, [tenantId]);
        if (!branch.length) throw new LanError(409, 'NO_BRANCH', 'The shop has no branch.');
        const n = await tx.query('SELECT count(*)::int AS n FROM shop_terminals WHERE tenant_id = $1', [tenantId]);
        const ins = await tx.query(
          `INSERT INTO shop_terminals (tenant_id, branch_id, name, code, device_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [tenantId, branch[0].id, name, `T-${branch[0].code}-${String(n[0].n + 1).padStart(2, '0')}-${randomBytes(2).toString('hex')}`, r.device_id]
        );
        terminalId = ins[0].id;
      }
      await tx.execute(
        `UPDATE terminal_pair_requests SET status = 'approved', terminal_id = $1, decided_by = $2, decided_at = NOW() WHERE id = $3`,
        [terminalId, opts.decidedBy, requestId]
      );
      return { terminalId, name };
    });
  }

  async reject(tenantId: string, requestId: string, decidedBy: string) {
    const r = await this.db.query(
      `UPDATE terminal_pair_requests SET status = 'rejected', decided_by = $1, decided_at = NOW()
        WHERE id = $2 AND tenant_id = $3 AND status = 'pending' RETURNING id`,
      [decidedBy, requestId, tenantId]
    );
    if (!r.length) throw new LanError(404, 'NOT_FOUND', 'No pending request with this id.');
  }

  /** Revoke a counter: its token stops working at once; its sessions lose the terminal. The Main PC cannot be revoked. */
  async revoke(tenantId: string, terminalId: string) {
    return this.db.transaction(async (tx: any) => {
      const t = await tx.query('SELECT id, device_token_hash, device_id FROM shop_terminals WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [terminalId, tenantId]);
      if (!t.length) throw new LanError(404, 'NOT_FOUND', 'Terminal not found.');
      if ((await tx.query("SELECT 1 FROM shop_terminals WHERE id = $1 AND code = 'T-MAIN-01'", [terminalId])).length) {
        throw new LanError(409, 'MAIN_PC', 'The Main computer cannot be removed from here.');
      }
      await tx.execute('UPDATE shop_terminals SET device_token_hash = NULL, revoked_at = NOW(), updated_at = NOW() WHERE id = $1', [terminalId]);
      await tx.execute('UPDATE user_sessions SET pos_terminal_id = NULL WHERE tenant_id = $1 AND pos_terminal_id = $2', [tenantId, terminalId]);
    });
  }

  async rename(tenantId: string, terminalId: string, name: string) {
    const n = String(name ?? '').trim().slice(0, 60);
    if (!n) throw new LanError(400, 'BAD_NAME', 'Enter a name.');
    const r = await this.db.query('UPDATE shop_terminals SET name = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3 RETURNING id', [n, terminalId, tenantId]);
    if (!r.length) throw new LanError(404, 'NOT_FOUND', 'Terminal not found.');
  }

  async listTerminals(tenantId: string) {
    const rows = await this.db.query(
      `SELECT id, name, code, device_id AS "deviceId", last_seen_at AS "lastSeenAt", last_ip AS "ip", app_version AS "appVersion",
              revoked_at AS "revokedAt", (device_token_hash IS NOT NULL) AS "paired", (code = 'T-MAIN-01') AS "isMain"
         FROM shop_terminals WHERE tenant_id = $1 AND NOT restored_historical ORDER BY (code = 'T-MAIN-01') DESC, name ASC`,
      [tenantId]
    );
    const now = Date.now();
    return rows.map((t: any) => ({
      ...t,
      appVersion: t.isMain ? process.env.MYSHOP_APP_VERSION || t.appVersion : t.appVersion,
      online: t.isMain || (!!t.lastSeenAt && now - new Date(t.lastSeenAt).getTime() < ONLINE_MS && !t.revokedAt),
    }));
  }

  /** Which registered machine sent this request (null = not a registered counter). Checked on every request. */
  async resolveDevice(deviceId: string | undefined, token: string | undefined, ip: string | null): Promise<DeviceContext | null> {
    const id = String(deviceId ?? '').trim();
    if (!UUID.test(id)) return null;
    const rows = await this.db.query(
      'SELECT id, name, code, device_token_hash, revoked_at FROM shop_terminals WHERE device_id = $1 LIMIT 1',
      [id]
    );
    const t = rows[0];
    if (!t || t.revoked_at) return null;
    if (t.device_token_hash) {
      const given = String(token ?? '');
      if (!given || !safeEqualHex(hashToken(given), t.device_token_hash)) return null;
      return { terminalId: t.id, terminalName: t.name, deviceId: id, kind: 'counter' };
    }
    // The Main PC's own terminal has no token: it is trusted only from this computer.
    if (t.code === 'T-MAIN-01' && isLoopback(ip)) return { terminalId: t.id, terminalName: t.name, deviceId: id, kind: 'main' };
    return null;
  }

  /**
   * WP-05-5: a counter asks this Main computer to confirm that the owner allows it to switch here. The owner's own
   * username and password are checked on this Main computer (an active owner/admin only); both outcomes are audited.
   * `knownCounter` tells the counter whether it is already approved here (else it will ask to pair).
   */
  async confirmMainChange(input: { username?: unknown; password?: unknown; deviceId?: unknown; fromHost?: unknown }, ip: string | null) {
    const username = String(input.username ?? '').trim();
    const password = String(input.password ?? '');
    const deviceId = String(input.deviceId ?? '').trim();
    if (!username || !password) throw new LanError(400, 'OWNER_REQUIRED', "Type the owner's username and password.");
    const u = (await this.db.query(
      `SELECT id, tenant_id, name, role, password, is_active FROM users WHERE username = $1 LIMIT 1`,
      [username]
    ))[0];
    const bcrypt = (await import('bcryptjs')).default;
    const ok = !!u && u.is_active && u.role === 'admin' && (await bcrypt.compare(password, u.password));
    if (u) {
      const { writeAudit } = await import('./corrections/audit.js');
      await writeAudit(this.db, u.tenant_id, {
        entity: 'terminal', entityId: UUID.test(deviceId) ? deviceId : 'unknown-device',
        action: ok ? 'counter_main_change_confirmed' : 'counter_main_change_refused',
        actor: { id: u.id, name: u.name ?? username, role: u.role },
        reason: `Counter at ${ip ?? 'unknown address'} switching its Main computer${input.fromHost ? ` from ${String(input.fromHost).slice(0, 100)}` : ''}`,
      }).catch(() => {});
    }
    if (!ok) throw new LanError(403, 'OWNER_PASSWORD_WRONG', "That is not the owner's username and password on this Main computer.");
    const t = UUID.test(deviceId)
      ? (await this.db.query('SELECT id, revoked_at FROM shop_terminals WHERE device_id = $1 LIMIT 1', [deviceId]))[0]
      : null;
    return { ok: true, knownCounter: !!t && !t.revoked_at };
  }

  async heartbeat(device: DeviceContext, ip: string | null, appVersion?: string) {
    await this.db.execute(
      'UPDATE shop_terminals SET last_seen_at = NOW(), last_ip = $1, app_version = COALESCE($2, app_version) WHERE id = $3',
      [ip, appVersion ? String(appVersion).slice(0, 40) : null, device.terminalId]
    );
  }
}

let instance: LanService | null = null;
export function getLanService(): LanService {
  if (!instance) instance = new LanService();
  return instance;
}

import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { getDatabaseService } from './databaseService.js';
import { getCoaSeedService } from './coaSeedService.js';
import { provisionStandardPostingDefaults } from './standardPosting.js';

/**
 * WP-04 first-run setup (Simple / Network Main PC). Creates the one hidden shop (AD-5) and its owner in a single
 * transaction, under an advisory lock, only while no shop exists: tenant, owner (admin), main branch with its
 * terminal (this PC's deviceId, AD-7) and warehouse, currency, receipt and printer settings, chart of accounts.
 * The client then signs in normally with the owner's username and password.
 */
export interface InitializeInput {
  shop: { name: string; phone?: string; address?: string; currency?: string; timezone?: string; taxId?: string };
  admin: { name: string; username: string; password: string };
  receipt?: { paperWidth?: '58' | '80'; header?: string; footer?: string; printerName?: string };
  device?: { id?: string; name?: string };
}

export class SetupValidationError extends Error {
  constructor(public field: string, message: string) {
    super(message);
  }
}
export class AlreadyProvisionedError extends Error {
  constructor() {
    super('This shop is already set up. Sign in instead.');
  }
}

const trim = (v: unknown, max: number): string => String(v ?? '').trim().slice(0, max);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Normalised, validated input; throws SetupValidationError naming the field. */
export function validateInitialize(body: any): Required<Pick<InitializeInput, 'shop' | 'admin'>> & { receipt: NonNullable<InitializeInput['receipt']>; device: NonNullable<InitializeInput['device']> } {
  const shop = body?.shop ?? {};
  const admin = body?.admin ?? {};
  const receipt = body?.receipt ?? {};
  const device = body?.device ?? {};
  const name = trim(shop.name, 120);
  if (!name) throw new SetupValidationError('shop.name', 'Enter the shop name.');
  const currency = trim(shop.currency || 'PKR', 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new SetupValidationError('shop.currency', 'Choose a currency.');
  const timezone = trim(shop.timezone || 'Asia/Karachi', 64);
  if (!validTimeZone(timezone)) throw new SetupValidationError('shop.timezone', 'Choose a valid time zone.');
  const ownerName = trim(admin.name, 120);
  if (!ownerName) throw new SetupValidationError('admin.name', "Enter the owner's name.");
  const username = trim(admin.username, 32);
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) {
    throw new SetupValidationError('admin.username', 'Username: 3 to 32 letters, numbers, dots, dashes or underscores.');
  }
  const password = String(admin.password ?? '');
  if (password.length < 8) throw new SetupValidationError('admin.password', 'Password: at least 8 characters.');
  if (password.length > 128) throw new SetupValidationError('admin.password', 'Password: at most 128 characters.');
  const paperWidth = receipt.paperWidth === '58' ? '58' : '80';
  const deviceId = trim(device.id, 64);
  if (deviceId && !UUID.test(deviceId)) throw new SetupValidationError('device.id', 'Invalid device id.');
  return {
    shop: { name, phone: trim(shop.phone, 40), address: trim(shop.address, 300), currency, timezone, taxId: trim(shop.taxId, 40) },
    admin: { name: ownerName, username, password },
    receipt: { paperWidth, header: trim(receipt.header, 200), footer: trim(receipt.footer, 300), printerName: trim(receipt.printerName, 200) },
    device: { id: deviceId || undefined, name: trim(device.name, 60) || undefined },
  };
}

export class SetupService {
  private db = getDatabaseService();

  async isProvisioned(): Promise<boolean> {
    const rows = await this.db.query('SELECT 1 FROM tenants LIMIT 1');
    return rows.length > 0;
  }

  async initialize(body: unknown): Promise<{ tenantId: string; shopName: string; username: string; terminalId: string }> {
    const input = validateInitialize(body);
    const hashed = await bcrypt.hash(input.admin.password, 10);
    return this.db.transaction(async (tx: any) => {
      // One setup at a time, and only once: the lock is held until COMMIT, the check runs under it.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('myshop:setup:initialize'))");
      const existing = await tx.query('SELECT 1 FROM tenants LIMIT 1');
      if (existing.length > 0) throw new AlreadyProvisionedError();

      const tenantId = `tenant_${randomUUID()}`;
      const userId = `user_${randomUUID()}`;
      await tx.execute(
        `INSERT INTO tenants (id, name, company_name, email, phone, address, slug, timezone)
         VALUES ($1, $2, $2, 'owner@standalone.local', $3, $4, 'standalone', $5)`,
        [tenantId, input.shop.name, input.shop.phone || null, input.shop.address || null, input.shop.timezone]
      );
      await tx.execute(
        `INSERT INTO users (id, tenant_id, username, name, role, password, is_active)
         VALUES ($1, $2, $3, $4, 'admin', $5, TRUE)`,
        [userId, tenantId, input.admin.username, input.admin.name, hashed]
      );

      // Main branch = its warehouse (same id), and this PC as its first terminal.
      const branchId = randomUUID();
      await tx.execute(
        `INSERT INTO shop_branches (id, tenant_id, name, code, type, region, manager_name, contact_no, timezone,
                                    open_time, close_time, location, address, is_active)
         VALUES ($1, $2, $3, 'MAIN', 'Flagship', '', $4, $5, $6, '09:00', '21:00', 'Shop', $7, TRUE)`,
        [branchId, tenantId, input.shop.name, input.admin.name, input.shop.phone || '', input.shop.timezone, input.shop.address || null]
      );
      await tx.execute(
        `INSERT INTO shop_warehouses (id, tenant_id, name, code, location) VALUES ($1, $2, $3, 'MAIN', 'Shop')`,
        [branchId, tenantId, input.shop.name]
      );
      const term = await tx.query(
        `INSERT INTO shop_terminals (tenant_id, branch_id, name, code, device_id)
         VALUES ($1, $2, $3, 'T-MAIN-01', $4) RETURNING id`,
        [tenantId, branchId, input.device.name || 'Counter 1', input.device.id || null]
      );

      await tx.execute(
        `INSERT INTO shop_settings (tenant_id, currency) VALUES ($1, $2)
         ON CONFLICT (tenant_id) DO UPDATE SET currency = EXCLUDED.currency, updated_at = NOW()`,
        [tenantId, input.shop.currency]
      );
      await tx.execute(
        `INSERT INTO pos_receipt_settings (tenant_id, receipt_width, shop_name, shop_address, shop_phone, tax_id, footer_message)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id) DO UPDATE SET receipt_width = EXCLUDED.receipt_width, shop_name = EXCLUDED.shop_name,
           shop_address = EXCLUDED.shop_address, shop_phone = EXCLUDED.shop_phone, tax_id = EXCLUDED.tax_id,
           footer_message = EXCLUDED.footer_message, updated_at = NOW()`,
        [
          tenantId,
          `${input.receipt.paperWidth}mm`,
          input.receipt.header || input.shop.name,
          input.shop.address || null,
          input.shop.phone || null,
          input.shop.taxId || null,
          input.receipt.footer || null,
        ]
      );
      if (input.receipt.printerName) {
        await tx.execute(`INSERT INTO pos_settings (tenant_id, default_printer_name) VALUES ($1, $2)`, [tenantId, input.receipt.printerName]);
      }

      await getCoaSeedService().seedDefaultChartOfAccounts(tenantId, tx);
      // UAT25 D-01/D-02: approved standard expense heads and one zero-balance cash account, same transaction.
      await provisionStandardPostingDefaults(tx, tenantId);
      return { tenantId, shopName: input.shop.name, username: input.admin.username, terminalId: String(term[0].id) };
    });
  }
}

let instance: SetupService | null = null;
export function getSetupService(): SetupService {
  if (!instance) instance = new SetupService();
  return instance;
}

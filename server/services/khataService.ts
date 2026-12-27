import { counterCashSource, type CashSource, type CashSourceRequest } from './cashDrawer.js';
import { routeJournalToSafe } from './safeCash.js';
import { getDatabaseService } from './databaseService.js';
import { getAccountingService } from './accountingService.js';
import { COA } from '../constants/accountCodes.js';
import { normalizePakistanMobileTo92Digits } from '../utils/pakistanMobile.js';
import { UseCorrectionsError } from './corrections/types.js';

export interface KhataLedgerEntry {
  id: string;
  customer_id: string;
  order_id: string | null;
  type: 'debit' | 'credit';
  amount: number;
  note: string | null;
  created_at: string;
  customer_name?: string;
  sale_number?: string;
  /** For debits: amount not yet covered by linked credits */
  remaining_debit?: number;
  /** For credits: which debit line this payment applies to */
  linked_debit_id?: string | null;
  /** WP-17: 'reversed' | 'reversal' | 'corrected' | 'correction' when the row is part of a correction */
  correction_status?: string | null;
  reverses_id?: string | null;
  payment_group_id?: string | null;
}

export interface KhataSummaryRow {
  customer_id: string;
  customer_name: string;
  total_debit: number;
  total_credit: number;
  balance: number;
}

export interface KhataPaymentAllocation {
  debitLedgerId: string;
  amount: number;
}

/** Human-readable payment note / journal description listing settled invoices. */
export function buildKhataPaymentDescription(params: {
  totalAmount: number;
  invoices: Array<{ ref: string; amount: number }>;
  userNote?: string | null;
}): string {
  const invPart = params.invoices
    .map((i) => `${i.ref} (${i.amount.toFixed(2)})`)
    .join('; ');
  let text = `Payment ${params.totalAmount.toFixed(2)} — Invoices: ${invPart}`;
  const extra = params.userNote?.trim();
  if (extra) text += ` — ${extra}`;
  return text;
}

let instance: KhataService | null = null;

export function getKhataService(): KhataService {
  if (!instance) instance = new KhataService();
  return instance;
}

/**
 * Per-debit remaining balance: linked credits first, then unallocated credits
 * applied FIFO (oldest debits first). Matches how balances net out when payments
 * are recorded without applyToLedgerId.
 */
export function computeDebitRemainingById(
  allRows: Array<{
    id: string;
    type: string;
    amount: unknown;
    linked_debit_id: string | null;
    created_at: string | Date;
    correction_status?: string | null;
  }>
): Map<string, number> {
  // WP-17: a reversed row and its mirror cancel out; neither takes part in applying payments.
  const cancelled = new Set(
    allRows.filter((r) => r.correction_status === 'reversed' || r.correction_status === 'corrected' || r.correction_status === 'reversal').map((r) => r.id)
  );
  const rows = allRows
    .filter((r) => !cancelled.has(r.id))
    .map((r) => (r.linked_debit_id && cancelled.has(r.linked_debit_id) ? { ...r, linked_debit_id: null } : r));
  const sorted = [...rows].sort((a, b) => {
    const ta = new Date(a.created_at).getTime();
    const tb = new Date(b.created_at).getTime();
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });
  const linkedSum = new Map<string, number>();
  for (const row of sorted) {
    if (row.type !== 'credit') continue;
    const amt = Number(row.amount);
    if (!row.linked_debit_id) continue;
    const k = row.linked_debit_id;
    linkedSum.set(k, (linkedSum.get(k) || 0) + amt);
  }
  let unlinkedPool = 0;
  for (const row of sorted) {
    if (row.type !== 'credit' || row.linked_debit_id) continue;
    unlinkedPool += Number(row.amount);
  }
  unlinkedPool = Math.round(unlinkedPool * 100) / 100;
  const out = new Map<string, number>();
  for (const row of sorted) {
    if (row.type !== 'debit') continue;
    let r = Number(row.amount) - (linkedSum.get(row.id) || 0);
    r = Math.max(0, Math.round(r * 100) / 100);
    const take = Math.min(r, unlinkedPool);
    r = Math.round((r - take) * 100) / 100;
    unlinkedPool = Math.round((unlinkedPool - take) * 100) / 100;
    out.set(row.id, Math.max(0, r));
  }
  return out;
}

export class KhataService {
  private db = getDatabaseService();

  async addDebit(tenantId: string, customerId: string, orderId: string | null, amount: number, note?: string): Promise<string> {
    const res = await this.db.query(
      `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note)
       VALUES ($1, $2, $3, 'debit', $4, $5)
       RETURNING id`,
      [tenantId, customerId, orderId, amount, note || null]
    );
    return res[0].id;
  }

  /**
   * Record khata payment: credit khata ledger, increase bank/cash (shop_bank_accounts + GL),
   * credit Trade Receivables so GL matches khata collections.
   */
  async receivePayment(tenantId: string, params: ReceivePaymentParams): Promise<string> {
    const ledgerId = await this.db.transaction((client) => this.receivePaymentInTransaction(client, tenantId, params));
    const { notifyDailyReportUpdated } = await import('./dailyReportNotify.js');
    notifyDailyReportUpdated(tenantId).catch(() => {});
    return ledgerId;
  }

  /**
   * The posting itself, inside the caller's transaction. Also used by the corrections engine for a corrected
   * payment. Returns the first credit row id (the payment's group id and journal source).
   */
  async receivePaymentInTransaction(
    client: any,
    tenantId: string,
    params: ReceivePaymentParams,
    opts: { createdBy?: string | null; correctedFromId?: string | null } = {}
  ): Promise<string> {
    const accounting = getAccountingService();
    const getAcc = (code: string, name: string, type: 'Asset' | 'Liability' | 'Equity' | 'Income' | 'Expense', c: any) =>
      accounting.getOrCreateAccountByCode(tenantId, code, name, type, c);
    let source: CashSource | null = null;
    const tagPayment = async (creditIds: string[], journalId: string) => {
      await client.query(
        `UPDATE khata_ledger SET payment_group_id = $1, journal_entry_id = $2, bank_account_id = $3, created_by = $4,
           corrected_from_id = $5, correction_status = $6, shift_id = $9, terminal_id = $10, cash_source = $11, cash_source_note = $12
         WHERE tenant_id = $7 AND id = ANY($8::text[])`,
        [creditIds[0], journalId, params.bankAccountId, opts.createdBy ?? params.userId ?? null, opts.correctedFromId ?? null,
          opts.correctedFromId ? 'correction' : null, tenantId, creditIds,
          source?.kind === 'drawer' ? source.shift.id : null, source?.kind === 'drawer' ? source.shift.terminal_id : null,
          source?.kind ?? null, source?.kind === 'safe' ? source.note : null]
      );
      // WP-21-D5: cash received into the safe goes to Cash in Safe, not the drawer's cash account.
      if (source?.kind === 'safe') await routeJournalToSafe(client, tenantId, journalId);
    };

    {
      const roundedAmount = Math.round(params.amount * 100) / 100;
      if (!Number.isFinite(roundedAmount) || roundedAmount <= 0) {
        throw new Error('amount must be a positive number');
      }

      const banks = await client.query(
        `SELECT id, chart_account_id, name, account_type FROM shop_bank_accounts
         WHERE id = $1 AND tenant_id = $2 AND is_active = TRUE`,
        [params.bankAccountId, tenantId]
      );
      if (banks.length === 0) {
        throw new Error('Deposit account not found or inactive');
      }
      const bankRow = banks[0] as { id: string; chart_account_id: string | null; name: string; account_type: string };
      if (!bankRow.chart_account_id) {
        throw new Error('Deposit account must be linked to the chart of accounts');
      }
      // UAT F11: cash received into a Cash account goes into a drawer (derived and checked here) or, for the owner with a
      // note, into the safe; bank deposits need neither.
      // uat.30 N-1: in every edition (outside Simple without new refusals; see cashDrawer.counterCashSource).
      if (bankRow.account_type === 'Cash') {
        source = await counterCashSource(client, tenantId, params.userId ?? opts.createdBy, params.userRole, params.cashSource, 'receipt');
      }

      // UAT25 MD-07: one payment per customer at a time, so two concurrent payments cannot both pass the balance check.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('myshop:khata-pay:' || $1 || ':' || $2))`, [tenantId, params.customerId]);
      const fifoRows = await client.query(
        `SELECT id, type, amount, linked_debit_id, created_at, correction_status FROM khata_ledger
         WHERE tenant_id = $1 AND customer_id = $2
         ORDER BY created_at ASC, id ASC`,
        [tenantId, params.customerId]
      );
      const fifoRemaining = computeDebitRemainingById(fifoRows as any[]);

      const debitRef = (row: { sale_number?: string | null; note?: string | null; id: string }) => {
        const sn = row.sale_number?.trim();
        if (sn && /^SALE-/i.test(sn)) return sn;
        const note = row.note?.trim();
        if (note) {
          const m = note.match(/SALE-\d+/i);
          if (m) return m[0];
        }
        if (sn) return sn;
        const short = String(row.id).replace(/-/g, '').slice(0, 8).toUpperCase();
        return `INV-${short}`;
      };

      let allocations: KhataPaymentAllocation[] = Array.isArray(params.allocations)
        ? params.allocations.filter((a) => a?.debitLedgerId && Number(a.amount) > 0)
        : [];

      if (allocations.length === 0 && params.applyToLedgerId?.trim()) {
        allocations = [{ debitLedgerId: params.applyToLedgerId.trim(), amount: roundedAmount }];
      }

      const assetAccId = bankRow.chart_account_id;
      const arAcc = await getAcc(COA.TRADE_RECEIVABLES, 'Trade Receivables', 'Asset', client);

      if (allocations.length > 0) {
        let allocSum = 0;
        const invoiceLines: Array<{ ref: string; amount: number }> = [];
        const seenDebit = new Set<string>();

        for (const alloc of allocations) {
          const debitId = alloc.debitLedgerId.trim();
          if (seenDebit.has(debitId)) throw new Error('Duplicate invoice in payment allocation');
          seenDebit.add(debitId);

          const amt = Math.round(Number(alloc.amount) * 100) / 100;
          if (!Number.isFinite(amt) || amt <= 0) throw new Error('Each allocation amount must be positive');

          const deb = await client.query(
            `SELECT k.id, k.type, k.amount, k.customer_id, k.note, s.sale_number
             FROM khata_ledger k
             LEFT JOIN shop_sales s ON s.id = k.order_id AND s.tenant_id = k.tenant_id
             WHERE k.id = $1 AND k.tenant_id = $2
             FOR UPDATE OF k`,
            [debitId, tenantId]
          );
          if (deb.length === 0) throw new Error('Debit ledger line not found');
          const row = deb[0] as {
            type: string;
            customer_id: string;
            sale_number?: string | null;
            note?: string | null;
            id: string;
          };
          if (row.type !== 'debit') throw new Error('Payment can only be applied to debit (invoice) lines');
          if (row.customer_id !== params.customerId) throw new Error('Debit line does not belong to this customer');

          const remaining = Math.round((fifoRemaining.get(debitId) ?? 0) * 100) / 100;
          if (remaining <= 0) throw new Error(`Invoice ${debitRef(row)} is already fully paid`);
          if (amt > remaining + 0.01) {
            throw new Error(`Amount for ${debitRef(row)} exceeds remaining balance (${remaining.toFixed(2)})`);
          }

          allocSum += amt;
          invoiceLines.push({ ref: debitRef(row), amount: amt });
        }

        allocSum = Math.round(allocSum * 100) / 100;
        if (Math.abs(allocSum - roundedAmount) > 0.01) {
          throw new Error(`Payment amount (${roundedAmount.toFixed(2)}) must equal sum of selected invoices (${allocSum.toFixed(2)})`);
        }

        const paymentNote = buildKhataPaymentDescription({
          totalAmount: roundedAmount,
          invoices: invoiceLines,
          userNote: params.note,
        });

        const creditIds: string[] = [];
        for (const alloc of allocations) {
          const amt = Math.round(Number(alloc.amount) * 100) / 100;
          const ins = await client.query(
            `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note, linked_debit_id)
             VALUES ($1, $2, NULL, 'credit', $3, $4, $5)
             RETURNING id`,
            [tenantId, params.customerId, amt, paymentNote, alloc.debitLedgerId.trim()]
          );
          creditIds.push(ins[0].id as string);
        }

        const kId = creditIds[0];

        await client.query(
          `UPDATE shop_bank_accounts
           SET balance = COALESCE(balance, 0) + $1, updated_at = NOW()
           WHERE id = $2 AND tenant_id = $3`,
          [roundedAmount, params.bankAccountId, tenantId]
        );

        const reference = `KHATA-PAY-${kId}`;
        const jRes = await client.query(
          `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
           VALUES ($1, NOW(), $2, $3, 'Khata', $4, 'Posted')
           RETURNING id`,
          [tenantId, reference, paymentNote, kId]
        );
        const journalId = jRes[0].id as string;

        await client.query(
          `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
           VALUES ($1, $2, $3, $4, 0)`,
          [tenantId, journalId, assetAccId, roundedAmount]
        );
        await client.query(
          `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
           VALUES ($1, $2, $3, 0, $4)`,
          [tenantId, journalId, arAcc, roundedAmount]
        );
        await tagPayment(creditIds, journalId);

        await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);
        return kId;
      }

      let linkedDebitId: string | null = params.applyToLedgerId?.trim() || null;
      if (linkedDebitId) {
        const deb = await client.query(
          `SELECT id, type, amount, customer_id FROM khata_ledger WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
          [linkedDebitId, tenantId]
        );
        if (deb.length === 0) throw new Error('Debit ledger line not found');
        const row = deb[0] as { type: string; amount: unknown; customer_id: string };
        if (row.type !== 'debit') throw new Error('Payment can only be applied to a debit line');
        if (row.customer_id !== params.customerId) throw new Error('Debit line does not belong to this customer');
        const remaining = Math.round((fifoRemaining.get(linkedDebitId) ?? 0) * 100) / 100;
        if (remaining <= 0) throw new Error('This debit is already fully paid');
        if (roundedAmount > remaining + 0.01) {
          throw new Error(`Amount exceeds remaining balance for this line (${remaining.toFixed(2)})`);
        }
      } else {
        // UAT25 MD-07: no customer-advance workflow exists, so a payment may not exceed what the customer owes
        // (it would leave a silent negative receivable).
        const owed = Math.round([...fifoRemaining.values()].reduce((s, v) => s + v, 0) * 100) / 100;
        if (owed <= 0) throw new Error('Payment exceeds the balance: this customer owes nothing.');
        if (roundedAmount > owed + 0.005) throw new Error(`Payment exceeds the balance owed (${owed.toFixed(2)}). Record at most that amount.`);
      }

      const ins = await client.query(
        `INSERT INTO khata_ledger (tenant_id, customer_id, order_id, type, amount, note, linked_debit_id)
         VALUES ($1, $2, NULL, 'credit', $3, $4, $5)
         RETURNING id`,
        [tenantId, params.customerId, roundedAmount, params.note ?? null, linkedDebitId]
      );
      const kId = ins[0].id as string;

      await client.query(
        `UPDATE shop_bank_accounts
         SET balance = COALESCE(balance, 0) + $1, updated_at = NOW()
         WHERE id = $2 AND tenant_id = $3`,
        [roundedAmount, params.bankAccountId, tenantId]
      );

      const reference = `KHATA-PAY-${kId}`;
      const description =
        params.note?.trim() || `Khata payment received (${bankRow.name || 'deposit'})`;

      const jRes = await client.query(
        `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status)
         VALUES ($1, NOW(), $2, $3, 'Khata', $4, 'Posted')
         RETURNING id`,
        [tenantId, reference, description, kId]
      );
      const journalId = jRes[0].id as string;

      await client.query(
        `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
         VALUES ($1, $2, $3, $4, 0)`,
        [tenantId, journalId, assetAccId, roundedAmount]
      );
      await client.query(
        `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit)
         VALUES ($1, $2, $3, 0, $4)`,
        [tenantId, journalId, arAcc, roundedAmount]
      );
      await tagPayment([kId], journalId);

      await client.query('DELETE FROM report_aggregates WHERE tenant_id = $1', [tenantId]);

      return kId;
    }
  }

  async getLedger(tenantId: string, customerId?: string): Promise<KhataLedgerEntry[]> {
    const baseSelect = `
        SELECT k.id, k.customer_id, k.order_id, k.type, k.amount, k.note, k.created_at,
               k.linked_debit_id, k.correction_status, k.reverses_id, k.payment_group_id,
               c.name AS customer_name, s.sale_number
        FROM khata_ledger k
        LEFT JOIN contacts c ON c.id = k.customer_id AND c.tenant_id = k.tenant_id
        LEFT JOIN shop_sales s ON s.id = k.order_id AND s.tenant_id = k.tenant_id
    `;
    if (customerId) {
      const rows = await this.db.query(
        `${baseSelect}
         WHERE k.tenant_id = $1 AND k.customer_id = $2
         ORDER BY k.created_at ASC, k.id ASC`,
        [tenantId, customerId]
      );
      const remainingById = computeDebitRemainingById(rows as any[]);
      const mapped = (rows as any[]).map((r) => ({
        id: r.id,
        customer_id: r.customer_id,
        order_id: r.order_id,
        type: r.type,
        amount: Number(r.amount),
        note: r.note,
        created_at: r.created_at,
        customer_name: r.customer_name,
        sale_number: r.sale_number,
        linked_debit_id: r.linked_debit_id ?? null,
        remaining_debit: r.type === 'debit' ? Math.max(0, remainingById.get(r.id) ?? 0) : undefined,
        correction_status: r.correction_status ?? null,
        reverses_id: r.reverses_id ?? null,
        payment_group_id: r.payment_group_id ?? null,
      }));
      mapped.sort((a, b) => {
        const ta = new Date(a.created_at).getTime();
        const tb = new Date(b.created_at).getTime();
        if (ta !== tb) return tb - ta;
        return String(b.id).localeCompare(String(a.id));
      });
      return mapped;
    }
    const rows = await this.db.query(
      `${baseSelect}
       WHERE k.tenant_id = $1
       ORDER BY k.customer_id, k.created_at ASC, k.id ASC`,
      [tenantId]
    );
    const byCustomer = new Map<string, any[]>();
    for (const r of rows as any[]) {
      const cid = r.customer_id as string;
      if (!byCustomer.has(cid)) byCustomer.set(cid, []);
      byCustomer.get(cid)!.push(r);
    }
    const remainingById = new Map<string, number>();
    for (const list of byCustomer.values()) {
      const m = computeDebitRemainingById(list);
      for (const [id, rem] of m) remainingById.set(id, rem);
    }
    const mapped = (rows as any[]).map((r) => ({
      id: r.id,
      customer_id: r.customer_id,
      order_id: r.order_id,
      type: r.type,
      amount: Number(r.amount),
      note: r.note,
      created_at: r.created_at,
      customer_name: r.customer_name,
      sale_number: r.sale_number,
      linked_debit_id: r.linked_debit_id ?? null,
      remaining_debit: r.type === 'debit' ? Math.max(0, remainingById.get(r.id) ?? 0) : undefined,
      correction_status: r.correction_status ?? null,
      reverses_id: r.reverses_id ?? null,
      payment_group_id: r.payment_group_id ?? null,
    }));
    mapped.sort((a, b) => {
      const ta = new Date(a.created_at).getTime();
      const tb = new Date(b.created_at).getTime();
      if (ta !== tb) return tb - ta;
      return String(b.id).localeCompare(String(a.id));
    });
    return mapped;
  }

  async getBalance(tenantId: string, customerId: string): Promise<number> {
    const res = await this.db.query(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE 0 END), 0) -
         COALESCE(SUM(CASE WHEN type = 'credit' THEN amount ELSE 0 END), 0) AS balance
       FROM khata_ledger WHERE tenant_id = $1 AND customer_id = $2`,
      [tenantId, customerId]
    );
    return Number(res[0]?.balance ?? 0);
  }

  async getSummaryByCustomer(tenantId: string): Promise<KhataSummaryRow[]> {
    const rows = await this.db.query(
      `SELECT
         k.customer_id,
         MAX(c.name) AS customer_name,
         COALESCE(SUM(CASE WHEN k.type = 'debit' THEN k.amount ELSE 0 END), 0) AS total_debit,
         COALESCE(SUM(CASE WHEN k.type = 'credit' THEN k.amount ELSE 0 END), 0) AS total_credit,
         COALESCE(SUM(CASE WHEN k.type = 'debit' THEN k.amount ELSE -k.amount END), 0) AS balance
       FROM khata_ledger k
       LEFT JOIN contacts c ON c.id = k.customer_id AND c.tenant_id = k.tenant_id
       WHERE k.tenant_id = $1
       GROUP BY k.customer_id`,
      [tenantId]
    );
    return rows.map((r: any) => ({
      customer_id: r.customer_id,
      customer_name: r.customer_name || 'Unknown',
      total_debit: Number(r.total_debit),
      total_credit: Number(r.total_credit),
      balance: Number(r.balance),
    }));
  }

  async getCustomerSummary(tenantId: string, customerId: string): Promise<{ totalDebit: number; totalCredit: number; balance: number } | null> {
    const rows = await this.db.query(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE 0 END), 0) AS total_debit,
         COALESCE(SUM(CASE WHEN type = 'credit' THEN amount ELSE 0 END), 0) AS total_credit,
         COALESCE(SUM(CASE WHEN type = 'debit' THEN amount ELSE -amount END), 0) AS balance
       FROM khata_ledger WHERE tenant_id = $1 AND customer_id = $2`,
      [tenantId, customerId]
    );
    if (!rows.length) return null;
    return {
      totalDebit: Number(rows[0].total_debit),
      totalCredit: Number(rows[0].total_credit),
      balance: Number(rows[0].balance),
    };
  }

  async listCustomers(
    tenantId: string,
    options?: { q?: string }
  ): Promise<{ id: string; name: string; contact_no: string | null; company_name?: string | null; address?: string | null }[]> {
    const q = (options?.q || '').trim();
    const params: any[] = [tenantId];
    let searchClause = '';
    if (q.length > 0) {
      params.push(`%${q}%`);
      const p = params.length;
      searchClause = ` AND (
        LOWER(name) LIKE LOWER($${p})
        OR LOWER(COALESCE(contact_no, '')) LIKE LOWER($${p})
        OR LOWER(COALESCE(company_name, '')) LIKE LOWER($${p})
        OR LOWER(COALESCE(address, '')) LIKE LOWER($${p})
      )`;
    }
    const rows = await this.db.query(
      `SELECT id, name, contact_no, company_name, address FROM contacts
       WHERE tenant_id = $1 AND type IN ('Customer', 'Client') ${searchClause}
       ORDER BY name`,
      params
    );
    return rows.map((r: any) => ({
      id: r.id,
      name: r.name,
      contact_no: r.contact_no,
      company_name: r.company_name,
      address: r.address ?? null,
    }));
  }

  async createCustomer(tenantId: string, data: { name: string; contact_no?: string; company_name?: string }): Promise<{ id: string; name: string; contact_no: string | null; company_name?: string | null }> {
    const id = `contact_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const storedPhone = data.contact_no
      ? normalizePakistanMobileTo92Digits(data.contact_no) ?? data.contact_no
      : null;
    const rows = await this.db.query(
      `INSERT INTO contacts (id, tenant_id, name, type, contact_no, company_name)
       VALUES ($1, $2, $3, 'Client', $4, $5)
       RETURNING id, name, contact_no, company_name`,
      [id, tenantId, data.name, storedPhone, data.company_name ?? null]
    );
    const r = rows[0];
    try {
      const { getCustomerIdentityService } = await import('./customerIdentityService.js');
      await getCustomerIdentityService().upsertFromPosContact(tenantId, {
        id: r.id,
        name: r.name,
        contact_no: r.contact_no,
        address: null,
      });
    } catch (err) {
      console.warn('[khata] customer identity upsert skipped:', err);
    }
    return { id: r.id, name: r.name, contact_no: r.contact_no, company_name: r.company_name };
  }

  /**
   * Khata rows are posted records: they are corrected (reverse or edit), never changed or deleted in place.
   * The old raw UPDATE / DELETE (open to cashiers) skipped the GL and the bank balance (WP-17 owner decision 1).
   */
  async updateEntry(
    tenantId: string,
    entryId: string,
    _data: { type: 'debit' | 'credit'; amount: number; note?: string | null }
  ): Promise<boolean> {
    return this.refuseInPlaceChange(tenantId, entryId);
  }

  async deleteEntry(tenantId: string, entryId: string): Promise<boolean> {
    return this.refuseInPlaceChange(tenantId, entryId);
  }

  private async refuseInPlaceChange(tenantId: string, entryId: string): Promise<boolean> {
    const rows = await this.db.query('SELECT type, order_id FROM khata_ledger WHERE tenant_id = $1 AND id = $2', [tenantId, entryId]);
    if (rows.length === 0) return false;
    const isPayment = rows[0].type === 'credit' && !rows[0].order_id;
    throw new UseCorrectionsError(
      isPayment ? 'khata_payment' : 'khata_entry',
      entryId,
      'Khata entries are posted records, so they can no longer be edited or deleted here. Open Khata, find the entry and choose Correct… to reverse it or record a corrected one. The original stays on record.'
    );
  }
}

export interface ReceivePaymentParams {
  customerId: string;
  amount: number;
  note?: string;
  bankAccountId: string;
  /** When set, this credit settles (fully or partially) this debit row */
  applyToLedgerId?: string | null;
  /** Settle multiple debit lines; amounts must sum to `amount` */
  allocations?: KhataPaymentAllocation[];
  /** Who receives it and their role (from the session; UAT F13). */
  userId?: string | null;
  userRole?: string | null;
  /** Cash into a Cash account (Simple): the drawer, or the safe with a note (owner). Checked on the server (UAT F11). */
  cashSource?: CashSourceRequest | null;
}


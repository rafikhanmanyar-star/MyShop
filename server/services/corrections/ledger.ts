/**
 * Numbering, journal mirroring and the balance check used by every correction adapter (plan §3.4–§3.6).
 * All functions run inside the caller's transaction (`tx` from databaseService.transaction).
 */
import { CorrectionBlocked, JournalLinePreview, num, round2 } from './types.js';

/** Next value of a per-tenant counter (row-locked, so two corrections never share a number). */
export async function nextCounter(tx: any, tenantId: string, kind: string): Promise<number> {
  const rows = await tx.query(
    `INSERT INTO document_counters (tenant_id, kind, next_value) VALUES ($1, $2, 2)
     ON CONFLICT (tenant_id, kind) DO UPDATE SET next_value = document_counters.next_value + 1
     RETURNING next_value - 1 AS value`,
    [tenantId, kind]
  );
  return Number(rows[0].value);
}

export async function nextReversalNumber(tx: any, tenantId: string): Promise<string> {
  return `RV-${await nextCounter(tx, tenantId, 'reversal')}`;
}

/** PB-1042 → PB-1042-A; PB-1042-A → PB-1042-B (a corrected document corrected again). */
export function correctedNumber(ref: string): string {
  const m = /^(.*)-([A-Z])$/.exec(ref);
  if (m && m[2] !== 'Z') return `${m[1]}-${String.fromCharCode(m[2].charCodeAt(0) + 1)}`;
  return `${ref}-A`;
}

export interface NetLine {
  accountId: string;
  accountCode: string | null;
  accountName: string;
  /** Positive = net debit, negative = net credit. */
  net: number;
}

/**
 * Net effect per account of the journals posted for one document. Legacy edits left several journals
 * (and partial reversals) under one source; the net is what the document still has on the books.
 */
export async function netLinesForJournals(tx: any, tenantId: string, journalIds: string[]): Promise<NetLine[]> {
  if (journalIds.length === 0) return [];
  const ph = journalIds.map((_, i) => `$${i + 2}`).join(', ');
  const rows = await tx.query(
    `SELECT le.account_id, a.code, a.name,
            COALESCE(SUM(le.debit), 0) - COALESCE(SUM(le.credit), 0) AS net
     FROM ledger_entries le
     JOIN accounts a ON a.id = le.account_id AND a.tenant_id = le.tenant_id
     WHERE le.tenant_id = $1 AND le.journal_entry_id IN (${ph})
     GROUP BY le.account_id, a.code, a.name`,
    [tenantId, ...journalIds]
  );
  return rows
    .map((r: any) => ({ accountId: r.account_id, accountCode: r.code ?? null, accountName: r.name, net: round2(num(r.net)) }))
    .filter((l: NetLine) => Math.abs(l.net) >= 0.005);
}

/** Journals posted for a document (source_module + source_id), oldest first, excluding correction mirrors. */
export async function journalsForSource(tx: any, tenantId: string, module: string, sourceId: string): Promise<string[]> {
  const rows = await tx.query(
    `SELECT id FROM journal_entries
     WHERE tenant_id = $1 AND source_module = $2 AND source_id = $3 AND reverses_journal_id IS NULL
     ORDER BY created_at ASC, id ASC
     FOR UPDATE`,
    [tenantId, module, sourceId]
  );
  return rows.map((r: any) => r.id as string);
}

/**
 * The net must be exactly the shape the service posts (e.g. Dr 11301 total / Cr 21101 total).
 * Anything else means an older edit left the books inconsistent: refuse instead of guessing.
 */
export function assertNetShape(
  lines: NetLine[],
  expected: { accountId: string; net: number }[],
  what: string
): void {
  const byId = new Map(lines.map((l) => [l.accountId, l.net]));
  const ok =
    lines.length === expected.length &&
    expected.every((e) => Math.abs((byId.get(e.accountId) ?? 0) - round2(e.net)) < 0.01);
  if (!ok) {
    throw new CorrectionBlocked({
      code: 'JOURNAL_MISMATCH',
      text: `The accounting entries recorded for ${what} do not match the document (an older edit changed them). It cannot be corrected automatically.`,
    });
  }
}

export interface MirrorJournalInput {
  date: string;
  reference: string;
  description: string;
  module: string;
  sourceId: string;
  /** Lines to post: positive debit or credit per account. */
  lines: { accountId: string; debit: number; credit: number }[];
  reversesJournalIds: string[];
}

/** Posts one balanced journal; links it to the journals it reverses. Returns its id. */
export async function postJournal(tx: any, tenantId: string, j: MirrorJournalInput): Promise<string> {
  const lines = j.lines
    .map((l) => ({ ...l, debit: round2(l.debit), credit: round2(l.credit) }))
    .filter((l) => l.debit > 0 || l.credit > 0);
  const dr = round2(lines.reduce((s, l) => s + l.debit, 0));
  const cr = round2(lines.reduce((s, l) => s + l.credit, 0));
  if (lines.length === 0 || Math.abs(dr - cr) >= 0.005) {
    throw new CorrectionBlocked({ code: 'UNBALANCED', text: `The correcting entry would not balance (debits ${dr}, credits ${cr}).` });
  }
  const res = await tx.query(
    `INSERT INTO journal_entries (tenant_id, date, reference, description, source_module, source_id, status, reverses_journal_id)
     VALUES ($1, $2::date, $3, $4, $5, $6, 'Posted', $7) RETURNING id`,
    [tenantId, j.date, j.reference, j.description, j.module, j.sourceId, j.reversesJournalIds[0] ?? null]
  );
  const journalId = res[0].id as string;
  for (const l of lines) {
    await tx.query(
      `INSERT INTO ledger_entries (tenant_id, journal_entry_id, account_id, debit, credit) VALUES ($1, $2, $3, $4, $5)`,
      [tenantId, journalId, l.accountId, l.debit, l.credit]
    );
  }
  for (const orig of j.reversesJournalIds) {
    await tx.query(
      `UPDATE journal_entries SET reversed_by_journal_id = $1 WHERE id = $2 AND tenant_id = $3`,
      [journalId, orig, tenantId]
    );
  }
  await assertBalanced(tx, tenantId, journalId);
  return journalId;
}

/** Mirror lines of a net: net debit becomes a credit and vice versa. */
export function mirrorOf(lines: NetLine[]): { accountId: string; debit: number; credit: number }[] {
  return lines.map((l) => ({ accountId: l.accountId, debit: l.net < 0 ? -l.net : 0, credit: l.net > 0 ? l.net : 0 }));
}

export async function assertBalanced(tx: any, tenantId: string, journalId: string): Promise<void> {
  const r = await tx.query(
    `SELECT COALESCE(SUM(debit), 0) AS d, COALESCE(SUM(credit), 0) AS c FROM ledger_entries
     WHERE tenant_id = $1 AND journal_entry_id = $2`,
    [tenantId, journalId]
  );
  if (Math.abs(num(r[0]?.d) - num(r[0]?.c)) >= 0.005) {
    throw new CorrectionBlocked({ code: 'UNBALANCED', text: 'The correcting entry does not balance.' });
  }
}

/** Account names/codes for preview lines. */
export async function describeLines(
  tx: any,
  tenantId: string,
  lines: { accountId: string; debit: number; credit: number; memo?: string }[]
): Promise<JournalLinePreview[]> {
  const ids = [...new Set(lines.map((l) => l.accountId))];
  if (ids.length === 0) return [];
  const ph = ids.map((_, i) => `$${i + 2}`).join(', ');
  const rows = await tx.query(`SELECT id, code, name FROM accounts WHERE tenant_id = $1 AND id IN (${ph})`, [tenantId, ...ids]);
  const by = new Map(rows.map((r: any) => [r.id, r]));
  return lines
    .filter((l) => round2(l.debit) > 0 || round2(l.credit) > 0)
    .map((l) => {
      const a: any = by.get(l.accountId);
      return { accountCode: a?.code ?? null, accountName: a?.name ?? 'Account', debit: round2(l.debit), credit: round2(l.credit), memo: l.memo };
    });
}

/** Signed balance of an account (debit − credit) from the ledger, inside the transaction. */
export async function accountNet(tx: any, tenantId: string, accountId: string): Promise<number> {
  const r = await tx.query(
    `SELECT COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0) AS n FROM ledger_entries WHERE tenant_id = $1 AND account_id = $2`,
    [tenantId, accountId]
  );
  return round2(num(r[0]?.n));
}

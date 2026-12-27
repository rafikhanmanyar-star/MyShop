/**
 * UAT26 correction round (candidate uat.27): CL-N4 new Cloud company defaults, CL-N6 owner report scope, CL-N7 online
 * orders count as sales only once delivered, N-1 first Expenses visit, CL-replay message. Throwaway PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, services, Shop } from '../corrections/test/kit.js';
import { STANDARD_OPERATING_EXPENSE_CODES } from '../standardPosting.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('UAT26 corrections', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let s: Shop;
  const q = (sql: string, p: any[] = []) => S.db.query(sql, p);
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    s = await createShop(S.db, 'uat26');
  });
  afterAll(async () => { await dropShop(S.db, s); });

  it('CL-N4: a new Cloud company (as platform company setup leaves it) gets the 12 standard expense heads approved and one cash account; the owner sees shop-wide reports (CL-N6)', async () => {
    // migration 090 (platform_save_company) exists only in the Cloud schema; the Cloud harness covers the SQL function. Here the
    // rows it creates (tenant, main branch, owner linked to the branch, the Cloud chart) are made directly, then the provisioning
    // step saveCompany runs after it is called.
    const t = `uat26-cloud-${Date.now().toString(36)}`;
    await q(`INSERT INTO tenants (id, name, company_name, email, slug) VALUES ($1, $1, $1, $2, $1)`, [t, `${t}@example.invalid`]);
    const [br] = await q(`INSERT INTO shop_branches (tenant_id, code, name, slug) VALUES ($1, 'MAIN', 'Main branch', $1) RETURNING id`, [t]);
    await q(`INSERT INTO users (id, tenant_id, username, name, role, password, user_selected_branch_id) VALUES ($1, $2, $1, 'Synthetic Owner', 'admin', 'x', $3)`, [`${t}-owner`, t, br.id]);
    await q(`INSERT INTO users_branches (user_id, branch_id, role, is_default) VALUES ($1, $2, 'admin', TRUE)`, [`${t}-owner`, br.id]);
    const { cloudCompanyChart } = await import('../coaSeedService.js');
    for (const row of [...cloudCompanyChart()].sort((a: any, b: any) => a.level - b.level || a.code.localeCompare(b.code))) {
      const parent = row.level > 1 ? (await q(`SELECT id FROM accounts WHERE tenant_id=$1 AND code=$2`, [t, row.parent_code]))[0].id : null;
      await q(`INSERT INTO accounts (tenant_id, name, code, type, normal_balance, level, parent_account_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [t, row.name, row.code, row.type, row.normal_balance, row.level, parent]);
    }
    const { provisionCloudCompany } = await import('../platformCompanyService.js');
    await provisionCloudCompany(t);
    await provisionCloudCompany(t); // idempotent
    const approved = await q(`SELECT code FROM accounts WHERE tenant_id=$1 AND posting_role='operating_expense' ORDER BY code`, [t]);
    expect(approved.map((r: any) => r.code)).toEqual([...STANDARD_OPERATING_EXPENSE_CODES].sort());
    const banks = await q(`SELECT b.name, b.account_type, b.balance::numeric AS bal, a.code FROM shop_bank_accounts b JOIN accounts a ON a.id=b.chart_account_id WHERE b.tenant_id=$1`, [t]);
    expect(banks.map((b: any) => [b.name, b.account_type, Number(b.bal), b.code])).toEqual([['Main Cash Account', 'Cash', 0, '11101']]);
    expect((await q(`SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1`, [t]))[0].n).toBe(0);
    const { reportAccess } = await import('../reporting/reportAccess.js');
    expect((await reportAccess(t, `${t}-owner`))!.branches.size).toBe(0);
  });

  it('CL-N6: an accountant linked to a branch stays limited to that branch; the owner is never narrowed', async () => {
    const br = `${s.tenantId}-br`;
    await q(`INSERT INTO shop_branches (id, tenant_id, name, code, is_active) VALUES ($1, $2, 'Main', 'MAIN', TRUE)`, [br, s.tenantId]);
    await q(`INSERT INTO users_branches (user_id, branch_id, role, is_default) VALUES ($1, $3, 'admin', TRUE), ($2, $3, 'accountant', TRUE)`, [s.owner, s.accountant, br]);
    const { reportAccess } = await import('../reporting/reportAccess.js');
    expect((await reportAccess(s.tenantId, s.owner))!.branches.size).toBe(0);
    expect([...(await reportAccess(s.tenantId, s.accountant))!.branches]).toEqual([br]);
  });

  it('CL-N7: the day summary counts a delivered online order on its delivery day, never a pending or cancelled one', async () => {
    const mc = `${s.tenantId}-mc`;
    await q(`INSERT INTO customers (id, tenant_id, name, phone_number, created_from) VALUES ($1, $2, 'Synthetic Buyer', '03000000026', 'MOBILE')`, [mc, s.tenantId]);
    await q(`INSERT INTO mobile_customers (id, tenant_id, phone, name) VALUES ($1, $2, '03000000026', 'Synthetic Buyer')`, [mc, s.tenantId]);
    const order = (n: string, status: string, delivered: boolean) => q(
      `INSERT INTO mobile_orders (tenant_id, customer_id, order_number, status, subtotal, grand_total, payment_method, created_at, delivered_at)
       VALUES ($1, $2, $3, $4, 610, 610, 'COD', NOW() - interval '30 minutes', ${delivered ? 'NOW()' : 'NULL'})`, [s.tenantId, mc, n, status]);
    await order('MO-UAT26-1', 'Delivered', true);
    await order('MO-UAT26-2', 'Pending', false);
    await order('MO-UAT26-3', 'OutForDelivery', false);
    await order('MO-UAT26-4', 'Cancelled', false);
    const { tenantTodayYmd } = await import('../../utils/shopTimezone.js');
    const { DailyReportService } = await import('../dailyReportService.js');
    const summary = await new DailyReportService().getSummary(s.tenantId, await tenantTodayYmd(s.tenantId), null);
    expect(summary.mobileSales).toBe(610);
    const trend = await new DailyReportService().getHourlyTrend(s.tenantId, await tenantTodayYmd(s.tenantId), null as any);
    expect((trend as any[]).reduce((n, p) => n + p.orders, 0)).toBe(1);
  });

  it('N-1: several first visits to Expenses at once seed the default categories once, without an error', async () => {
    const t = `uat26-n1-${Date.now().toString(36)}`;
    await q(`INSERT INTO tenants (id, name, email) VALUES ($1, $1, $2)`, [t, `${t}@example.invalid`]);
    const { getExpenseService } = await import('../expenseService.js');
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => getExpenseService().getCategories(t)));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const counts = results.map((r: any) => r.value.length);
    expect(new Set(counts).size).toBe(1);
    expect((await q(`SELECT count(*)::int n FROM expense_categories WHERE tenant_id=$1`, [t]))[0].n).toBe(counts[0]);
  });
});

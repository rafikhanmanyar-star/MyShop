import { notificationStream } from '../notificationStream.js';
import { editionRouter } from '../editionRouter.js';
import { idempotent } from '../../services/idempotency.js';
import express from 'express';
import { getAccountingService } from '../../services/accountingService.js';
import { getCoaSeedService } from '../../services/coaSeedService.js';
import { getDailyReportService } from '../../services/dailyReportService.js';
import { getDatabaseService } from '../../services/databaseService.js';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { errorBody } from '../../services/corrections/types.js';
import { tenantTodayYmd } from '../../utils/shopTimezone.js';

const router = editionRouter('shop/accounting');

console.log('✅ Accounting router initialized');

// --- Accounts (Chart of Accounts with computed balances) ---
router.get('/accounts', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const accounts = await getAccountingService().getAccountsWithBalances(req.tenantId);
        res.json(accounts);
    } catch (error: any) {
        console.error('❌ Error fetching accounting accounts:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Pay-from candidates (POS / expenses / supplier payments) ---
// Cashiers need to pick the cash/bank account a sale is received into, but must not read the full
// chart or balances. This returns only Asset accounts with the fields the client-side
// `filterPayFromChartAccounts` needs (no balances), so every role gets the same pay-from list.
import {allowedFund,fundingPredicate} from '../../services/fundingGuard.js';
router.get('/pay-from-accounts', checkRole(['admin', 'accountant', 'pos_cashier']), async (req: any, res) => {
    try {
        const rows = await getDatabaseService().query(
            // 1.2.17: `name` is the owner's name for the cash/bank account (e.g. "Nayapay"); `chart_name` is the
            // ledger leaf (e.g. "Main Bank Account"). Ids, codes and posting are unchanged.
            `SELECT a.id,COALESCE(NULLIF(trim(b.name),''),a.name) AS name,a.name AS chart_name,a.code,a.type,a.level,a.is_active,a.parent_account_id,
                    b.id AS funding_id,b.account_type AS funding_type
               FROM (SELECT * FROM accounts WHERE tenant_id = $1 AND type = 'Asset') a
               JOIN shop_bank_accounts b ON ${fundingPredicate}
              ORDER BY a.code,a.id`,
            [req.tenantId]
        );
        res.json(rows.filter((a:any)=>allowedFund(req.tenantId,a.code,req.app.locals.hybridAccountRoles)));
    } catch (error: any) {
        console.error('❌ Error fetching pay-from accounts:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Create New Account (Chart of Accounts) ---
router.post('/accounts', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const { name, code, type, description, isActive } = req.body;
        if (!name || !type) {
            return res.status(400).json({ error: 'Name and type are required' });
        }
        if (!code || code.trim() === '') {
            return res.status(400).json({ error: 'Account code is required' });
        }
        const account = await getAccountingService().createAccount(req.tenantId, {
            name: name.trim(), code: code.trim(), type, description, isActive
        });
        res.status(201).json(account);
    } catch (error: any) {
        const status = error.statusCode || 500;
        if (status !== 500) {
            return res.status(status).json({ error: error.message });
        }
        console.error('❌ Error creating account:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Update Account (Chart of Accounts) ---
router.put('/accounts/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const { id } = req.params;
        const { name, code, type, description, isActive } = req.body;
        const account = await getAccountingService().updateAccount(req.tenantId, id, {
            name, code, type, description, isActive
        });
        res.json(account);
    } catch (error: any) {
        const status = error.statusCode || 500;
        if (status !== 500) {
            return res.status(status).json({ error: error.message });
        }
        console.error('❌ Error updating account:', error);
        res.status(500).json({ error: error.message });
    }
});

// UAT25 MD-03: approve an additional expense head, or withdraw an approval (owner or accountant, note required, audited).
router.post('/accounts/:id/expense-approval', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const { setExpenseApproval } = await import('../../services/standardPosting.js');
        const out = await setExpenseApproval(getDatabaseService(), req.tenantId, req.params.id,
            { approve: req.body?.approve === true, note: req.body?.note },
            { id: req.user?.userId, name: req.user?.username, role: req.userRole });
        res.json(out);
    } catch (error: any) {
        res.status(error.statusCode || 500).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
});

// --- Delete Account (Chart of Accounts) ---
router.delete('/accounts/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const { id } = req.params;
        await getAccountingService().deleteAccount(req.tenantId, id);
        res.json({ success: true });
    } catch (error: any) {
        const status = error.statusCode || 500;
        if (status !== 500) {
            return res.status(status).json({ error: error.message });
        }
        console.error('❌ Error deleting account:', error);
        res.status(500).json({ error: error.message });
    }
});

const SOURCE_MODULES = new Set(['POS', 'MobileApp', 'Manual','Hybrid']);

// --- Journal Entries with Ledger Lines ---
// Without `page`: returns a plain array (legacy; cache/offline sync).
// With `page`: returns { items, total, page, limit } for General Ledger pagination.
router.get('/journal-entries', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const rawLimit = parseInt(String(req.query.limit || ''), 10);
        const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 200, 1), 500);
        const pageRaw = req.query.page;
        const hasPage = pageRaw !== undefined && pageRaw !== '' && pageRaw !== null;

        if (hasPage) {
            const page = Math.max(1, parseInt(String(pageRaw), 10) || 1);
            const offset = (page - 1) * limit;
            const search = typeof req.query.search === 'string' ? req.query.search : undefined;
            const sm = typeof req.query.sourceModule === 'string' ? req.query.sourceModule : undefined;
            const sourceModule = sm && SOURCE_MODULES.has(sm) ? sm : undefined;
            const isoDay = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
            const df = typeof req.query.dateFrom === 'string' ? req.query.dateFrom.trim() : '';
            const dt = typeof req.query.dateTo === 'string' ? req.query.dateTo.trim() : '';
            const dateFrom = df && isoDay.test(df) ? df : undefined;
            const dateTo = dt && isoDay.test(dt) ? dt : undefined;
            const { items, total } = await getAccountingService().getJournalEntriesPage(req.tenantId, {
                limit,
                offset,
                search,
                sourceModule,
                accountId:typeof req.query.accountId==='string'?req.query.accountId:undefined,
                dateFrom,
                dateTo,
            });
            return res.json({ items, total, page, limit });
        }

        const entries = await getAccountingService().getJournalEntries(req.tenantId, limit);
        res.json(entries);
    } catch (error: any) {
        console.error('❌ Error fetching journal entries:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Post Manual Journal Entry ---
router.post('/journal-entries', checkRole(['admin', 'accountant']), idempotent('journal_entry.create'), async (req: any, res) => {
    try {
        const result = await getAccountingService().postManualJournalEntry(req.tenantId, req.body);
        res.status(201).json(result);
    } catch (error: any) {
        const status = error.statusCode || 500;
        if (status !== 500) {
            return res.status(status).json(errorBody(error));
        }
        console.error('❌ Error posting journal entry:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Update Journal Entry (admin only; syncs accounts and report aggregates) ---
router.put('/journal-entries/:id', checkRole(['admin']), async (req: any, res) => {
    try {
        const { id } = req.params;
        const result = await getAccountingService().updateJournalEntry(req.tenantId, id, req.body);
        res.json(result);
    } catch (error: any) {
        const status = error.statusCode || 500;
        if (status !== 500) {
            return res.status(status).json(errorBody(error));
        }
        console.error('❌ Error updating journal entry:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Delete Journal Entry (admin only; syncs accounts and report aggregates) ---
router.delete('/journal-entries/:id', checkRole(['admin']), async (req: any, res) => {
    try {
        const { id } = req.params;
        await getAccountingService().deleteJournalEntry(req.tenantId, id);
        res.json({ success: true });
    } catch (error: any) {
        const status = error.statusCode || 500;
        if (status !== 500) {
            return res.status(status).json(errorBody(error));
        }
        console.error('❌ Error deleting journal entry:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Financial Summary (P&L, Balance Sheet metrics) ---
router.get('/summary', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const summary = await getAccountingService().getFinancialSummary(req.tenantId);
        res.json(summary);
    } catch (error: any) {
        console.error('❌ Error fetching financial summary:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Bank Balances ---
router.get('/bank-balances', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const balances = await getAccountingService().getBankBalances(req.tenantId,req.app.locals.hybridAccountRoles);
        res.json(balances);
    } catch (error: any) {
        console.error('❌ Error fetching bank balances:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Sales by Source (POS vs Mobile) ---
router.get('/sales-by-source', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const from = (req.query.from as string) || '';
        const to = (req.query.to as string) || '';
        const range = from && to ? { from, to } : null;
        const data = await getAccountingService().getSalesBySource(req.tenantId, range);
        res.json(data);
    } catch (error: any) {
        console.error('❌ Error fetching sales by source:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Daily Revenue Trend ---
router.get('/daily-trend', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const from = (req.query.from as string) || '';
        const to = (req.query.to as string) || '';
        let trend;
        if (from && to) {
            trend = await getAccountingService().getDailyRevenueTrend(req.tenantId, { from, to });
        } else {
            const days = parseInt(req.query.days as string) || 30;
            trend = await getAccountingService().getDailyRevenueTrend(req.tenantId, days);
        }
        res.json(trend);
    } catch (error: any) {
        console.error('❌ Error fetching daily trend:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Inventory Value Trend (cost + retail, reconstructed from movements) ---
router.get('/inventory-value-trend', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const from = (req.query.from as string) || '';
        const to = (req.query.to as string) || '';
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to (ISO) query params are required' });
        }
        const data = await getAccountingService().getInventoryValueTrend(req.tenantId, { from, to });
        res.json(data);
    } catch (error: any) {
        console.error('❌ Error fetching inventory value trend:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Branch revenue breakdown (Executive Overview node rankings) ---
router.get('/branch-revenue', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const from = (req.query.from as string) || '';
        const to = (req.query.to as string) || '';
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to (ISO) query params are required' });
        }
        const rows = await getAccountingService().getBranchRevenueTotals(req.tenantId, { from, to });
        res.json(rows);
    } catch (error: any) {
        console.error('❌ Error fetching branch revenue:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Category Performance ---
router.get('/category-performance', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const from = (req.query.from as string) || '';
        const to = (req.query.to as string) || '';
        const data = await getAccountingService().getCategoryPerformance(
            req.tenantId,
            from && to ? { from, to } : null
        );
        res.json(data);
    } catch (error: any) {
        console.error('❌ Error fetching category performance:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Supply Chain & Inventory IQ (aggregated for Analytics tab) ---
router.get('/inventory-intelligence', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const from = (req.query.from as string) || '';
        const to = (req.query.to as string) || '';
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to (ISO) query params are required' });
        }
        const data = await getAccountingService().getInventoryIntelligence(req.tenantId, from, to);
        res.json(data);
    } catch (error: any) {
        console.error('❌ Error fetching inventory intelligence:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Recent Transactions ---
router.get('/transactions', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const limit = parseInt(req.query.limit as string) || 50;
        const from = (req.query.from as string) || '';
        const to = (req.query.to as string) || '';
        const range = from && to ? { from, to } : null;
        const data = await getAccountingService().getRecentTransactions(req.tenantId, limit, range);
        res.json(data);
    } catch (error: any) {
        console.error('❌ Error fetching transactions:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Seed default enterprise Chart of Accounts (idempotent; for new or existing tenants) ---
router.post('/seed-coa', checkRole(['admin']), async (req: any, res) => {
    try {
        const { inserted, skipped } = await getCoaSeedService().seedDefaultChartOfAccounts(req.tenantId);
        res.json({ success: true, inserted, skipped, message: `Chart of Accounts: ${inserted} accounts added, ${skipped} already present.` });
    } catch (error: any) {
        console.error('❌ Error seeding CoA:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Clear all transactions: DISABLED (WP-10 decision 10) ---
// accountingService.clearAllTransactions hard-deletes sales, purchases, expenses, journals and
// payments with no backup, re-authentication or audit record. It stays unavailable until a
// verified backup (WP-12), owner re-authentication, server enforcement and an audit record exist.
router.post('/clear-transactions', checkRole(['admin']), (_req: any, res) => {
    res.status(409).json({
        error: 'Clear all transactions is unavailable',
        code: 'clear_transactions_unavailable',
        message: 'Unavailable until a verified backup, owner re-authentication, server enforcement and an audit record are in place.',
    });
});

// --- Daily report (POS + mobile + inventory + expenses + products) — real-time via SSE /reports/daily/stream ---
router.get('/reports/daily/stream', checkRole(['admin', 'accountant']), async (req: any, res) => {
  const tenantId = req.tenantId;
  return notificationStream(req, res, {
    pool: () => getDatabaseService().getPool(),
    connected: { tenantId },
    channels: ['daily_report_updated'],
    receive(msg, send) {
      try {
          const payload = JSON.parse(msg.payload ?? '');
          if (payload.tenantId === tenantId) {
              send({ type: payload.type || 'daily_report_updated', ...payload });
          }
      } catch (err) {
          console.error('SSE daily_report parse error:', err);
      }
    },
  });
});

router.get('/reports/daily/summary', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const date = (req.query.date as string) || (await tenantTodayYmd(req.tenantId));
        const raw = (req.query.branchId as string) || '';
        const branchId = raw && raw !== 'all' ? raw : null;
        const data = await getDailyReportService().getSummary(req.tenantId, date, branchId);
        res.json(data);
    } catch (error: any) {
        console.error('❌ Error daily report summary:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/reports/daily/profit-summary', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const from = (req.query.from as string) || '';
        const to = (req.query.to as string) || '';
        const raw = (req.query.branchId as string) || '';
        const branchId = raw && raw !== 'all' ? raw : null;
        let data;
        if (from && to) {
            data = await getDailyReportService().getProfitForRange(req.tenantId, from, to, branchId);
        } else {
            const rawDates = (req.query.dates as string) || '';
            const dates = rawDates
                .split(',')
                .map((d) => d.trim())
                .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
            data = await getDailyReportService().getProfitForDates(req.tenantId, dates, branchId);
        }
        // The request may have already timed out (connect-timeout) for slow long-range queries;
        // responding again would throw ERR_HTTP_HEADERS_SENT and crash the process.
        if (res.headersSent || req.timedout) return;
        res.json(data);
    } catch (error: any) {
        console.error('❌ Error daily profit summary:', error);
        if (res.headersSent || req.timedout) return;
        res.status(500).json({ error: error.message });
    }
});

router.get('/reports/daily/hourly-trend', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const date = (req.query.date as string) || (await tenantTodayYmd(req.tenantId));
        const raw = (req.query.branchId as string) || '';
        const branchId = raw && raw !== 'all' ? raw : null;
        const data = await getDailyReportService().getHourlyTrend(req.tenantId, date, branchId);
        res.json({ hours: data });
    } catch (error: any) {
        console.error('❌ Error daily hourly trend:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/reports/daily/inventory-out', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const date = (req.query.date as string) || (await tenantTodayYmd(req.tenantId));
        const raw = (req.query.branchId as string) || '';
        const branchId = raw && raw !== 'all' ? raw : null;
        const rows = await getDailyReportService().getInventoryOutDetail(req.tenantId, date, branchId);
        res.json({ rows });
    } catch (error: any) {
        console.error('❌ Error daily report inventory-out:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/reports/daily/inventory-in', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const date = (req.query.date as string) || (await tenantTodayYmd(req.tenantId));
        const raw = (req.query.branchId as string) || '';
        const branchId = raw && raw !== 'all' ? raw : null;
        const rows = await getDailyReportService().getInventoryInDetail(req.tenantId, date, branchId);
        res.json({ rows });
    } catch (error: any) {
        console.error('❌ Error daily report inventory-in:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/reports/daily/expenses', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const date = (req.query.date as string) || (await tenantTodayYmd(req.tenantId));
        const raw = (req.query.branchId as string) || '';
        const branchId = raw && raw !== 'all' ? raw : null;
        const rows = await getDailyReportService().getExpensesDetail(req.tenantId, date, branchId);
        res.json({ rows });
    } catch (error: any) {
        console.error('❌ Error daily report expenses:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/reports/daily/products-created', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const date = (req.query.date as string) || (await tenantTodayYmd(req.tenantId));
        const rows = await getDailyReportService().getProductsCreated(req.tenantId, date);
        res.json({ rows });
    } catch (error: any) {
        console.error('❌ Error daily report products:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/reports/daily/khata', checkRole(['admin', 'accountant']), async (req: any, res) => {
    try {
        const date = (req.query.date as string) || (await tenantTodayYmd(req.tenantId));
        const rows = await getDailyReportService().getKhataDetail(req.tenantId, date);
        res.json({ rows });
    } catch (error: any) {
        console.error('❌ Error daily report khata:', error);
        res.status(500).json({ error: error.message });
    }
});

export default router;

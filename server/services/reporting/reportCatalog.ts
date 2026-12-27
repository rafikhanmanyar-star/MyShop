import { EDITION, type Edition } from '../../config/edition.js';
import { editionHasReport } from '../../shared/editionFeatures.js';

export type ReportCategoryKey =
  | 'executive'
  | 'sales'
  | 'inventory'
  | 'financial'
  | 'customers'
  | 'suppliers'
  | 'cash_shift'
  | 'audit'
  | 'multi_branch'
  | 'restaurant'
  | 'ai'
  | 'custom';

export type ReportCatalogEntry = {
  category: ReportCategoryKey;
  slug: string;
  title: string;
  description?: string;
};

export function slugifyReportTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function E(category: ReportCategoryKey, title: string, description?: string): ReportCatalogEntry {
  return { category, slug: slugifyReportTitle(title), title, description };
}

/** Single source of truth for report routes: `/dashboard/reports/:category/:slug` */
export const REPORT_CATALOG: ReportCatalogEntry[] = [
  E('sales', 'Daily Sales Report', 'Per-day POS totals and transaction counts.'),
  E('sales', 'Sales by Product', 'Revenue and quantity by SKU / product.'),
  E('sales', 'Sales by Category', 'Roll-up through product categories.'),
  E('sales', 'Sales by Brand', 'Roll-up by brand dimension on products.'),
  E('sales', 'Sales by Customer', 'Spend and orders by contact / customer.'),
  E('sales', 'Sales by Branch', 'Branch totals in the selected period.'),
  E('sales', 'Sales by Cashier', 'Productivity by POS user.'),
  E('sales', 'Sales by Hour', 'Intra-day curve for staffing.'),
  E('sales', 'Sales Trend', 'Time-series trend of net sales.'),
  E('sales', 'Top Selling Items', 'Ranked SKUs by revenue.'),
  E('sales', 'Slow Moving Items', 'SKUs with the lowest velocity in range.'),
  E('sales', 'Product Mix Analysis', 'Category share of net sales.'),
  E('sales', 'Discount Analysis', 'Recorded ticket discounts by day and payment method.'),
  E('sales', 'Refund Analysis', 'Returns and refunds from sales return module.'),
  E('sales', 'Tax Summary', 'Collected tax by jurisdiction window.'),
  E('sales', 'Payment Method Summary', 'Tender mix totals.'),
  E('inventory', 'Stock Ledger', 'Inventory movements with references.'),
  E('inventory', 'Inventory Valuation', 'Warehouse position from recorded stock movements.'),
  E('inventory', 'Low Stock', 'SKUs under reorder point.'),
  E('inventory', 'Negative Stock', 'Rows where on-hand quantity is negative.'),
  E('inventory', 'Dead Stock', 'In stock with no completed sale in this period.'),
  E('inventory', 'Expiry Report', 'Batch / expiry tracking (when batches exist).'),
  E('inventory', 'Batch Tracking', 'Lot-level balances.'),
  E('inventory', 'Warehouse Stock', 'Pivot view by warehouse.'),
  E('inventory', 'Inventory Movement', 'Movement types and velocity.'),
  E('inventory', 'Reorder Suggestions', 'Heuristic reorder candidates.'),
  E('inventory', 'Stock Transfer Report', 'Inter-warehouse transfers (when enabled).'),
  E('inventory', 'Inventory Turnover', 'Period cost sold divided by closing stock value.'),
  E('financial', 'Profit & Loss', 'Structured P&L by chart of accounts.'),
  E('financial', 'Balance Sheet', 'Assets, liabilities, and equity snapshot.'),
  E('financial', 'Cash Flow', 'Opening, incoming and outgoing amounts for linked cash accounts.'),
  E('financial', 'Trial Balance', 'Debit / credit trial for the period.'),
  E('financial', 'Expense Analysis', 'Expense lines by category and branch.'),
  E('financial', 'Income Summary', 'Revenue recognition summary.'),
  E('financial', 'Tax Report', 'Sales tax charged (POS and mobile) and given back on returns, the Sales Tax Payable account, input tax.'),
  E('financial', 'Accounts Receivable Aging', 'Buckets for open receivables.'),
  E('financial', 'Accounts Payable Aging', 'Buckets for supplier payables.'),
  E('financial', 'Cost of Goods Sold', 'COGS derived from sale line snapshots.'),
  E('financial', 'Ledger Reports', 'General ledger activity.'),
  E('financial', 'Journal Reports', 'Journal entry listing with drill-down.'),
  E('customers', 'Customer Ledger', 'Running balance by customer.'),
  E('customers', 'Customer Purchase History', 'Invoice / ticket history.'),
  E('customers', 'Top Customers', 'Ranked by revenue or margin.'),
  E('customers', 'Customer Retention', 'Repeat purchase cohort view.'),
  E('customers', 'Customer Lifetime Value', 'Recorded spend by identified buyer in the selected period.'),
  E('customers', 'Customer Aging', 'Open balance aging.'),
  E('customers', 'Loyalty Reports', 'Points issued / redeemed.'),
  E('customers', 'Repeat Purchase Analysis', 'Inter-purchase latency distribution.'),
  E('suppliers', 'Supplier Ledger', 'Running balance by vendor.'),
  E('suppliers', 'Supplier Purchases', 'Bills and receipts in range.'),
  E('suppliers', 'Outstanding Payables', 'Open balances on posted bills.'),
  E('suppliers', 'Purchase Trends', 'Spend trend by week.'),
  E('suppliers', 'Price Variance', 'Bill item price compared with current product cost.'),
  E('suppliers', 'Vendor Performance', 'Recorded bill count and spend by supplier.'),
  E('cash_shift', 'Shift Closing (Z Report)', 'End-of-shift reconciliation.'),
  E('cash_shift', 'Interim Shift Report (X Report)', 'Mid-shift snapshot.'),
  E('cash_shift', 'Cash Drawer Summary', 'Drawer sessions, receipts and post-close movements.'),
  E('cash_shift', 'Cashier Performance', 'Sales and void rates by cashier.'),
  E('cash_shift', 'Cash Difference Report', 'Over / short by shift.'),
  E('cash_shift', 'Register Activity', 'Sales totals by recorded origin.'),
  E('audit', 'Void Transactions', 'POS voided tickets.'),
  E('audit', 'Cancelled Invoices', 'Void and refunded sale documents by original sale date.'),
  E('audit', 'Discount Audit', 'Invoices with a recorded discount.'),
  E('audit', 'Price Override Audit', 'Sale price compared with current retail. No proof of an override.'),
  E('audit', 'Login Activity', 'Recorded system activity only. Login telemetry is unavailable.'),
  E('audit', 'Role & Permission Audit', 'Current role and permission assignments.'),
  E('audit', 'Deleted Records', 'Recorded category deletions.'),
  E('audit', 'Failed Transactions', 'Logged failures and POS errors.'),
  E('audit', 'Suspicious Activity Detection', 'Heuristic risk signals.'),
  E('multi_branch', 'Branch Comparison', 'Side-by-side KPIs.'),
  E('multi_branch', 'Consolidated Sales', 'Enterprise roll-up.'),
  E('multi_branch', 'Consolidated P&L', 'Consolidated profitability.'),
  E('multi_branch', 'Branch Ranking', 'Leaderboard across branches.'),
  E('multi_branch', 'Inter-Branch Transfers', 'Stock transfers between branches.'),
  E('multi_branch', 'Regional Sales Heatmap', 'Geo density (requires geo data).'),
  E('restaurant', 'Kitchen Performance', 'Prep and fulfilment times.'),
  E('restaurant', 'Table Turnover', 'Covers and duration.'),
  E('restaurant', 'Rider Performance', 'Delivery KPIs.'),
  E('restaurant', 'Delivery Time Analysis', 'SLA adherence curve.'),
  E('restaurant', 'Recipe Consumption', 'Ingredient depletion from recipes.'),
  E('restaurant', 'Food Cost Analysis', 'Theoretical vs actual usage.'),
];

/** Catalogue available in this edition (cloud-only reports: shared/editionFeatures.ts). */
export function editionCatalog(edition: Edition = EDITION): ReportCatalogEntry[] {
  const reports=REPORT_CATALOG.filter((e) => editionHasReport(edition, e.category, e.title));
  if(edition!=='cloud')reports.push(E('sales','Receipt Register','Posted POS and Hybrid receipts and signed corrections.'));
  return reports;
}

export function hybridReports():ReportCatalogEntry[]{
  if(EDITION==='cloud'||process.env.MYSHOP_HYBRID_ENABLED!=='true'||!['simple','network-main'].includes(process.env.MYSHOP_MODE||''))return [];
  return [
    E('cash_shift','Delivery Activity','Recorded pickup, delivery, failure and handover events in shop time.'),
    E('cash_shift','Rider Activity','Rider totals for events in the selected period.'),
  ];
}

export function findCatalogEntry(category: string, slug: string): ReportCatalogEntry | undefined {
  return [...editionCatalog(),...hybridReports()].find((e) => e.category === category && e.slug === slug);
}

export function listCatalogForCategory(category: ReportCategoryKey): ReportCatalogEntry[] {
  return editionCatalog().filter((e) => e.category === category);
}

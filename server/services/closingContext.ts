import {getDatabaseService} from './databaseService.js';

// Resolve current names separately. Never add derived fields to a final Z snapshot.
export async function closingContext(tenant:string, shift:string, stats:any) {
  if (!['simple','network-main'].includes(process.env.MYSHOP_MODE||'')) return {};
  const db=getDatabaseService();
  const [names]=await db.query(`SELECT t.name AS terminal,b.name AS branch
    FROM cashier_shifts s JOIN shop_terminals t ON t.id=s.terminal_id AND t.tenant_id=s.tenant_id
    LEFT JOIN shop_branches b ON b.id=t.branch_id AND b.tenant_id=s.tenant_id
    WHERE s.tenant_id=$1 AND s.id=$2`,[tenant,shift]);
  if (stats?.riderReceiptCount!=null || !(stats?.riderCashReceived>0) ||
      process.env.MYSHOP_HYBRID_ENABLED!=='true' ||
      !(await db.query("SELECT to_regclass('hybrid.receipts') IS NOT NULL AS installed"))[0]?.installed) return names??{};
  const [linked]=await db.query(`SELECT count(*)::int AS n,sum(amount) AS cents
    FROM hybrid.receipts WHERE tenant_id=$1 AND shift_id=$2`,[tenant,shift]);
  const verified=linked?.n>0 && Number(linked.cents)===Math.round(stats.riderCashReceived*100);
  return {...names,linkedCount:verified?linked.n:null};
}

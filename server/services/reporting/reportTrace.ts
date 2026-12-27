import {receiptScope} from './receiptScope.js';
import {getDatabaseService} from '../databaseService.js';
import {instantSql} from '../../utils/storageTime.js';

// Called inside the same authorized, tenant-scoped report snapshot as the registers.
export async function reportTrace(key:string,ref:string,tenant:string,branch:string|null,
  range:{start:unknown;endExclusive:unknown;tz:string}){
  const db=getDatabaseService(), {start,endExclusive,tz}=range;
  const args=[tenant,ref,start,endExclusive,tz];
  const time=(column:string)=>`to_char(${instantSql(column)} AT TIME ZONE $5,'YYYY-MM-DD HH24:MI:SS')`;
  if(key==='financial/trial-balance'){
    const [account]=await db.query(`SELECT a.name,a.code,
       coalesce(sum(l.debit-l.credit) FILTER(WHERE j.date<$3),0) opening,
       coalesce(sum(l.debit-l.credit) FILTER(WHERE j.date<$4),0) closing
       FROM accounts a LEFT JOIN ledger_entries l ON a.id=l.account_id AND l.tenant_id=a.tenant_id
       LEFT JOIN journal_entries j ON j.tenant_id=l.tenant_id AND j.id=l.journal_entry_id AND j.status='Posted'
       WHERE a.tenant_id=$1 AND a.id=$2 GROUP BY a.id,a.name,a.code`,args.slice(0,4));
    if(!account)return null;
    const rows=await db.query(`SELECT j.id,j.reference,${time('j.date')} effective,l.debit,l.credit,
        sum(l.debit-l.credit) OVER(ORDER BY j.date,j.created_at,j.id,l.id ROWS UNBOUNDED PRECEDING) movement
        FROM ledger_entries l JOIN journal_entries j ON j.tenant_id=l.tenant_id AND j.id=l.journal_entry_id
        WHERE l.tenant_id=$1 AND l.account_id=$2 AND j.status='Posted' AND j.date >= $3 AND j.date<$4
        ORDER BY j.date,j.created_at,j.id,l.id`,args);
    return {account,rows,tz};
  }
  if(key==='financial/ledger-reports'){
    const [journal]=await db.query(`SELECT j.id,j.reference,j.description,j.source_module,j.source_id,
      ${time('j.date')} effective,${time('j.created_at')} recorded
      FROM journal_entries j WHERE j.tenant_id=$1 AND j.id=$2 AND j.status='Posted'
        AND j.date >= $3 AND j.date<$4`,args);
    if(!journal)return null;
    const lines=await db.query(`SELECT a.code,a.name,l.debit,l.credit FROM ledger_entries l
      JOIN accounts a ON a.tenant_id=l.tenant_id AND a.id=l.account_id
      WHERE l.tenant_id=$1 AND l.journal_entry_id=$2 ORDER BY l.debit DESC,a.code,l.id`,[tenant,ref]);
    // A posting's source_id is the sale primary key, never the display number.
    // Hybrid handovers also use this module, but their source is a receipt, not a sale.
    let sale;
    if(journal.source_id&&['Hybrid','POS'].includes(journal.source_module)){
      [sale]=await db.query(`SELECT id,sale_number,CASE WHEN payment_method='Hybrid COD' THEN payment_details::jsonb->>'order' END order_id FROM shop_sales
        WHERE tenant_id=$1 AND id=$2 AND ($3::text IS NULL OR branch_id=$3)
        AND ($4::text<>'Hybrid' OR (payment_method='Hybrid COD' AND payment_details::jsonb->>'assignment' IS NOT NULL))
        AND status IN ('Completed','Refunded','Void')`,[tenant,journal.source_id,branch,journal.source_module]);
    }
    let handover;
    if(journal.source_module==='Hybrid'&&journal.source_id&&process.env.MYSHOP_HYBRID_ENABLED==='true'&&
        ['simple','network-main'].includes(process.env.MYSHOP_MODE||'')&&
        (await db.query("SELECT to_regclass('hybrid.receipts') IS NOT NULL AS installed"))[0]?.installed){
      const receipts=await db.query(`SELECT r.id order_id,r.shift_id,r.amount/100.0 amount,
        to_char(r.received AT TIME ZONE $4,'YYYY-MM-DD HH24:MI:SS') received
        FROM hybrid.receipts r JOIN hybrid.mapping m USING(tenant,branch)
        WHERE r.tenant_id=$1 AND m.local_tenant=$1 AND r.receipt::text=$2
        AND ($3::text IS NULL OR m.local_branch=$3)`,[tenant,journal.source_id,branch,tz]);
      if(receipts.length===1&&!sale)handover=receipts[0];
      if(receipts.length)sale=undefined;
    }
    return {journal,lines,tz,sale,handover};
  }
  if((key==='cash_shift/register-activity'||key==='cash_shift/cashier-performance')&&
     process.env.MYSHOP_HYBRID_ENABLED==='true'&&['simple','network-main'].includes(process.env.MYSHOP_MODE||'')){
    const receipts=await db.query(`${receiptScope(key.endsWith('performance'))}
      SELECT r.id,r.label,r.channel,r.sale_number,r.grand_total,r.status,r.correction_status,
        ${time('r.created_at')} issued
      FROM scoped r JOIN scoped anchor ON anchor.id=$6 AND anchor.channel=r.channel
        AND anchor.branch_id IS NOT DISTINCT FROM r.branch_id AND anchor.origin IS NOT DISTINCT FROM r.origin
      ORDER BY r.created_at,r.id`,[tenant,start,endExclusive,branch,tz,ref]);
    return receipts.length?{receipts,tz}:null;
  }
  if(key==='sales/receipt-register'){
    const [sale]=await db.query(`SELECT s.id,s.sale_number,s.status,s.grand_total,s.total_paid,s.change_due,
       s.payment_method,${time('s.created_at')} issued,
       CASE WHEN s.payment_method='Hybrid COD' THEN s.payment_details::jsonb->>'order' END order_id
       FROM shop_sales s WHERE s.tenant_id=$1 AND s.id=$2 AND s.created_at >= $3 AND s.created_at<$4
         AND ($6::text IS NULL OR s.branch_id=$6) AND s.status IN ('Completed','Refunded','Void')`,[...args,branch]);
    if(!sale)return null;
    const items=await db.query(`SELECT p.name,i.quantity,i.unit_price,i.subtotal FROM shop_sale_items i
       LEFT JOIN shop_products p ON p.id=i.product_id AND p.tenant_id=i.tenant_id
       WHERE i.tenant_id=$1 AND i.sale_id=$2 ORDER BY i.id`,[tenant,ref]);
    return {sale,items,tz};
  }
  return null;
}

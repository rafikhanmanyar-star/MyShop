// Read-only role metadata is provisioned separately from chart editing.
export const reviewed = "(a.posting_review IS NOT NULL AND length(trim(a.posting_review))>0)"
const funding = 'EXISTS (SELECT 1 FROM shop_bank_accounts b WHERE b.tenant_id=a.tenant_id AND b.chart_account_id=a.id)'
const parent = 'EXISTS (SELECT 1 FROM accounts child WHERE child.tenant_id=a.tenant_id AND child.parent_account_id=a.id)'
export const expenseHead = `(${reviewed} AND a.posting_role='operating_expense' AND NOT a.control_protected
  AND a.is_active AND a.type='Expense' AND (a.level IS NULL OR a.level=4) AND NOT ${parent} AND NOT ${funding})`
export const structural = `(${reviewed} AND a.posting_role='ordinary' AND NOT a.control_protected
  AND NOT ${funding} AND NOT ${parent}
  AND NOT EXISTS(SELECT 1 FROM expense_categories ec WHERE ec.tenant_id=a.tenant_id AND ec.account_id=a.id)
  AND NOT EXISTS(SELECT 1 FROM expenses e WHERE e.tenant_id=a.tenant_id AND e.account_id=a.id))`
export function refuse(message:string):never {
  throw Object.assign(new Error(message),{statusCode:409,code:'CHECK_MAPPING'})
}
export async function eligible(db:any,tenant:string,account:string,lock=false){
  const rows=await db.query(`SELECT a.id,a.name,a.code FROM accounts a
    WHERE a.id=$1 AND a.tenant_id=$2 AND ${expenseHead} ${lock?'FOR UPDATE OF a':''}`,[account,tenant])
  if(rows.length!==1)refuse('Select an active operating expense account with an approved mapping. Ask your accountant to check the configuration.')
  return rows[0]
}
export async function resolveCategory(db:any,tenant:string,account:string,category?:string){
  await eligible(db,tenant,account,true)
  const rows=await db.query(`SELECT id FROM expense_categories WHERE tenant_id=$1 AND account_id=$2 AND is_active AND NOT entry_hidden
      AND ($3::text IS NULL OR id=$3) FOR SHARE`,[tenant,account,category||null])
  if(rows.length!==1)refuse('Missing or ambiguous category mapping. Select a specific active category or ask your accountant to review the mapping.')
  return rows[0].id
}
export async function recordReceipt(db:any,tenant:string,key:string,actor:string){
  if(!actor)refuse('Sign in again to attach a receipt.')
  await db.query(`INSERT INTO expense_receipt_review(tenant_id,receipt_key,first_actor,last_activity)
    VALUES ($1,$2,$3,clock_timestamp()) ON CONFLICT(tenant_id,receipt_key)
    DO UPDATE SET last_activity=clock_timestamp()`,[tenant,key,actor])
}
// No filesystem traversal. A missing offline reference cannot prove abandonment.
export async function receiptInventory(db:any,tenant:string){
  return db.query(`SELECT r.first_actor AS owner,r.last_activity,md5(r.receipt_key) AS inventory_id,
    EXTRACT(epoch FROM now()-r.last_activity)/86400 AS age_days,
    r.last_activity + interval '720 hours' AS earliest_review, count(e.id)::int AS references_found,
    CASE WHEN count(e.id)>0 THEN 'linked'
         WHEN r.last_activity IS NULL OR r.last_activity>now() THEN 'hold-uncertain-time'
         WHEN r.last_activity>now()-interval '720 hours' THEN 'hold-recent'
         ELSE 'hold-offline-references-unverified' END AS reason,
    'retained, verify availability before retry' AS recoverability
    FROM expense_receipt_review r LEFT JOIN expenses e ON e.tenant_id=r.tenant_id AND e.attachment_url=r.receipt_key
    WHERE r.tenant_id=$1 GROUP BY r.tenant_id,r.receipt_key,r.first_actor,r.last_activity`,[tenant])
}

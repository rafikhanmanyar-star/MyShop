import {COA} from '../constants/accountCodes.js';
export type ReservedFunds={tenant:string;cashCode:string;differenceCode:string};

// Established system reservations only. A code never confers funding authority.
const unavailable = new Set<string>([
  COA.CASH_IN_SAFE, COA.TRADE_RECEIVABLES, COA.CUSTOMER_ADVANCES, COA.RENTAL_RECEIVABLES,
  COA.LOAN_RECEIVABLE, COA.MERCHANDISE_INVENTORY, COA.RAW_MATERIALS, COA.WORK_IN_PROGRESS,
  COA.FINISHED_GOODS, COA.INVENTORY_ADJUSTMENTS, COA.PREPAID_RENT, COA.PREPAID_INSURANCE,
  COA.FURNITURE, COA.COMPUTERS, COA.POS_MACHINES, COA.VEHICLES, COA.EQUIPMENT, COA.ACCUM_DEPREC_FURNITURE,
  COA.ACCUM_DEPREC_EQUIPMENT
]);
export function restrictedFunds(tenant:string,code:string,roles?:ReservedFunds){
  return (roles?.tenant===tenant && [roles.cashCode,roles.differenceCode].includes(code)) ||
    ['11180','11181'].includes(code);
}

// Authority is an active mapping, never a guessed chart leaf. All queries use
// aliases a (chart) and b (shop link). Historical reads bypass this projection.
export const fundingPredicate = `
  a.is_active AND a.type='Asset' AND (a.level IS NULL OR a.level=4)
  AND b.is_active AND b.tenant_id=a.tenant_id AND b.chart_account_id=a.id
  AND b.account_type IN ('Cash','Bank','Wallet')
  AND (a.posting_role IS NULL OR a.posting_role=lower(b.account_type))
  AND NOT EXISTS(SELECT 1 FROM accounts child WHERE child.tenant_id=a.tenant_id AND child.parent_account_id=a.id)
  AND NOT EXISTS(SELECT 1 FROM shop_bank_accounts peer WHERE peer.tenant_id=a.tenant_id
    AND peer.chart_account_id=a.id AND peer.is_active AND peer.id<>b.id)`;

// 1.2.17: the name the owner gave a cash/bank account (shop_bank_accounts.name), falling back to the
// chart leaf's name. Display only: ids, codes, balances and postings still use the chart account.
export const fundingNameSql=(chart='a')=>`COALESCE((SELECT NULLIF(trim(sba_n.name),'') FROM shop_bank_accounts sba_n
    WHERE sba_n.tenant_id=${chart}.tenant_id AND sba_n.chart_account_id=${chart}.id
    ORDER BY CASE WHEN sba_n.is_active THEN 0 ELSE 1 END, sba_n.created_at, sba_n.id LIMIT 1),${chart}.name)`;

export function allowedFund(tenant:string,code:string,roles?:ReservedFunds){
  return !unavailable.has(code) && !restrictedFunds(tenant,code,roles);
}
export function fundingError(message='Missing or ambiguous payment account link. Verify the active shop mapping and select again.'){
  return Object.assign(Error(message),{statusCode:400});
}

export async function validateFunding(tx:any,tenant:string,chart:string|undefined,bank:string|undefined,
    context?:{reserved?:ReservedFunds;request?:{safe?:boolean;shiftId?:string|null}|null}|null){
  if(!bank&&!chart)throw fundingError();
  // Lock the chart and links before re-reading the complete candidate set.
  const assets=await tx.query(`SELECT a.id,a.code FROM accounts a WHERE a.tenant_id=$1
    AND a.id=COALESCE($2,(SELECT chart_account_id FROM shop_bank_accounts WHERE tenant_id=$1 AND id=$3)) FOR UPDATE`,
    [tenant,chart||null,bank||null]);
  if(assets.length!==1)throw fundingError();
  const asset=assets[0];
  if(restrictedFunds(tenant,asset.code,context?.reserved))throw fundingError('Rider custody and differences cannot fund payments.');
  if(unavailable.has(asset.code))throw fundingError('Protected assets cannot fund payments. Select an active cash or bank mapping.');
  await tx.query('SELECT id FROM shop_bank_accounts WHERE tenant_id=$1 AND chart_account_id=$2 ORDER BY id FOR UPDATE',[tenant,asset.id]);
  const rows=await tx.query(`SELECT a.id chart,b.id,b.account_type FROM accounts a
    JOIN shop_bank_accounts b ON b.tenant_id=a.tenant_id AND b.chart_account_id=a.id
    WHERE a.tenant_id=$1 AND a.id=$2 AND ${fundingPredicate}`,[tenant,asset.id]);
  if(rows.length!==1 || (bank && rows[0].id!==bank))throw fundingError();
  const row=rows[0];
  // uat.30: a safe choice in every edition; the owner-only and note checks stay in cashDrawer.resolveCashSource.
  if(context?.request?.safe && (row.account_type!=='Cash'||context.request.shiftId))
    throw fundingError('Safe payment does not match the selected cash source.');
  return {chartAccountId:asset.id as string,bankAccountIdForBalance:row.id as string,
    method:(row.account_type==='Cash'?'Cash':'Bank') as 'Cash'|'Bank'};
}

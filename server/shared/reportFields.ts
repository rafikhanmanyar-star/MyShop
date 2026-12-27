export const FIELD_LIBRARY: Record<string, string[]> = {
  sales: ['sale_id', 'sold_at', 'branch', 'cashier', 'sku', 'qty', 'line_total', 'tax', 'discount', 'tender'],
  inventory: ['sku', 'warehouse', 'on_hand', 'reserved', 'batch', 'expiry', 'valuation_fifo', 'valuation_wavg'],
  accounting: ['account_code', 'account_name', 'debit', 'credit', 'journal', 'period'],
  customers: ['customer_id', 'name', 'segment', 'ltv', 'last_purchase', 'ar_balance'],
  suppliers: ['supplier_id', 'name', 'ap_balance', 'lead_time', 'fill_rate'],
  projects: ['project_id', 'name', 'status', 'budget', 'actual'],
  units: ['unit_id', 'label', 'occupancy'],
  brokers: ['broker_id', 'name', 'commission_rate'],
  owners: ['owner_id', 'name', 'equity_share'],
};
export function validTemplate(name:unknown,key:unknown,definition:any){
  if(typeof name!=='string'||!name.trim()||name.length>100||/[\x00-\x1f]/.test(name))return false;
  if(typeof key!=='string'||!Object.hasOwn(FIELD_LIBRARY,key))return false;
  const fields=definition?.fields;
  return Object.keys(definition??{}).length===1 && Array.isArray(fields)&&fields.length>0&&
    new Set(fields).size===fields.length && fields.every(field=>FIELD_LIBRARY[key].includes(field));
}

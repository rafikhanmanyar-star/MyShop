// Read-only. The count, expectation and variance must be independently recorded.
function cents(raw:unknown) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(raw.trim()))) return null;
  const n=Number(raw)*100;
  return Number.isSafeInteger(Math.round(n)) && Math.abs(n-Math.round(n))<0.00001 ? Math.round(n) : null;
}

// Same aliases and historical cash fallback as the shift writer.
export function tenderBucket(method:string) {
  switch(method.trim().toLowerCase()){
    case 'card': case 'card_collected': return 'cardCollected';
    case 'bank': case 'bank transfer': case 'online': return 'bankTransfer';
    case 'mobile': case 'mobile wallet': return 'mobileWallet';
    case 'credit': case 'khata': case 'khata / credit': return 'creditSales';
    default: return 'cashCollected';
  }
}

function consistentTenders(s:any, historicalAliases=false) {
  const sums={cashCollected:0,cardCollected:0,bankTransfer:0,mobileWallet:0,creditSales:0};
  let total=0, legacyRider=0;
  for(const line of s.paymentBreakdown) {
    const method=line.method.trim().toLowerCase();
    // Pre-layout Hybrid saved the handover as its own line, outside sales.
    if(s.closingLayout!==2 && method==='rider receipts'){
      const amount=cents(line.amount);
      if(amount===null || amount<=0)return false;
      legacyRider+=amount;
      continue;
    }
    // The writer historically used a cash fallback. An unknown label alone
    // cannot support a modern final slip.
    if(s.closingLayout===2 && tenderBucket(method)==='cashCollected' && method!=='cash')return false;
    const k=historicalAliases && ['online','khata','khata / credit'].includes(method)
      ? 'cashCollected' : tenderBucket(method);
    const value=cents(line.amount);
    if(value===null)return false;
    sums[k]+=value;
    total+=value;
    if(!Number.isSafeInteger(sums[k]) || !Number.isSafeInteger(total))return false;
  }
  // Retained tenders include signed sale mirrors. Refunds and rider receipts
  // belong to separate drawer movements, never to these sale tenders.
  if(s.closingLayout!==2 && legacyRider!==('riderCashReceived' in s?cents(s.riderCashReceived):0))return false;
  return (s.closingLayout!==2 || total===cents(s.totalSales)) && Object.entries(sums).every(([k,v])=>
    !(k in s) || cents(s[k])===v);
}

function count(value:unknown) { return Number.isSafeInteger(value) && Number(value)>=0; }

export function validClosing(snapshot:any, stored?:any, opening:unknown=stored?.opening_cash):boolean {
  const s=snapshot?.stats, c=snapshot?.closing;
  if(!s || !c || typeof s!=='object' || Array.isArray(s))return false;
  if(snapshot.version!==undefined && snapshot.version!==1)return false;
  if(s.closingLayout!==undefined && ![1,2].includes(s.closingLayout))return false;
  const expected=cents(c.expected),actual=cents(c.actual),variance=cents(c.variance);
  if(expected===null || actual===null || variance===null || actual-expected!==variance)return false;
  if(s.expectedCash!==undefined && cents(s.expectedCash)!==expected)return false;
  if(stored && ((stored.z_snapshot_version!=null && Number(stored.z_snapshot_version)!==1)
      || cents(stored.opening_cash)===null || cents(stored.closing_cash_expected)!==expected
      || cents(stored.closing_cash_actual)!==actual || cents(stored.variance_amount)!==variance))return false;
  for(const field of ['totalSales','cashCollected','totalRefundAmount','khataCashReceived','pettyCashUsed','drawerRefunds','riderCashReceived']){
    if(field in s && cents(s[field])===null)return false;
  }
  if(cents(s.totalSales)===null || !Number.isInteger(s.totalTransactions) || s.totalTransactions<0)return false;
  if(s.paymentBreakdown!==undefined && (!Array.isArray(s.paymentBreakdown) ||
    s.paymentBreakdown.some((x:any)=>typeof x?.method!=='string' || !x.method.trim() || cents(x.amount)===null)))return false;
  // A missing layout cannot turn a modern refund breakdown into a legacy slip.
  if(s.closingLayout!==2 && ('drawerRefunds' in s || 'riderReceiptCount' in s || 'salesScope' in s))return false;
  if(s.closingLayout!==2 && 'riderCashReceived' in s && !Array.isArray(s.paymentBreakdown))return false;
  // Older writers recorded gross payments before change and some classified
  // online/Khata aliases as cash. Compare only buckets that were persisted,
  // requiring one consistent writer classification across the whole slip.
  if(s.closingLayout!==2 && Array.isArray(s.paymentBreakdown) &&
     !consistentTenders(s) && !consistentTenders(s,true))return false;
  if(s.closingLayout===2){
    if(!Array.isArray(s.paymentBreakdown) || !consistentTenders(s))return false;
    // Version 1 layout 2 always records these components. Only the rider pair
    // is conditional. Missing historical amounts must not become current cash.
    const start=cents(opening), cash=cents(s.cashCollected), khata=cents(s.khataCashReceived);
    const refunds=cents(s.drawerRefunds), expenses=cents(s.pettyCashUsed);
    if(start===null||cash===null||khata===null||refunds===null||expenses===null||
       cents(s.expectedCash)!==expected||cents(s.totalRefundAmount)===null||!Array.isArray(s.paymentBreakdown))return false;
    const rider='riderCashReceived' in s ? cents(s.riderCashReceived) : 0;
    if(rider===null || rider<0 || ('riderCashReceived' in s)!==('riderReceiptCount' in s))return false;
    if('riderReceiptCount' in s && (!count(s.riderReceiptCount) || (rider===0)!==(s.riderReceiptCount===0)))return false;
    if('shiftExpenses' in s && cents(s.shiftExpenses)!==expenses)return false;
    let sum=start;
    for(const amount of [cash,rider,khata,-refunds,-expenses]){
      sum+=amount;
      if(!Number.isSafeInteger(sum))return false;
    }
    if(sum!==expected)return false;
  }
  // Original returns include all methods. Never compare those amounts
  // with drawerRefunds, which is cash-only and includes reversal effects.
  if('refundCount' in s && (!count(s.refundCount) ||
     (s.refundCount===0 && 'totalRefundAmount' in s && cents(s.totalRefundAmount)!==0)))return false;
  if(s.closingLayout===2 && (!count(s.refundCount) || cents(s.totalRefundAmount)!<0))return false;
  // Original transaction counts exclude signed correction mirrors.
  if(s.closingLayout===2 && s.totalTransactions===0 && cents(s.totalSales)!==0 &&
     cents(s.corrections?.salesValue)!==cents(s.totalSales))return false;
  if('totalItemsSold' in s && !Number.isFinite(s.totalItemsSold))return false;
  const a=s.salesScope;
  if(a!==undefined && (!a || cents(a.counter)!==cents(s.totalSales) ||
     (a.hybridCount===0 && cents(a.hybrid)!==0) ||
     a.counterCount!==s.totalTransactions || [a.counter,a.hybrid,a.total].some(x=>cents(x)===null)
     || (cents(a.counter)! + cents(a.hybrid)!) !== cents(a.total)
     || ![a.counterCount,a.hybridCount,a.count].every(count) || !Number.isFinite(a.units)
     || a.counterCount+a.hybridCount!==a.count))return false;
  // daySales derives count from invoice IDs. Sanitized exports intentionally
  // omit identities and do not carry the native close source marker.
  if(a && (snapshot.source==='close' || (Array.isArray(a.ids) && a.ids.length>0)) &&
    (!Array.isArray(a.ids) || a.ids.length!==a.hybridCount || new Set(a.ids).size!==a.ids.length ||
     a.ids.some((id:unknown)=>typeof id!=='string'||!id.trim())))return false;
  return true;
}

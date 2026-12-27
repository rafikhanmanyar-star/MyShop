// These are different existing checks. The summary reports both, with each
// denominator explicit. Compare integer cross products to keep exact boundaries.
export function voidSignalsSql(channel:boolean) {
  const group = channel ? "(s.payment_method='Hybrid COD')" : 'NULL';
  const operator = channel
    ? "CASE WHEN s.user_id IS NULL AND s.payment_method='Hybrid COD' THEN 'Hybrid · Auto-posted' ELSE COALESCE(u.username,s.user_id,'Unassigned') END"
    : "COALESCE(u.username,s.user_id,'Unassigned')";
  return `SELECT ${operator} AS cashier, ${group} AS hybrid,
    SUM(CASE WHEN s.status='Void' THEN 1 ELSE 0 END) AS voids,
    SUM(CASE WHEN s.status='Completed' THEN 1 ELSE 0 END) AS completed, COUNT(*) AS tickets
    FROM shop_sales s LEFT JOIN users u ON u.id=s.user_id AND u.tenant_id=s.tenant_id
    WHERE s.tenant_id=$1 AND s.created_at >= $2 AND s.created_at < $3
      AND (COALESCE(CAST($4 AS TEXT),'')='' OR s.branch_id=CAST($4 AS TEXT))
    GROUP BY s.user_id,u.username${channel?', '+group:''}
    HAVING SUM(CASE WHEN s.status='Void' THEN 1 ELSE 0 END)*100 > COUNT(*)*${channel?5:8}
    ORDER BY voids DESC,1,s.user_id${channel?', '+group:''}`;
}
export function signalBasis(r:any,channel:boolean) {
  if(!Number.isSafeInteger(Number(r.tickets))||Number(r.tickets)<=0||!Number.isSafeInteger(Number(r.voids))
    || Number(r.voids)<=0||Number(r.voids)>Number(r.tickets))throw Error('Incomplete audit totals');
  const bucket=r.hybrid==null?'Unknown method':r.hybrid?'Hybrid COD':'Other tenders';
  const basis=channel ? bucket+' · over 5% by operator and channel' : 'Over 8% by operator across channels';
  return basis+' · '+r.voids+' void / '+r.tickets+' tickets';
}

// Aggregate and drill-down must share the same branch, time, identity and channel rules.
export function receiptScope(cashier:boolean){
  const actor=cashier?'cashier':'terminal';
  return `WITH identified AS (
    SELECT s.id,s.branch_id,s.sale_number,s.created_at,s.status,s.grand_total,s.correction_status,
      u.id cashier,u.username,t.id terminal,t.name,
      CASE WHEN s.payment_method='Hybrid COD' THEN
        CASE WHEN s.user_id IS NULL AND 1=(
          SELECT count(*) FROM hybrid.dispatch d JOIN hybrid.mapping m USING(tenant,branch)
          WHERE m.local_tenant=s.tenant_id AND m.local_branch=s.branch_id AND d.stage='invoiced'
            AND d.ticket->>'sale'=s.id::text
            AND (s.payment_details::jsonb->>'order' IS NULL OR d.id::text=s.payment_details::jsonb->>'order')
            AND (s.payment_details::jsonb->>'assignment' IS NULL OR to_jsonb(d)->>'assignment'=s.payment_details::jsonb->>'assignment')) THEN 'Hybrid' ELSE 'Unknown' END
        WHEN ${cashier?'u.id IS NOT NULL':'t.id IS NOT NULL'} THEN 'Counter' ELSE 'Unknown' END channel
    FROM shop_sales s
    LEFT JOIN shop_terminals t ON t.tenant_id=s.tenant_id AND t.id=s.terminal_id AND t.branch_id=s.branch_id
    LEFT JOIN users u ON u.tenant_id=s.tenant_id AND u.id=s.user_id
    WHERE s.tenant_id=$1 AND s.created_at >= $2 AND s.created_at<$3 AND ($4::text IS NULL OR s.branch_id=$4)
      AND s.status IN ('Completed','Void')
  ), scoped AS (
    SELECT *,CASE channel WHEN 'Hybrid' THEN 'Hybrid · Auto-posted'
      WHEN 'Counter' THEN ${cashier?'username':"coalesce(nullif(name,''),'Terminal '||terminal)"}
      ELSE 'Unknown origin · '||left(id::text,8) END label,
      CASE channel WHEN 'Counter' THEN ${actor}::text WHEN 'Unknown' THEN id::text END origin
    FROM identified
  )`;
}

export async function activityReport(db:{query:(sql:string,params:any[])=>Promise<any[]>},params:unknown[],cashier:boolean){
  const rows=await db.query(`${receiptScope(cashier)}
    SELECT min(id::text) anchor,label,channel,
      count(*) FILTER (WHERE status='Completed' AND correction_status IS DISTINCT FROM 'reversal') tickets,
      coalesce(sum(grand_total) FILTER (WHERE status='Completed'),0) revenue,
      count(*) FILTER (WHERE status='Void') voids
    FROM scoped GROUP BY branch_id,origin,label,channel
    ORDER BY tickets DESC,label,branch_id,origin,channel LIMIT $5 OFFSET $6`,params);
  return {columns:cashier?['Cashier','Voids','Completed','Revenue','Channel']:['Terminal','Tickets','Revenue','Voids','Channel'],
    rowRefs:rows.map(r=>r.anchor),
    rows:rows.map(r=>cashier?[r.label,+r.voids,+r.tickets,+r.revenue,r.channel]:[r.label,+r.tickets,+r.revenue,+r.voids,r.channel]),
    total:rows.length,notes:['Completed tickets exclude reversal rows. Revenue includes their signed amounts. Voids are shown separately.']};
}

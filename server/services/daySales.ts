/** Read-only Simple day projection. Never feed branch invoices to counter tender buckets.
 * Snapshot IDs partition successive sessions, while late evidence stays on its delivery date. */
export type SalesScope = {
  counter: number; counterCount: number; hybrid: number; hybridCount: number;
  total: number; count: number; units: number; ids: string[];
  top: Array<{name:string; qty:number; amount:number}>;
};
type Reader={query:(sql:string,args:any[])=>Promise<any[]>};
export async function daySales(q:Reader,tenant:string,id:string,counter:number,count:number,units:number,afterClose=false):Promise<SalesScope>{
  const [row]=await q.query(`
    WITH day AS (SELECT id,tenant_id,business_date FROM cashier_shifts
      WHERE tenant_id=$1 AND id=$2 AND is_day),
    online AS (
      SELECT s.id,s.grand_total FROM day x
      JOIN hybrid.mapping m ON m.local_tenant=x.tenant_id
      JOIN hybrid.dispatch d ON d.tenant=m.tenant AND d.branch=m.branch AND d.stage='invoiced'
       AND d.ticket->>'businessDate'=to_char(x.business_date,'YYYY-MM-DD')
      JOIN shop_sales s ON s.tenant_id=x.tenant_id AND s.branch_id=m.local_branch
       AND s.id::text=d.ticket->>'sale' AND s.payment_method='Hybrid COD'
       AND s.status IN ('Completed','Refunded') AND s.correction_status IS DISTINCT FROM 'reversal'
      WHERE NOT EXISTS (SELECT FROM cashier_shifts c WHERE c.tenant_id=x.tenant_id AND c.is_day
        AND c.business_date=x.business_date AND c.status='closed' AND (${afterClose?'TRUE':'c.id<>x.id'})
        AND (coalesce(c.z_snapshot::jsonb#>'{stats,salesScope,ids}','[]'::jsonb) ? s.id::text
          OR (c.z_snapshot::jsonb#>'{stats,salesScope}' IS NULL AND coalesce(to_timestamp((d.ticket->>'posted')::double precision/1000)<=c.z_snapshot_at,s.created_at<=c.closing_time))))),
    lines AS (
      SELECT si.product_id,si.quantity,si.subtotal,o.id IS NOT NULL AS online
      FROM shop_sale_items si JOIN shop_sales s ON s.id=si.sale_id AND s.tenant_id=si.tenant_id
      LEFT JOIN online o ON o.id=s.id
      WHERE si.tenant_id=$1 AND (o.id IS NOT NULL OR
        (s.shift_id=$2 AND s.payment_method IS DISTINCT FROM 'Hybrid COD' AND s.status IN ('Completed','Refunded')
          AND s.correction_status IS DISTINCT FROM 'reversal'))),
    ranked AS (
      SELECT coalesce(p.name,l.product_id) AS name,sum(l.quantity)::float8 qty,sum(l.subtotal)::float8 amount
      FROM lines l LEFT JOIN shop_products p ON p.tenant_id=$1 AND p.id=l.product_id
      GROUP BY 1 ORDER BY 3 DESC,1 LIMIT 5)
    SELECT coalesce((SELECT json_agg(id ORDER BY id) FROM online),'[]') ids,
       coalesce((SELECT sum(grand_total) FROM online),0) amount,
       coalesce((SELECT sum(quantity) FROM lines WHERE online),0) units,
       coalesce((SELECT json_agg(ranked) FROM ranked),'[]') top`,[tenant,id]);
  const hybrid=Number(row.amount),hybridCount=row.ids.length;
  return {counter,counterCount:count,hybrid,hybridCount,total:Math.round((counter+hybrid)*100)/100,
    count:count+hybridCount,units:units+Number(row.units),ids:row.ids,top:row.top};
}

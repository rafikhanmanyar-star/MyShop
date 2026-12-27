import { getDatabaseService } from '../databaseService.js';
import type {ReportQueryParams,ReportQueryResult} from './reportQueryRunner.js';

// Each activity is dated independently. One ticket can have several handovers.
// Never join an invoice to the raw handover list and sum the repeated invoice.
export async function dispatchReport(slug:string,p:ReportQueryParams,start:string,end:string,tz:string):Promise<ReportQueryResult>{
  const db=getDatabaseService();
  const rider=slug==='rider-activity';
  const source=`WITH dispatch AS (
    SELECT d.tenant,d.branch,d.id,d.rider,d.ticket,
      COALESCE((SELECT min(x->>'name') FROM jsonb_array_elements(o.request#>'{contact,riders}') x
        WHERE x->>'id'=d.rider),d.rider) rider_label
      FROM hybrid.mapping m JOIN hybrid.dispatch d USING(tenant,branch)
      JOIN hybrid.orders o USING(tenant,branch,id)
      WHERE m.local_tenant=$1 AND ($4::text IS NULL OR m.local_branch=$4)
  ), activities AS (
    SELECT d.id,d.rider,d.rider_label,v.kind,v.at_time,v.invoice,v.collected,v.difference,
           0::bigint handed,d.ticket->>'challan' challan, null::text receipt
      FROM dispatch d CROSS JOIN LATERAL (VALUES
        ('Pickup',to_timestamp((d.ticket->>'picked')::double precision/1000),NULL::text,NULL::bigint,NULL::bigint),
        ('Delivered',to_timestamp((d.ticket->>'delivered')::double precision/1000),d.ticket->>'invoice',
          (d.ticket->>'collected')::bigint,(d.ticket->>'difference')::bigint),
        ('Failed',to_timestamp((d.ticket->>'failed')::double precision/1000),NULL::text,(d.ticket->>'held')::bigint,NULL::bigint)
      ) v(kind,at_time,invoice,collected,difference)
    UNION ALL
    SELECT d.id,d.rider,d.rider_label,'Handover',r.received,NULL,NULL,NULL,r.amount,d.ticket->>'challan',r.receipt::text
      FROM dispatch d JOIN hybrid.receipts r USING(tenant,branch,id) WHERE r.tenant_id=$1
  ), scoped AS (SELECT * FROM activities WHERE at_time >= $2::timestamptz AND at_time < $3::timestamptz)`;
  const sql=rider?`SELECT rider,min(rider_label) name,count(*) FILTER(WHERE kind='Pickup') pickups,
      count(*) FILTER(WHERE kind='Delivered') delivered,count(*) FILTER(WHERE kind='Failed') failed,
      sum(collected) collected,sum(handed) handed,sum(difference) difference FROM scoped
      GROUP BY rider ORDER BY name,rider LIMIT $5 OFFSET $6`:
    `SELECT id,rider_label,kind,challan,invoice,collected,handed,difference,
      to_char(at_time AT TIME ZONE $7,'YYYY-MM-DD HH24:MI:SS.US') occurred,
      count(*) OVER(PARTITION BY at_time)>1 as tied FROM scoped
      ORDER BY at_time DESC,id DESC,CASE kind WHEN 'Pickup' THEN 1 WHEN 'Handover' THEN 3 ELSE 2 END DESC,receipt DESC LIMIT $5 OFFSET $6`;
  const data=await db.query(source+sql,[p.tenantId,start,end,p.branchId||null,p.limit,p.offset,...(rider?[]:[tz])]);
  const money=(v:any)=>v==null?null:Number(v)/100;
  return {
    columns:rider?['Rider','Pickups','Delivered','Failed','Recorded cash','Handed over','Delivery differences']:
      ['Time','Order','Rider','Activity','Challan','Invoice','Recorded cash','Handed over','Delivery difference','Time tie'],
    rows:data.map((r:any)=>rider?[r.name,+r.pickups,+r.delivered,+r.failed,money(r.collected),money(r.handed),money(r.difference)]:
      [r.occurred,'H-'+r.id.slice(0,8).toUpperCase(),r.rider_label,r.kind,r.challan,r.invoice,money(r.collected),money(r.handed),money(r.difference),r.tied?'Same instant · display order only':'']),
    total:data.length,
    notes:['Recorded pickup, outcome and receipt dates in shop time. Equal timestamps use order, stage and receipt as display tie-breakers. PKR. Recorded cash includes amounts held after failed delivery. Differences are for review. Handovers can relate to earlier deliveries. These activity figures are separate from revenue and current custody.']
  };
}

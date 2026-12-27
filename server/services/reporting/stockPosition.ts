import {getDatabaseService} from '../databaseService.js';
import type {ReportQueryParams,ReportQueryResult} from './reportQueryRunner.js';

/** uat.28 retest R-2: a branch report with no stock location of its own is refused in plain words (409), not as a failure. */
export class BranchWarehouseError extends Error {
  readonly statusCode=409;
  readonly code='NO_BRANCH_WAREHOUSE';
  constructor(){super('This branch has no stock location of its own, so its stock cannot be shown on its own. Choose All stores to see the shop\'s stock.');}
}

// Value only recorded signed movements. A missing unit cost or undocumented opening cannot be priced as zero.
export async function stockPosition(slug:string,p:ReportQueryParams,start:string,end:string):Promise<ReportQueryResult>{
  const db=getDatabaseService();
  const warehouse=slug==='warehouse-stock';
  const velocity=slug==='low-stock'||slug==='dead-stock';
  const filter:Record<string,string>={
    'low-stock':'qty<target','negative-stock':'qty<0','reorder-suggestions':'qty<target',
    'dead-stock':'qty>0 AND sold=0'
  };
  // Only an explicit warehouse identity can be used as a branch position.
  // Never use the whole shop as the denominator when that identity is absent.
  const branch=p.branchId || null;
  let warehouseId=branch?(p.reportWarehouse||branch):null;
  if(branch){
    // A branch's own warehouse has the branch's id (Simple, Network, branches added later). A Cloud shop's first
    // warehouse was made with its own id and the branch's code (MAIN), so without a posting binding the warehouse with
    // the branch's code is that branch's identity too (codes are unique in a shop). Never the whole shop.
    const [mapped]=await db.query(`SELECT w.id FROM shop_warehouses w WHERE w.tenant_id=$1 AND (w.id=$2 OR ($3::boolean
        AND w.code=(SELECT b.code FROM shop_branches b WHERE b.tenant_id=$1 AND b.id=$4)
        AND NOT EXISTS(SELECT 1 FROM shop_branches ob WHERE ob.tenant_id=$1 AND ob.id=w.id AND ob.id<>$4))) ORDER BY (w.id=$2) DESC LIMIT 1`, // review H-4
      [p.tenantId,warehouseId,!p.reportWarehouse,branch]);
    if(!mapped)throw new BranchWarehouseError();
    warehouseId=mapped.id;
  }
  const aggregate=warehouse?`SELECT warehouse,COUNT(DISTINCT product_id) AS skus,SUM(qty) qty,
    CASE WHEN count(cost)=count(*) THEN SUM(cost) END cost,
    CASE WHEN count(retail)=count(*) THEN SUM(retail) END retail
    FROM eligible GROUP BY warehouse_id,warehouse ORDER BY warehouse,warehouse_id`:
    'SELECT * FROM eligible ORDER BY warehouse,sku,warehouse_id,product_id LIMIT $6 OFFSET $7';
  const values=await db.query(`WITH movement AS (
    SELECT product_id,warehouse_id,COUNT(*) FILTER(WHERE created_at<$3) hits,
      SUM(quantity) all_qty,
      COALESCE(SUM(quantity) FILTER(WHERE created_at>=$3),0) later,
      SUM(quantity*unit_cost) FILTER(WHERE created_at<$3) AS value,
      COUNT(*) FILTER(WHERE created_at<$3 AND quantity<>0 AND unit_cost IS NULL) missing
    FROM shop_inventory_movements WHERE tenant_id=$1 GROUP BY product_id,warehouse_id
  ), position AS (
    SELECT i.product_id,i.warehouse_id,p.sku,p.name,w.name warehouse,
      i.quantity_on_hand-COALESCE(m.later,0) qty,p.reorder_point target,
      CASE WHEN m.missing=0 AND m.all_qty=i.quantity_on_hand THEN ROUND(m.value,2) END cost,
      CASE WHEN p.updated_at<$3 THEN (i.quantity_on_hand-COALESCE(m.later,0))*p.retail_price END retail,
      ${velocity?`(SELECT CASE WHEN bool_or(a.allocated<>l.quantity) THEN NULL ELSE COALESCE(sum(a.local_qty),0) END
        FROM shop_sale_items l JOIN shop_sales s ON s.id=l.sale_id AND s.tenant_id=l.tenant_id
        CROSS JOIN LATERAL (SELECT COALESCE(sum(b.quantity),0) allocated,
          COALESCE(sum(b.quantity) FILTER(WHERE b.warehouse_id=i.warehouse_id),0) local_qty
          FROM sale_batch_allocations b WHERE b.tenant_id=l.tenant_id AND b.sale_item_id=l.id) a
        WHERE l.tenant_id=i.tenant_id AND ($4::text IS NULL OR s.branch_id=$4) AND l.product_id=i.product_id
          AND s.status='Completed' AND s.created_at>=${slug==='low-stock'?"($3::timestamp - interval '7 days')":"$2"}
          AND s.created_at<$3)`:"NULL::numeric"} sold
    FROM shop_inventory i JOIN shop_products p ON p.tenant_id=i.tenant_id AND p.id=i.product_id
    JOIN shop_warehouses w ON w.id=i.warehouse_id AND w.tenant_id=i.tenant_id
    LEFT JOIN movement m ON m.product_id=i.product_id AND m.warehouse_id=i.warehouse_id
    WHERE i.tenant_id=$1 AND $2::timestamp IS NOT NULL AND ($4::text IS NULL OR i.warehouse_id=$5) AND (m.hits>0 OR (m.hits IS NULL AND i.created_at<$3))
  ), eligible AS (SELECT * FROM position WHERE ${filter[slug]??'TRUE'})
  ${aggregate}`,[p.tenantId,start,end,branch,warehouseId,...(warehouse?[]:[p.limit,p.offset])]);
  const notes=[(branch?'Selected branch warehouse at ':'Shop warehouses at ')+p.dateTo+'. Signed warehouse movements at recorded cost. A dash means unavailable cost, opening or retail history. Thresholds use current settings.'];
  if(slug==='dead-stock')notes.push('Positive stock with no completed sale of this product in the selected period, including recent receipts.');
  const number=(v:any)=>v==null?null:Number(v);
  const columns=warehouse?['Warehouse','SKUs','Units','Cost','Retail','Potential spread']:
    ['SKU','Product','Warehouse','Units','Cost','Retail','Threshold','Gap to threshold','Cost of gap'];
  const rows=values.map(r=>{
    const gap=r.target==null?null:Math.max(0,r.target-r.qty);
    return warehouse?[r.warehouse,+r.skus,+r.qty,number(r.cost),number(r.retail),r.cost==null||r.retail==null?null:r.retail-r.cost]:
      [r.sku,r.name,r.warehouse,+r.qty,number(r.cost),number(r.retail),number(r.target),gap,
        gap==null||r.cost==null||+r.qty<=0?null:Math.round(gap*r.cost*100/r.qty)/100];
  });
  if(slug==='low-stock'){
    columns.push('Sold / 7 d');
    rows.forEach((row,i)=>row.push(number(values[i].sold)));
    notes.push('Sold units use recorded warehouse allocations for the seven days ending at the cutoff. Missing allocation history is unavailable.');
  }
  return {columns,rows,total:rows.length,notes};
}

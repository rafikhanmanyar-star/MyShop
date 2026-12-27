import { it, expect } from 'vitest';
import { matchesLedgerTab, escapeCsvCell, balancesFor, buildBeforeAfterByMovementId } from './movementsLogic';
import type { StockMovement } from '../../../../types/inventory';

function row(id: string, itemId: string, quantity: number, warehouseOnHand: number | null, type = 'Hybrid pickup', warehouseId = 'main') {
    return { id, itemId, type, quantity, warehouseId, warehouseOnHand, beforeQty: 0, afterQty: 0,
        timestamp: '2026-12-18T05:31:45.344Z' } as StockMovement;
}
it('uses the movement query snapshot when the catalog still has pre-pickup values', () => {
    const rows = [row('1', 'tea', -1, 8), row('2', 'milk', -2, 9)];
    const map = buildBeforeAfterByMovementId(rows, [
        { id: 'tea', warehouseStock: { main: 9 } }, { id: 'milk', warehouseStock: { main: 11 } },
    ]);
    expect(rows.map(r => balancesFor(r, map))).toEqual([{ before: 9, after: 8 }, { before: 11, after: 9 }]);
});
it('keeps warehouses separate, skips holds and preserves fractional and zero on-hand balances', () => {
    const rows = [row('1', 'tea', 0.25, 1.25, 'Hybrid return'), row('2', 'tea', 2, 1.25, 'Reserve'),
        row('3', 'tea', -0.25, 1.25), row('4', 'tea', -1, 0, 'Sale', 'other'), row('5','missing',-1,null)];
    const map = buildBeforeAfterByMovementId(rows, []);
    expect(rows.map(r => balancesFor(r, map))).toEqual([{ before: 1, after: 1.25 }, null,
        { before: 1.25, after: 1 }, { before: 1, after: 0 }, null]);
});
it('reconciles 13 movement lines including the inspected failure without issuing stock on invoice',()=>{
    const rows:StockMovement[]=[]
    const closing=[3,4,1],costs=[60,130,45]
    function add(ref:string,type:string,...qty:number[]){
        qty.forEach((n,i)=>{
            if(n)rows.push({...row(String(rows.length),['milk','tea','last'][i],n,closing[i],type),
                timestamp:new Date(Date.UTC(2026,11,19,5,0,rows.length)).toISOString(),businessRef:ref,referenceId:'canonical-'+ref})
        })
    }
    add('UAT-PB-01','Purchase',12,10,1)
    add('H-A645ED59','Hybrid pickup',-2,-1)
    add('H-F3C4ED59','Hybrid pickup',-1)
    add('H-F3C4ED59','Hybrid return',1)
    add('H-A4509942','Hybrid pickup',-3,-2)
    add('H-473AF515','Hybrid pickup',-3,-2)
    add('SALE-1797685021469','Sale',-1,-1)
    expect(rows).toHaveLength(13)
    const inventory=buildBeforeAfterByMovementId(rows,[])
    expect(rows.filter(m=>m.itemId==='milk').map(m=>balancesFor(m,inventory)?.after)).toEqual([12,10,9,10,7,4,3])
    expect(rows.filter(m=>m.itemId==='tea').map(m=>balancesFor(m,inventory)?.after)).toEqual([10,9,7,5,4])
    expect(closing.reduce((n,q,i)=>n+q*costs[i],0)).toBe(745)
    for(const [tab,count] of [['pickup',7],['purchases',3],['sales',2],['returns',1],['inspected',1]] as const){
        expect(rows.filter(m=>matchesLedgerTab(m,tab))).toHaveLength(count)
    }
    expect(rows.map(m=>escapeCsvCell(m.businessRef!)).filter(r=>r==='H-473AF515')).toHaveLength(2)
})

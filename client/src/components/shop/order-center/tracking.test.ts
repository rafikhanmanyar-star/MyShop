import {expect,it} from 'vitest';
import {tracking} from './tracking';
const trip={stage:'transit',assignment:'a',picked:30000,state:'accepted'};
const order={id:'o',rider_id:'r',trip};
const pos={order:'o',id:'r',assignment:'a',at:40000,latitude:30,longitude:70};
it.each(['invoiced','failed','inspected'])('ends on %s',stage=>{
  expect(tracking({...order,trip:{...trip,stage}},[pos],40000).show).toBe(false);
});
it.each(['assigned','authorized',undefined])('no location before pickup %s',stage=>{
  expect(tracking({...order,trip:{...trip,stage}},[pos],40000).fix).toBeNull();
});
it('rejects another rider, assignment, order, stale or invalid sample',()=>{
  expect(tracking(order,[pos],99999).fix?.lat).toBe(30);
  expect(tracking(order,[pos],100000).fix).toBeNull();
  for(const patch of [{id:'x'},{order:'x'},{assignment:'x'},{latitude:NaN},{longitude:null},{at:29999},{at:40001}])
    expect(tracking(order,[{...pos,...patch}],40000).fix).toBeNull();
  expect(tracking({...order,trip:{...trip,state:'cancelled'}},[pos],40000).show).toBe(false);
  expect(tracking({...order,trip:{...trip,ended:true}},[pos],40000).show).toBe(false);
});
it('follows optional travel stages and discards older samples for the selected assignment',()=>{
  const newer={...pos,latitude:31,at:45000};
  for(const positions of [[pos,newer],[newer,pos]]){
    expect(tracking({...order,trip:{...trip,onWay:41000}},positions,46000).label).toBe('On the way');
    const seen=tracking({...order,trip:{...trip,onWay:41000,arrived:43900}},positions,46000);
    expect(seen.label).toBe('Arrived');
    expect(seen.fix?.lat).toBe(31);
    expect(tracking({...order,id:'other'},positions,46000).fix).toBeNull();
  }
});
it('no selection, confirmed, revoked, ended and replayed after restart',()=>{
  for(const select of [undefined,{}, {trip:{state:'confirmed'}},...['expired','declined','changed','cancelled'].map(state=>({...order,trip:{...trip,state}}))]){
    expect(tracking(select as any,[pos],40000).fix).toBeNull()
  }
  const live=JSON.parse(JSON.stringify({...order,trip:{...trip,onWay:40000}}))
  expect(tracking(live,[pos],40000).label).toBe('On the way')
  expect(tracking(live,[],40000).fix).toBeNull()
  expect(tracking(live,[pos],40000).fix?.at).toBe(40000)
  expect(tracking({...live,trip:{...live.trip,ended:true}},[pos],40000)).toEqual({label:'Tracking ended',show:false,fix:null})
})

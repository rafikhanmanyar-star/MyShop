type Order={id:string;rider_id?:string|null;trip?:{state:string;stage?:string;assignment?:string;picked?:number;onWay?:number;arrived?:number;ended?:boolean}};
export function tracking(order:Order,positions:any[],now=Date.now()){
  const t=order?.trip;
  const closed={label:'Tracking ended',show:false,fix:null};
  if(!t||['cancelled','changed','declined','expired'].includes(t.state)||t.ended||['failed','inspected','invoiced'].includes(t.stage??''))return closed;
  if(t.state!=='accepted'||t.stage!=='transit'||!t.picked||!t.assignment||!order.rider_id)
    return {label:'Waiting for physical pickup',show:true,fix:null};
  const f=positions.filter(x=>x.id===order.rider_id&&x.order===order.id&&x.assignment===t.assignment&&Number.isSafeInteger(x.at)&&x.at<=now)
    .sort((a,b)=>b.at-a.at)[0];
  const ok=f&&Number.isSafeInteger(f.at)&&f.at>=t.picked&&now>=f.at&&now-f.at<60000&&
    Number.isFinite(f.latitude)&&Number.isFinite(f.longitude)&&Math.abs(f.latitude)<=90&&Math.abs(f.longitude)<=180;
  return {label:t.arrived?'Arrived':t.onWay?'On the way':'In transit',show:true,fix:ok?{at:f.at,lat:f.latitude,lng:f.longitude}:null};
}
import {useEffect,useRef,useState} from 'react'
import * as L from 'leaflet'
import 'leaflet/dist/leaflet.css'

export type Fix={lat:number;lng:number;at:number}
export function liveFix(f?:Fix|null,now=Date.now()){
  return !!f && Number.isFinite(f.lat)&&Number.isFinite(f.lng)&&Math.abs(f.lat)<=90&&Math.abs(f.lng)<=180&&
    now>=f.at && now-f.at<60000
}
export function DeliveryMap({lat,lng,fix,offline=false}:{lat:number;lng:number;fix?:Fix|null;offline?:boolean}){
  const el=useRef<HTMLDivElement>(null)
  const view=useRef<L.Map|null>(null)
  const [tiles,setTiles]=useState('Loading map…')
  const [now,tick]=useState(Date.now)
  const valid=Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180
  const fresh=liveFix(fix,Date.now())&&!offline
  const x=fresh?fix?.lat:undefined,y=fresh?fix?.lng:undefined
  useEffect(()=>{const t=setInterval(()=>tick(Date.now()),2000);return ()=>clearInterval(t)},[])
  useEffect(()=>{
    if(!valid||!el.current)return
    const m=L.map(el.current,{scrollWheelZoom:false,zoomAnimation:false,fadeAnimation:false}).setView([lat,lng],15)
    view.current=m
    const layer=L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{
      attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      referrerPolicy:'origin',maxZoom:19})
    setTiles('Loading map…')
    const timeout=setTimeout(()=>setTiles('Map unavailable'),12000)
    let failed=false
    layer.on('loading',()=>{failed=false})
    layer.on('tileerror',()=>{failed=true;setTiles('Map unavailable')})
    layer.on('load',()=>{
      clearTimeout(timeout)
      setTiles(failed?'Map unavailable':'')
    })
    layer.addTo(m)
    L.circleMarker([lat,lng],{color:'#fff',weight:2,fillColor:'#2563eb',fillOpacity:1,radius:10}).bindTooltip('Delivery location').addTo(m)
    const resize=new ResizeObserver(()=>m.invalidateSize())
    resize.observe(el.current)
    return ()=>{clearTimeout(timeout);resize.disconnect();layer.off();m.remove();view.current=null}
  },[lat,lng,valid])
  useEffect(()=>{
    const m=view.current
    if(!m)return
    if(x==null||y==null){m.setView([lat,lng],15,{animate:false});return}
    const marker=L.circleMarker([x,y],{color:'#fff',weight:2,fillColor:'#07854b',fillOpacity:1,radius:9}).bindTooltip('Rider').addTo(m)
    m.fitBounds([[lat,lng],[x,y]],{padding:[36,36],maxZoom:16,animate:false})
    return ()=>{marker.remove()}
  },[x,y,lat,lng])
  return <div style={{position:'relative',height:'100%',minHeight:210,isolation:'isolate'}}>
    {valid&&<div ref={el} style={{height:'100%',minHeight:210,zIndex:0}} aria-label="Delivery location and rider map"/>}
    <div role="status" style={{position:'absolute',top:5,right:5,left:48,background:'#fff',color:'#172135',borderRadius:8,padding:7,fontSize:12,zIndex:1}}>
      {!valid?'Delivery pin unavailable':tiles||'Blue · Delivery location'} · {offline?'Reconnecting':fresh?'Green · Rider GPS '+Math.max(0,Math.floor((now-fix!.at)/1000))+' s ago':fix?'Location out of date':'Rider location unavailable'}
    </div>
  </div>
}

type Channel={id:string;fulfillment:'cloud'|'hybrid'}
const key=(slug:string)=>'shop.channel:'+slug.toLowerCase()
export function pageShop(){
 return location.pathname.split('/')[1]?.toLowerCase()||null
}
export function rememberShop(slug:string,shop:Channel){
 if(!shop.id||!['cloud','hybrid'].includes(shop.fulfillment))throw Error('Unverified shop')
 localStorage.setItem(key(slug),JSON.stringify({id:shop.id,fulfillment:shop.fulfillment}))
}
export function channel(slug=pageShop()){
 if(!slug)return null
 try{return JSON.parse(localStorage.getItem(key(slug))||'null') as Channel|null}catch{return null}
}
export const hybrid=(slug=pageShop())=>channel(slug)?.fulfillment==='hybrid'
export function canPlaceVoice(enabled?:boolean,slug=pageShop()){
 return !hybrid(slug)&&enabled!==false
}
export function scopeKey(slug:string){
 const x=channel(slug)
 return [slug.toLowerCase(),x?.id||'unknown',x?.fulfillment||'unknown'].join(':')
}

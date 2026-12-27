// Input is the active shopper's authenticated order history, never the branch sales feed.
type Order = {status:string;invoice?:string;dispatch?:{ticket?:{businessDate?:string}};items:{id:string;quantity:number}[]}
type Product = {id:string;name:string;price:number;unit?:string;image_url?:string|null}
export function budgetHistory(history:Order[], catalogue:Product[], month:number, year:number) {
    const target = year*12 + month
    const seen = new Set<string>()
    const qty = new Map<string,number>()
    const frequency = new Map<string,Set<number>>()
    for (const order of history) {
        if (order.status !== 'Delivered' || !order.invoice || seen.has(order.invoice)) continue
        const day = order.dispatch?.ticket?.businessDate
        if (!day || !/^\d{4}-\d\d-\d\d/.test(day)) throw Error('Delivery dates unavailable')
        seen.add(order.invoice)
        const offset = target - Number(day.slice(0,4))*12 - Number(day.slice(5,7))
        if (offset < 1 || offset > 3) continue
        for (const line of order.items) {
            if (!(line.quantity > 0)) continue
            if (!frequency.has(line.id)) frequency.set(line.id,new Set())
            frequency.get(line.id)!.add(offset)
            if (offset === 1) qty.set(line.id,(qty.get(line.id) || 0)+line.quantity)
        }
    }
    const suggestions = catalogue.filter(p=>qty.has(p.id)).map(p=>{
        const last = qty.get(p.id)!
        const suggested = Math.ceil(last*1.1)
        return {product_id:p.id,product_name:p.name,product_sku:p.id,image_url:p.image_url,
            retail_price:p.price,unit:p.unit,last_month_qty:last,suggested_qty:suggested,
            suggested_amount:Math.round(p.price*suggested*100)/100,is_frequent:frequency.get(p.id)!.size>=2}
    })
    return {suggestions,hasData:suggestions.length>0}
}
export function planKey(owner:string|undefined,month:number,year:number) {
    return owner ? 'budget-plan:v1:'+JSON.stringify([owner,year,month]) : undefined
}

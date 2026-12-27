export function difference(value:number|null|undefined,target:number) {
    if (value==null || !Number.isFinite(value) || !Number.isFinite(target)) return 'unavailable'
    const cents = Math.round(value*100)-Math.round(target*100)
    if (!cents) return 'target reached'
    return 'PKR '+(Math.abs(cents)/100).toFixed(2)+(cents>0?' over target':' remaining')
}

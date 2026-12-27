/** Pure pricing helpers for promotional offers (unit-tested). */

export type OfferType = 'discount' | 'bundle' | 'fixed_price';
export type DiscountType = 'percentage' | 'fixed';

export function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

export function computeBundleBasePrice(lines: { unitPrice: number; quantity: number }[]): number {
  return roundMoney(lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0));
}

/**
 * For one bundle set: compute final subtotal after offer rules and total discount from undiscounted base.
 */
export function computeOfferBundlePricing(
  offerType: OfferType,
  discountType: DiscountType | null | undefined,
  discountValue: number | null | undefined,
  fixedPrice: number | null | undefined,
  bundleBase: number
): { finalSubtotal: number; discountFromBase: number } {
  if (offerType === 'bundle' || offerType === 'fixed_price') {
    const fp = fixedPrice != null && Number.isFinite(Number(fixedPrice)) ? Number(fixedPrice) : 0;
    const finalSubtotal = roundMoney(fp);
    return { finalSubtotal, discountFromBase: roundMoney(Math.max(0, bundleBase - finalSubtotal)) };
  }

  let disc = 0;
  if (discountType === 'percentage' && discountValue != null) {
    const dv = Number(discountValue);
    if (Number.isFinite(dv)) disc = roundMoney(bundleBase * (dv / 100));
  } else if (discountType === 'fixed' && discountValue != null) {
    const dv = Number(discountValue);
    if (Number.isFinite(dv)) disc = roundMoney(Math.min(dv, bundleBase));
  }
  return {
    finalSubtotal: roundMoney(Math.max(0, bundleBase - disc)),
    discountFromBase: disc,
  };
}

/** Split total discount across lines proportionally by pre-discount line value; fixes rounding on last line. */
export function allocateDiscountAcrossLines(
  lines: { unitPrice: number; quantity: number }[],
  totalDiscount: number
): number[] {
  const base = computeBundleBasePrice(lines);
  if (base <= 0 || lines.length === 0) return lines.map(() => 0);
  const raw = lines.map(l => {
    const lineBase = l.unitPrice * l.quantity;
    return (totalDiscount * lineBase) / base;
  });
  const rounded = raw.map(r => roundMoney(r));
  let sum = rounded.reduce((a, b) => a + b, 0);
  const diff = roundMoney(totalDiscount - sum);
  if (rounded.length > 0) {
    rounded[rounded.length - 1] = roundMoney(rounded[rounded.length - 1] + diff);
  }
  return rounded;
}

export type OfferChannel='pos'|'online'|'both';
// An unclassified offer does not cross into the hybrid storefront.
export function priceChannelBundle(
  channel:OfferChannel, audience:'online'|'pos',
  lines:{id:string; quantity:number;unitPrice:number}[],
  stock:ReadonlyMap<string,number>,
  rules:[OfferType,DiscountType|null,number|null,number|null]
){
  if((channel!=='both'&&channel!==audience)||!lines.length)return null;
  const need=new Map<string,number>();
  for(const line of lines){
    if(!Number.isSafeInteger(line.quantity)||line.quantity<=0||!Number.isFinite(line.unitPrice)||line.unitPrice<=0)return null;
    need.set(line.id,(need.get(line.id)??0)+line.quantity);
  }
  const available=Math.min(...Array.from(need,([id,n])=>Math.floor((stock.get(id)??0)/n)));
  if(!(available>0))return null;
  return {available,...computeOfferBundlePricing(rules[0],rules[1],rules[2],rules[3],computeBundleBasePrice(lines))};
}

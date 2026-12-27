import { workOwner } from '../../services/mobileSession';
import { scopeKey } from '../../services/channel';
const key = (shopSlug: string) => `myshop_favorite_product_ids_${workOwner(shopSlug) ?? scopeKey(shopSlug)+':guest'}`;

export function getFavoriteIds(shopSlug: string): Set<string> {
    try {
        const raw = localStorage.getItem(key(shopSlug));
        if (!raw) return new Set();
        const arr = JSON.parse(raw) as unknown;
        if (!Array.isArray(arr)) return new Set();
        return new Set(arr.map(String));
    } catch {
        return new Set();
    }
}

export function toggleFavoriteId(shopSlug: string, productId: string): Set<string> {
    const cur = getFavoriteIds(shopSlug);
    if (cur.has(productId)) cur.delete(productId);
    else cur.add(productId);
    try {
        localStorage.setItem(key(shopSlug), JSON.stringify([...cur]));
    } catch {
        /* */
    }
    return cur;
}

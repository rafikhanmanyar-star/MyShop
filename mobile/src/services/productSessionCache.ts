/** In-memory cache for PDP (per browser tab session). Recommendations are fetched fresh per visit. */

import { hybrid } from './channel';

const detailCache = new Map<string, unknown>();

function key(slug: string, productId: string) {
    return `${slug}::${productId}`;
}

export function getSessionProductDetail(shopSlug: string, productId: string): unknown | null {
    // A staff withdrawal or a new price can invalidate a Hybrid quote between
    // two visits. Let ProductDetail use the live or scoped offline catalogue.
    if (hybrid(shopSlug)) return null;
    return detailCache.get(key(shopSlug, productId)) ?? null;
}

export function setSessionProductDetail(shopSlug: string, productId: string, data: unknown): void {
    if (hybrid(shopSlug)) return;
    detailCache.set(key(shopSlug, productId), data);
}

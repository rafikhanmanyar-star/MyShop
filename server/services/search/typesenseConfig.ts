import { isOffline } from '../../config/edition.js';

export function isTypesenseConfigured(): boolean {
    // Offline editions never talk to a hosted search cluster, even if TYPESENSE_* is left in .env.
    if (isOffline()) return false;
    return Boolean(
        process.env.TYPESENSE_HOST &&
            process.env.TYPESENSE_API_KEY &&
            (process.env.TYPESENSE_COLLECTION_PRODUCTS || 'shop_products').length > 0
    );
}

export function getTypesenseCollectionName(): string {
    return process.env.TYPESENSE_COLLECTION_PRODUCTS || 'shop_products';
}

import {queryClient} from '../queryClient';
import { hybridAmount } from '../../../server/shared/hybridAmount';
import {pageShop,scopeKey} from '../services/channel';
import React, { createContext, useContext, useReducer, useCallback, useRef } from 'react';
import { customerApi } from '../api';
import {
    clearMobileSession,
    decodeJwtTenantId,
    getMobileSession,
    saveMobileSession,
} from '../services/mobileSession';

// ─── Types ─────────────────────────────────────────────────
// Customer-visible branch may come from QR; delivery otherwise auto-routes to nearest fulfillable branch.
// `available_stock` from the catalog is tenant-wide (summed warehouses); checkout requires one nearby branch to cover the cart.
export interface CartItem {
    hybridQuote?: import('../services/bridge').CartQuote;
    productId: string;
    name: string;
    sku: string;
    price: number;
    quantity: number;
    image_url?: string;
    available_stock: number;
    tax_rate: number;
}

/** One promotional bundle line (server recalculates on checkout). */
export interface OfferCartItem {
    hybridQuote?: import('../services/bridge').CartQuote;
    offerId: string;
    title: string;
    quantity: number;
    merchandisePerBundle: number;
    taxPerBundle: number;
    productIds: string[];
    discountBadge: string;
}

/** When set, home-delivery pins can be validated against branch radius (POS branch max km or shop default). */
export interface ShopDeliveryArea {
    branch_latitude: number;
    branch_longitude: number;
    max_delivery_km: number;
}

export interface ShopInfo {
    fulfillment?: 'cloud'|'hybrid';
    /** Tenant id from GET /:shopSlug/info — used to validate JWT session */
    id?: string;
    name: string;
    company_name: string;
    logo_url: string | null;
    brand_color: string;
    slug: string;
    address?: string | null;
    phone?: string | null;
    branchId?: string | null;
    branchName?: string | null;
    delivery_area?: ShopDeliveryArea | null;
}

export type HomePromoLinkType =
    | 'none'
    | 'products'
    | 'offers'
    | 'deals'
    | 'recipes'
    | 'voice_order'
    | 'budget'
    | 'utilities'
    | 'feedback'
    | 'custom';

export interface HomePromoSlide {
    image_url: string;
    link_type?: HomePromoLinkType;
    link_url?: string | null;
    title?: string | null;
}

export interface TenantBranding {
    logo_url: string | null;
    logo_dark_url: string | null;
    primary_color: string;
    secondary_color: string;
    accent_color: string;
    font_family: string;
    theme_mode: string;
    address?: string | null;
    /** POS-configured home promo images */
    home_promo_slides?: HomePromoSlide[];
    /** Seconds between carousel slides (3–30) */
    home_promo_interval_seconds?: number;
}

export interface ShopSettings {
    minimum_order_amount: number;
    delivery_fee: number;
    free_delivery_above: number | null;
    estimated_delivery_minutes: number;
    order_acceptance_start: string;
    order_acceptance_end: string;
    offer_stacking_mode?: 'best' | 'stack';
    voice_ordering_enabled?: boolean;
    max_voice_recording_seconds?: number;
}

interface AppState {
    shopSlug: string | null;
    shop: ShopInfo | null;
    branchId: string | null;
    settings: ShopSettings | null;
    branding: TenantBranding | null;
    cart: CartItem[];
    offerBundles: OfferCartItem[];
    isLoggedIn: boolean;
    customerId: string | null;
    customerPhone: string | null;
    customerName: string | null;
    toast: string | null;
    loyalty: LoyaltyState;
}

type Action =
    | { type: 'SET_SHOP'; slug: string; shop: ShopInfo; settings: ShopSettings; branding: TenantBranding }
    | { type: 'ADD_TO_CART'; item: CartItem }
    | { type: 'MERGE_RECIPE_CART_ITEMS'; lines: CartItem[] }
    | { type: 'UPDATE_QTY'; productId: string; quantity: number }
    | { type: 'REMOVE_FROM_CART'; productId: string }
    | { type: 'CLEAR_CART' }
    | { type: 'ADD_OFFER_BUNDLE'; item: OfferCartItem }
    | { type: 'UPDATE_OFFER_QTY'; offerId: string; quantity: number }
    | { type: 'REMOVE_OFFER_BUNDLE'; offerId: string }
    | {
          type: 'LOGIN';
          customerId: string;
          tenantId: string;
          phone: string;
          name: string | null;
          token: string;
          loyaltyTotalPoints?: number;
          loyaltyPointsValue?: number;
          loyaltyRedemptionRatio?: number;
          loyaltyLastUpdated?: string | null;
      }
    | { type: 'SESSION_INVALID'; reason?: string }
    | { type: 'LOGOUT' }
    | { type: 'UPDATE_CUSTOMER_PROFILE'; name: string | null }
    | { type: 'SHOW_TOAST'; message: string }
    | { type: 'HIDE_TOAST' }
    | {
          type: 'SET_LOYALTY';
          totalPoints: number;
          pointsValue: number;
          lastUpdated: string | null;
          redemptionRatio: number;
      }
    | { type: 'LOYALTY_FETCH_FAILED' }
    | { type: 'CLEAR_LOYALTY' };

function basket(slug=pageShop()){
    return slug?scopeKey(slug)+':'+(getMobileSession(slug)?.customerId||'guest'):'none';
}
const CART_KEY = 'myshop_cart:';
const OFFER_CART_KEY = 'myshop_offer_bundles:';
const LAST_SHOP_SLUG_KEY = 'myshop_last_shop_slug';
const loyaltyKey = () => 'myshop_loyalty_session:' + basket(pageShop());
const CART_DRAFT_PREFIX = 'myshop_cart_draft:';

function cartDraftKey(shopSlug: string) {
    return `${CART_DRAFT_PREFIX}${basket(shopSlug)}`;
}

function readCartDraft(shopSlug: string | null): { cart: CartItem[]; offerBundles: OfferCartItem[] } | null {
    if (!shopSlug) return null;
    try {
        const raw = localStorage.getItem(cartDraftKey(shopSlug));
        if (!raw) return null;
        const o = JSON.parse(raw) as Record<string, unknown>;
        const cart = Array.isArray(o.cart) ? (o.cart as CartItem[]) : [];
        const offerBundles = Array.isArray(o.offerBundles) ? (o.offerBundles as OfferCartItem[]) : [];
        return { cart, offerBundles };
    } catch {
        return null;
    }
}

function writeCartDraft(shopSlug: string | null, cart: CartItem[], offerBundles: OfferCartItem[]) {
    if (!shopSlug) return;
    if (cart.length === 0 && offerBundles.length === 0) return;
    try {
        localStorage.setItem(
            cartDraftKey(shopSlug),
            JSON.stringify({ cart, offerBundles, savedAt: Date.now() })
        );
    } catch {
        /* ignore */
    }
}

function clearCartDraft(shopSlug: string | null) {
    if (!shopSlug) return;
    try {
        localStorage.removeItem(cartDraftKey(shopSlug));
    } catch {
        /* ignore */
    }
}

export interface LoyaltyState {
    totalPoints: number | null;
    pointsValue: number | null;
    lastUpdated: string | null;
    redemptionRatio: number | null;
    /** Last request failed; UI may still show cached totals */
    fetchFailed: boolean;
}

const emptyLoyalty: LoyaltyState = {
    totalPoints: null,
    pointsValue: null,
    lastUpdated: null,
    redemptionRatio: null,
    fetchFailed: false,
};

function readLoyaltySession(customerId: string | null): LoyaltyState | null {
    if (!customerId || typeof sessionStorage === 'undefined') return null;
    try {
        const raw = sessionStorage.getItem(loyaltyKey());
        if (!raw) return null;
        const o = JSON.parse(raw) as Record<string, unknown>;
        if (o.customerId !== customerId) return null;
        return {
            totalPoints: typeof o.totalPoints === 'number' ? o.totalPoints : null,
            pointsValue: typeof o.pointsValue === 'number' ? o.pointsValue : null,
            lastUpdated: typeof o.lastUpdated === 'string' ? o.lastUpdated : null,
            redemptionRatio: typeof o.redemptionRatio === 'number' ? o.redemptionRatio : null,
            fetchFailed: false,
        };
    } catch {
        return null;
    }
}

function writeLoyaltySession(customerId: string, loyalty: LoyaltyState) {
    try {
        sessionStorage.setItem(
            loyaltyKey(),
            JSON.stringify({
                customerId,
                totalPoints: loyalty.totalPoints,
                pointsValue: loyalty.pointsValue,
                lastUpdated: loyalty.lastUpdated,
                redemptionRatio: loyalty.redemptionRatio,
            })
        );
    } catch {
        /* ignore */
    }
}

/** Coerce API/pg values (DECIMAL often arrives as string) so totals use numeric + not string concat. */
function toFiniteNumber(value: unknown, fallback = 0): number {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
    const n = parseFloat(String(value).replace(/,/g, ''));
    return Number.isFinite(n) ? n : fallback;
}

// Zero also represents an absent or invalid estimate. Never infer travel time from distance.
function configuredMinutes(value:unknown):number {
    const n=typeof value==='number'||typeof value==='string'?Number(value):0;
    return Number.isSafeInteger(n)&&n>0?n:0;
}

function normalizeShopSettings(raw: ShopSettings): ShopSettings {
    const free = raw.free_delivery_above;
    return {
        ...raw,
        minimum_order_amount: toFiniteNumber(raw.minimum_order_amount),
        delivery_fee: toFiniteNumber(raw.delivery_fee),
        free_delivery_above:
            free === null || free === undefined ? null : toFiniteNumber(free),
        estimated_delivery_minutes: configuredMinutes(raw.estimated_delivery_minutes),
        voice_ordering_enabled: raw.voice_ordering_enabled !== false,
        max_voice_recording_seconds: raw.max_voice_recording_seconds != null
            ? Math.min(300, Math.max(10, Math.round(toFiniteNumber(raw.max_voice_recording_seconds, 120))))
            : 120,
    };
}

function loadCart(): CartItem[] {
    try {
        const data = localStorage.getItem(CART_KEY+basket());
        return data ? JSON.parse(data) : [];
    } catch { return []; }
}

function saveCart(cart: CartItem[]) {
    localStorage.setItem(CART_KEY+basket(), JSON.stringify(cart));
}

function loadOfferCart(): OfferCartItem[] {
    try {
        const data = localStorage.getItem(OFFER_CART_KEY+basket());
        return data ? JSON.parse(data) : [];
    } catch { return []; }
}

function saveOfferCart(items: OfferCartItem[]) {
    localStorage.setItem(OFFER_CART_KEY+basket(), JSON.stringify(items));
}

/** When logged out, the active cart must be empty; stash any persisted cart as a per-shop draft. */
function getInitialCartForSession(isLoggedIn: boolean): { cart: CartItem[]; offerBundles: OfferCartItem[] } {
    const flatCart = loadCart();
    const flatOffers = loadOfferCart();
    if (isLoggedIn) {
        return { cart: flatCart, offerBundles: flatOffers };
    }
    if (flatCart.length === 0 && flatOffers.length === 0) {
        return { cart: [], offerBundles: [] };
    }
    const slug = pageShop() || 'unknown';
    writeCartDraft(slug, flatCart, flatOffers);
    saveCart([]);
    saveOfferCart([]);
    return { cart: [], offerBundles: [] };
}

function loadAuth(): { isLoggedIn: boolean; customerId: string | null; phone: string | null; name: string | null } {
    const slug = pageShop();
    const session = slug ? getMobileSession(slug) : null;
    if (session) {
        return {
            isLoggedIn: true,
            customerId: session.customerId,
            phone: session.phone,
            name: session.name,
        };
    }
    return { isLoggedIn: false, customerId: null, phone: null, name: null };
}

const initialAuth = loadAuth();
const initialLoyalty = readLoyaltySession(initialAuth.customerId) ?? emptyLoyalty;
const initialCarts = getInitialCartForSession(initialAuth.isLoggedIn);

const initialState: AppState = {
    shopSlug: null,
    shop: null,
    branchId: null,
    settings: null,
    branding: null,
    cart: initialCarts.cart,
    offerBundles: initialCarts.offerBundles,
    isLoggedIn: initialAuth.isLoggedIn,
    customerId: initialAuth.customerId,
    customerPhone: initialAuth.phone,
    customerName: initialAuth.name,
    toast: null,
    loyalty: initialLoyalty,
};

// Guard rapid repeated actions from a stale view too. Checkout still revalidates
// the authoritative quote. Allow reducing a cart that is already above stock.
function exceedsHybridStock(line: CartItem, next: number) {
    return !!line.hybridQuote && (!Number.isFinite(next) || next > Number(line.available_stock));
}

export function reducer(state: AppState, action: Action): AppState {
    switch (action.type) {
        case 'SET_SHOP': {
            try {
                localStorage.setItem(LAST_SHOP_SLUG_KEY, action.slug);
            } catch { /* ignore */ }
            const prevSlug = state.shopSlug;


            const shopTenantId = action.shop?.id;
            const session = getMobileSession(action.slug);
            let sessionInvalid = false;
            if (session && shopTenantId && session.tenantId !== shopTenantId) {
                sessionInvalid = true;
            } else if (session && shopTenantId) {
                const jwtTenant = decodeJwtTenantId(session.token);
                if (jwtTenant && jwtTenant !== shopTenantId) sessionInvalid = true;
            } else if (session && !shopTenantId) {
                const jwtTenant = decodeJwtTenantId(session.token);
                if (jwtTenant && jwtTenant !== session.tenantId) sessionInvalid = true;
            }



            if (sessionInvalid) {
                clearMobileSession(action.slug);
                if (prevSlug) clearMobileSession(prevSlug);
                return {
                    ...state,
                    shopSlug: action.slug,
                    shop: action.shop,
                    branchId: action.shop?.branchId ?? null,
                    settings: action.settings ? normalizeShopSettings(action.settings) : null,
                    branding: action.branding,
                    cart: [],
                    offerBundles: [],
                    isLoggedIn: false,
                    customerId: null,
                    customerPhone: null,
                    customerName: null,
                    loyalty: emptyLoyalty,
                    toast: 'Signed out — this shop uses a different account. Please sign in again.',
                };
            }

            const restoredSession = getMobileSession(action.slug);
            return {
                ...state,
                shopSlug: action.slug,
                shop: action.shop,
                branchId: action.shop?.branchId ?? null,
                settings: action.settings ? normalizeShopSettings(action.settings) : null,
                branding: action.branding,
                cart: loadCart(),
                offerBundles: loadOfferCart(),
                loyalty: readLoyaltySession(restoredSession?.customerId ?? null) ?? emptyLoyalty,
                isLoggedIn: !!restoredSession,
                customerId: restoredSession?.customerId ?? null,
                customerPhone: restoredSession?.phone ?? null,
                customerName: restoredSession?.name ?? null,
            };
        }

        case 'SESSION_INVALID': {
            if (state.shopSlug) clearMobileSession(state.shopSlug);
            clearMobileSession(null);
            return {
                ...state,
                isLoggedIn: false,
                customerId: null,
                customerPhone: null,
                customerName: null,
                loyalty: emptyLoyalty,
                toast: action.reason ?? 'Session expired for this shop. Please sign in again.',
            };
        }

        case 'ADD_TO_CART': {
            const pid = action.item.productId;
            const newOffers = state.offerBundles.filter(o => !o.productIds.includes(pid));
            const existing = state.cart.find(i => i.productId === pid);
            const requested = (existing?.quantity ?? 0) + action.item.quantity;
            const next = action.item.hybridQuote ? Number(requested.toFixed(2)) : requested;
            if (exceedsHybridStock(action.item, next) || (existing && exceedsHybridStock(existing, next)))
                return { ...state, toast: 'Check available stock before adding more.' };
            // UAT25 D-09: the cart never holds more than the stock shown; checkout still re-checks on the server.
            const stock = Number(action.item.available_stock ?? existing?.available_stock);
            if (!action.item.hybridQuote && Number.isFinite(stock) && stock >= 0 && next > stock + 1e-9)
                return { ...state, toast: stock > 0 ? `Only ${stock} in stock${existing ? ` (${existing.quantity} already in your cart)` : ''}.` : 'Out of stock.' };
            let newCart: CartItem[];
            if (existing) {
                newCart = state.cart.map(i =>
                    i.productId === pid
                        ? { ...i, quantity: next }
                        : i
                );
            } else {
                newCart = [...state.cart, action.item];
            }
            saveCart(newCart);
            saveOfferCart(newOffers);
            return { ...state, cart: newCart, offerBundles: newOffers };
        }

        case 'MERGE_RECIPE_CART_ITEMS': {
            let cart = [...state.cart];
            const productIds = new Set(action.lines.map(l => l.productId));
            for (const add of action.lines) {
                const idx = cart.findIndex(i => i.productId === add.productId);
                if (idx >= 0) {
                    const mergedQty = cart[idx].quantity + add.quantity;
                    const cap =
                        add.available_stock > 0 ? Math.min(mergedQty, add.available_stock) : mergedQty;
                    cart[idx] = {
                        ...cart[idx],
                        quantity: cap,
                        ...(add.hybridQuote?{hybridQuote:add.hybridQuote,name:add.name,sku:add.sku}:{}),
                        price: add.price,
                        tax_rate: add.tax_rate,
                        available_stock: add.available_stock,
                        name: add.name,
                        sku: add.sku,
                        image_url: add.image_url ?? cart[idx].image_url,
                    };
                } else {
                    const q =
                        add.available_stock > 0 ? Math.min(add.quantity, add.available_stock) : add.quantity;
                    cart.push({ ...add, quantity: q });
                }
            }
            const newOffers = state.offerBundles.filter(o => !o.productIds.some(pid => productIds.has(pid)));
            saveCart(cart);
            saveOfferCart(newOffers);
            return { ...state, cart, offerBundles: newOffers };
        }

        case 'UPDATE_QTY': {
            const item = state.cart.find(i => i.productId === action.productId);
            if (item && !(action.quantity <= item.quantity) && exceedsHybridStock(item, action.quantity))
                return { ...state, toast: 'Check available stock before adding more.' };
            const newCart = state.cart.map(i =>
                i.productId === action.productId ? { ...i, quantity: action.quantity } : i
            ).filter(i => i.quantity > 0);
            saveCart(newCart);
            return { ...state, cart: newCart };
        }

        case 'REMOVE_FROM_CART': {
            const newCart = state.cart.filter(i => i.productId !== action.productId);
            saveCart(newCart);
            return { ...state, cart: newCart };
        }

        case 'CLEAR_CART':
            saveCart([]);
            saveOfferCart([]);
            return { ...state, cart: [], offerBundles: [] };

        case 'ADD_OFFER_BUNDLE': {
            const pids = new Set(action.item.productIds);
            const newCart = state.cart.filter(i => !pids.has(i.productId));
            const mode = state.settings?.offer_stacking_mode ?? 'best';
            let newOffers: OfferCartItem[];
            if (mode === 'best') {
                const same = state.offerBundles.find(o => o.offerId === action.item.offerId);
                if (same) {
                    newOffers = [{ ...same, quantity: same.quantity + action.item.quantity }];
                } else {
                    newOffers = [action.item];
                }
            } else {
                const existing = state.offerBundles.find(o => o.offerId === action.item.offerId);
                if (existing) {
                    newOffers = state.offerBundles.map(o =>
                        o.offerId === action.item.offerId
                            ? { ...o, quantity: o.quantity + action.item.quantity }
                            : o
                    );
                } else {
                    newOffers = [...state.offerBundles, action.item];
                }
            }
            saveCart(newCart);
            saveOfferCart(newOffers);
            return { ...state, cart: newCart, offerBundles: newOffers };
        }

        case 'UPDATE_OFFER_QTY': {
            const newOffers = state.offerBundles
                .map(o => (o.offerId === action.offerId ? { ...o, quantity: action.quantity } : o))
                .filter(o => o.quantity > 0);
            saveOfferCart(newOffers);
            return { ...state, offerBundles: newOffers };
        }

        case 'REMOVE_OFFER_BUNDLE': {
            const newOffers = state.offerBundles.filter(o => o.offerId !== action.offerId);
            saveOfferCart(newOffers);
            return { ...state, offerBundles: newOffers };
        }

        case 'LOGIN': {
            if (state.shop?.id && action.tenantId!==state.shop.id) return {...state,toast:'Shop account mismatch'};
            if (state.shopSlug) {
                saveMobileSession(state.shopSlug, {
                    token: action.token,
                    customerId: action.customerId,
                    tenantId: action.tenantId,
                    phone: action.phone,
                    name: action.name,
                });
            } else return state;
            const cached = readLoyaltySession(action.customerId);
            const fromApi =
                action.loyaltyTotalPoints != null
                    ? {
                          totalPoints: toFiniteNumber(action.loyaltyTotalPoints, 0),
                          pointsValue: toFiniteNumber(action.loyaltyPointsValue, 0),
                          lastUpdated: action.loyaltyLastUpdated ?? null,
                          redemptionRatio:
                              action.loyaltyRedemptionRatio != null
                                  ? toFiniteNumber(action.loyaltyRedemptionRatio, 0.01)
                                  : null,
                          fetchFailed: false,
                      }
                    : null;
            const loyalty = fromApi ?? cached ?? emptyLoyalty;
            if (fromApi) {
                writeLoyaltySession(action.customerId, loyalty);
            }
            let nextCart = state.isLoggedIn && state.customerId!==action.customerId ? [] : state.cart;
            let nextOffers = state.isLoggedIn && state.customerId!==action.customerId ? [] : state.offerBundles;
            const hasCurrentSessionCart = state.cart.length > 0 || state.offerBundles.length > 0;
            const draft = state.shopSlug ? readCartDraft(state.shopSlug) : null;
            const hasDraft = !!(draft && (draft.cart.length > 0 || draft.offerBundles.length > 0));
            if (state.shopSlug && hasDraft) {
                if (!hasCurrentSessionCart) {
                    nextCart = draft!.cart;
                    nextOffers = draft!.offerBundles;
                    saveCart(nextCart);
                    saveOfferCart(nextOffers);
                }
                clearCartDraft(state.shopSlug);
            }
            return {
                ...state,
                isLoggedIn: true,
                customerId: action.customerId,
                customerPhone: action.phone,
                customerName: action.name,
                loyalty,
                cart: nextCart,
                offerBundles: nextOffers,
            };
        }

        case 'LOGOUT': {
            if (state.shopSlug && (state.cart.length > 0 || state.offerBundles.length > 0)) {
                writeCartDraft(state.shopSlug, state.cart, state.offerBundles);
            }
            saveCart([]);
            saveOfferCart([]);
            try {
                sessionStorage.removeItem(loyaltyKey());
            } catch {
                /* ignore */
            }
            clearMobileSession(state.shopSlug);
            return {
                ...state,
                isLoggedIn: false,
                customerId: null,
                customerPhone: null,
                customerName: null,
                loyalty: emptyLoyalty,
                cart: [],
                offerBundles: [],
            };
        }

        case 'UPDATE_CUSTOMER_PROFILE': {
            const customer = getMobileSession(state.shopSlug);
            if (state.shopSlug && customer && customer.customerId === state.customerId) {
                saveMobileSession(state.shopSlug, { ...customer, name: action.name });
            }
            return { ...state, customerName: action.name };
        }

        case 'SHOW_TOAST':
            return { ...state, toast: action.message };

        case 'HIDE_TOAST':
            return { ...state, toast: null };

        case 'SET_LOYALTY':
            return {
                ...state,
                loyalty: {
                    totalPoints: action.totalPoints,
                    pointsValue: action.pointsValue,
                    lastUpdated: action.lastUpdated,
                    redemptionRatio: action.redemptionRatio,
                    fetchFailed: false,
                },
            };

        case 'LOYALTY_FETCH_FAILED':
            return {
                ...state,
                loyalty: { ...state.loyalty, fetchFailed: true },
            };

        case 'CLEAR_LOYALTY':
            try {
                sessionStorage.removeItem(loyaltyKey());
            } catch {
                /* ignore */
            }
            return { ...state, loyalty: emptyLoyalty };

        default:
            return state;
    }
}

// ─── Context ──────────────────────────────────────────────
interface AppContextType {
    state: AppState;
    dispatch: React.Dispatch<Action>;
    cartTotal: number;
    cartTax: number;
    cartCount: number;
    showToast: (message: string) => void;
    /** Fetches loyalty from API; throttled unless force */
    refreshLoyalty: (opts?: { force?: boolean }) => Promise<void>;
}

const AppContext = createContext<AppContextType>(null!);

const LOYALTY_MIN_FETCH_GAP_MS = 10_000;

export function AppProvider({ children }: { children: React.ReactNode }) {
    const [state, dispatch] = useReducer(reducer, initialState);
    React.useLayoutEffect(() => { queryClient.clear(); }, [state.shopSlug, state.customerId]);
    React.useEffect(() => {
        if (!state.shopSlug) return;
        const slug = state.shopSlug;
        const scope = scopeKey(slug);
        const watch = (event: StorageEvent) => {
            if (event.storageArea !== localStorage) return;
            if (scopeKey(slug) !== scope || (getMobileSession(slug)?.customerId ?? null) !== state.customerId)
                location.reload();
        };
        window.addEventListener('storage', watch);
        return () => window.removeEventListener('storage', watch);
    }, [state.shopSlug, state.customerId]);
    const lastLoyaltyFetchAt = useRef(0);
    const loyaltyFetchInFlight = useRef(false);

    const refreshLoyalty = useCallback(
        async (opts?: { force?: boolean }) => {
            if (!state.isLoggedIn || !state.customerId) return;
            if (loyaltyFetchInFlight.current) return;
            const now = Date.now();
            if (!opts?.force && now - lastLoyaltyFetchAt.current < LOYALTY_MIN_FETCH_GAP_MS) {
                return;
            }
            const customerId = state.customerId;
            loyaltyFetchInFlight.current = true;
            try {
                const data = (await customerApi.getLoyaltyPoints()) as {
                    total_points: number;
                    points_value?: number;
                    last_updated?: string | null;
                    redemption_ratio?: number;
                };
                const total = Math.max(0, Math.floor(Number(data.total_points) || 0));
                const ratio = typeof data.redemption_ratio === 'number' && Number.isFinite(data.redemption_ratio)
                    ? data.redemption_ratio
                    : 0.01;
                const pVal =
                    data.points_value != null && Number.isFinite(Number(data.points_value))
                        ? Math.round(Number(data.points_value) * 100) / 100
                        : Math.round(total * ratio * 100) / 100;
                const loyaltySlice: LoyaltyState = {
                    totalPoints: total,
                    pointsValue: pVal,
                    lastUpdated: data.last_updated ?? null,
                    redemptionRatio: ratio,
                    fetchFailed: false,
                };
                dispatch({
                    type: 'SET_LOYALTY',
                    totalPoints: total,
                    pointsValue: pVal,
                    lastUpdated: data.last_updated ?? null,
                    redemptionRatio: ratio,
                });
                writeLoyaltySession(customerId, loyaltySlice);
                lastLoyaltyFetchAt.current = Date.now();
            } catch {
                dispatch({ type: 'LOYALTY_FETCH_FAILED' });
            } finally {
                loyaltyFetchInFlight.current = false;
            }
        },
        [state.isLoggedIn, state.customerId]
    );

    const cartMerch =
        state.cart.reduce((sum, i) => {
            if(!i.hybridQuote)return sum + i.price * i.quantity;
            const line=hybridAmount(i.hybridQuote,i.quantity);
            return sum + (line.amount-(line.tax??0))/100;
        }, 0) +
        state.offerBundles.reduce((sum, o) => {
            if(!o.hybridQuote)return sum + o.merchandisePerBundle * o.quantity;
            const line=hybridAmount(o.hybridQuote,o.quantity);
            return sum + (line.amount-(line.tax??0))/100;
        }, 0);

    // Tax per line, rounded to 2 decimals, as the shop's server charges it (shared/salesTax.ts taxLine); summing
    // unrounded line tax could show the customer a total 0.01 away from what the order charges.
    const cartTax =
        state.cart.reduce((sum, i) => i.hybridQuote ? sum + (hybridAmount(i.hybridQuote,i.quantity).tax??0)/100 : sum + Math.round((i.price * i.quantity * (i.tax_rate / 100) + Number.EPSILON) * 100) / 100, 0) +
        state.offerBundles.reduce((sum, o) => sum + (o.hybridQuote ? (hybridAmount(o.hybridQuote,o.quantity).tax??0)/100 : o.taxPerBundle * o.quantity), 0);

    const cartTotal = Math.round(cartMerch * 100) / 100;
    const cartTaxRounded = Math.round(cartTax * 100) / 100;

    const cartCount =
        state.cart.reduce((sum, i) => sum + i.quantity, 0) +
        state.offerBundles.reduce((sum, o) => sum + o.quantity, 0);

    const showToast = useCallback((message: string) => {
        dispatch({ type: 'SHOW_TOAST', message });
        setTimeout(() => dispatch({ type: 'HIDE_TOAST' }), 3000);
    }, []);

    return (
        <AppContext.Provider
            value={{ state, dispatch, cartTotal, cartTax: cartTaxRounded, cartCount, showToast, refreshLoyalty }}
        >
            {children}
            {state.toast && (
                <div className="toast" role="status" aria-live="polite">
                    {state.toast}
                </div>
            )}
        </AppContext.Provider>
    );
}

export function useApp() {
    return useContext(AppContext);
}

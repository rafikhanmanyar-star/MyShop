import { receiptPayments } from '../../../server/shared/splitTender';
import React, { createContext, useContext, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { buildSalePayload } from '../components/shop/pos/state/buildSalePayload';
import { NO_TAX, round2, taxLine, type SalesTaxPolicy } from '../shared/salesTax';
import { isOffline } from '../config/edition';
import { useLocation } from 'react-router-dom';
import {
    POSCartItem,
    POSProduct,
    POSCustomer,
    POSHeldSale,
    POSPayment,
    POSPaymentMethod,
    POSShift,
    POSProductVariant
} from '../types/pos';
import { shopApi } from '../services/shopApi';
import { ContactsApiRepository } from '../services/api/repositories/contactsApi';
import { CURRENCY } from '../constants';
import { BarcodeScanner, createBarcodeScanner } from '../services/barcode/barcodeScanner';
import { ThermalPrinter, createThermalPrinter, ReceiptData } from '../services/printer/thermalPrinter';
import { useAppContext } from './AppContext';
import { useAuth } from './AuthContext';
import { useShifts } from './ShiftsContext';
import { useInventory } from './InventoryContext';
import { getAppContext, setAppContext, clearAppContextBranch } from '../services/appContext';
import { apiClient } from '../services/apiClient';
import { getFullImageUrl } from '../config/apiUrl';
import { isApiConnectivityFailure, userMessageForApiError } from '../utils/apiConnectivity';
import { showAppToast } from '../utils/appToast';
import {
    enqueueSyncJob,
    generateLocalId,
    applyLocalStockDeduction,
    getMirrorBranches,
    getMirrorTerminals,
    getMirrorPosSettings,
    getMirrorReceiptSettings,
} from '../offline/localDb';
import { isBrowserOnline } from '../offline/syncEngine';
import { notRecorded, saleQueueAllowed, serverName } from '../offline/browserQueue';
import { announceShopDataChanged } from '../services/shopDataEvents';
import type { InventoryItem } from '../types/inventory';
import { resolvePosWarehouseWithStock } from '../components/shop/pos/posProductCardUtils';

const HELD_SALES_STORAGE_PREFIX = 'myshop_pos_held_sales_v1:';

function heldSalesStorageKey(userId: string): string {
    return `${HELD_SALES_STORAGE_PREFIX}${userId}`;
}

function isCartLineForHeldRestore(x: unknown): x is POSCartItem {
    if (!x || typeof x !== 'object') return false;
    const o = x as Record<string, unknown>;
    return (
        typeof o.id === 'string' &&
        typeof o.productId === 'string' &&
        typeof o.name === 'string' &&
        typeof o.sku === 'string' &&
        typeof o.quantity === 'number' &&
        typeof o.unitPrice === 'number'
    );
}

function isHeldSaleRow(x: unknown): x is POSHeldSale {
    if (!x || typeof x !== 'object') return false;
    const o = x as Record<string, unknown>;
    if (typeof o.id !== 'string' || typeof o.reference !== 'string' || typeof o.heldAt !== 'string' || typeof o.cashierId !== 'string')
        return false;
    if (!Array.isArray(o.cart) || !o.cart.every(isCartLineForHeldRestore)) return false;
    const total = typeof o.total === 'number' ? o.total : Number(o.total);
    if (!Number.isFinite(total)) return false;
    return true;
}

function parseHeldSalesFromStorage(raw: string | null): POSHeldSale[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        const rows = parsed.filter(isHeldSaleRow);
        return rows.map((row) => ({
            ...row,
            total: Number(row.total) || 0,
            loyaltyMemberId: row.loyaltyMemberId === undefined ? undefined : row.loyaltyMemberId === null ? null : String(row.loyaltyMemberId),
            customerId: typeof row.customerId === 'string' ? row.customerId : undefined,
            cart: row.cart.map((line) => ({
                ...line,
                discountAmount: Number(line.discountAmount) || 0,
                discountPercentage: Number(line.discountPercentage) || 0,
                taxAmount: Number(line.taxAmount) || 0,
                taxRate: Number(line.taxRate) || 0,
            })),
        }));
    } catch {
        return [];
    }
}

interface POSContextType {
    cart: POSCartItem[];
    addToCart: (product: POSProduct, variant?: POSProductVariant, quantity?: number) => void;
    removeFromCart: (cartItemId: string) => void;
    updateCartItem: (cartItemId: string, updates: Partial<POSCartItem>) => void;
    clearCart: () => void;
    /** WP-08: put back an earlier cart (Ctrl+Z undo of the last line change). */
    restoreCart: (items: POSCartItem[]) => void;
    applyGlobalDiscount: (percentage: number) => void;

    customer: POSCustomer | null;
    setCustomer: (customer: POSCustomer | null) => void;

    payments: POSPayment[];
    addPayment: (
        method: POSPaymentMethod,
        amount: number,
        reference?: string,
        payFrom?: { chartAccountId: string; name: string; bankAccountId?: string }
    ) => void;
    removePayment: (paymentId: string) => void;

    heldSales: POSHeldSale[];
    holdSale: (reference: string) => void;
    recallSale: (heldSaleId: string) => void;

    /** Unit price of the most recently added cart line (for POS summary strip). */
    lastAddedUnitPrice: number | null;

    /** Keyboard-highlighted catalog product (shown in cart payable strip). */
    focusedCatalogProduct: { name: string; unitPrice: number } | null;
    setFocusedCatalogProduct: (product: { name: string; unitPrice: number } | null) => void;

    subtotal: number;
    taxTotal: number;
    discountTotal: number;
    grandTotal: number;
    totalPaid: number;
    balanceDue: number;
    changeDue: number;

    isPaymentModalOpen: boolean;
    setIsPaymentModalOpen: (isOpen: boolean) => void;

    isHeldSalesModalOpen: boolean;
    setIsHeldSalesModalOpen: (isOpen: boolean) => void;

    isCustomerModalOpen: boolean;
    setIsCustomerModalOpen: (isOpen: boolean) => void;

    searchQuery: string;
    setSearchQuery: (query: string) => void;

    isSalesHistoryModalOpen: boolean;
    setIsSalesHistoryModalOpen: (isOpen: boolean) => void;

    completeSale: (directPayment?: any, opts?: CompleteSaleOptions) => Promise<any>;
    printReceipt: (saleData?: any) => Promise<boolean>;
    lastCompletedSale: any | null;
    setLastCompletedSale: (sale: any | null) => void;

    // Branch & Terminal Configuration
    branches: any[];
    terminals: any[];
    selectedBranchId: string | null;
    selectedTerminalId: string | null;
    setSelectedBranchId: (id: string | null) => void;
    setSelectedTerminalId: (id: string | null) => void;

    isDenseMode: boolean;
    setIsDenseMode: React.Dispatch<React.SetStateAction<boolean>>;

    posSettings: any;
}

/** WP-08: options of completeSale for the Option B tender panel. */
export interface CompleteSaleOptions {
    approvalToken?: string;
    /** Don't alert for the refusals in QUIET_SALE_CODES; the caller shows them (approval dialog, open the day, open shift). */
    quiet?: boolean;
}
export const QUIET_SALE_CODES = new Set(['APPROVAL_REQUIRED', 'APPROVAL_INVALID', 'SALE_NEEDS_DAY', 'SHIFT_REQUIRED']);

const POSContext = createContext<POSContextType | undefined>(undefined);
const POS_CART_KEY = 'myshop.pos.cart.v1';

export const POSProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const { state } = useAppContext(); // Access app state for print settings
    // WP-06: Simple / Network keep the cart across a reload while the service is unreachable (this tab only).
    const [cart, setCart] = useState<POSCartItem[]>(() => {
        if (!isOffline()) return [];
        try { return JSON.parse(sessionStorage.getItem(POS_CART_KEY) || '[]'); } catch { return []; }
    });
    useEffect(() => {
        if (!isOffline()) return;
        try { if (cart.length) sessionStorage.setItem(POS_CART_KEY, JSON.stringify(cart)); else sessionStorage.removeItem(POS_CART_KEY); } catch { /* storage unavailable */ }
    }, [cart]);
    /** Simple / Network: the sale number of a cart the server did not confirm, reused if the same cart is tried again,
     *  so a sale that reached the server but whose answer was lost is never booked twice (the server dedupes it). */
    const unrecordedSaleRef = useRef<{ key: string; saleNumber: string } | null>(null);
    const [lastAddedUnitPrice, setLastAddedUnitPrice] = useState<number | null>(null);
    const [focusedCatalogProduct, setFocusedCatalogProduct] = useState<{ name: string; unitPrice: number } | null>(null);
    const [customer, setCustomer] = useState<POSCustomer | null>(null);
    const [payments, setPayments] = useState<POSPayment[]>([]);
    const [heldSales, setHeldSales] = useState<POSHeldSale[]>([]);
    const heldSalesRef = useRef<POSHeldSale[]>([]);
    heldSalesRef.current = heldSales;
    const heldSalesHydratedFromStorageRef = useRef(false);

    const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
    const [isHeldSalesModalOpen, setIsHeldSalesModalOpen] = useState(false);
    const [isCustomerModalOpen, setIsCustomerModalOpen] = useState(false);
    const [isSalesHistoryModalOpen, setIsSalesHistoryModalOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [lastCompletedSale, setLastCompletedSale] = useState<any | null>(null);

    // Branch & Terminal State
    const [branches, setBranches] = useState<any[]>([]);
    const [terminals, setTerminals] = useState<any[]>([]);
    const [selectedBranchId, setSelectedBranchId] = useState<string | null>(null);
    const [selectedTerminalId, setSelectedTerminalId] = useState<string | null>(null);
    const [isDenseMode, setIsDenseMode] = useState(true);
    const [posSettings, setPosSettings] = useState<any>(null);
    const [receiptSettings, setReceiptSettings] = useState<any>(null);

    // Barcode scanner and printer instances
    const barcodeScannerRef = useRef<BarcodeScanner | null>(null);
    const thermalPrinterRef = useRef<ThermalPrinter | null>(null);

    const { user: authUser } = useAuth();
    const { pathname } = useLocation();
    const isPosRoute = pathname === '/pos';
    const { currentShift } = useShifts();
    const { items: inventoryItems, applySaleStockDeductions } = useInventory();
    const currentUserId = authUser?.id ?? (typeof localStorage !== 'undefined' ? localStorage.getItem('user_id') : null) ?? null;

    /** Restore held sales after navigation or full reload (session-scoped, per logged-in user). */
    useLayoutEffect(() => {
        heldSalesHydratedFromStorageRef.current = false;
        if (!authUser?.id) {
            setHeldSales([]);
            heldSalesHydratedFromStorageRef.current = true;
            return;
        }
        const loaded = parseHeldSalesFromStorage(
            typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(heldSalesStorageKey(authUser.id)) : null
        );
        setHeldSales(loaded);
        heldSalesHydratedFromStorageRef.current = true;
    }, [authUser?.id]);

    useEffect(() => {
        if (!authUser?.id || !heldSalesHydratedFromStorageRef.current) return;
        if (typeof sessionStorage === 'undefined') return;
        try {
            sessionStorage.setItem(heldSalesStorageKey(authUser.id), JSON.stringify(heldSales));
        } catch {
            /* quota / private mode */
        }
    }, [heldSales, authUser?.id]);

    // 1.2.14: stock refresh on shop change events moved to InventoryContext (immediate and on every route). The 15 s wait that lived here
    // (and only on /pos and /inventory) was one of the reasons a sales return's stock showed up late.

    // WP-08-Q6: the shop's sales-tax rule (none unless registered). Read through a ref by the cart callbacks.
    const [taxPolicy, setTaxPolicy] = useState<SalesTaxPolicy>(NO_TAX);
    const [taxRegNo, setTaxRegNo] = useState<string | null>(null);
    const taxPolicyRef = useRef<SalesTaxPolicy>(NO_TAX);
    taxPolicyRef.current = taxPolicy;
    const lineTax = useCallback((l: { unitPrice: number; quantity: number; discountAmount?: number; rate: number }) => taxLine(taxPolicyRef.current, l).tax, []);
    useEffect(() => {
        let alive = true;
        const load = () => Promise.resolve().then(() => shopApi.getSalesTax()).then((t) => { if (!alive) return; setTaxPolicy({ registered: !!t.registered, inclusive: !!t.inclusive }); setTaxRegNo(t.registered ? t.registrationNo : null); }).catch(() => undefined);
        void load();
        window.addEventListener('shop:tax-changed', load);
        return () => { alive = false; window.removeEventListener('shop:tax-changed', load); };
    }, []);
    // The rule loaded or changed: every line's tax follows it (a restored cart too).
    useEffect(() => {
        setCart((prev) => prev.map((item) => ({ ...item, taxAmount: taxLine(taxPolicy, { unitPrice: item.unitPrice, quantity: item.quantity, discountAmount: item.discountAmount, rate: item.taxRate }).tax })));
    }, [taxPolicy]);

    // Totals Calculation
    const totals = useMemo(() => {
        const subtotal = cart.reduce((sum, item) => sum + (item.unitPrice * item.quantity), 0);
        const discountTotal = cart.reduce((sum, item) => sum + item.discountAmount, 0);
        const taxTotal = round2(cart.reduce((sum, item) => sum + item.taxAmount, 0));
        // WP-08-Q6: prices including tax already hold it; prices excluding tax get it on top.
        const grandTotal = round2(subtotal - discountTotal + (taxPolicy.inclusive ? 0 : taxTotal));
        const totalPaid = payments.reduce((sum, p) => sum + p.amount, 0);
        const balanceDue = Math.max(0, grandTotal - totalPaid);
        const changeDue = Math.max(0, totalPaid - grandTotal); // Refund/change amount

        return { subtotal, taxTotal, discountTotal, grandTotal, totalPaid, balanceDue, changeDue };
    }, [cart, payments, taxPolicy.inclusive]);

    // Initialize barcode scanner and thermal printer (POS route only — global key listener blocks UI elsewhere)
    useEffect(() => {
        thermalPrinterRef.current = createThermalPrinter({
            printSettings: posSettings ?? state.printSettings,
            receiptSettings: receiptSettings ?? undefined,
        });

        if (!isPosRoute) {
            if (barcodeScannerRef.current) {
                barcodeScannerRef.current.stop();
                barcodeScannerRef.current = null;
            }
            return;
        }

        console.log('🖨️ Thermal printer initialized with settings:', {
            shopName: state.printSettings?.posShopName,
            showBarcode: state.printSettings?.posShowBarcode
        });

        if (!barcodeScannerRef.current) {
            barcodeScannerRef.current = createBarcodeScanner((barcode) => {
                const match = typeof barcode === 'string' && barcode.match(/^SALE\|[^|]+\|(.+)$/);
                if (match) {
                    const invoiceNumber = match[1].trim();
                    setSearchQuery(invoiceNumber);
                    setIsSalesHistoryModalOpen(true);
                } else {
                    setSearchQuery(barcode || '');
                }
            });
            barcodeScannerRef.current.start();
        }

        return () => {
            if (barcodeScannerRef.current) {
                barcodeScannerRef.current.stop();
                barcodeScannerRef.current = null;
            }
        };
    }, [state.printSettings, posSettings, receiptSettings, isPosRoute]);

    // Fetch Branches and Terminals (defer off POS so dashboard stays responsive in Electron)
    useEffect(() => {
        const fetchConfig = async () => {
            try {
                console.log('🔄 [POSContext] Fetching branches and terminals...');
                const [branchesList, terminalsList, settings, receiptSettingsRes] = await Promise.all([
                    shopApi.getBranches(),
                    shopApi.getTerminals(),
                    shopApi.getPosSettings().catch(() => null),
                    shopApi.getReceiptSettings().catch(() => null)
                ]);

                setBranches(branchesList);
                setTerminals(terminalsList);
                if (settings) setPosSettings(settings);
                if (receiptSettingsRes) setReceiptSettings(receiptSettingsRes);

                // Apply persisted/QR branch if valid: do NOT override with default when QR branch exists and user has access
                const ctx = getAppContext();
                const branchIds = (branchesList || []).map((b: any) => b.id);
                if (ctx.branch_id && branchIds.includes(ctx.branch_id)) {
                    setSelectedBranchId(ctx.branch_id);
                    apiClient.setBranchId(ctx.branch_id);
                } else if (ctx.selected_by_qr && ctx.branch_id && !branchIds.includes(ctx.branch_id)) {
                    clearAppContextBranch();
                    setSelectedBranchId(branchesList?.[0]?.id ?? null);
                    apiClient.setBranchId(branchesList?.[0]?.id ?? null);
                } else if (!currentShift && branchesList?.length && !ctx.branch_id) {
                    setSelectedBranchId(branchesList[0]?.id ?? null);
                    apiClient.setBranchId(branchesList[0]?.id ?? null);
                }
            } catch (error) {
                console.error('Failed to fetch POS configuration:', error);
                if (isApiConnectivityFailure(error)) {
                    try {
                        const [b, t, ps, rs] = await Promise.all([
                            getMirrorBranches(),
                            getMirrorTerminals(),
                            getMirrorPosSettings(),
                            getMirrorReceiptSettings(),
                        ]);
                        if (b.length > 0) setBranches(b);
                        if (t.length > 0) setTerminals(t);
                        if (ps) setPosSettings(ps);
                        if (rs) setReceiptSettings(rs);
                        if (b.length > 0 && !selectedBranchId) {
                            setSelectedBranchId((b[0] as any).id ?? null);
                            apiClient.setBranchId((b[0] as any).id ?? null);
                        }
                    } catch {
                        /* ignore */
                    }
                    showAppToast(
                        userMessageForApiError(error, 'Cannot load POS configuration (branches, terminals, settings).'),
                        'error',
                        6500
                    );
                }
            }
        };

        if (!authUser) return;

        const delayMs = isPosRoute ? 0 : 4_000;
        const timer = window.setTimeout(() => {
            void fetchConfig();
        }, delayMs);
        return () => window.clearTimeout(timer);
    }, [authUser, isPosRoute]);

    // When user has an active shift, lock branch/terminal to shift (location & station are static).
    // Do NOT dispatch 'branch-changed' here: that event clears the cart and is for explicit user branch switch only.
    // Syncing from shift would clear the cart right after cashier adds items (e.g. when terminals finish loading).
    useEffect(() => {
        if (!currentShift) return;
        const terminal = terminals.find((t: any) => t.id === currentShift.terminal_id);
        const branchId = terminal?.branch_id ?? terminal?.branchId ?? null;
        if (currentShift.terminal_id) setSelectedTerminalId(currentShift.terminal_id);
        if (branchId) {
            setSelectedBranchId(branchId);
            apiClient.setBranchId(branchId);
            setAppContext({ branch_id: branchId, selected_by_qr: false });
        }
    }, [currentShift?.id, currentShift?.terminal_id, terminals]);

    // Keep API client and persisted context in sync with selected branch (e.g. after branch switch)
    useEffect(() => {
        if (selectedBranchId && authUser) {
            apiClient.setBranchId(selectedBranchId);
        }
    }, [selectedBranchId, authUser]);

    // On branch switch (from user menu): clear cart/held, update branch, re-fetch config
    useEffect(() => {
        const handleBranchChanged = (e: CustomEvent<{ branchId: string }>) => {
            const branchId = e.detail?.branchId ?? getAppContext().branch_id;
            if (!branchId) return;
            setSelectedBranchId(branchId);
            apiClient.setBranchId(branchId);
            setCart([]);
            setLastAddedUnitPrice(null);
            setFocusedCatalogProduct(null);
            setPayments([]);
            setCustomer(null);
            setHeldSales([]);
            setLastCompletedSale(null);
            shopApi.getBranches().then(setBranches).catch((e) => {
                if (isApiConnectivityFailure(e)) {
                    showAppToast(userMessageForApiError(e, 'Cannot refresh branches.'), 'error');
                }
            });
            shopApi.getTerminals().then(setTerminals).catch((e) => {
                if (isApiConnectivityFailure(e)) {
                    showAppToast(userMessageForApiError(e, 'Cannot refresh terminals.'), 'error');
                }
            });
        };
        window.addEventListener('branch-changed', handleBranchChanged as EventListener);
        return () => window.removeEventListener('branch-changed', handleBranchChanged as EventListener);
    }, []);

    // Print receipt function; returns true if printed successfully, false otherwise (for toast feedback)
    const printReceipt = useCallback(async (saleData?: any): Promise<boolean> => {
        try {
            const dataToUse = saleData || lastCompletedSale;
            if (!dataToUse) {
                if (!saleData) alert('No sale data available to print');
                return false;
            }

            const receiptData: ReceiptData = {
                storeName: receiptSettings?.shop_name?.trim() || state.printSettings?.posShopName || 'My Shop',
                storeAddress: receiptSettings?.shop_address?.trim() || state.printSettings?.posShopAddress || '',
                storePhone: receiptSettings?.shop_phone?.trim() || state.printSettings?.posShopPhone || '',
                // WP-08-Q6: a registered shop prints its sales-tax registration number.
                taxId: taxRegNo || receiptSettings?.tax_id?.trim() || state.printSettings?.taxId || '',
                taxInclusive: taxPolicyRef.current.inclusive,
                salesTaxRegistered: !!taxRegNo,
                logoUrl: getFullImageUrl(receiptSettings?.logo_url?.trim()) || receiptSettings?.logo_url?.trim() || state.printSettings?.logoUrl || undefined,
                receiptNumber: dataToUse.saleNumber,
                date: new Date(dataToUse.createdAt || Date.now()).toLocaleDateString(),
                time: new Date(dataToUse.createdAt || Date.now()).toLocaleTimeString(),
                cashier: dataToUse.cashierName || (dataToUse.userId === authUser?.id ? authUser?.name : null) || authUser?.name || 'Cashier',
                shiftNumber: dataToUse.shiftId ? String(dataToUse.shiftId).split('-')[0].toUpperCase() : (currentShift?.id ? String(currentShift.id).split('-')[0].toUpperCase() : undefined),
                customer: customer?.name ?? dataToUse.customerName,
                items: (dataToUse.items || []).map((item: any) => ({
                    name: item.name || 'Unknown Item',
                    quantity: item.quantity,
                    unitPrice: item.unitPrice,
                    discount: item.discountAmount || 0,
                    total: item.subtotal
                })),
                subtotal: dataToUse.subtotal,
                discount: dataToUse.discountTotal ?? 0,
                tax: dataToUse.taxTotal ?? 0,
                total: dataToUse.grandTotal,
                payments: receiptPayments(Array.isArray(dataToUse.paymentDetails) ? dataToUse.paymentDetails : [],
                    dataToUse.grandTotal, dataToUse.totalPaid, dataToUse.changeDue),
                change: dataToUse.changeDue > 0 ? dataToUse.changeDue : undefined,
                footer: receiptSettings?.footer_message || state.printSettings?.posReceiptFooter || 'Thank you for shopping with us!',
                reprint_count: dataToUse.reprintCount ?? dataToUse.reprint_count ?? 0,
                barcode_value: dataToUse.barcodeValue ?? dataToUse.barcode_value ?? null,
                printerName: posSettings?.default_printer_name
            };

            if (!thermalPrinterRef.current) {
                console.warn('Receipt printer not initialized');
                return false;
            }
            const copies = posSettings?.receipt_copies || 1;
            let ok = true;
            for (let i = 0; i < copies; i++) {
                const result = await thermalPrinterRef.current.printReceipt({
                    ...receiptData,
                    printerName: posSettings?.default_printer_name
                } as any);
                if (!result) ok = false;
            }
            if (ok) console.log('Receipt print requested');
            return ok;
        } catch (error: any) {
            console.error('Failed to print receipt:', error);
            return false;
        }
    }, [lastCompletedSale, customer, state.printSettings, posSettings, receiptSettings, authUser, currentShift]);


    const addToCart = useCallback((product: POSProduct, variant?: POSProductVariant, quantity: number = 1) => {
        const availableStock = variant != null
            ? (variant.stockLevel ?? 0)
            : (product.stockLevel ?? 0);

        if (product.onlyExpiredStock) {
            showAppToast(
                'Only expired batches are left for this product at this branch. It cannot be sold until stock is replaced or adjusted.',
                'info',
                6000
            );
            return;
        }

        if (availableStock <= 0) {
            alert('This product is out of stock. You cannot add it to the cart.');
            return;
        }

        const unitPrice = product.price + (variant?.priceAdjustment || 0);
        const cost = product.cost ?? 0;
        const margin = unitPrice - cost;

        if (unitPrice <= 0) {
            const msg = `This product has zero or negative price (SKU: ${variant?.sku || product.sku}). Add anyway or cancel to update the SKU.`;
            if (!window.confirm(msg)) return;
        } else if (margin <= 0) {
            const msg = `This product has zero or negative margin — sales price (${CURRENCY} ${unitPrice.toFixed(2)}) minus cost (${CURRENCY} ${cost.toFixed(2)}). Add anyway or cancel to update the SKU.`;
            if (!window.confirm(msg)) return;
        }

        const requestedQty = Math.max(1, Math.floor(quantity));
        const safeQty = Math.min(requestedQty, availableStock);

        setLastAddedUnitPrice(unitPrice);

        setCart(prev => {
            const existingItemIndex = prev.findIndex(item =>
                item.productId === product.id && item.variantId === variant?.id
            );

            if (existingItemIndex > -1) {
                const newCart = [...prev];
                const item = newCart[existingItemIndex];
                const currentInCart = item.quantity;
                const newQty = Math.min(currentInCart + safeQty, availableStock);

                if (currentInCart + requestedQty > availableStock) {
                    setTimeout(() => alert(`Only ${availableStock} available in stock. Cart quantity capped at ${availableStock}.`), 0);
                }

                const tax = lineTax({ unitPrice: item.unitPrice, quantity: newQty, discountAmount: item.discountAmount, rate: item.taxRate });

                newCart[existingItemIndex] = {
                    ...item,
                    quantity: newQty,
                    stockLevel: availableStock,
                    taxAmount: tax
                };
                return newCart;
            }

            const tax = lineTax({ unitPrice, quantity: safeQty, discountAmount: 0, rate: product.taxRate });

            const newItem: POSCartItem = {
                id: crypto.randomUUID(),
                productId: product.id,
                variantId: variant?.id,
                name: variant ? `${product.name} (${variant.name})` : product.name,
                sku: variant?.sku || product.sku,
                quantity: safeQty,
                unitPrice: unitPrice,
                discountAmount: 0,
                discountPercentage: 0,
                taxAmount: tax,
                taxRate: product.taxRate,
                categoryId: product.categoryId,
                imageUrl: product.imageUrl,
                stockLevel: availableStock
            };
            return [...prev, newItem];
        });
        setSearchQuery(''); // Reset search after adding
    }, []);

    const removeFromCart = useCallback((cartItemId: string) => {
        setCart(prev => prev.filter(item => item.id !== cartItemId));
    }, []);

    const updateCartItem = useCallback((cartItemId: string, updates: Partial<POSCartItem>) => {
        setCart(prev => prev.map(item => {
            if (item.id !== cartItemId) return item;

            let effectiveUpdates = { ...updates };

            // Enforce stock cap when quantity is increased (manual + or input)
            if ('quantity' in effectiveUpdates && typeof effectiveUpdates.quantity === 'number') {
                const requestedQty = Math.max(1, Math.floor(effectiveUpdates.quantity));
                const maxAllowed = item.stockLevel;
                if (maxAllowed != null && requestedQty > maxAllowed) {
                    effectiveUpdates = { ...effectiveUpdates, quantity: maxAllowed };
                    setTimeout(() => alert(`Only ${maxAllowed} available in stock. Quantity cannot exceed ${maxAllowed}.`), 0);
                } else if (requestedQty < 1) {
                    effectiveUpdates = { ...effectiveUpdates, quantity: 1 };
                } else {
                    effectiveUpdates = { ...effectiveUpdates, quantity: requestedQty };
                }
            }

            const updatedItem = { ...item, ...effectiveUpdates };
            // Never allow negative or zero quantity from any source (keyboard, etc.)
            if ('quantity' in updatedItem && (typeof updatedItem.quantity !== 'number' || updatedItem.quantity < 1)) {
                updatedItem.quantity = 1;
            }
            // Recalculate tax/discount if quantity or price changed
            if ('quantity' in effectiveUpdates || 'unitPrice' in updates || 'discountPercentage' in updates) {
                const price = updatedItem.unitPrice;
                const qty = updatedItem.quantity;
                const disc = updatedItem.isFree ? price * qty : (price * qty * (updatedItem.discountPercentage / 100));
                updatedItem.discountAmount = disc;
                updatedItem.taxAmount = lineTax({ unitPrice: price, quantity: qty, discountAmount: disc, rate: updatedItem.taxRate });
            }
            return updatedItem;
        }));
    }, []);

    const clearCart = useCallback(() => {
        setCart([]);
        setLastAddedUnitPrice(null);
        setPayments([]);
        setCustomer(null);
    }, []);

    const addPayment = useCallback((
        method: POSPaymentMethod,
        amount: number,
        reference?: string,
        payFrom?: { chartAccountId: string; name: string; bankAccountId?: string }
    ) => {
        setPayments(prev => [...prev, {
            id: crypto.randomUUID(),
            method,
            amount,
            reference,
            chartAccountId: payFrom?.chartAccountId,
            chartAccountName: payFrom?.name,
            bankAccountId: payFrom?.bankAccountId,
            bankAccountName: payFrom?.bankAccountId ? payFrom?.name : undefined,
        }]);
    }, []);

    const removePayment = useCallback((paymentId: string) => {
        setPayments(prev => prev.filter(p => p.id !== paymentId));
    }, []);

    const holdSale = useCallback((reference: string) => {
        if (cart.length === 0) return;

        const newHeldSale: POSHeldSale = {
            id: crypto.randomUUID(),
            reference,
            cart: [...cart],
            customerId: customer?.id,
            loyaltyMemberId: customer?.loyaltyMemberId ?? null,
            total: totals.grandTotal,
            heldAt: new Date().toISOString(),
            cashierId: currentUserId ?? 'Cashier'
        };

        setHeldSales(prev => [...prev, newHeldSale]);
        clearCart();
    }, [cart, customer, totals.grandTotal, clearCart, currentUserId]);

    const recallSale = useCallback(async (heldSaleId: string) => {
        const heldSale = heldSalesRef.current.find((s) => s.id === heldSaleId);
        if (heldSale) {
            setCart(heldSale.cart);
            setLastAddedUnitPrice(null);
            setPayments([]); // Clear any previous payments so summary reflects recalled sale only

            if (heldSale.customerId) {
                try {
                    const contactsApi = new ContactsApiRepository();
                    const contact = await contactsApi.findById(heldSale.customerId);
                    if (contact) {
                        const { shopApi } = await import('../services/shopApi');
                        let loyaltyMemberId: string | null = null;
                        let mobileCustomerVerified: boolean | undefined;
                        let points = 0;
                        let tier: POSCustomer['tier'] = 'Standard';
                        try {
                            const members = await shopApi.getLoyaltyMembers();
                            if (Array.isArray(members)) {
                                const m = members.find(
                                    (row: any) =>
                                        row.customer_id === contact.id ||
                                        (row.contact_no && contact.contactNo &&
                                            String(row.contact_no).replace(/\D/g, '') === String(contact.contactNo).replace(/\D/g, ''))
                                );
                                if (m) {
                                    loyaltyMemberId = m.id;
                                    mobileCustomerVerified = Boolean(m.mobile_customer_verified);
                                    points = parseInt(String(m.points_balance), 10) || 0;
                                    tier = (m.tier as POSCustomer['tier']) || 'Standard';
                                }
                            }
                        } catch {
                            /* optional */
                        }
                        const posCustomer: POSCustomer = {
                            id: contact.id,
                            name: contact.name,
                            phone: contact.contactNo || 'N/A',
                            loyaltyMemberId,
                            mobileCustomerVerified,
                            points,
                            creditLimit: 0,
                            balance: 0,
                            tier
                        };
                        setCustomer(posCustomer);
                    }
                } catch (error) {
                    console.error('Failed to restore customer:', error);
                    if (isApiConnectivityFailure(error)) {
                        showAppToast(
                            userMessageForApiError(error, 'Could not load customer from the server.'),
                            'error'
                        );
                    }
                }
            }

            setHeldSales(prev => prev.filter(s => s.id !== heldSaleId));
        }
    }, []);

    const completeSale = useCallback(async (directPayment?: any, opts?: CompleteSaleOptions) => {
        try {
            if (cart.length === 0) {
                alert('Please add at least one item to the cart.');
                return;
            }

            // UAT25 MD-11: a split tender (cash + online) arrives as an array of payments from the tender panel.
            const direct = directPayment ? (Array.isArray(directPayment) ? directPayment : [directPayment]) : null;
            const currentPayments = direct ?? payments;
            const directPaid = direct ? Math.round(direct.reduce((s: number, p: any) => s + Number(p.amount || 0), 0) * 100) / 100 : 0;
            const currentTotalPaid = direct ? directPaid : totals.totalPaid;
            const currentChangeDue = direct ? Math.max(0, Math.round((directPaid - totals.grandTotal) * 100) / 100) : totals.changeDue;

            if (currentPayments.length === 0 || currentTotalPaid < totals.grandTotal) {
                alert('Please add payment covering the sale total.');
                return;
            }

            const cartKey = JSON.stringify({
                items: cart.map((i: any) => [i.productId, i.quantity, i.unitPrice, i.discountAmount ?? 0]),
                pays: currentPayments.map((p: any) => [p.method, p.amount, p.bankAccountId ?? null]),
                customer: customer?.id ?? null,
                total: totals.grandTotal,
            });
            let saleNumber =
                unrecordedSaleRef.current?.key === cartKey ? unrecordedSaleRef.current.saleNumber : `SALE-${Date.now()}`;
            const saleTenant = apiClient.getTenantId();
            const offlineSaleToken = generateLocalId('sn');
            const saleData: any = buildSalePayload({
                cart, customer, totals, payments: currentPayments, totalPaid: currentTotalPaid, changeDue: currentChangeDue, saleNumber,
                branchId: selectedBranchId, terminalId: selectedTerminalId, userId: currentUserId ?? null, shiftId: currentShift?.id ?? null,
                createdAt: new Date().toISOString(), taxInclusive: taxPolicyRef.current.inclusive,
            });
            // WP-08: a one-use approval (price change / discount above the limit) granted at the counter.
            if (opts?.approvalToken) saleData.approvalToken = opts.approvalToken;

            const resolveSaleWarehouseId = (branchId: string | null, productId: string, invItems: InventoryItem[]): string | null =>
                resolvePosWarehouseWithStock(invItems.find((i) => i.id === productId), branchId);

            const showSaleToast = (text: string, ok: boolean) => {
                const toast = document.createElement('div');
                toast.className = 'fixed bottom-4 right-4 px-4 py-3 rounded-xl shadow-xl z-[10000] text-sm font-medium animate-slide-up';
                toast.classList.add(ok ? 'bg-emerald-600' : 'bg-slate-800', 'text-white');
                toast.innerText = text;
                document.body.appendChild(toast);
                setTimeout(() => {
                    toast.remove();
                    setLastCompletedSale(null);
                }, 3500);
            };

            try {
                let saleResponse: any;
                try {
                    saleResponse = await shopApi.createSale(saleData) as any;
                } catch (firstErr: any) {
                    const shouldRetry =
                        isBrowserOnline() &&
                        isApiConnectivityFailure(firstErr);
                    if (shouldRetry) {
                        await new Promise((r) => setTimeout(r, 800));
                        saleResponse = await shopApi.createSale(saleData) as any;
                    } else {
                        throw firstErr;
                    }
                }
                const saleId = saleResponse?.id ?? saleResponse;
                const barcode_value = saleResponse?.barcode_value ?? `SALE|${saleNumber}`;

                const completedSale = {
                    ...saleData,
                    saleNumber,
                    id: saleId,
                    barcode_value,
                    barcodeValue: barcode_value,
                    reprintCount: 0,
                    reprint_count: 0,
                };
                setLastCompletedSale(completedSale);
                unrecordedSaleRef.current = null;

                applySaleStockDeductions(
                    cart.map((item) => ({ productId: item.productId, quantity: item.quantity })),
                    selectedBranchId
                );
                clearCart();
                setPayments([]);

                announceShopDataChanged('sale_created', { saleId });

                const shouldAutoPrint = posSettings?.auto_print_receipt ?? true;
                let printSucceeded = false;
                if (shouldAutoPrint) {
                    printSucceeded = await printReceipt(completedSale).catch(() => false);
                }
                showSaleToast(
                    printSucceeded
                        ? (thermalPrinterRef.current?.lastPrintOutcome?.()?.needsConfirm ? 'Sale completed. Receipt print requested.' : 'Sale completed. Receipt printed.')
                        : shouldAutoPrint
                          ? `Sale completed. Receipt not printed${thermalPrinterRef.current?.lastPrintOutcome?.()?.reason ? `: ${thermalPrinterRef.current.lastPrintOutcome().reason}` : '.'} Use Reprint.`
                          : 'Sale completed.',
                    printSucceeded
                );

                const voiceOrderId = sessionStorage.getItem('myshop_pending_voice_order_id');
                let voiceLink: { mobileOrderId: string; voiceOrderId: string } | undefined;
                if (voiceOrderId && saleId) {
                    try {
                        const { voiceOrdersApi } = await import('../services/voiceOrdersApi.js');
                        const pm = sessionStorage.getItem('myshop_pending_voice_delivery_mode') === 'pickup' ? 'SelfCollection' : 'COD';
                        const linked = await voiceOrdersApi.linkInvoice(voiceOrderId, String(saleId), {
                            createMobileOrder: true,
                            paymentMethod: pm,
                        });
                        sessionStorage.removeItem('myshop_pending_voice_order_id');
                        sessionStorage.removeItem('myshop_pending_voice_order_notes');
                        sessionStorage.removeItem('myshop_pending_voice_order_phone');
                        sessionStorage.removeItem('myshop_pending_voice_delivery_mode');
                        const mobileOrderId = linked?.mobile_order_id;
                        if (mobileOrderId) {
                            voiceLink = { mobileOrderId: String(mobileOrderId), voiceOrderId };
                            setIsPaymentModalOpen(false);
                            setLastCompletedSale(null);
                            window.dispatchEvent(
                                new CustomEvent('myshop:voice-invoice-linked', {
                                    detail: voiceLink,
                                })
                            );
                            showSaleToast('Sale completed. Opening Order Center for delivery.', true);
                        } else {
                            showSaleToast('Sale completed. Voice order linked (no delivery row).', true);
                        }
                    } catch (linkErr: any) {
                        console.warn('Voice order link failed:', linkErr);
                        const msg = linkErr?.message || linkErr?.error || String(linkErr);
                        alert(`Sale saved, but voice order link failed: ${msg}`);
                    }
                }

                return { ...completedSale, voiceLink };
            } catch (error: any) {
                // Cloud keeps its offline queue. Simple / Network (Option A): the local API or the Main PC records the sale,
                // or it is not recorded — the cart stays as it is and nothing is booked or promised for later.
                const canQueueOffline = saleQueueAllowed() && (!isBrowserOnline() || isApiConnectivityFailure(error));
                if (!canQueueOffline) {
                    console.error('Failed to complete sale:', error);
                    if (!saleQueueAllowed()) {
                        const nr = notRecorded(error);
                        // WP-08: refusals the new tender panel handles itself (approval, no day, no shift): no alert.
                        if (opts?.quiet && QUIET_SALE_CODES.has(String(nr.code ?? ''))) {
                            throw Object.assign(nr, { quiet: true, data: (error as any)?.data ?? (nr as any).data });
                        }
                        unrecordedSaleRef.current = nr.connectivity ? { key: cartKey, saleNumber } : null;
                        const text = nr.unconfirmed
                            ? `Not confirmed: the answer from ${serverName()} did not arrive. The cart is kept. Press Complete again: if the sale was already recorded it is not booked twice.`
                            : `${nr.message} The cart is kept; nothing was sold.`;
                        alert(text);
                        throw Object.assign(nr, { alerted: true, message: text });
                    }
                    let message = userMessageForApiError(error, 'Unknown error');
                    if (typeof message === 'string' && (message.includes('<!DOCTYPE') || message.includes('<html'))) {
                        message =
                            'Server returned an unexpected response. The API may be restarting—check your connection and try again.';
                    }
                    alert('Error completing sale: ' + message);
                    throw error;
                }

                if (!saleTenant || saleTenant !== apiClient.getTenantId()) throw new Error('Shop changed. Sale was not queued.');
                saleNumber = `SALE-OFF-${offlineSaleToken}`;
                const offlineSaleData = {
                    ...saleData,
                    saleNumber,
                };

                for (const line of cart) {
                    const whId = resolveSaleWarehouseId(selectedBranchId, line.productId, inventoryItems);
                    if (!whId) {
                        alert('Select a branch or go online — cannot determine warehouse for offline stock.');
                        throw error;
                    }
                    const inv = inventoryItems.find((i) => i.id === line.productId);
                    const whStock = inv?.warehouseStock?.[whId];
                    const sellable = inv?.warehouseSellable?.[whId];
                    const available = Math.max(
                        0,
                        Number(sellable != null ? sellable : whStock != null ? whStock : inv?.available ?? inv?.onHand ?? 0)
                    );
                    if (available < line.quantity) {
                        alert(
                            `Not enough stock for "${line.name}" while offline (${available} available). Connect or reduce quantity.`
                        );
                        throw error;
                    }
                    await applyLocalStockDeduction(line.productId, whId, -line.quantity);
                }

                await enqueueSyncJob({
                    tenantId: saleTenant,
                    localId: generateLocalId('saleq'),
                    entityType: 'sale',
                    operation: 'CREATE',
                    payloadJson: JSON.stringify(offlineSaleData),
                    createdAt: new Date().toISOString(),
                });

                const completedSale = {
                    ...offlineSaleData,
                    id: `local-${offlineSaleToken}`,
                    barcode_value: `SALE|${offlineSaleData.saleNumber}`,
                    barcodeValue: `SALE|${offlineSaleData.saleNumber}`,
                    reprintCount: 0,
                    reprint_count: 0,
                };
                setLastCompletedSale(completedSale);
                applySaleStockDeductions(
                    cart.map((item) => ({ productId: item.productId, quantity: item.quantity })),
                    selectedBranchId
                );
                clearCart();
                setPayments([]);
                window.dispatchEvent(new CustomEvent('shop:realtime', { detail: { type: 'sale_queued' } }));

                const shouldAutoPrint = posSettings?.auto_print_receipt ?? true;
                let printSucceeded = false;
                if (shouldAutoPrint) {
                    printSucceeded = await printReceipt(completedSale).catch(() => false);
                }
                showSaleToast(
                    printSucceeded
                        ? (thermalPrinterRef.current?.lastPrintOutcome?.()?.needsConfirm ? 'Sale saved offline. Receipt print requested. Will sync when online.' : 'Sale saved offline. Receipt printed. Will sync when online.')
                        : shouldAutoPrint
                          ? 'Sale saved offline (will sync when online). Receipt could not be printed.'
                          : 'Sale saved offline — will sync when online.',
                    printSucceeded
                );

                return completedSale;
            }
        } catch (error: any) {
            if (error?.alerted || error?.quiet) throw error; // already shown (not recorded, cart kept), or handled by the caller
            if (opts?.quiet && QUIET_SALE_CODES.has(String(error?.code ?? ''))) throw Object.assign(error, { quiet: true });
            console.error('Failed to complete sale:', error);
            let message = userMessageForApiError(error, 'Unknown error');
            if (typeof message === 'string' && (message.includes('<!DOCTYPE') || message.includes('<html'))) {
                message =
                    'Server returned an unexpected response. The API may be restarting—check your connection and try again.';
            }
            if (!String(message).includes('Not enough stock') && !String(message).includes('cannot determine warehouse')) {
                alert('Error completing sale: ' + message);
            }
            throw error;
        }
    }, [cart, customer, payments, totals, clearCart, currentUserId, selectedBranchId, selectedTerminalId, currentShift?.id, posSettings, printReceipt, inventoryItems, applySaleStockDeductions]);

    const restoreCart = useCallback((items: POSCartItem[]) => setCart(items.map((i) => ({ ...i }))), []);

    const applyGlobalDiscount = useCallback((percentage: number) => {
        setCart(prev => prev.map(item => {
            const price = item.unitPrice;
            const qty = item.quantity;
            const disc = item.isFree ? price * qty : (price * qty * (percentage / 100));
            // Tax is on the discounted amount (the shared rule).
            return {
                ...item,
                discountPercentage: percentage,
                discountAmount: disc,
                taxAmount: lineTax({ unitPrice: price, quantity: qty, discountAmount: disc, rate: item.taxRate })
            };
        }));
    }, []);

    const value = useMemo(() => ({
        cart,
        lastAddedUnitPrice,
        focusedCatalogProduct,
        setFocusedCatalogProduct,
        addToCart,
        removeFromCart,
        updateCartItem,
        clearCart,
        restoreCart,
        applyGlobalDiscount,
        customer,
        setCustomer,
        payments,
        addPayment,
        removePayment,
        heldSales,
        holdSale,
        recallSale,
        ...totals,
        isPaymentModalOpen,
        setIsPaymentModalOpen,
        isHeldSalesModalOpen,
        setIsHeldSalesModalOpen,
        isCustomerModalOpen,
        setIsCustomerModalOpen,
        isSalesHistoryModalOpen,
        setIsSalesHistoryModalOpen,
        searchQuery,
        setSearchQuery,
        completeSale,
        printReceipt,
        lastCompletedSale,
        setLastCompletedSale,
        branches,
        terminals,
        selectedBranchId,
        selectedTerminalId,
        setSelectedBranchId,
        setSelectedTerminalId,
        isDenseMode,
        setIsDenseMode,
        posSettings
    }), [
        cart,
        lastAddedUnitPrice,
        focusedCatalogProduct,
        addToCart,
        removeFromCart,
        updateCartItem,
        clearCart,
        restoreCart,
        applyGlobalDiscount,
        customer,
        payments,
        addPayment,
        removePayment,
        heldSales,
        holdSale,
        recallSale,
        totals,
        isPaymentModalOpen,
        isHeldSalesModalOpen,
        isCustomerModalOpen,
        isSalesHistoryModalOpen,
        searchQuery,
        completeSale,
        printReceipt,
        lastCompletedSale,
        branches,
        terminals,
        selectedBranchId,
        selectedTerminalId,
        isDenseMode,
        posSettings
    ]);

    return <POSContext.Provider value={value}>{children}</POSContext.Provider>;
};

export const usePOS = () => {
    const context = useContext(POSContext);
    if (!context) throw new Error('usePOS must be used within a POSProvider');
    return context;
};

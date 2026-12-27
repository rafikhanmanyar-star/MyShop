/**
 * Purchases page body: the KPI row and the tab views (bills, orders, suppliers, payments, stock received),
 * and the bill page for a new bill, a draft or a posted bill being corrected. The save / post / pay flows,
 * their API calls and idempotency are those of the earlier procurement screen; only layout moved.
 */
import React, { useState, useEffect, useRef, useCallback, useMemo, useImperativeHandle, forwardRef } from 'react';
import { canReachServer } from '../../../config/connectivity';
import { useSaveBlocked } from '../../../components/shell/reachability';
import { flushSync } from 'react-dom';
import { accountingApi, procurementApi, procurementDemandApi, shopApi } from '../../../services/shopApi';
import {
  filterPayFromChartAccounts,
  formatPayFromAccountLabel,
  type PayFromAccountOption,
} from '../../../utils/payFromAccounts';
import { notifyShopInventoryChanged } from '../../../utils/shopInventoryEvents';
import { createPurchaseBillOfflineFirst, recordSupplierPaymentOfflineFirst, setProcurementCache } from '../../../services/procurementSyncService';
import { getProcurementCache, getTenantId } from '../../../services/procurementOfflineCache';
import { useAppContext } from '../../../context/AppContext';
import { useInventory } from '../../../context/InventoryContext';
import Button from '../../ui/Button';
import EmptyState from '../../ui/EmptyState';
import { CURRENCY } from '../../../constants';
import {
  generatePurchaseOrderPdfBlob,
  sharePurchaseOrderPdfToWhatsApp,
  type PurchaseOrderPdfInput,
} from '../../../services/procurement/purchaseOrderPdf';
import AddVendorModal from './AddVendorModal';
import AddOrEditSkuModal from '../pos/AddOrEditSkuModal';
import { useClickOutside } from '../../../hooks/useClickOutside';
import SupplierSelect, { type VendorOption } from './SupplierSelect';
import ProductSearchInput, { type ProductOption } from './ProductSearchInput';
import PurchaseItemRow, { type LineItem } from './PurchaseItemRow';
import PaymentSelector, { type PaymentStatus } from './PaymentSelector';
import { showProcurementToast } from './utils/showProcurementToast';
import Modal from '../../ui/Modal';
import { SupplierPaymentEditDialog } from './supplierPaymentRecordDialogs';
import CorrectionDialog from '../../corrections/CorrectionDialog';
import { localYmd } from '../../../utils/localYmd';
import { CORRECTIONS_CHANGED_EVENT } from '../../../services/correctionsApi';
import { useSearchParams } from 'react-router-dom';
import {
  coalesceMoney,
  defaultExpiryDate,
  flushSkuPricesToProducts,
  isoDateFromPurchaseApi,
  newLineId,
  normalizeList,
  parseMoney,
  procurementHttpErr,
  purchaseBillCanPay,
} from './billFormHelpers';
import {
  buildSupplierPaymentConfirmationMessage,
  isUuidString,
  openSupplierPaymentConfirmationWhatsApp,
  resolveVendorWhatsAppPhone,
} from './supplierWhatsApp';
import { PurchasesKpis } from './purchasesUi';
import { BILL_FILTERS, shortDate, type BillFilter } from './purchasesModel';
import BillsListView from './BillsListView';
import PaymentsListView from './PaymentsListView';
import StockReceivedView from './StockReceivedView';
import SuppliersSplitView, { type SupplierRow } from './SuppliersSplitView';
import BillPage, { type BillPageMode } from './BillPage';
import BillSidePanel from './BillSidePanel';
import { BillLinesTable, BillMetaRow, BillNotices } from './BillPageParts';
import InlineNewItemCard, { type NewItemFields } from './InlineNewItemCard';
import QuickPayDialog, { isDrawerCashAccount, type QuickPayForm } from './QuickPayDialog';
import { roleHasReportPermission } from '../../../lib/reportPermissions';
import { useAuth } from '../../../context/AuthContext';
import CashSourcePicker, { type CashSourceChoice } from '../../corrections/CashSourcePicker';
import BillViewDialog from './BillViewDialog';
import { readLocalBillDraft, useLocalBillDraft, type LocalBillDraft } from './useLocalBillDraft';
import { generateSkuCode } from '../pos/sku-modal/utils';

/** Row sort helper for payments (newest first). */
function rowDateSortTime(raw: unknown): number {
  if (raw == null || raw === '') return 0;
  const t = new Date(String(raw)).getTime();
  return Number.isNaN(t) ? 0 : t;
}

export type PurchasesTab = 'bills' | 'orders' | 'suppliers' | 'payments' | 'received';

export interface PurchaseBillsSectionHandle {
  openNewPurchaseBill: () => void;
}

type QuickPayShareInfo = {
  synced: boolean;
  paymentId?: string;
  localId?: string;
  supplierId: string;
  billId: string;
  billNumber: string;
  vendorName: string;
  amount: number;
  paymentDate: string;
  paymentMethod: 'Bank' | 'Cash';
  bankLabel?: string;
  reference: string;
  notes: string;
};

interface PurchaseBillsSectionProps {
  /** Which tab view to show under the KPI row (default: bills). */
  tab?: PurchasesTab;
  onTabChange?: (t: PurchasesTab) => void;
  /** The bill page replaces the tabs while open. */
  onBillPageChange?: (open: boolean) => void;
  /** Suppliers "Edit": the supplier details screen. */
  onEditSuppliers?: () => void;
}

const PurchaseBillsSection = forwardRef<PurchaseBillsSectionHandle, PurchaseBillsSectionProps>(
  function PurchaseBillsSection({ tab = 'bills', onTabChange, onBillPageChange, onEditSuppliers }, ref) {
    const { state: appState, dispatch: appDispatch } = useAppContext();
    const inventory = useInventory();
    const [receiptSite,setReceiptSite]=useState('');
    const sites=(inventory.warehouses||[]).filter(w=>!w.isVirtual)
    const destination=sites.length===1?sites[0].id:sites.find(w=>w.id===receiptSite)?.id;
    const saveBlocked = useSaveBlocked();
    const { user } = useAuth();
    const [bills, setBills] = useState<any[]>([]);
    const [vendorsFromApi, setVendorsFromApi] = useState<any[]>([]);
    const [bankAccounts, setBankAccounts] = useState<any[]>([]);
    const [chartAccountsRaw, setChartAccountsRaw] = useState<any[]>([]);
    const [showForm, setShowForm] = useState(false);
    const [loading, setLoading] = useState(false);
    const [loadingData, setLoadingData] = useState(true);
    const [form, setForm] = useState({
      supplierId: '',
      billNumber: `PB-${Date.now()}`,
      billDate: localYmd(new Date().toISOString()),
      dueDate: '',
      items: [] as LineItem[],
      paymentStatus: 'Credit' as PaymentStatus,
      paidAmount: 0,
      chartAccountId: '',
      notes: '',
    });
    const [productSearch, setProductSearch] = useState('');
    const [productDropdownOpen, setProductDropdownOpen] = useState(false);
    const productSearchRef = useRef<HTMLDivElement>(null);
    const procurementProductSearchInputRef = useRef<HTMLInputElement>(null);
    const procurementWedgePrevTsRef = useRef(0);
    const procurementWedgeChainRef = useRef(false);
    const [vendorSearch, setVendorSearch] = useState('');
    const [vendorDropdownOpen, setVendorDropdownOpen] = useState(false);
    const vendorDropdownRef = useRef<HTMLDivElement>(null);
    const [showAddVendorModal, setShowAddVendorModal] = useState(false);
    const [addVendorInitialName, setAddVendorInitialName] = useState('');
    const [showAddSkuModal, setShowAddSkuModal] = useState(false);
    const [editBillId, setEditBillId] = useState<string | null>(null);
    const [editingIsDraft, setEditingIsDraft] = useState(false);
    const [deleteConfirmBillId, setDeleteConfirmBillId] = useState<string | null>(null);
    const [viewingBillId, setViewingBillId] = useState<string | null>(null);
    const [viewingBillDetail, setViewingBillDetail] = useState<any | null>(null);
    const [viewBillLoading, setViewBillLoading] = useState(false);
    const [updating, setUpdating] = useState(false);
    const [sharePdfToWhatsAppAfterSave, setSharePdfToWhatsAppAfterSave] = useState(false);
    const [receiptShop, setReceiptShop] = useState<{ name?: string; address?: string; phone?: string }>({});
    const [sharingPdfBillId, setSharingPdfBillId] = useState<string | null>(null);
    const [formErrors, setFormErrors] = useState<{ supplier?: string; items?: string }>({});
    const [supplierPayments, setSupplierPayments] = useState<any[]>([]);
    const [selectedVendorFilterId, setSelectedVendorFilterId] = useState<string | null>(null);
    /** "12*" in the scan bar: quantity for the next item added. */
    const [qtyPrefix, setQtyPrefix] = useState<number | null>(null);
    const [selectedLineId, setSelectedLineId] = useState<string | null>(null);
    /** Unknown barcode / name typed in the scan bar: shows the inline new-item card. */
    const [newItemQuery, setNewItemQuery] = useState<string | null>(null);
    const [restoreDraft, setRestoreDraft] = useState<LocalBillDraft<any> | null>(null);
    const [editSupplierPaymentId, setEditSupplierPaymentId] = useState<string | null>(null);
    // WP-17: posted bills and payments are corrected (reverse, or edit = reversal + corrected entry).
    const [correction, setCorrection] = useState<{
      entity: 'purchase_bill' | 'supplier_payment';
      id: string;
      action: 'edit' | 'reverse';
      edited?: unknown;
      reason?: string;
    } | null>(null);
    const correctionReasonRef = useRef<{ id: string; reason: string } | null>(null);
    const [searchParams, setSearchParams] = useSearchParams();
    const billFilter = BILL_FILTERS.find(f => f.id === searchParams.get('bills'))?.id ?? 'all';
    const setBillFilter = (filter: BillFilter) => {
      const next = new URLSearchParams(searchParams);
      if (filter === 'all') next.delete('bills');
      else next.set('bills', filter);
      setSearchParams(next, { replace: true });
    };
    const [quickPayBill, setQuickPayBill] = useState<any | null>(null);
    const [billCashSource, setBillCashSource] = useState<CashSourceChoice>(null);
    const [quickPayForm, setQuickPayForm] = useState<QuickPayForm>({
      amount: 0,
      paymentDate: '',
      chartAccountId: '',
      notes: '',
    });
    const [quickPaySuccess, setQuickPaySuccess] = useState<QuickPayShareInfo | null>(null);
    const [quickPayPaying, setQuickPayPaying] = useState(false);
    const [autoBillMode, setAutoBillMode] = useState(false);
    const [autoBillCoverDays, setAutoBillCoverDays] = useState(10);
    const [autoBillLoading, setAutoBillLoading] = useState(false);

    const vendors: VendorOption[] = (vendorsFromApi.length > 0 ? vendorsFromApi : appState.vendors || []) as VendorOption[];

    const vendorById = useMemo(() => {
      const m = new Map<string, VendorOption>();
      for (const v of vendors) {
        if (v?.id) m.set(v.id, v);
      }
      return m;
    }, [vendors]);

    const payFromAccounts: PayFromAccountOption[] = useMemo(() => {
      const linkedChartIds = bankAccounts
        .map((b: { chart_account_id?: string; chartAccountId?: string }) => b.chart_account_id ?? b.chartAccountId)
        .filter(Boolean) as string[];
      return filterPayFromChartAccounts(chartAccountsRaw, linkedChartIds).filter(a=>
        !!a.funding_id && bankAccounts.some((b:any)=>b.id===a.funding_id && b.chart_account_id===a.id && b.account_type===a.funding_type));
    }, [chartAccountsRaw, bankAccounts]);

    const payFromAccountById = useMemo(() => {
      const m = new Map<string, PayFromAccountOption>();
      for (const a of payFromAccounts) m.set(a.id, a);
      return m;
    }, [payFromAccounts]);

    const sortedBills = useMemo(() => {
      return [...bills].sort((a, b) => {
        const ad = rowDateSortTime(a.bill_date ?? a.billDate);
        const bd = rowDateSortTime(b.bill_date ?? b.billDate);
        if (bd !== ad) return bd - ad;
        const ac = rowDateSortTime(a.created_at ?? a.createdAt);
        const bc = rowDateSortTime(b.created_at ?? b.createdAt);
        if (bc !== ac) return bc - ac;
        return String(b.id ?? '').localeCompare(String(a.id ?? ''));
      });
    }, [bills]);

    const supplierNameOf = useCallback(
      (row: any): string => {
        const sid = String(row?.supplier_id ?? row?.supplierId ?? '');
        const v = sid ? vendorById.get(sid) : undefined;
        return String(v?.company_name || v?.companyName || row?.supplier_name || v?.name || '—').trim();
      },
      [vendorById]
    );

    const supplierRows: SupplierRow[] = useMemo(
      () =>
        vendors
          .filter((v) => v?.id)
          .map((v) => {
            const raw = vendorsFromApi.find((x: any) => x?.id === v.id) as any;
            return {
              id: v.id,
              name: String(v.name || v.company_name || v.companyName || 'Supplier').trim() || 'Supplier',
              company: String(v.company_name ?? v.companyName ?? '').trim() || undefined,
              contact: String(raw?.contact_no ?? raw?.contactNo ?? (v as any).contactNo ?? '').trim() || undefined,
            };
          }),
      [vendors, vendorsFromApi]
    );

    const sortedPayments = useMemo(
      () =>
        [...supplierPayments].sort(
          (a, b) => rowDateSortTime(b.payment_date ?? b.paymentDate) - rowDateSortTime(a.payment_date ?? a.paymentDate)
        ),
      [supplierPayments]
    );

    const paymentAccountLabel = useCallback(
      (p: any): string | undefined => {
        const payMethod = String(p.payment_method ?? '').trim();
        const chartPayId = String(p.payment_chart_account_id ?? p.paymentChartAccountId ?? '').trim();
        if (chartPayId) {
          return formatPayFromAccountLabel(
            payFromAccountById.get(chartPayId) ?? {
              id: chartPayId,
              name: String(p.payment_chart_account_name ?? p.paymentChartAccountName ?? 'Account'),
              code: p.payment_chart_account_code ?? p.paymentChartAccountCode,
            }
          );
        }
        if (payMethod === 'Bank') return bankAccounts.find((x) => x.id === (p.bank_account_id ?? p.bankAccountId))?.name;
        if (payMethod === 'Cash') return 'Cash';
        return undefined;
      },
      [payFromAccountById, bankAccounts]
    );

    /** WhatsApp confirmation for a listed payment (same message as before). */
    const sendPaymentConfirmation = useCallback(
      (p: any) => {
        const psid = String(p.supplier_id ?? '');
        const pidStr = p.id != null ? String(p.id).trim() : '';
        const refTrim = String(p.reference ?? '').trim();
        const allocBills = String(p.allocated_bill_numbers ?? '').trim();
        const payNotes = String(p.notes ?? '').trim();
        const payMethod = String(p.payment_method ?? '').trim();
        openSupplierPaymentConfirmationWhatsApp(
          buildSupplierPaymentConfirmationMessage({
            vendorName: supplierNameOf(p) || String(p.supplier_name ?? 'Supplier').trim(),
            currency: CURRENCY,
            amount: Number(p.amount) || 0,
            paymentDateYmd: localYmd(p.payment_date ?? p.paymentDate),
            paymentMethod: payMethod || '—',
            bankLabel: paymentAccountLabel(p),
            reference: refTrim || undefined,
            appliedToBills: allocBills ? `Bill(s): ${allocBills}` : undefined,
            notes: payNotes || undefined,
            shopName: receiptShop.name,
            externalPaymentRef: pidStr && !isUuidString(pidStr) && pidStr !== refTrim ? pidStr : undefined,
          }),
          resolveVendorWhatsAppPhone(psid, vendorsFromApi)
        );
      },
      [supplierNameOf, paymentAccountLabel, receiptShop.name, vendorsFromApi]
    );

    const selectedVendor = vendors.find((v) => v.id === form.supplierId);
    const vendorDisplayName = selectedVendor
      ? `${selectedVendor.name}${(selectedVendor.company_name ?? selectedVendor.companyName) ? ` (${selectedVendor.company_name ?? selectedVendor.companyName})` : ''}`
      : '';

    const inventoryItems = inventory?.items ?? [];

    /** Loaded directly from API so procurement works even when Inventory context is still empty. */
    const [catalogProducts, setCatalogProducts] = useState<ProductOption[]>([]);
    const [loadingCatalog, setLoadingCatalog] = useState(false);

    const productsForDropdown: ProductOption[] = useMemo(() => {
      const byId = new Map<string, ProductOption>();
      for (const p of catalogProducts) {
        byId.set(p.id, { ...p });
      }
      for (const item of inventoryItems) {
        const prev = byId.get(item.id);
        const costVal = coalesceMoney(item.costPrice, prev?.cost_price ?? prev?.costPrice ?? 0);
        const retailVal = coalesceMoney(item.retailPrice, prev?.retail_price ?? prev?.retailPrice ?? 0);
        byId.set(item.id, {
          id: item.id,
          name: item.name,
          sku: item.sku,
          barcode: item.barcode ?? '',
          cost_price: costVal,
          costPrice: costVal,
          average_cost: prev?.average_cost,
          retail_price: retailVal,
          retailPrice: retailVal,
        });
      }
      return Array.from(byId.values());
    }, [catalogProducts, inventoryItems]);

    const loadBillsAndFormData = useCallback(() => {
      setLoadingData(true);
      const tenantId = getTenantId();
      const isOnline = canReachServer();

      if (isOnline && tenantId) {
        Promise.all([
          procurementApi.getPurchaseBills(),
          procurementApi.getSupplierPayments(),
          shopApi.getVendors(),
          shopApi.getWarehouses(),
          shopApi.getBankAccounts(),
          accountingApi.getPayFromAccounts(),
        ])
          .then(([b, pay, v, w, ba, coa]) => {
            const billList = normalizeList(b);
            const payList = normalizeList<{
              id?: string;
              payment_date?: string;
              paymentDate?: string;
            }>(pay).sort((a, b) => {
              const ad = rowDateSortTime(a.payment_date ?? a.paymentDate);
              const bd = rowDateSortTime(b.payment_date ?? b.paymentDate);
              if (bd !== ad) return bd - ad;
              return String(b.id ?? '').localeCompare(String(a.id ?? ''));
            });
            setBills(billList);
            setSupplierPayments(payList);
            const vList = normalizeList(v);
            setVendorsFromApi(vList);
            if (vList.length > 0) {
              appDispatch({
                type: 'SET_VENDORS',
                payload: vList.map((x: any) => ({
                  id: x.id,
                  name: x.name,
                  companyName: x.company_name ?? x.companyName,
                  contactNo: x.contact_no ?? x.contactNo,
                  email: x.email,
                  address: x.address,
                  description: x.description,
                })),
              });
            }
            setBankAccounts(normalizeList(ba));
            setChartAccountsRaw(normalizeList(coa));
            setProcurementCache(tenantId, { purchaseBills: billList, supplierPayments: payList }).catch(() => {});
          })
          .catch(() => {
            if (tenantId) {
              getProcurementCache(tenantId)
                .then((c) => {
                  if (c?.data?.purchaseBills?.length) setBills(c.data.purchaseBills);
                  if (c?.data?.supplierPayments?.length) setSupplierPayments(c.data.supplierPayments);
                })
                .catch(() => {});
            }
            setBills([]);
            setSupplierPayments([]);
            setVendorsFromApi([]);
            setBankAccounts([]);
            setChartAccountsRaw([]);
          })
          .finally(() => setLoadingData(false));
        return;
      }

      if (tenantId) {
        getProcurementCache(tenantId)
          .then((c) => {
            if (c?.data?.purchaseBills?.length) setBills(c.data.purchaseBills);
            if (c?.data?.supplierPayments?.length) setSupplierPayments(c.data.supplierPayments);
          })
          .catch(() => setBills([]))
          .finally(() => setLoadingData(false));
        Promise.all([
          shopApi.getVendors(),
          shopApi.getWarehouses(),
          shopApi.getBankAccounts(),
          accountingApi.getPayFromAccounts(),
        ])
          .then(([v, w, ba, coa]) => {
            setVendorsFromApi(normalizeList(v));
            setBankAccounts(normalizeList(ba));
            setChartAccountsRaw(normalizeList(coa));
          })
          .catch(() => {});
        return;
      }

      setLoadingData(false);
    }, [appDispatch]);

    const openQuickPay = useCallback(
      (b: any) => {
        if (!purchaseBillCanPay(b)) return;
        const bal = Number(b.balance_due) || 0;
        if (bal <= 0) return;
        const billDate =
          localYmd(b.bill_date ?? b.billDate) || localYmd(new Date().toISOString());
        setQuickPayBill(b);
        setQuickPaySuccess(null);
        setQuickPayForm({
          amount: Math.round(bal * 100) / 100,
          paymentDate: billDate,
          chartAccountId: '',
          notes: '',
        });
      },
      [payFromAccounts]
    );

    const closeQuickPay = useCallback(() => {
      setQuickPayBill(null);
      setQuickPaySuccess(null);
      setQuickPayPaying(false);
    }, []);

    const submitQuickPay = useCallback(async () => {
      if (!quickPayBill) return;
      const supplierId = String(quickPayBill.supplier_id ?? quickPayBill.supplierId ?? '');
      if (!supplierId) {
        showProcurementToast('Bill has no supplier.', 'error');
        return;
      }
      const maxBal = Number(quickPayBill.balance_due) || 0;
      const amt = Math.round(Number(quickPayForm.amount) * 100) / 100;
      if (amt <= 0 || amt > maxBal + 0.001) {
        showProcurementToast(`Amount must be between 0.01 and ${maxBal.toFixed(2)}.`, 'error');
        return;
      }
      if (!quickPayForm.chartAccountId) {
        showProcurementToast('Select the account to pay from (Chart of Accounts).', 'error');
        return;
      }
      const billNum = String(quickPayBill.bill_number ?? quickPayBill.billNumber ?? '');
      const reference = `Pay-${billNum || quickPayBill.id}`;
      const vopt = vendors.find((v) => v.id === supplierId);
      const vendorName = String(
        vopt?.company_name || vopt?.companyName || quickPayBill.supplier_name || vopt?.name || 'Supplier'
      ).trim();
      const payAcc = payFromAccountById.get(quickPayForm.chartAccountId);
      if (!payAcc || !quickPayForm.paymentDate || (!isDrawerCashAccount(payAcc) && quickPayForm.cashSource)) {
        showProcurementToast('Confirm the payment date and select an available funding source again.', 'error');
        return;
      }
      const bankLabel = payAcc != null ? formatPayFromAccountLabel(payAcc) : undefined;
      const paymentMethod = payAcc?.funding_type==='Cash'?'Cash' as const:'Bank' as const;

      setQuickPayPaying(true);
      try {
        const payload = {
          supplierId,
          amount: amt,
          paymentMethod,
          chartAccountId: quickPayForm.chartAccountId,
          bankAccountId: payAcc.funding_id,
          paymentDate: quickPayForm.paymentDate,
          reference,
          notes: quickPayForm.notes.trim() || undefined,
          allocations: [{ purchaseBillId: quickPayBill.id, amount: amt }],
          // WP-21-D7: cash from the drawer's account goes through a drawer or the safe the payer names (the server checks).
          ...(quickPayForm.cashSource ? { cashSource: quickPayForm.cashSource } : {}),
        };
        const result = await recordSupplierPaymentOfflineFirst(payload);
        const body = result.result as { id?: string } | undefined;
        const paymentId = result.synced && body?.id ? body.id : undefined;
        showProcurementToast(
          result.synced ? 'Payment recorded — bill updated' : 'Payment queued offline — will sync when online',
          'success'
        );
        loadBillsAndFormData();
        setQuickPaySuccess({
          synced: !!result.synced,
          paymentId,
          localId: result.localId,
          supplierId,
          billId: quickPayBill.id,
          billNumber: billNum,
          vendorName,
          amount: amt,
          paymentDate: quickPayForm.paymentDate,
          paymentMethod,
          bankLabel,
          reference,
          notes: quickPayForm.notes.trim(),
        });
      } catch (err: unknown) {
        alert(procurementHttpErr(err, 'Failed to record payment'));
      } finally {
        setQuickPayPaying(false);
      }
    }, [quickPayBill, quickPayForm, payFromAccountById, vendors, vendorsFromApi, loadBillsAndFormData]);

    useEffect(() => {
      loadBillsAndFormData();
    }, [loadBillsAndFormData]);

    useEffect(() => {
      if (!viewingBillId) {
        setViewingBillDetail(null);
        return;
      }
      let cancelled = false;
      setViewBillLoading(true);
      setViewingBillDetail(null);
      procurementApi
        .getPurchaseBillById(viewingBillId)
        .then((bill) => {
          if (!cancelled) setViewingBillDetail(bill);
        })
        .catch(() => {
          if (!cancelled) setViewingBillDetail(null);
        })
        .finally(() => {
          if (!cancelled) setViewBillLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [viewingBillId]);

    useEffect(() => {
      shopApi
        .getReceiptSettings()
        .then((s: any) => {
          setReceiptShop({
            name: s?.shop_name,
            address: s?.shop_address,
            phone: s?.shop_phone,
          });
        })
        .catch(() => {});
    }, []);

    // The shared catalog (InventoryContext, also used by POS) reloads itself on this event, bypassing the refresh throttle.
    const syncInventoryAfterStockChange = useCallback(() => {
      notifyShopInventoryChanged({ source: 'procurement' });
    }, []);

    const commitSkuPrices = useCallback(async (productId: string, unitCost: number, retailPrice: number) => {
      if (unitCost < 0 || retailPrice < 0) return;
      try {
        await shopApi.updateProduct(productId, { cost_price: unitCost, retail_price: retailPrice });
        syncInventoryAfterStockChange();
      } catch (err: unknown) {
        showProcurementToast(procurementHttpErr(err as any, 'Could not update product prices'), 'error');
      }
    }, [syncInventoryAfterStockChange]);

    useEffect(() => {
      if (showForm) {
        loadBillsAndFormData();
        syncInventoryAfterStockChange();
      }
    }, [showForm, loadBillsAndFormData, syncInventoryAfterStockChange]);

    useEffect(() => {
      if (!showForm) return;
      let cancelled = false;
      setLoadingCatalog(true);
      shopApi
        .getProducts()
        .then((rows) => {
          if (cancelled || !Array.isArray(rows)) return;
          setCatalogProducts(
            rows.map((p: any) => ({
              id: p.id,
              name: p.name,
              sku: p.sku,
              barcode: p.barcode ?? '',
              cost_price: parseFloat(String(p.cost_price ?? 0)),
              costPrice: parseFloat(String(p.cost_price ?? 0)),
              average_cost: p.average_cost != null ? parseFloat(String(p.average_cost)) : undefined,
              retail_price: parseFloat(String(p.retail_price ?? 0)),
              retailPrice: parseFloat(String(p.retail_price ?? 0)),
            }))
          );
        })
        .catch(() => {
          if (!cancelled) setCatalogProducts([]);
        })
        .finally(() => {
          if (!cancelled) setLoadingCatalog(false);
        });
      return () => {
        cancelled = true;
      };
    }, [showForm]);

    /** Keyboard-wedge scanners: route rapid digit/alnum bursts to Add products (timing-based; avoids line-item and notes fields). */
    useEffect(() => {
      if (!showForm || showAddVendorModal || showAddSkuModal || quickPayBill) {
        procurementWedgeChainRef.current = false;
        procurementWedgePrevTsRef.current = 0;
        return;
      }

      const ignoreClosest = (el: Element | null) => {
        if (!el) return false;
        if (el.closest('[data-procurement-barcode-ignore]')) return true;
        if (el instanceof HTMLSelectElement) return true;
        return false;
      };

      const onKeyDownCapture = (e: KeyboardEvent) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === 'Escape' || e.key === 'Tab') return;

        const active = document.activeElement;
        if (active instanceof HTMLInputElement && active.id === 'procurement-bill-product-search') {
          procurementWedgeChainRef.current = false;
          procurementWedgePrevTsRef.current = 0;
          return;
        }

        if (ignoreClosest(active)) {
          procurementWedgeChainRef.current = false;
          procurementWedgePrevTsRef.current = 0;
          return;
        }

        const now = performance.now();
        const prevTs = procurementWedgePrevTsRef.current;
        const gap = prevTs ? now - prevTs : 9999;
        procurementWedgePrevTsRef.current = now;

        if (gap > 280) {
          procurementWedgeChainRef.current = false;
        }

        const isDigit = /^[0-9]$/.test(e.key);
        const isBodyChar = /^[0-9A-Za-z\-_]$/.test(e.key);
        const isEnter = e.key === 'Enter';

        if (isEnter && procurementWedgeChainRef.current && gap < 130) {
          e.preventDefault();
          procurementWedgeChainRef.current = false;
          procurementWedgePrevTsRef.current = 0;
          const input = procurementProductSearchInputRef.current;
          input?.focus({ preventScroll: true });
          queueMicrotask(() => {
            input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
          });
          return;
        }

        if (procurementWedgeChainRef.current && isBodyChar && gap < 100) {
          e.preventDefault();
          flushSync(() => {
            setProductSearch((q) => q + e.key);
            setProductDropdownOpen(true);
          });
          procurementProductSearchInputRef.current?.focus({ preventScroll: true });
          return;
        }

        if (!procurementWedgeChainRef.current && isDigit && gap < 65 && gap > 0) {
          e.preventDefault();
          procurementWedgeChainRef.current = true;
          const inputEl = active instanceof HTMLInputElement ? active : null;

          if (
            inputEl &&
            inputEl.type === 'text' &&
            !inputEl.readOnly &&
            inputEl.id !== 'procurement-bill-product-search' &&
            vendorDropdownRef.current?.contains(inputEl)
          ) {
            const val = inputEl.value;
            const last = val.slice(-1);
            if (/^\d$/.test(last)) {
              flushSync(() => {
                setVendorSearch(val.slice(0, -1));
                setProductSearch(last + e.key);
                setProductDropdownOpen(true);
              });
            } else {
              flushSync(() => {
                setProductSearch((q) => q + e.key);
                setProductDropdownOpen(true);
              });
            }
          } else {
            flushSync(() => {
              setProductSearch((q) => q + e.key);
              setProductDropdownOpen(true);
            });
          }
          procurementProductSearchInputRef.current?.focus({ preventScroll: true });
        }
      };

      window.addEventListener('keydown', onKeyDownCapture, true);
      return () => window.removeEventListener('keydown', onKeyDownCapture, true);
    }, [showForm, showAddVendorModal, showAddSkuModal, quickPayBill]);

    useClickOutside(
      vendorDropdownRef,
      () => setVendorDropdownOpen(false),
      vendorDropdownOpen && !editBillId
    );
    useClickOutside(productSearchRef, () => setProductDropdownOpen(false), productDropdownOpen);

    const subtotal = form.items.reduce((s, i) => s + i.subtotal, 0);
    const taxTotal = form.items.reduce((s, i) => s + (i.taxAmount || 0), 0);
    const totalAmount = subtotal + taxTotal;

    useEffect(() => {
      if (form.paymentStatus === 'Paid') {
        setForm((f) => ({ ...f, paidAmount: totalAmount }));
      }
    }, [form.paymentStatus, totalAmount]);

    // Funding must be explicitly selected, including when a draft reopens.

    const addItem = (p: ProductOption, isNew = false) => {
      const unitCost =
        parseMoney(p.cost_price ?? p.costPrice) ||
        parseMoney((p as ProductOption & { average_cost?: unknown }).average_cost);
      const retailPrice = parseMoney(p.retail_price ?? p.retailPrice);
      const qty = qtyPrefix ?? 1;
      // Scanning the same item again adds to its line (the prototype's "scan again = +1").
      const last = form.items[form.items.length - 1];
      const bump = last && last.productId === p.id ? last.lineId : null;
      const lineId = bump ?? newLineId();
      setForm((f) => {
        if (bump && f.items.some((i) => i.lineId === bump)) {
          return {
            ...f,
            items: f.items.map((i) => (i.lineId === bump ? { ...i, quantity: i.quantity + qty, subtotal: (i.quantity + qty) * i.unitCost } : i)),
          };
        }
        return {
          ...f,
          items: [
            ...f.items,
            {
              lineId,
              productId: p.id,
              quantity: qty,
              unitCost,
              retailPrice,
              taxAmount: 0,
              subtotal: qty * unitCost,
              expiryDate: defaultExpiryDate(),
              expiryHighlight: true,
              batchNo: '',
              isNew,
            },
          ],
        };
      });
      setSelectedLineId(lineId);
      setQtyPrefix(null);
      if (formErrors.items) setFormErrors((e) => ({ ...e, items: undefined }));
      showProcurementToast(`${p.name} added`, 'success');
      setProductSearch('');
    };

    /** Inline new-item card: create the item (same path as the item dialog) and put it on the bill. */
    const createItemFromBill = async (f: NewItemFields) => {
      if (!inventory?.addItem) {
        setNewItemQuery(null);
        setShowAddSkuModal(true);
        return;
      }
      const created = await inventory.addItem({
        id: '',
        sku: generateSkuCode(f.name),
        barcode: f.barcode,
        name: f.name,
        category: f.categoryId ?? 'General',
        subcategoryId: f.subcategoryId ?? undefined,
        unit: 'pcs',
        costPrice: f.unitCost,
        retailPrice: f.retailPrice,
        taxRate: 0,
        reorderPoint: f.reorderPoint,
        onHand: 0,
        available: 0,
        reserved: 0,
        inTransit: 0,
        damaged: 0,
        warehouseStock: {},
      } as any);
      setNewItemQuery(null);
      const option: ProductOption = {
        id: created.id,
        name: created.name,
        sku: created.sku,
        barcode: created.barcode,
        cost_price: f.unitCost,
        costPrice: f.unitCost,
        retail_price: f.retailPrice,
        retailPrice: f.retailPrice,
      };
      // Known to this bill right away (a re-scan finds it), before the shared catalog reloads.
      setCatalogProducts((list) => (list.some((x) => x.id === option.id) ? list : [...list, option]));
      addItem(option, true);
      requestAnimationFrame(() => procurementProductSearchInputRef.current?.focus());
    };

    const onLineKey = (key: 'up' | 'down' | 'delete') => {
      const ids = form.items.map((i) => i.lineId);
      if (!ids.length) return;
      const at = selectedLineId ? ids.indexOf(selectedLineId) : -1;
      if (key === 'delete') {
        if (at < 0) return;
        removeItem(ids[at]);
        setSelectedLineId(ids[at + 1] ?? ids[at - 1] ?? null);
        return;
      }
      const next = key === 'up' ? (at <= 0 ? ids.length - 1 : at - 1) : at < 0 || at >= ids.length - 1 ? 0 : at + 1;
      setSelectedLineId(ids[next]);
    };

    const updateItem = (lineId: string, field: string, value: number | string) => {
      setForm((f) => ({
        ...f,
        items: f.items.map((i) => {
          if (i.lineId !== lineId) return i;
          const next = { ...i, [field]: value } as LineItem;
          if (field === 'quantity' || field === 'unitCost') {
            next.subtotal = next.quantity * next.unitCost;
          }
          if (field === 'expiryDate') {
            next.expiryHighlight = false;
          }
          return next;
        }),
      }));
    };

    const removeItem = (lineId: string) => {
      setForm((f) => ({ ...f, items: f.items.filter((i) => i.lineId !== lineId) }));
    };

    const resetFormFields = useCallback(() => {
      setForm({
        supplierId: '',
        billNumber: `PB-${Date.now()}`,
        billDate: localYmd(new Date().toISOString()),
        dueDate: '',
        items: [],
        paymentStatus: 'Credit',
        paidAmount: 0,
        chartAccountId: '',
        notes: '',
      });
      setVendorSearch('');
      setProductSearch('');
      setEditBillId(null);
      setEditingIsDraft(false);
      setFormErrors({});
      setAutoBillMode(false);
      setQtyPrefix(null);
      setSelectedLineId(null);
      setNewItemQuery(null);
      setRestoreDraft(null);
    }, [payFromAccounts]);

    const applyVendorAutoLines = useCallback(async (supplierId: string, coverDays: number) => {
      const sid = String(supplierId || '').trim();
      if (!sid) return;
      const days = Math.max(1, Math.min(90, Math.floor(coverDays) || 1));
      setAutoBillLoading(true);
      try {
        const [res, plist] = await Promise.all([
          procurementDemandApi.vendorAutoBill({
            supplierId: sid,
            coverDays: days,
            salesWindowDays: 30,
          }),
          shopApi.getProducts().catch(() => []),
        ]);
        const productsList = Array.isArray(plist) ? plist : [];
        const priceByProductId = new Map<string, { cost: number; retail: number }>();
        for (const p of productsList) {
          if (p == null || p.id == null) continue;
          priceByProductId.set(String(p.id), {
            cost: parseMoney((p as { cost_price?: unknown }).cost_price),
            retail: parseMoney((p as { retail_price?: unknown }).retail_price),
          });
        }
        const lines = Array.isArray(res?.lines) ? res.lines : [];
        const items: LineItem[] = lines.map((row: any) => {
          const qty = Math.max(1, Math.floor(Number(row.suggested_order_qty) || 1));
          const pid = String(row.product_id ?? row.productId ?? '').trim();
          const cat = pid ? priceByProductId.get(pid) : undefined;
          let unitCost = parseMoney(row.cost_price ?? row.unitCost ?? row.unit_cost);
          let retailPrice = parseMoney(row.retail_price ?? row.retailPrice);
          if (cat) {
            if (unitCost <= 0 && cat.cost > 0) unitCost = cat.cost;
            if (retailPrice <= 0 && cat.retail > 0) retailPrice = cat.retail;
          }
          return {
            lineId: newLineId(),
            productId: pid || String(row.product_id ?? row.productId ?? ''),
            quantity: qty,
            unitCost,
            retailPrice,
            taxAmount: 0,
            subtotal: qty * unitCost,
            expiryDate: defaultExpiryDate(),
            expiryHighlight: true,
            batchNo: '',
          };
        });
        setForm((f) => ({ ...f, items }));
        if (items.length === 0) {
          showProcurementToast(
            'No suggested quantities for this window. Try a longer horizon, or add lines manually (products need past sales and prior purchases from this vendor).',
            'info'
          );
        } else {
          showProcurementToast(`Loaded ${items.length} recommended line(s). You can edit quantities or add products.`, 'success');
        }
      } catch (err: unknown) {
        const st = (err as { status?: number }).status;
        if (st === 404) {
          alert(
            'Auto purchase bill is not available from this server (HTTP 404). The hosted API may need to be redeployed with the latest code, or your dev proxy may be misconfigured. Try: run `npm run dev` from the repo root for a local API, or fix `VITE_API_URL` in client/.env.cloud (use your API origin; trailing /api is optional).'
          );
        } else {
          alert(procurementHttpErr(err, 'Could not load recommendations'));
        }
      } finally {
        setAutoBillLoading(false);
      }
    }, []);

    const openAutoPurchaseBill = useCallback((supplierId?: string) => {
      const sid = supplierId ?? selectedVendorFilterId;
      if (!sid) {
        showProcurementToast('Choose a supplier first.', 'error');
        return;
      }
      const v = vendors.find((x) => x.id === sid);
      if (!v) {
        showProcurementToast('Vendor not found. Refresh the page and try again.', 'error');
        return;
      }
      resetFormFields();
      setAutoBillMode(true);
      setForm({
        supplierId: sid,
        billNumber: `PB-${Date.now()}`,
        billDate: localYmd(new Date().toISOString()),
        dueDate: '',
        items: [],
        paymentStatus: 'Credit',
        paidAmount: 0,
        chartAccountId: '',
        notes: '',
      });
      setVendorSearch(
        `${v.name}${(v.company_name ?? v.companyName) ? ` (${v.company_name ?? v.companyName})` : ''}`
      );
      setProductSearch('');
      setShowForm(true);
      const days = Math.max(1, Math.min(90, Math.floor(autoBillCoverDays) || 1));
      void applyVendorAutoLines(sid, days);
    }, [selectedVendorFilterId, vendors, resetFormFields, applyVendorAutoLines, autoBillCoverDays]);

    // A new bill is kept on this PC as it is typed (local copy only; Save draft is the server draft).
    const localDraft = useLocalBillDraft(showForm && !editBillId, !!form.supplierId || form.items.length > 0, form, vendorSearch);

    const closeForm = useCallback(() => {
      // Saved, posted or discarded: the copy on this PC of a *new* bill is no longer needed.
      if (!editBillId) localDraft.clear();
      resetFormFields();
      setShowForm(false);
    }, [resetFormFields, localDraft.clear, editBillId]);

    /** Back to the list: a new bill stays on this PC to continue later. */
    const leaveBillPage = useCallback(() => {
      resetFormFields();
      setShowForm(false);
    }, [resetFormFields]);

    const openAddVendorModal = useCallback(() => {
      setAddVendorInitialName(vendorSearch.trim());
      setShowAddVendorModal(true);
    }, [vendorSearch]);

    const openNewPurchaseBillForm = useCallback(
      (supplierId?: string) => {
        resetFormFields();
        const v = supplierId ? vendors.find((x) => x.id === supplierId) : undefined;
        if (v) {
          setForm((f) => ({ ...f, supplierId: v.id }));
          setVendorSearch(`${v.name}${(v.company_name ?? v.companyName) ? ` (${v.company_name ?? v.companyName})` : ''}`);
        }
        const kept = readLocalBillDraft<typeof form>();
        if (kept && (kept.form?.supplierId || kept.form?.items?.length)) setRestoreDraft(kept);
        localDraft.setSavedAt(null);
        setShowForm(true);
      },
      [resetFormFields, vendors, localDraft.setSavedAt]
    );

    const restoreLocalDraft = () => {
      if (!restoreDraft) return;
      setForm({ ...restoreDraft.form, items: Array.isArray(restoreDraft.form.items) ? restoreDraft.form.items : [] });
      setVendorSearch(restoreDraft.vendorSearch || '');
      localDraft.setSavedAt(restoreDraft.savedAt);
      setRestoreDraft(null);
    };

    useImperativeHandle(
      ref,
      () => ({
        openNewPurchaseBill: () => openNewPurchaseBillForm(),
      }),
      [openNewPurchaseBillForm]
    );

    useEffect(() => {
      onBillPageChange?.(showForm);
    }, [showForm, onBillPageChange]);

    const runSharePdfFromSnapshot = async (snap: {
      form: typeof form;
      vendor: any;
      sub: number;
      tax: number;
      total: number;
    }) => {
      const f = snap.form;
      const lines = f.items.map((i) => {
        const p = productsForDropdown.find((x) => x.id === i.productId) ?? inventoryItems.find((x) => x.id === i.productId);
        return {
          productName: p?.name ?? 'Product',
          sku: p?.sku,
          quantity: Math.max(1, Math.floor(i.quantity)),
          unitCost: i.unitCost,
          taxAmount: i.taxAmount || 0,
          subtotal: i.subtotal,
        };
      });
      const v = snap.vendor;
      const supplierName = v
        ? `${v.name}${(v.company_name ?? v.companyName) ? ` (${v.company_name ?? v.companyName})` : ''}`
        : '';
      const input: PurchaseOrderPdfInput = {
        shopName: receiptShop.name || 'My Shop',
        shopAddress: receiptShop.address,
        shopPhone: receiptShop.phone,
        billNumber: f.billNumber,
        billDate: f.billDate,
        dueDate: f.dueDate || undefined,
        supplierName,
        supplierPhone: v?.contact_no ?? v?.contactNo,
        supplierAddress: v?.address,
        paymentStatus: f.paymentStatus,
        notes: f.notes || undefined,
        lines,
        subtotal: snap.sub,
        taxTotal: snap.tax,
        totalAmount: snap.total,
        currencyLabel: CURRENCY,
      };
      const blob = generatePurchaseOrderPdfBlob(input);
      const fn = `Purchase-order-${String(f.billNumber).replace(/[^\w.-]+/g, '_')}.pdf`;
      await sharePurchaseOrderPdfToWhatsApp(blob, fn, { vendorPhone: input.supplierPhone });
    };

    const shareExistingBillToWhatsApp = async (billId: string) => {
      setSharingPdfBillId(billId);
      try {
        const bill = await procurementApi.getPurchaseBillById(billId);
        if (!bill || !(bill.items?.length > 0)) {
          alert('Could not load bill or bill has no lines.');
          return;
        }
        const lines = (bill.items || []).map((it: any) => ({
          productName: it.product_name || it.productName || 'Product',
          sku: it.sku,
          quantity: Number(it.quantity) || 1,
          unitCost: Number(it.unit_cost ?? it.unitCost) || 0,
          taxAmount: Number(it.tax_amount ?? it.taxAmount) || 0,
          subtotal: Number(it.subtotal) || 0,
        }));
        const input: PurchaseOrderPdfInput = {
          shopName: receiptShop.name || 'My Shop',
          shopAddress: receiptShop.address,
          shopPhone: receiptShop.phone,
          billNumber: bill.bill_number || bill.billNumber || '',
          billDate: localYmd(bill.bill_date || bill.billDate),
          dueDate: bill.due_date ? localYmd(bill.due_date) : undefined,
          supplierName: bill.supplier_name || '',
          supplierPhone: bill.supplier_phone || bill.supplierPhone,
          supplierAddress: undefined,
          paymentStatus: bill.status,
          notes: bill.notes || undefined,
          lines,
          subtotal: Number(bill.subtotal) || 0,
          taxTotal: Number(bill.tax_total ?? bill.taxTotal) || 0,
          totalAmount: Number(bill.total_amount ?? bill.totalAmount) || 0,
          currencyLabel: CURRENCY,
        };
        const blob = generatePurchaseOrderPdfBlob(input);
        const fn = `Purchase-order-${String(input.billNumber).replace(/[^\w.-]+/g, '_')}.pdf`;
        await sharePurchaseOrderPdfToWhatsApp(blob, fn, { vendorPhone: input.supplierPhone });
      } catch (err: any) {
        alert(procurementHttpErr(err, 'Could not share PDF'));
      } finally {
        setSharingPdfBillId(null);
      }
    };

    const buildPostedItemsPayload = () =>
      form.items.map((i) => {
        const qty = Math.max(1, Math.floor(i.quantity));
        return {
          productId: i.productId,
          quantity: qty,
          unitCost: i.unitCost,
          taxAmount: i.taxAmount || 0,
          subtotal: qty * i.unitCost,
          expiryDate: (i.expiryDate || '').trim().slice(0, 10),
          batchNo: i.batchNo?.trim() || undefined,
        };
      });

    const validatePostedLines = (): boolean => {
      const today = localYmd(new Date().toISOString());
      for (const row of form.items) {
        const exp = (row.expiryDate || '').trim().slice(0, 10);
        if (!exp) {
          alert('Each line must have an expiry date.');
          return false;
        }
        if (exp < today) {
          alert('Expiry date must be today or a future date.');
          return false;
        }
        const qty = Math.max(1, Math.floor(row.quantity));
        if (qty <= 0) {
          alert('Quantity must be greater than zero on each line.');
          return false;
        }
        if (row.unitCost < 0) {
          alert('Cost price cannot be negative.');
          return false;
        }
        if ((row.retailPrice ?? 0) < 0) {
          alert('Retail price cannot be negative.');
          return false;
        }
      }
      return true;
    };

    /** Loads a bill into the form: drafts to edit in place; posted bills to edit as a correction. */
    const openBillInForm = async (billId: string) => {
            try {
              const [bill, products] = await Promise.all([
                procurementApi.getPurchaseBillById(billId),
                shopApi.getProducts(),
              ]);
              if (!bill) {
                alert('Could not load bill.');
                return;
              }
              const plist = Array.isArray(products) ? products : [];
              const retailById = new Map(
                plist.map((p: { id: string; retail_price?: unknown }) => [
                  p.id,
                  parseFloat(String(p.retail_price ?? 0)) || 0,
                ])
              );
              setEditingIsDraft(bill.is_posted === false || bill.is_posted === 0);
              setForm({
                supplierId: bill.supplier_id || bill.supplierId || '',
                billNumber: bill.bill_number || bill.billNumber || '',
                billDate: localYmd(bill.bill_date || bill.billDate),
                dueDate: localYmd(bill.due_date || bill.dueDate),
                items: (bill.items || []).map((it: any) => {
                  const pid = it.product_id || it.productId;
                  return {
                    lineId: newLineId(),
                    productId: pid,
                    quantity: Number(it.quantity) || 1,
                    unitCost: Number(it.unit_cost ?? it.unitCost) || 0,
                    retailPrice: retailById.get(pid) ?? 0,
                    taxAmount: Number(it.tax_amount ?? it.taxAmount) || 0,
                    subtotal: Number(it.subtotal) || 0,
                    expiryDate: isoDateFromPurchaseApi(it.expiry_date ?? it.expiryDate),
                    expiryHighlight: false,
                    batchNo: String(it.batch_no ?? it.batchNo ?? ''),
                  };
                }),
                paymentStatus: 'Credit',
                paidAmount: 0,
                chartAccountId: '',
                notes: bill.notes || '',
              });
              setVendorSearch(bill.supplier_name || '');
              setEditBillId(billId);
              setAutoBillMode(false);
              setShowForm(true);
            } catch (err: any) {
              alert(procurementHttpErr(err, 'Failed to load bill'));
            }
    };

    useEffect(() => {
      const c = searchParams.get('correct');
      if (!c) return;
      const [entity, id] = c.split(':');
      if ((entity === 'purchase_bill' || entity === 'supplier_payment') && id) setCorrection({ entity, id, action: 'reverse' });
      if (entity === 'purchases' && id) {
        // From an Accounting journal: its source is either a bill or a supplier payment.
        procurementApi
          .getPurchaseBillById(id)
          .then((bill) => setCorrection({ entity: bill ? 'purchase_bill' : 'supplier_payment', id, action: 'reverse' }))
          .catch(() => setCorrection({ entity: 'supplier_payment', id, action: 'reverse' }));
      }
      searchParams.delete('correct');
      setSearchParams(searchParams, { replace: true });
    }, [searchParams, setSearchParams]);

    useEffect(() => {
      const onChanged = () => loadBillsAndFormData();
      window.addEventListener(CORRECTIONS_CHANGED_EVENT, onChanged);
      return () => window.removeEventListener(CORRECTIONS_CHANGED_EVENT, onChanged);
    }, [loadBillsAndFormData]);

    const handleUpdatePostedBill = async () => {
      const nextErrors: { supplier?: string; items?: string } = {};
      if (!form.supplierId) nextErrors.supplier = 'Select a supplier';
      if (form.items.length === 0) nextErrors.items = 'Add at least one product';
      if (Object.keys(nextErrors).length) {
        setFormErrors(nextErrors);
        return;
      }
      setFormErrors({});
      if (!validatePostedLines()) return;
      if (!editBillId) return;
      setLoading(true);
      try {
        if (form.items.length > 0) {
          try {
            await flushSkuPricesToProducts(form.items);
            syncInventoryAfterStockChange();
          } catch (err: unknown) {
            alert(procurementHttpErr(err as any, 'Could not update product prices'));
            return;
          }
        }
        const itemsPayload = buildPostedItemsPayload();
        const sub = itemsPayload.reduce((s, i) => s + i.subtotal, 0);
        const tax = form.items.reduce((s, i) => s + (i.taxAmount || 0), 0);
        const total = sub + tax;
        // Posted bills are never changed in place: confirm the exact effect, then post reversal + corrected bill.
        setCorrection({
          entity: 'purchase_bill',
          id: editBillId,
          action: 'edit',
          reason: correctionReasonRef.current?.id === editBillId ? correctionReasonRef.current.reason : undefined,
          edited: {
            billDate: form.billDate,
            dueDate: form.dueDate || null,
            notes: form.notes || null,
            items: itemsPayload,
            subtotal: sub,
            taxTotal: tax,
            totalAmount: total,
          },
        });
      } catch (err: any) {
        alert(procurementHttpErr(err, 'Failed to update purchase bill'));
      } finally {
        setLoading(false);
      }
    };

    const handleSaveDraft = async () => {
      const nextErrors: { supplier?: string; items?: string } = {};
      if (!form.supplierId) nextErrors.supplier = 'Select a supplier';
      if (Object.keys(nextErrors).length) {
        setFormErrors(nextErrors);
        return;
      }
      setFormErrors({});
      const today = localYmd(new Date().toISOString());
      for (const row of form.items) {
        const exp = (row.expiryDate || '').trim().slice(0, 10);
        if (exp && exp < today) {
          alert('Expiry date must be today or a future date.');
          return;
        }
        if (row.unitCost < 0) {
          alert('Cost price cannot be negative.');
          return;
        }
        if ((row.retailPrice ?? 0) < 0) {
          alert('Retail price cannot be negative.');
          return;
        }
      }
      setLoading(true);
      try {
        if (form.items.length > 0) {
          try {
            await flushSkuPricesToProducts(form.items);
            syncInventoryAfterStockChange();
          } catch (err: unknown) {
            alert(procurementHttpErr(err as any, 'Could not update product prices'));
            return;
          }
        }
        const itemsPayload = form.items.map((i) => {
          const qty = Math.max(1, Math.floor(i.quantity));
          const exp = (i.expiryDate || '').trim().slice(0, 10);
          return {
            productId: i.productId,
            quantity: qty,
            unitCost: i.unitCost,
            taxAmount: i.taxAmount || 0,
            subtotal: qty * i.unitCost,
            ...(exp ? { expiryDate: exp } : {}),
            batchNo: i.batchNo?.trim() || undefined,
          };
        });
        const sub = itemsPayload.reduce((s, i) => s + i.subtotal, 0);
        const tax = form.items.reduce((s, i) => s + (i.taxAmount || 0), 0);
        const total = sub + tax;

        if (editBillId) {
          await procurementApi.updatePurchaseBill(editBillId, {
            billNumber: form.billNumber,
            billDate: form.billDate,
            dueDate: form.dueDate || undefined,
            notes: form.notes || undefined,
            items: itemsPayload,
            subtotal: sub,
            taxTotal: tax,
            totalAmount: total,
          });
          closeForm();
          showProcurementToast('Draft saved', 'success');
          const list = await procurementApi.getPurchaseBills();
          setBills(Array.isArray(list) ? list : []);
          return;
        }

        const payload = {
          supplierId: form.supplierId,
          billNumber: form.billNumber,
          billDate: form.billDate,
          dueDate: form.dueDate || undefined,
          items: itemsPayload,
          subtotal: sub,
          taxTotal: tax,
          totalAmount: total,
          paymentStatus: 'Credit' as const,
          paidAmount: 0,
          saveAsDraft: true,
        };
        const result = await createPurchaseBillOfflineFirst(payload);
        if (result.synced) {
          closeForm();
          showProcurementToast('Draft saved', 'success');
          const list = await procurementApi.getPurchaseBills();
          setBills(Array.isArray(list) ? list : []);
        } else if (result.localId) {
          closeForm();
          showProcurementToast('Draft saved offline — will sync when online', 'success');
        }
      } catch (err: any) {
        alert(procurementHttpErr(err, 'Failed to save draft'));
      } finally {
        setLoading(false);
      }
    };

    const handlePostBill = async () => {
      const nextErrors: { supplier?: string; items?: string } = {};
      if (!form.supplierId) nextErrors.supplier = 'Select a supplier';
      if (form.items.length === 0) nextErrors.items = 'Add at least one product';
      if (Object.keys(nextErrors).length) {
        setFormErrors(nextErrors);
        return;
      }
      setFormErrors({});
      if (!validatePostedLines()) return;
      if (
        (form.paymentStatus === 'Paid' || form.paymentStatus === 'Partial') &&
        (!form.chartAccountId || payFromAccounts.length === 0)
      ) {
        alert('Select a Pay from account from Chart of Accounts (Settings → Chart of Accounts).');
        return;
      }
      setLoading(true);
      try {
        if (form.items.length > 0) {
          try {
            await flushSkuPricesToProducts(form.items);
            syncInventoryAfterStockChange();
          } catch (err: unknown) {
            alert(procurementHttpErr(err as any, 'Could not update product prices'));
            return;
          }
        }
        const itemsPayload = buildPostedItemsPayload();
        const sub = itemsPayload.reduce((s, i) => s + i.subtotal, 0);
        const tax = form.items.reduce((s, i) => s + (i.taxAmount || 0), 0);
        const total = sub + tax;

        const payload = {
          supplierId: form.supplierId,
          warehouseId:destination,
          billNumber: form.billNumber,
          billDate: form.billDate,
          dueDate: form.dueDate || undefined,
          items: itemsPayload,
          subtotal: sub,
          taxTotal: tax,
          totalAmount: total,
          paymentStatus: form.paymentStatus,
          paidAmount: form.paymentStatus !== 'Credit' ? form.paidAmount || total : 0,
          chartAccountId: form.chartAccountId || undefined,
          bankAccountId: payFromAccountById.get(form.chartAccountId)?.funding_id,
          notes: form.notes || undefined,
          // WP-21-D7: paid now in cash from the drawer's account: through a drawer or the safe the payer names.
          ...(form.paymentStatus !== 'Credit' && billCashSource ? { cashSource: billCashSource } : {}),
        };

        if (editBillId && editingIsDraft) {
          await procurementApi.postPurchaseBill(editBillId, payload);
          closeForm();
          const paidAtPost = form.paymentStatus !== 'Credit';
          showProcurementToast(
            paidAtPost ? 'Purchase bill posted — payment recorded' : 'Purchase bill posted — stock updated',
            'success'
          );
          loadBillsAndFormData();
          syncInventoryAfterStockChange();
          return;
        }

        const doSharePdf = sharePdfToWhatsAppAfterSave && (!editBillId || editingIsDraft);
        const vendorForSnap = selectedVendor ?? vendors.find((v) => v.id === form.supplierId);
        const snapshotForPdf =
          doSharePdf && vendorForSnap
            ? {
                form: { ...form, items: form.items.map((i) => ({ ...i })) },
                vendor: vendorForSnap,
                sub,
                tax,
                total,
              }
            : null;

        const result = await createPurchaseBillOfflineFirst(payload);
        if (result.synced) {
          closeForm();
          const paidAtPost = form.paymentStatus !== 'Credit';
          showProcurementToast(
            paidAtPost ? 'Purchase bill posted — payment recorded' : 'Purchase bill saved',
            'success'
          );
          setSharePdfToWhatsAppAfterSave(false);
          loadBillsAndFormData();
          syncInventoryAfterStockChange();
          if (snapshotForPdf) {
            try {
              await runSharePdfFromSnapshot(snapshotForPdf);
            } catch (shareErr: any) {
              console.error(shareErr);
              alert(shareErr?.message || 'Bill saved, but sharing the PDF to WhatsApp failed.');
            }
          }
        } else if (result.localId) {
          closeForm();
          showProcurementToast('Bill saved offline — will sync when online', 'success');
          setSharePdfToWhatsAppAfterSave(false);
          console.warn('Purchase bill saved offline. Will sync when back online.');
          if (snapshotForPdf) {
            try {
              await runSharePdfFromSnapshot(snapshotForPdf);
            } catch (shareErr: any) {
              console.error(shareErr);
              alert(shareErr?.message || 'Bill queued offline, but PDF could not be shared.');
            }
          }
        }
      } catch (err: any) {
        alert(procurementHttpErr(err, editBillId ? 'Failed to post purchase bill' : 'Failed to create purchase bill'));
      } finally {
        setLoading(false);
      }
    };

    const billMode: BillPageMode = editBillId ? (editingIsDraft ? 'draft' : 'correction') : 'new';
    const productById = new Map(productsForDropdown.map((p) => [p.id, p]));
    const changedPrices = form.items.filter((i) => {
      const p = productById.get(i.productId);
      if (!p) return false;
      return parseMoney(p.cost_price ?? p.costPrice) !== i.unitCost || parseMoney(p.retail_price ?? p.retailPrice) !== i.retailPrice;
    }).length;
    const paidNow = form.paymentStatus === 'Paid' ? totalAmount : form.paymentStatus === 'Partial' ? form.paidAmount || 0 : 0;
    const quickPayVendor = quickPayBill ? supplierNameOf(quickPayBill) : '';
    const deletingDraft = deleteConfirmBillId ? bills.find((x) => x.id === deleteConfirmBillId)?.is_posted === false : false;

    const billPage = (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (editBillId && !editingIsDraft) {
            void handleUpdatePostedBill();
          }
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        <BillPage
          mode={billMode}
          title={
            billMode === 'correction'
              ? 'Correct purchase bill'
              : billMode === 'draft'
                ? 'Purchase bill draft'
                : autoBillMode
                  ? 'New purchase bill · suggested lines'
                  : 'New purchase bill'
          }
          billNumber={form.billNumber}
          savedAt={billMode === 'new' ? localDraft.savedAt : null}
          loading={loading}
          saveBlocked={saveBlocked}
          onBack={() => !loading && leaveBillPage()}
          onDiscard={() => !loading && closeForm()}
          onSaveDraft={() => void handleSaveDraft()}
          onPost={() => void handlePostBill()}
          onReviewCorrection={() => void handleUpdatePostedBill()}
          lineCount={form.items.length}
          unitCount={form.items.reduce((a, i) => a + Math.max(1, Math.floor(i.quantity)), 0)}
          meta={<>
            <label>Receipt location <select className="input" value={destination||''} onChange={e=>setReceiptSite(e.target.value)}><option value="">Choose location</option>{sites.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
            <BillMetaRow
              vendorDropdownRef={vendorDropdownRef}
              supplier={
                <SupplierSelect
                  vendors={vendors}
                  supplierId={form.supplierId}
                  vendorSearch={vendorSearch}
                  vendorDisplayName={vendorDisplayName}
                  vendorDropdownOpen={vendorDropdownOpen}
                  disabled={!!editBillId}
                  loadingData={loadingData}
                  onVendorSearchChange={setVendorSearch}
                  onOpenChange={setVendorDropdownOpen}
                  onSelect={(v) => {
                    setForm((f) => ({ ...f, supplierId: v.id }));
                    setVendorSearch(`${v.name}${(v.company_name ?? v.companyName) ? ` (${v.company_name ?? v.companyName})` : ''}`);
                    setVendorDropdownOpen(false);
                    if (formErrors.supplier) setFormErrors((e) => ({ ...e, supplier: undefined }));
                    if (autoBillMode && !editBillId) {
                      const d = Math.max(1, Math.min(90, Math.floor(autoBillCoverDays) || 1));
                      void applyVendorAutoLines(v.id, d);
                    }
                  }}
                  onAddSupplier={openAddVendorModal}
                  preserveSearchOnBlur={showAddVendorModal}
                />
              }
              supplierError={formErrors.supplier}
              billNumber={form.billNumber}
              billNumberEditable={!!editBillId}
              billDate={form.billDate}
              dueDate={form.dueDate}
              notes={form.notes}
              onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
            /></>
          }
          notice={
            <BillNotices
              restore={billMode === 'new' ? restoreDraft : null}
              onRestore={restoreLocalDraft}
              onStartFresh={() => {
                localDraft.clear();
                setRestoreDraft(null);
              }}
              autoBill={autoBillMode && !editBillId}
              coverDays={autoBillCoverDays}
              onCoverDays={setAutoBillCoverDays}
              autoBillLoading={autoBillLoading}
              canRefresh={!!form.supplierId}
              onRefresh={() => void applyVendorAutoLines(form.supplierId, Math.max(1, Math.min(90, Math.floor(autoBillCoverDays) || 1)))}
            />
          }
          scan={
            <div ref={productSearchRef}>
              <ProductSearchInput
                currencyLabel={CURRENCY}
                productSearch={productSearch}
                dropdownOpen={productDropdownOpen}
                products={productsForDropdown}
                loadingData={loadingData || loadingCatalog}
                inputRef={procurementProductSearchInputRef}
                onSearchChange={(q) => {
                  setProductSearch(q);
                  if (newItemQuery) setNewItemQuery(null);
                }}
                onOpenChange={setProductDropdownOpen}
                onSelectProduct={(p) => addItem(p)}
                onEnterAdd={(p) => addItem(p)}
                onAddSku={() => setShowAddSkuModal(true)}
                onCreateItem={(q) => setNewItemQuery(q)}
                qtyPrefix={qtyPrefix}
                onQtyPrefix={setQtyPrefix}
                onLineKey={onLineKey}
                onHand={(id) => inventoryItems.find((x) => x.id === id)?.onHand ?? null}
              />
              {formErrors.items && <p className="bg-danger-soft px-4 py-1 text-caption font-medium text-danger">{formErrors.items}</p>}
            </div>
          }
          newItem={
            newItemQuery != null && (
              <InlineNewItemCard
                key={newItemQuery}
                query={newItemQuery}
                onCreate={createItemFromBill}
                onCancel={() => {
                  setNewItemQuery(null);
                  procurementProductSearchInputRef.current?.focus();
                }}
                onFullForm={() => {
                  setProductSearch(newItemQuery);
                  setNewItemQuery(null);
                  setShowAddSkuModal(true);
                }}
              />
            )
          }
          lines={
            <BillLinesTable empty={form.items.length === 0}>
              {form.items.map((i, idx) => {
                const p = productById.get(i.productId) ?? inventoryItems.find((x) => x.id === i.productId);
                const invItem = inventoryItems.find((x) => x.id === i.productId);
                return (
                  <PurchaseItemRow
                    key={i.lineId}
                    line={i}
                    serialNumber={idx + 1}
                    productName={p?.name || i.productId}
                    code={(p as { barcode?: string; sku?: string } | undefined)?.barcode || (p as { sku?: string } | undefined)?.sku}
                    currencyLabel={CURRENCY}
                    stock={invItem != null ? invItem.onHand : null}
                    reorderPoint={invItem?.reorderPoint}
                    selected={selectedLineId === i.lineId}
                    onSelect={() => setSelectedLineId(i.lineId)}
                    onQuantityChange={(q) => updateItem(i.lineId, 'quantity', q)}
                    onUnitCostChange={(c) => updateItem(i.lineId, 'unitCost', c)}
                    onRetailPriceChange={(rp) => updateItem(i.lineId, 'retailPrice', rp)}
                    onSkuPricesCommit={(productId, unitCost, retailPrice) => {
                      void commitSkuPrices(productId, unitCost, retailPrice);
                    }}
                    onExpiryChange={(d) => updateItem(i.lineId, 'expiryDate', d)}
                    onBatchNoChange={(b) => updateItem(i.lineId, 'batchNo', b)}
                    onRemove={() => removeItem(i.lineId)}
                  />
                );
              })}
            </BillLinesTable>
          }
          side={
            <BillSidePanel
              currencyLabel={CURRENCY}
              subtotal={subtotal}
              tax={taxTotal}
              total={totalAmount}
              mode={billMode}
              paidNow={paidNow}
              dueDate={form.dueDate ? shortDate(form.dueDate) : ''}
              changedPrices={changedPrices}
              shareAfterPost={sharePdfToWhatsAppAfterSave}
              onShareAfterPost={setSharePdfToWhatsAppAfterSave}
              savedAt={billMode === 'new' ? localDraft.savedAt : null}
              payment={
                billMode !== 'correction' && (
                  <PaymentSelector
                    value={form.paymentStatus}
                    onChange={(v) => setForm((f) => ({ ...f, paymentStatus: v }))}
                    paidAmount={form.paidAmount}
                    onPaidAmountChange={(n) => setForm((f) => ({ ...f, paidAmount: n }))}
                    totalAmount={totalAmount}
                    chartAccountId={form.chartAccountId}
                    onChartAccountChange={(id) => setForm((f) => ({ ...f, chartAccountId: id }))}
                    payFromAccounts={payFromAccounts}
                  />
                )
              }
              cashSource={
                billMode !== 'correction' && form.paymentStatus !== 'Credit' && isDrawerCashAccount(payFromAccounts.find((a) => a.id === form.chartAccountId)) ? (
                  <CashSourcePicker value={billCashSource} onChange={setBillCashSource} isOwner={user?.role === 'admin'} userId={user?.id} defaultLabel="My open drawer (or the open day)" />
                ) : undefined
              }
            />
          }
        />
      </form>
    );

    const tabBody =
      tab === 'orders' ? (
        <div data-owner="WP-15" className="rounded-[14px] border border-border bg-surface-1">
          <EmptyState
            title="Purchase orders are not available yet"
            description="Not available yet: ordering first and receiving the stock later, with any shortfall kept on the order. For now, enter a purchase bill when the goods arrive."
            action={<Button onClick={() => openNewPurchaseBillForm()}>New bill</Button>}
          />
        </div>
      ) : tab === 'suppliers' ? (
        <SuppliersSplitView
          suppliers={supplierRows}
          bills={sortedBills}
          payments={sortedPayments}
          loading={loadingData}
          selectedId={selectedVendorFilterId}
          onSelect={setSelectedVendorFilterId}
          onNewSupplier={() => {
            setAddVendorInitialName('');
            setShowAddVendorModal(true);
          }}
          onEditSuppliers={() => onEditSuppliers?.()}
          onPay={openQuickPay}
          onNewBill={(id) => openNewPurchaseBillForm(id)}
          onSuggestedBill={(id) => {
            setSelectedVendorFilterId(id);
            openAutoPurchaseBill(id);
          }}
          suggestedBusy={autoBillLoading}
        />
      ) : tab === 'payments' ? (
        <PaymentsListView
          payments={sortedPayments}
          loading={loadingData}
          supplierName={supplierNameOf}
          accountLabel={paymentAccountLabel}
          onRecord={() => {
            setBillFilter('due');
            onTabChange?.('bills');
          }}
          onEdit={(id) => setCorrection({ entity: 'supplier_payment', id, action: 'edit' })}
          onReverse={(id) => setCorrection({ entity: 'supplier_payment', id, action: 'reverse' })}
          onConfirm={sendPaymentConfirmation}
        />
      ) : tab === 'received' ? (
        <StockReceivedView bills={sortedBills} loading={loadingData} supplierName={supplierNameOf} onView={setViewingBillId} />
      ) : (
        <BillsListView canExport={roleHasReportPermission(user?.role,'reports.export')}
          bills={sortedBills}
          loading={loadingData}
          supplierName={supplierNameOf}
          filter={billFilter}
          onFilterChange={setBillFilter}
          onNewBill={() => openNewPurchaseBillForm()}
          canPay={purchaseBillCanPay}
          onContinue={(id) => void openBillInForm(id)}
          onDelete={setDeleteConfirmBillId}
          onPay={openQuickPay}
          onView={setViewingBillId}
          onEdit={(id) => setCorrection({ entity: 'purchase_bill', id, action: 'edit' })}
          onReverse={(id) => setCorrection({ entity: 'purchase_bill', id, action: 'reverse' })}
          onShare={(id) => void shareExistingBillToWhatsApp(id)}
          sharingId={sharingPdfBillId}
        />
      );

    return (
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        {showForm ? (
          billPage
        ) : (
          <>
            <PurchasesKpis bills={bills} />
            {tabBody}
          </>
        )}

        <BillViewDialog
          open={!!viewingBillId}
          loading={viewBillLoading}
          bill={viewingBillDetail}
          onClose={() => {
            setViewingBillId(null);
            setViewingBillDetail(null);
          }}
        />

        <Modal isOpen={!!deleteConfirmBillId} onClose={() => !updating && setDeleteConfirmBillId(null)} title="Delete this purchase bill?" size="sm">
          <p className="text-sm text-fg-muted">
            {deletingDraft
              ? 'This draft will be removed. Nothing was posted, so there is no stock or accounting to undo.'
              : 'This will reverse accounting and inventory. Bills with supplier payments applied cannot be deleted.'}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="secondary" disabled={updating} onClick={() => setDeleteConfirmBillId(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              loading={updating}
              onClick={async () => {
                if (!deleteConfirmBillId) return;
                setUpdating(true);
                try {
                  await procurementApi.deletePurchaseBill(deleteConfirmBillId);
                  setDeleteConfirmBillId(null);
                  showProcurementToast('Purchase bill deleted', 'success');
                  const list = await procurementApi.getPurchaseBills();
                  setBills(Array.isArray(list) ? list : []);
                  syncInventoryAfterStockChange();
                } catch (err: any) {
                  alert(procurementHttpErr(err, 'Failed to delete bill'));
                } finally {
                  setUpdating(false);
                }
              }}
            >
              Delete
            </Button>
          </div>
        </Modal>

        <QuickPayDialog
          bill={quickPayBill}
          done={!!quickPaySuccess}
          vendorName={quickPayVendor}
          form={quickPayForm}
          onFormChange={setQuickPayForm}
          payFromAccounts={payFromAccounts}
          paying={quickPayPaying}
          sharing={!!sharingPdfBillId}
          onClose={closeQuickPay}
          onSubmit={() => void submitQuickPay()}
          onShareBill={() => {
            if (quickPaySuccess) void shareExistingBillToWhatsApp(quickPaySuccess.billId);
          }}
          onSendConfirmation={() => {
            if (!quickPaySuccess) return;
            const phone = resolveVendorWhatsAppPhone(quickPaySuccess.supplierId, vendorsFromApi);
            openSupplierPaymentConfirmationWhatsApp(
              buildSupplierPaymentConfirmationMessage({
                vendorName: quickPaySuccess.vendorName,
                currency: CURRENCY,
                amount: quickPaySuccess.amount,
                paymentDateYmd: quickPaySuccess.paymentDate,
                paymentMethod: quickPaySuccess.paymentMethod,
                bankLabel: quickPaySuccess.bankLabel,
                reference: quickPaySuccess.reference,
                appliedToBills: quickPaySuccess.billNumber ? `Bill #${quickPaySuccess.billNumber}` : undefined,
                notes: quickPaySuccess.notes || undefined,
                shopName: receiptShop.name,
                pendingOfflineNote: !quickPaySuccess.synced,
                localSyncRef: quickPaySuccess.localId,
                externalPaymentRef:
                  quickPaySuccess.paymentId && !isUuidString(quickPaySuccess.paymentId) ? quickPaySuccess.paymentId : undefined,
              }),
              phone
            );
          }}
        />

        <SupplierPaymentEditDialog
          paymentId={editSupplierPaymentId}
          vendors={vendors as any[]}
          payFromAccounts={payFromAccounts}
          onClose={() => setEditSupplierPaymentId(null)}
          onSubmitCorrection={(edited) => {
            const id = editSupplierPaymentId;
            if (!id) return;
            setCorrection({
              entity: 'supplier_payment',
              id,
              action: 'edit',
              edited,
              reason: correctionReasonRef.current?.id === id ? correctionReasonRef.current.reason : undefined,
            });
          }}
        />

        {correction && (
          <CorrectionDialog
            open
            entity={correction.entity}
            id={correction.id}
            initialAction={correction.action}
            edited={correction.edited}
            initialReason={correction.reason}
            onContinueEdit={(reason) => {
              correctionReasonRef.current = { id: correction.id, reason };
              if (correction.entity === 'purchase_bill') void openBillInForm(correction.id);
              else setEditSupplierPaymentId(correction.id);
            }}
            onClose={() => setCorrection(null)}
            onDone={() => {
              correctionReasonRef.current = null;
              if (showForm) closeForm();
              loadBillsAndFormData();
              syncInventoryAfterStockChange();
            }}
          />
        )}

        <AddVendorModal
          isOpen={showAddVendorModal}
          onClose={() => setShowAddVendorModal(false)}
          initialName={addVendorInitialName}
          onSaved={(created) => {
            if (showForm) {
              setForm((f) => ({ ...f, supplierId: created.id }));
              setVendorSearch(`${created.name}${created.company_name ? ` (${created.company_name})` : ''}`);
            } else {
              setSelectedVendorFilterId(created.id);
            }
            loadBillsAndFormData();
          }}
        />

        <AddOrEditSkuModal
          isOpen={showAddSkuModal}
          onClose={() => setShowAddSkuModal(false)}
          initialSkuOrBarcode={productSearch}
          openInAddMode
          onItemReady={(item) => {
            const p: ProductOption = {
              id: item.id,
              name: item.name,
              sku: item.sku,
              cost_price: item.costPrice,
              costPrice: item.costPrice,
              average_cost: undefined,
            };
            addItem(p);
            setProductSearch('');
            setShowAddSkuModal(false);
          }}
        />
      </div>
    );
  }
);

export default PurchaseBillsSection;

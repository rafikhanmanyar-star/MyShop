/**
 * Purchases & suppliers (prototype PAGES.purchases): tabs Purchase bills · Purchase orders · Suppliers ·
 * Payments · Stock received, plus Reports; the KPI row and tab bodies come from the purchase bills section.
 * While a bill page is open it takes the whole content area. Palette action `new-bill` opens a new bill.
 */
import React, { useCallback, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import SegmentedTabs from '../ui/SegmentedTabs';
import Button from '../ui/Button';
import PurchaseBillsSection, { type PurchaseBillsSectionHandle, type PurchasesTab } from './procurement/PurchaseBillsSection';
import ProcurementReports from './procurement/ProcurementReports';
import VendorDirectorySection from './procurement/VendorDirectorySection';
import { useShellAction } from '../shell/ShellContext';

type PageTab = PurchasesTab | 'reports' | 'directory';

const TABS: { id: Exclude<PageTab, 'directory'>; label: string }[] = [
  { id: 'bills', label: 'Purchase bills' },
  { id: 'orders', label: 'Purchase orders' },
  { id: 'suppliers', label: 'Suppliers' },
  { id: 'payments', label: 'Payments' },
  { id: 'received', label: 'Stock received' },
  { id: 'reports', label: 'Reports' },
];

const ProcurementPage: React.FC = () => {
  const [tab, setTab] = useState<PageTab>('bills');
  const [billOpen, setBillOpen] = useState(false);
  const purchaseRef = useRef<PurchaseBillsSectionHandle | null>(null);
  const pendingNewBill = useRef(false);

  const handleNewBill = useCallback(() => {
    if (purchaseRef.current) {
      setTab((t) => (t === 'reports' || t === 'directory' ? 'bills' : t));
      purchaseRef.current.openNewPurchaseBill();
    } else {
      // Reports / supplier details are showing: open the bill once the section is mounted.
      pendingNewBill.current = true;
      setTab('bills');
    }
  }, []);
  useShellAction('new-bill', handleNewBill);

  const sectionRef = useCallback((h: PurchaseBillsSectionHandle | null) => {
    purchaseRef.current = h;
    if (h && pendingNewBill.current) {
      pendingNewBill.current = false;
      h.openNewPurchaseBill();
    }
  }, []);

  const showSection = tab !== 'reports' && tab !== 'directory';

  return (
    <div
      className={`custom-scrollbar flex h-full min-h-0 min-w-0 w-full flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-gutter:stable] ${
        billOpen && showSection ? '' : 'gap-3 px-4 py-4 sm:px-6 lg:px-8'
      }`}
    >
      {!(billOpen && showSection) && (
        <div className="min-w-0 shrink-0 overflow-x-auto">
          <SegmentedTabs
            label="Purchases sections"
            items={TABS}
            value={tab === 'directory' ? 'suppliers' : tab}
            onChange={(id) => setTab(id)}
          />
        </div>
      )}
      {/* App-level InventoryProvider (shared with POS), so stock received on a bill reaches the POS catalog. */}
      {showSection && (
        <PurchaseBillsSection
          ref={sectionRef}
          tab={tab as PurchasesTab}
          onTabChange={setTab}
          onBillPageChange={setBillOpen}
          onEditSuppliers={() => setTab('directory')}
        />
      )}
      {tab === 'directory' && (
        <div className="flex flex-col gap-3">
          <div>
            <Button variant="ghost" size="sm" onClick={() => setTab('suppliers')}>
              <ArrowLeft aria-hidden className="size-4" />
              Back to suppliers
            </Button>
          </div>
          <VendorDirectorySection />
        </div>
      )}
      {tab === 'reports' && <ProcurementReports onNewBill={handleNewBill} onSuppliers={()=>setTab('suppliers')} />}
    </div>
  );
};

export default ProcurementPage;

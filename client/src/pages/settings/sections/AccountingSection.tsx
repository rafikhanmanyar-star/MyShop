import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Card from '../../../components/ui/Card';
import { AccountingProvider } from '../../../context/AccountingContext';
import ChartOfAccounts from '../../../components/shop/accounting/ChartOfAccounts';
import { accountingApi, shopApi } from '../../../services/shopApi';
import Button from '../../../components/ui/Button';
import { SectionHeading } from '../SettingsKit';
import SalesTaxCard from './SalesTaxCard';
import CashBooksCard from './CashBooksCard';
import { useAuth } from '../../../context/AuthContext';
import type { SectionProps } from '../SettingsLayout';

/**
 * Accounting (prototype placeholder `s-*-accounting`): chart of accounts (moved from the old
 * Settings tab), the accounts money can be paid from, and sales tax (WP-08-Q6: off unless the owner registers the
 * shop; SalesTaxCard) and cash in the books (the one-time opening cash or an owner-reviewed reconciliation; CashBooksCard).
 */
export default function AccountingSection({ label, canEdit }: SectionProps) {
  const navigate = useNavigate();
  const [attempt, retry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [payFrom, setPayFrom] = useState<any[] | null>(null);
  const { user } = useAuth();
  // UAT25 MD-02: an optional, real bank account is added here (no fake accounts or balances are ever created).
  const [bankName, setBankName] = useState('');
  const [bankError, setBankError] = useState('');
  const [addingBank, setAddingBank] = useState(false);
  const canAddBank = canEdit && (user?.role === 'admin' || user?.role === 'accountant');
  async function addBank() {
    const name = bankName.trim();
    if (!name) { setBankError('Enter the bank account name, for example the bank and last digits.'); return; }
    if (addingBank) return;
    setAddingBank(true);
    setBankError('');
    try {
      await shopApi.createBankAccount({ name, account_type: 'Bank' });
      setBankName('');
      retry((n) => n + 1);
    } catch (e: any) {
      setBankError(e?.error || e?.message || 'Not added.');
    } finally {
      setAddingBank(false);
    }
  }

  useEffect(() => {
    let current=true;
    setFailed(false);
    setPayFrom(null);
    // Review B-3: show the payment account's own name (e.g. "Meezan Bank 1234"), not the chart leaf it is linked to.
    void Promise.all([accountingApi.getPayFromAccounts(), shopApi.getBankAccounts(true).catch(() => [])]).then(([rows, banks])=>{
      if(!Array.isArray(rows)) throw Error();
      const byId = new Map((Array.isArray(banks) ? banks : []).map((b: any) => [String(b.id), b.name]));
      if(current) setPayFrom(rows.map((a: any) => ({ ...a, name: byId.get(String(a.funding_id)) ?? a.name })));
    }).catch(()=>{if(current)setFailed(true)});
    return ()=>{current=false};
  }, [attempt,user?.id,user?.tenantId]);

  return (
    <div className="max-w-[1100px]">
      <SectionHeading>{label}</SectionHeading>
      <div className="grid grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
        <Card title="Cash & Bank Accounts" subtitle="Cash and bank accounts that receive sales and customer payments, and pay expenses and suppliers">
          {failed ? <p role="alert">Cash & bank accounts unavailable. <button onClick={()=>retry(n=>n+1)}>Retry</button></p> : payFrom == null ? (
            <div className="text-sm text-fg-subtle">Loading…</div>
          ) : payFrom.length === 0 ? (
            <div className="text-sm text-fg-subtle">None yet. A cash account is created when the shop is set up; you can add a bank account below.</div>
          ) : (
            <ul className="grid gap-1 text-sm">
              {payFrom.map((a) => (
                <li key={a.id} className="flex justify-between gap-3">
                  <span>{a.name}</span>
                  <span className="text-fg-subtle tabular-nums">{a.code}</span>
                </li>
              ))}
            </ul>
          )}
          {canAddBank && (
            <div className="mt-3 grid gap-1.5 border-t border-border pt-3" data-testid="add-bank-account">
              <label className="text-sm text-fg-muted" htmlFor="new-bank-name">Add a bank account (optional)</label>
              <div className="flex gap-2">
                <input id="new-bank-name" className="input flex-1" value={bankName} maxLength={120} placeholder="e.g. Meezan Bank 1234"
                  onChange={(e) => { setBankName(e.target.value); setBankError(''); }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addBank(); } }} />
                <Button onClick={() => void addBank()} loading={addingBank}>Add</Button>
              </div>
              {bankError && <p role="alert" className="text-sm text-danger">{bankError}</p>}
            </div>
          )}
        </Card>
        <div className="grid content-start gap-3.5">
          <SalesTaxCard canEdit={canEdit} />
          <CashBooksCard isOwner={canEdit && user?.role === 'admin'} />
        </div>
      </div>
      <div className="mt-3.5 flex min-h-[480px] flex-col">
        <AccountingProvider>
          <ChartOfAccounts onLedger={id=>navigate('/accounting?tab=ledger&account='+encodeURIComponent(id))} />
        </AccountingProvider>
      </div>
    </div>
  );
}

/**
 * Settings › Accounting › Sales tax (owner decision WP-08-Q6). Off unless the owner registers the shop: then the POS,
 * Cloud mobile orders, receipts and the books use each item's rate, with prices including or excluding tax. Saving is
 * owner-only and audited on the server. Compliance of the receipt as a tax invoice is not claimed.
 */
import React, { useEffect, useState } from 'react';
import Card from '../../../components/ui/Card';
import Button from '../../../components/ui/Button';
import { shopApi, type SalesTaxSettings } from '../../../services/shopApi';
import { showAppToast } from '../../../utils/appToast';
import { Field } from '../SettingsKit';

export default function SalesTaxCard({ canEdit }: { canEdit: boolean }) {
  const [saved, setSaved] = useState<SalesTaxSettings | null>(null);
  const [registered, setRegistered] = useState(false);
  const [regNo, setRegNo] = useState('');
  const [inclusive, setInclusive] = useState(false);
  const [rate, setRate] = useState('0');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = (t: SalesTaxSettings) => {
    setSaved(t);
    setRegistered(t.registered);
    setRegNo(t.registrationNo ?? '');
    setInclusive(t.inclusive);
    setRate(String(t.defaultRate ?? 0));
  };
  useEffect(() => {
    void shopApi.getSalesTax().then(apply).catch(() => setError('Could not load the sales-tax settings.'));
  }, []);

  const changed = !!saved && (registered !== saved.registered || inclusive !== saved.inclusive || regNo.trim() !== (saved.registrationNo ?? '') || Number(rate) !== saved.defaultRate);
  const pricesChange = !!saved && ((registered !== saved.registered && (saved.itemsWithRate ?? 0) > 0) || (registered && inclusive !== saved.inclusive));

  async function save() {
    setError(null);
    if (registered && !regNo.trim()) return setError('Enter the sales-tax registration number.');
    const r = Number(rate);
    if (!Number.isFinite(r) || r < 0 || r > 100) return setError('The default rate must be between 0 and 100 %.');
    setSaving(true);
    try {
      const t = await shopApi.updateSalesTax({ registered, registrationNo: registered ? regNo.trim() : '', inclusive, defaultRate: r });
      apply({ ...t, itemsWithRate: saved?.itemsWithRate });
      window.dispatchEvent(new Event('shop:tax-changed'));
      showAppToast('Sales-tax settings saved.', 'success');
    } catch (e: any) {
      setError(e?.error || e?.message || 'Not saved.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="Sales tax" subtitle="Charged only when this shop is registered for sales tax" data-testid="sales-tax-card">
      {!saved ? (
        <div className="text-sm text-fg-subtle">{error ?? 'Loading…'}</div>
      ) : (
        <div className="grid gap-3 text-sm">
          {saved.needsReview && (
            <p role="status" className="rounded-md border border-warning bg-warning-soft px-3 py-2 text-fg" data-testid="sales-tax-review">
              Before this update MyShop added each item&rsquo;s tax rate on top of its price, so it keeps doing that for this shop.
              Check the registration details below and save to confirm them.
            </p>
          )}
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={registered} onChange={(e) => setRegistered(e.target.checked)} disabled={!canEdit} />
            <span className="font-medium">This shop is registered for sales tax</span>
          </label>
          {!registered ? (
            <p className="text-fg-muted">No sales tax is charged. Item tax rates are kept but not used.</p>
          ) : (
            <>
              <Field label="Sales-tax registration number" htmlFor="tax-reg-no">
                <input id="tax-reg-no" className="input" value={regNo} onChange={(e) => setRegNo(e.target.value)} maxLength={40} disabled={!canEdit} placeholder="e.g. STRN / NTN" />
              </Field>
              <div className="grid gap-1.5" role="radiogroup" aria-label="Shelf prices">
                <label className="flex items-center gap-2"><input type="radio" checked={!inclusive} onChange={() => setInclusive(false)} disabled={!canEdit} /> Prices exclude tax — tax is added at the counter</label>
                <label className="flex items-center gap-2"><input type="radio" checked={inclusive} onChange={() => setInclusive(true)} disabled={!canEdit} /> Prices include tax — the shelf price is what the customer pays</label>
              </div>
            </>
          )}
          <Field label="Default tax rate for new items (%)" htmlFor="tax-default-rate">
            <input id="tax-default-rate" className="input tabular-nums" value={rate} onChange={(e) => setRate(e.target.value)} disabled={!canEdit} inputMode="decimal" />
          </Field>
          <p className="text-caption text-fg-muted">{saved.itemsWithRate ?? 0} items have a tax rate. Each sale uses the rate set on the item.</p>
          {pricesChange && (
            <p role="alert" className="rounded-md border border-warning bg-warning-soft px-3 py-2 text-fg">
              Saving changes what customers pay at the counter and in the mobile app for items with a tax rate.
            </p>
          )}
          <p className="text-caption text-fg-subtle" data-owner="WP-08">
            MyShop records sales tax in the books and prints it on receipts, but the receipt has not been reviewed as a tax invoice.
            Have the invoice and registration details reviewed before relying on them for tax filing.
          </p>
          {error && <p role="alert" className="text-danger">{error}</p>}
          {canEdit && (
            <div className="flex justify-end">
              <Button onClick={() => void save()} loading={saving} disabled={!changed}>Save sales tax</Button>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '../../components/ui/Button';
import { getApiBaseUrl } from '../../config/apiUrl';
import { EDITION, MODE, markProvisioned } from '../../config/edition';
import { useAuth } from '../../context/AuthContext';
import { apiClient } from '../../services/apiClient';
import { Field, Unavailable } from '../settings/SettingsKit';
import PrinterSelect from '../settings/sections/PrinterSelect';
import { passwordStrength, validateStep, type WizardData, type WizardStep, STEPS } from './firstRun';

/**
 * WP-04 first-run shop setup (prototype §5.1: Shop → Owner → Receipt → Data → Done), shown by App.tsx on a Simple PC
 * or a Network Main PC while no shop exists. The edition and "Main or Counter" were chosen before this, in the
 * desktop app's own start screen. Enter continues, Esc goes back. Nothing is saved until "Create shop"; the server
 * creates the whole shop in one transaction, and a second attempt is refused (409).
 */
export default function FirstRunWizard() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [step, setStep] = useState<WizardStep>('Shop');
  const [data, setData] = useState<WizardData>({
    shopName: '',
    phone: '',
    address: '',
    currency: 'PKR',
    timezone: 'Asia/Karachi',
    taxId: '',
    ownerName: '',
    username: '',
    password: '',
    password2: '',
    paperWidth: '80',
    printerName: '',
    header: '',
    footer: 'Shukriya! Please come again.',
    start: 'fresh',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [created, setCreated] = useState<{ shopName: string; username: string } | null>(null);
  const [opening, setOpening] = useState(false);
  const device = useRef<{ deviceId: string | null; deviceName: string } | null>(null);
  const firstField = useRef<HTMLInputElement | null>(null);
  const i = STEPS.indexOf(step);
  const set = (k: keyof WizardData) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setData((d) => ({ ...d, [k]: e.target.value }));

  useEffect(() => {
    void window.electronAPI?.getDeviceInfo?.().then((d) => {
      if (d) device.current = { deviceId: d.deviceId, deviceName: d.deviceName };
    });
  }, []);
  useEffect(() => {
    firstField.current?.focus();
    setErrors({});
  }, [step]);
  useEffect(() => {
    if (step === 'Receipt' && !data.header) setData((d) => ({ ...d, header: [d.shopName, d.phone].filter(Boolean).join(' · ') }));
  }, [step]); // eslint-disable-line react-hooks/exhaustive-deps

  const next = async () => {
    if (saving || opening) return;
    const errs = validateStep(step, data);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    if (step === 'Data') return create();
    if (step === 'Done') return open('/pos');
    setStep(STEPS[i + 1]);
  };
  const back = () => {
    if (saving || opening || step === 'Shop' || step === 'Done') return;
    setStep(STEPS[i - 1]);
  };

  async function statusSaysProvisioned(): Promise<boolean> {
    try {
      const r = await fetch(`${getApiBaseUrl()}/setup/status`, { cache: 'no-store' });
      return r.ok && !!(await r.json())?.provisioned;
    } catch {
      return false;
    }
  }

  async function create() {
    setSaving(true);
    setNotice(null);
    try {
      const r = await apiClient.post<{ shopName: string; username: string }>('/setup/initialize', {
        shop: { name: data.shopName, phone: data.phone, address: data.address, currency: data.currency, timezone: data.timezone, taxId: data.taxId },
        admin: { name: data.ownerName, username: data.username, password: data.password },
        receipt: { paperWidth: data.paperWidth, header: data.header, footer: data.footer, printerName: data.printerName },
        device: device.current?.deviceId ? { id: device.current.deviceId, name: device.current.deviceName } : undefined,
      });
      markProvisioned(r.shopName);
      setCreated({ shopName: r.shopName, username: r.username });
      setStep('Done');
    } catch (e: any) {
      if (e?.status === 400 && e.field) {
        const map: Record<string, [WizardStep, string]> = {
          'shop.name': ['Shop', 'shopName'], 'shop.currency': ['Shop', 'currency'], 'shop.timezone': ['Shop', 'timezone'],
          'admin.name': ['Owner', 'ownerName'], 'admin.username': ['Owner', 'username'], 'admin.password': ['Owner', 'password'],
        };
        const [s, k] = map[e.field] ?? ['Data', 'form'];
        setStep(s);
        setTimeout(() => setErrors({ [k]: e.error }), 0);
      } else if (e?.status === 409) {
        markProvisioned(data.shopName);
        setNotice('This shop was already set up (perhaps from another window). Sign in with the owner account.');
        setCreated({ shopName: data.shopName, username: data.username });
        setStep('Done');
      } else if (e?.connectivity || e?.status === 0 || e?.status >= 500) {
        // The answer was lost: ask the server whether the shop exists now, never guess.
        if (await statusSaysProvisioned()) {
          markProvisioned(data.shopName);
          setCreated({ shopName: data.shopName, username: data.username });
          setStep('Done');
        } else {
          setNotice(`Not recorded: ${e?.message || 'the MyShop service did not answer'}. Nothing was saved. Try again.`);
        }
      } else {
        setNotice(e?.message || 'The shop could not be set up. Nothing was saved. Try again.');
      }
    } finally {
      setSaving(false);
    }
  }

  async function open(path: string) {
    if (!created) return;
    setOpening(true);
    setNotice(null);
    try {
      navigate(path, { replace: true });
      await login(created.username, data.password);
    } catch (e: any) {
      setNotice(`Signing in did not work: ${e?.message || e?.error || 'try again'}. You can also close this and sign in normally.`);
      setOpening(false);
    }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLSelectElement)) {
      e.preventDefault();
      void next();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      back();
    }
  };

  const strength = useMemo(() => passwordStrength(data.password), [data.password]);
  const where = MODE === 'network-main' ? 'Shop Network · Main computer' : 'Simple POS · this PC';
  const doneSub =
    MODE === 'network-main'
      ? 'The database runs on this Main computer. Add counters from Settings › Terminals & network.'
      : 'Everything is stored on this PC. Make a backup from Settings › Backup and keep a copy on a USB drive.';

  return (
    <div
      className="min-h-screen overflow-auto bg-bg px-6 py-9 text-fg"
      style={{ background: 'radial-gradient(1200px 500px at 50% -10%, var(--color-brand-soft, rgba(79,70,229,0.08)), transparent 60%)' }}
      onKeyDown={onKeyDown}
    >
      <div className="mx-auto max-w-[760px]">
        <div className="mb-1 text-caption font-medium uppercase tracking-wide text-fg-subtle">Set up MyShop · {where}</div>
        <ol className="mb-6 flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-label="Setup steps">
          {STEPS.map((s, k) => (
            <li key={s} aria-current={k === i ? 'step' : undefined} className={k < i ? 'text-fg-muted' : k === i ? 'font-semibold text-brand' : 'text-fg-subtle'}>
              {k + 1}. {s}
            </li>
          ))}
        </ol>

        <div className="rounded-xl border border-border bg-surface-1 p-6 shadow-sm">
          {step === 'Shop' && (
            <Section title="Your shop" sub="Printed on receipts and statements. You can change this later in Settings.">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Shop name" htmlFor="fr-name" error={errors.shopName} className="sm:col-span-2">
                  <input id="fr-name" ref={firstField} className="input" value={data.shopName} onChange={set('shopName')} autoComplete="organization" maxLength={120} />
                </Field>
                <Field label="Phone" htmlFor="fr-phone">
                  <input id="fr-phone" className="input" value={data.phone} onChange={set('phone')} inputMode="tel" maxLength={40} />
                </Field>
                <Field label="Currency" htmlFor="fr-currency" error={errors.currency}>
                  <select id="fr-currency" className="input" value={data.currency} onChange={set('currency')}>
                    <option value="PKR">PKR — Pakistani Rupee</option>
                    <option value="USD">USD — US Dollar</option>
                    <option value="AED">AED — UAE Dirham</option>
                    <option value="SAR">SAR — Saudi Riyal</option>
                    <option value="GBP">GBP — Pound Sterling</option>
                  </select>
                </Field>
                <Field label="Address" htmlFor="fr-address" className="sm:col-span-2">
                  <input id="fr-address" className="input" value={data.address} onChange={set('address')} maxLength={300} />
                </Field>
                <Field label="Tax number (NTN / STRN), optional" htmlFor="fr-tax">
                  <input id="fr-tax" className="input" value={data.taxId} onChange={set('taxId')} maxLength={40} />
                </Field>
                <Field label="Time zone" htmlFor="fr-tz" error={errors.timezone}>
                  <select id="fr-tz" className="input" value={data.timezone} onChange={set('timezone')}>
                    {['Asia/Karachi', 'Asia/Dubai', 'Asia/Riyadh', 'Asia/Kolkata', 'Europe/London', 'UTC'].map((z) => (
                      <option key={z} value={z}>{z}</option>
                    ))}
                  </select>
                </Field>
              </div>
            </Section>
          )}

          {step === 'Owner' && (
            <Section title="Owner account" sub="This is the admin sign-in. Cashiers and accountants can be added later.">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Your name" htmlFor="fr-owner" error={errors.ownerName} className="sm:col-span-2">
                  <input id="fr-owner" ref={firstField} className="input" value={data.ownerName} onChange={set('ownerName')} autoComplete="name" maxLength={120} />
                </Field>
                <Field label="Username" htmlFor="fr-user" error={errors.username} hint="3 to 32 letters or numbers; used to sign in.">
                  <input id="fr-user" className="input" value={data.username} onChange={set('username')} autoComplete="username" maxLength={32} />
                </Field>
                <Field label="Quick PIN" htmlFor="fr-pin" hint={<Unavailable owner="WP-08">Quick PIN for switching cashier arrives with the new POS screen.</Unavailable>}>
                  <input id="fr-pin" className="input" disabled placeholder="Not available yet" />
                </Field>
                <Field label="Password" htmlFor="fr-pw" error={errors.password} hint={data.password ? `At least 8 characters. Strength: ${strength}` : 'At least 8 characters.'}>
                  <input id="fr-pw" type="password" className="input" value={data.password} onChange={set('password')} autoComplete="new-password" maxLength={128} />
                </Field>
                <Field label="Confirm password" htmlFor="fr-pw2" error={errors.password2}>
                  <input id="fr-pw2" type="password" className="input" value={data.password2} onChange={set('password2')} autoComplete="new-password" maxLength={128} />
                </Field>
              </div>
            </Section>
          )}

          {step === 'Receipt' && (
            <Section title="Receipt & printer" sub="Pick the receipt printer now so the first sale prints without a dialog. A test print is in Settings › Printers.">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Paper width" htmlFor="fr-paper">
                  <div className="flex gap-2" role="radiogroup" id="fr-paper">
                    {(['80', '58'] as const).map((w) => (
                      <label key={w} className={`flex flex-1 cursor-pointer flex-col rounded-lg border p-3 ${data.paperWidth === w ? 'border-brand bg-brand-soft' : 'border-border'}`}>
                        <input type="radio" name="paper" className="sr-only" checked={data.paperWidth === w} onChange={() => setData((d) => ({ ...d, paperWidth: w }))} ref={w === '80' ? firstField : undefined} />
                        <b>{w} mm</b>
                        <span className="text-caption text-fg-muted">{w === '80' ? 'Most thermal printers' : 'Small printers'}</span>
                      </label>
                    ))}
                  </div>
                </Field>
                <Field label="Receipt printer" htmlFor="fr-printer" hint="Printers on this PC are listed by name in Windows › Printers.">
                  <PrinterSelect id="fr-printer" value={data.printerName} onChange={(n) => setData((d) => ({ ...d, printerName: n }))} />
                </Field>
                <Field label="Header line" htmlFor="fr-header">
                  <input id="fr-header" className="input" value={data.header} onChange={set('header')} maxLength={200} />
                </Field>
                <Field label="Footer line" htmlFor="fr-footer">
                  <input id="fr-footer" className="input" value={data.footer} onChange={set('footer')} maxLength={300} />
                </Field>
              </div>
            </Section>
          )}

          {step === 'Data' && (
            <Section title="Start with your items" sub="You can bring your existing items now, or add them later.">
              <div className="grid gap-2.5" role="radiogroup">
                <Choice on={data.start === 'excel'} onPick={() => setData((d) => ({ ...d, start: 'excel' }))} title="Import from Excel" desc="Right after setup, Settings › Data opens with the item template: name, barcode, price, cost, stock, category." inputRef={firstField} />
                <Choice on={data.start === 'fresh'} onPick={() => setData((d) => ({ ...d, start: 'fresh' }))} title="Start empty" desc="Add items one by one, or scan them at the first sale." />
                <div className="rounded-lg border border-dashed border-border p-3 text-sm text-fg-muted">
                  <b className="text-fg">Import from a MyShop backup or export file</b>
                  <div className="mt-1">
                    <Unavailable owner="WP-12">Moving a shop from another MyShop (items, pictures, customers, khata) is not available yet.</Unavailable>
                  </div>
                </div>
              </div>
              <p className="mt-4 text-sm text-fg-muted">
                <b className="text-fg">Create shop</b> saves {data.shopName ? `“${data.shopName}”` : 'the shop'} and the owner account on this {MODE === 'network-main' ? 'Main computer' : 'PC'}.
              </p>
            </Section>
          )}

          {step === 'Done' && created && (
            <Section title="You are ready to sell" sub={doneSub}>
              <p className="mb-4 text-sm">
                Shop <b>{created.shopName}</b> · owner <b>{created.username}</b>
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Button size="xl" loading={opening} onClick={() => void open(data.start === 'excel' ? '/settings/data' : '/pos')} kbd="Enter">
                  {data.start === 'excel' ? 'Import items' : 'Open POS'}
                </Button>
                <Button size="xl" variant="secondary" disabled={opening} onClick={() => void open(EDITION === 'network' ? '/' : '/inventory')}>
                  {EDITION === 'network' ? 'Go to dashboard' : 'Add items'}
                </Button>
              </div>
            </Section>
          )}

          {notice && (
            <div role="alert" className="mt-4 rounded-lg bg-warning-soft px-3 py-2 text-sm text-warning">
              {notice}
            </div>
          )}
          {errors.form && (
            <div role="alert" className="mt-4 rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
              {errors.form}
            </div>
          )}
        </div>

        {step !== 'Done' && (
          <div className="mt-4 flex items-center justify-between">
            <Button variant="ghost" onClick={back} disabled={step === 'Shop' || saving} kbd="Esc">
              ← Back
            </Button>
            <Button size="lg" onClick={() => void next()} loading={saving} kbd="Enter">
              {step === 'Data' ? 'Create shop' : 'Continue →'}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function Section({ title, sub, children }: { title: string; sub: string; children: React.ReactNode }) {
  return (
    <section>
      <h1 className="text-xl font-semibold">{title}</h1>
      <p className="mb-5 mt-1 text-sm text-fg-muted">{sub}</p>
      {children}
    </section>
  );
}

function Choice({ on, onPick, title, desc, inputRef }: { on: boolean; onPick: () => void; title: string; desc: string; inputRef?: React.Ref<HTMLInputElement> }) {
  return (
    <label className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${on ? 'border-brand bg-brand-soft' : 'border-border'}`}>
      <input type="radio" name="start" className="mt-1" checked={on} onChange={onPick} ref={inputRef} />
      <div>
        <b>{title}</b>
        <div className="text-sm text-fg-muted">{desc}</div>
      </div>
    </label>
  );
}

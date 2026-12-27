import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Job, RestoreResult, UserPreview, VerifyResult } from '../../../../services/fullBackup';

const api = vi.hoisted(() => ({
  history: vi.fn(), startCreate: vi.fn(), job: vi.fn(), upload: vi.fn(), discardUpload: vi.fn(), startVerify: vi.fn(), preview: vi.fn(), startRestore: vi.fn(), report: vi.fn(),
}));
const dl = vi.hoisted(() => ({ downloadFullBackup: vi.fn(async (n: string) => n), saveJson: vi.fn() }));
const edition = vi.hoisted(() => ({ cloud: false }));
vi.mock('../../../../services/fullBackup', async (orig) => ({ ...(await orig<typeof import('../../../../services/fullBackup')>()), fullBackupApi: api, ...dl }));
vi.mock('../../../../config/edition', () => ({ isCloud: () => edition.cloud }));
const shop = vi.hoisted(() => ({ status: vi.fn(async () => ({ shopName: 'OBO' })), restore: vi.fn(async () => ({ success: true })) }));
vi.mock('../../../../services/shopApi', async (orig) => { const m = await orig<typeof import('../../../../services/shopApi')>(); return { ...m, dataApi: { ...m.dataApi, backups: { ...m.dataApi.backups, status: shop.status, restore: shop.restore } } }; });

import { ToastProvider } from '../../../../components/ui/Toast';
import FullBackupPanel from './FullBackupPanel';

const PASS = 'a long and private passphrase';
const done = <R,>(result: R, kind: Job['kind'] = 'verify'): Job<R> => ({ id: 'j1', kind, state: 'done', step: 'Finished', log: [], startedAt: '2026-10-15T10:00:00Z', finishedAt: '2026-10-15T10:00:20Z', result });
const failed = (code: string, message = 'server words'): Job => ({ id: 'j1', kind: 'verify', state: 'failed', step: '', log: [], startedAt: '', finishedAt: '', error: { code, message } });

const verifyOk: VerifyResult = { ok: true, kind: 'shop', encrypted: true, formatVersion: 1, shop: { name: 'Rafi', companyName: 'obostores' }, createdAt: '2026-10-15T06:53:00Z', entries: 1229, bytes: 173224250, contentHash: 'h', seconds: 4.2 };

const preview = (patch: Partial<UserPreview> = {}): UserPreview => ({
  kind: 'shop', file: { encrypted: true, bytes: 173224250, formatVersion: 1 }, canRestore: true, requiredAcknowledgements: [],
  source: { shopName: 'Rafi', companyName: 'obostores', createdAt: '2026-10-15T06:53:00Z', edition: 'cloud', appVersion: 'cloud-production', schema: 'cloud level 91', storageTimezone: 'UTC', businessTimezone: 'Asia/Karachi', contentHash: 'h' },
  destination: { shop: 'My New Shop', owner: 'owner', fresh: true, replacesCurrentData: false, replaces: [], localUsers: 1 },
  figures: [
    { group: 'Items', label: 'Items (SKUs)', value: 1219, unit: 'count' },
    { group: 'Pictures and files', label: 'Pictures found', value: 1176, unit: 'count' },
    { group: 'Inventory', label: 'Stock quantity on hand', value: '14673', unit: 'qty' },
    { group: 'Inventory', label: 'Stock value', value: '1225349.7', unit: 'money' },
    { group: 'Inventory', label: 'Batches', value: 2699, unit: 'count' },
    { group: 'Inventory', label: 'Stock movements', value: 17796, unit: 'count' },
    { group: 'Customers', label: 'Customers', value: 55, unit: 'count' },
    { group: 'Customers', label: 'Khata outstanding', value: '113340', unit: 'money' },
    { group: 'Suppliers', label: 'Suppliers', value: 51, unit: 'count' },
    { group: 'Sales', label: 'Sales invoices', value: 7624, unit: 'count' },
    { group: 'Accounting', label: 'Journal entries', value: 8086, unit: 'count' },
  ],
  files: { found: 1176, references: 1202, missing: 0, damaged: 0, refused: 0, megabytes: 123 },
  transformations: [{ id: 'auth-reset', title: 'Old user accounts become history', text: 'They cannot sign in.' }],
  exclusions: [{ what: 'users.password', why: 'never exported' }],
  users: [{ username: 'owner', name: 'Cloud Owner', role: 'admin', willBecome: 'owner~cloud', renamed: true }, { username: 'Tm', name: 'Timoor', role: 'pos_cashier', willBecome: 'Tm', renamed: false }],
  sourceAnomalies: [{ code: 'LEDGER_UNBALANCED_JOURNAL', title: 'A journal entry whose debits and credits differ', count: 1, note: 'carried' }, { code: 'NEGATIVE_STOCK', title: 'Stock below zero', count: 12, note: 'carried' }],
  blockers: [], timezoneNote: 'Stored times are copied exactly.',
  ...patch,
});

const shopResult = (defects: number): RestoreResult => ({
  kind: 'shop', restoreId: 'r-1234567890', ok: defects === 0, preRestoreBackup: 'pre.dump', reload: true,
  summary: {
    controlsCompared: 139, controlDifferences: 0, expectedDifferences: [{ key: 'inventory.reserved', label: 'Reserved quantity', source: '77', destination: '0' }],
    files: { expected: 1201, present: 1201, hashMatches: 1201, mismatches: [], unreferencedSourceReferences: 0 },
    timezone: { before: 'Asia/Karachi', declared: 'UTC', rebasedColumns: 3, rebasedRows: 20 },
    transformations: [],
    integrity: {
      preservedSourceAnomalies: [{ code: 'LEDGER_UNBALANCED_JOURNAL', description: 'Journals whose debits and credits differ', source: 1, destination: 1, status: 'preserved' }],
      restoreDefects: defects ? [{ code: 'NEGATIVE_STOCK', description: 'Stock lines below zero', source: 0, destination: defects, status: 'DEFECT' }] : [],
    },
    startedAt: '2026-10-15T10:00:00Z', committedAt: '2026-10-15T10:00:24Z', tables: [{ table: 'shop_sales', source: 7624, destination: 7624 }], users: [],
  },
});

const ui = (owner = true) => render(<ToastProvider><FullBackupPanel isOwner={owner} /></ToastProvider>);
const type = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }));
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  Object.values(dl).forEach((f) => (f as any).mockClear?.());
  api.history.mockResolvedValue({ backups: [], restores: [], folder: 'C:\\ProgramData\\MyShop\\backups\\full' });
  edition.cloud = false;
  localStorage.clear(); sessionStorage.clear();
});

describe('Full backup panel', () => {
  it('owner: four actions; accountant: history only; Cloud: nothing', async () => {
    const { unmount } = ui(true);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Create Full Backup', 'Restore Full Backup', 'Verify Backup', 'Backup History']);
    unmount();
    const a = ui(false);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Backup History']);
    a.unmount();
    edition.cloud = true;
    const c = ui(true);
    expect(c.container.querySelector('[data-testid="fb-panel"]')).toBeNull();
    expect(api.history).toHaveBeenCalledTimes(2); // not asked in Cloud
  });

  it('CREATE: the passphrase must be long enough and typed twice; it is sent once, never kept, and the fields are emptied', async () => {
    api.startCreate.mockResolvedValue(done({ id: 'f', filename: 'myshop-full_obostores_20261015-120000.myshopbackup', createdAt: '2026-10-15T07:00:00Z', sizeInBytes: 173224250, sha256: 'x', shop: 'obostores', appVersion: '1.2.11', schemaVersion: 113, files: 1176, rowCounts: null, secondCopy: false, encrypted: true }, 'create'));
    ui();
    const go = screen.getByTestId('fb-create-go');
    expect(go).toBeDisabled();
    type('Passphrase for this backup', 'short');
    expect(screen.getByText(/Use at least 10 characters/)).toBeInTheDocument();
    type('Passphrase for this backup', PASS);
    type('Type the passphrase again', PASS + 'x');
    expect(screen.getByText(/two passphrases are different/)).toBeInTheDocument();
    expect(go).toBeDisabled();
    type('Type the passphrase again', PASS);
    expect(go).toBeEnabled();
    fireEvent.click(go);
    await screen.findByTestId('fb-created');
    expect(api.startCreate).toHaveBeenCalledTimes(1);
    expect(api.startCreate).toHaveBeenCalledWith(PASS);
    expect((screen.getByLabelText('Passphrase for this backup') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Type the passphrase again') as HTMLInputElement).value).toBe('');
    expect(document.body.innerHTML).not.toContain(PASS);
    expect(JSON.stringify({ ...localStorage })).not.toContain(PASS);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(PASS);
    expect(document.cookie).not.toContain(PASS);
  });

  it('CREATE: a failure is shown and nothing claims success', async () => {
    api.startCreate.mockResolvedValue(failed('BACKUP_FAILED', 'The backup was not made: disk full'));
    ui();
    type('Passphrase for this backup', PASS); type('Type the passphrase again', PASS);
    fireEvent.click(screen.getByTestId('fb-create-go'));
    await screen.findByText(/disk full/);
    expect(screen.queryByTestId('fb-created')).toBeNull();
  });

  it.each([
    ['INVALID_PASSPHRASE', 'Wrong passphrase'],
    ['DAMAGED', 'The file is damaged'],
    ['UNSUPPORTED_VERSION', 'This file needs a newer MyShop'],
    ['NOT_A_BACKUP', 'This is not a MyShop backup'],
  ])('VERIFY: %s has its own headline', async (code, headline) => {
    api.history.mockResolvedValue({ backups: [{ id: 'a', filename: 'a.myshopbackup', createdAt: '2026-10-15T07:00:00Z', sizeInBytes: 1000, sha256: '', shop: 's', appVersion: '1', schemaVersion: 1, files: 0, rowCounts: null, secondCopy: false, encrypted: true }], restores: [], folder: 'f' });
    api.startVerify.mockResolvedValue(failed(code));
    ui();
    tab('Verify Backup');
    await screen.findByRole('option', { name: /s —/ });
    fireEvent.change(screen.getByLabelText('Or choose a backup made on this computer'), { target: { value: 'a.myshopbackup' } });
    type('Passphrase of this backup', PASS);
    fireEvent.click(screen.getByTestId('fb-verify-go'));
    expect(await screen.findByText(headline)).toBeInTheDocument();
    // the four failures never read alike
    const others = ['Wrong passphrase', 'The file is damaged', 'This file needs a newer MyShop', 'This is not a MyShop backup'].filter((h) => h !== headline);
    for (const o of others) expect(screen.queryByText(o)).toBeNull();
    expect((screen.getByLabelText('Passphrase of this backup') as HTMLInputElement).value).toBe(''); // emptied after use
  });

  it('VERIFY: a good file says so', async () => {
    api.startVerify.mockResolvedValue(done(verifyOk));
    api.upload.mockResolvedValue({ id: 'u1', bytes: 173224250, encrypted: true, formatVersion: 1 });
    ui();
    tab('Verify Backup');
    fireEvent.change(screen.getByTestId('fb-file-input'), { target: { files: [new File(['x'], 'obo.myshopbackup')] } });
    await screen.findByTestId('fb-source');
    type('Passphrase of this backup', PASS);
    fireEvent.click(screen.getByTestId('fb-verify-go'));
    await screen.findByTestId('fb-verified');
    expect(api.startVerify).toHaveBeenCalledWith({ kind: 'upload', id: 'u1' }, PASS);
  });

  const toPreview = async (pv: UserPreview) => {
    api.upload.mockResolvedValue({ id: 'u1', bytes: 173224250, encrypted: true, formatVersion: 1 });
    api.startVerify.mockResolvedValue(done(verifyOk));
    api.preview.mockResolvedValue(pv);
    ui();
    tab('Restore Full Backup');
    fireEvent.change(screen.getByTestId('fb-file-input'), { target: { files: [new File(['x'], 'obo.myshopbackup')] } });
    await screen.findByTestId('fb-source');
    type('Passphrase of this backup', PASS);
    fireEvent.click(screen.getByTestId('fb-restore-check'));
    await screen.findByTestId('fb-preview');
  };

  it('RESTORE: the Preview shows everything the owner reconciles against and labels the old shop\'s facts as SOURCE DATA ANOMALY, never as a restore defect', async () => {
    await toPreview(preview({ requiredAcknowledgements: ['acknowledgeUserCollisions'], canRestore: false, blockers: [{ code: 'USER_NAME_COLLISION', message: 'rename' }] }));
    expect(api.startVerify).toHaveBeenCalledWith({ kind: 'upload', id: 'u1' }, PASS);
    expect(screen.getByTestId('fb-checked')).toBeInTheDocument();
    const src = screen.getByTestId('fb-preview-source');
    expect(src).toHaveTextContent('obostores');
    expect(src).toHaveTextContent('cloud level 91');
    expect(src).toHaveTextContent('UTC');
    expect(src).toHaveTextContent('Asia/Karachi');
    const figs = screen.getByTestId('fb-preview-figures');
    for (const [label, text] of [['Items (SKUs)', '1,219'], ['Stock quantity on hand', '14,673'], ['Stock value', '1,225,349.70'], ['Khata outstanding', '113,340.00'], ['Sales invoices', '7,624'], ['Journal entries', '8,086']] as const) {
      expect(within(figs).getByTestId(`fig-${label}`)).toHaveTextContent(text);
    }
    expect(screen.getByTestId('fb-preview-files')).toHaveTextContent('1,176 files');
    expect(screen.getByTestId('fb-preview-changes')).toHaveTextContent('Old user accounts become history');
    expect(screen.getByTestId('fb-preview-exclusions')).toHaveTextContent('users.password');
    const anomalies = screen.getByTestId('fb-preview-anomalies');
    expect(within(anomalies).getAllByText('SOURCE DATA ANOMALY')).toHaveLength(2);
    expect(screen.queryByText('RESTORE DEFECT')).toBeNull();
    // no database jargon on screen
    expect(document.body.textContent).not.toMatch(/postgres|pg_dump|tenant|sql/i);
  });

  it('RESTORE: nothing starts until the owner confirms, acknowledges the renaming and types the password; then the result separates defects from source anomalies', async () => {
    await toPreview(preview({ requiredAcknowledgements: ['acknowledgeUserCollisions'], canRestore: false, blockers: [{ code: 'USER_NAME_COLLISION', message: 'rename' }] }));
    const go = screen.getByTestId('fb-restore-go');
    expect(go).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I have read what will change/));
    type('Owner password', 'owner-pass-123');
    expect(go).toBeDisabled(); // the renaming is still not accepted
    fireEvent.click(screen.getByLabelText(/I accept this renaming/));
    expect(go).toBeEnabled();
    api.startRestore.mockResolvedValue(done(shopResult(0), 'restore'));
    fireEvent.click(go);
    await screen.findByTestId('fb-result');
    expect(api.startRestore).toHaveBeenCalledWith({ kind: 'upload', id: 'u1' }, PASS, { acknowledgeUserCollisions: true, acknowledgeReplace: false }, { password: 'owner-pass-123', shopName: undefined });
    expect(screen.getByTestId('fb-verdict')).toHaveTextContent('Every check matched');
    expect(screen.getByTestId('fb-differences')).toHaveTextContent('0');
    expect(screen.getByTestId('fb-reconciliation')).toHaveTextContent('1,201 / 1,201 / 1,201');
    expect(screen.getByTestId('fb-expected')).toHaveTextContent('Reserved quantity');
    const defects = screen.getByTestId('fb-defects');
    expect(defects).toHaveTextContent('RESTORE DEFECT');
    expect(defects).toHaveTextContent('None');
    expect(within(screen.getByTestId('fb-anomalies')).getByText('SOURCE DATA ANOMALY')).toBeInTheDocument();
    // the passphrase and the password are gone from the screen
    expect(document.body.innerHTML).not.toContain(PASS);
    expect(document.body.innerHTML).not.toContain('owner-pass-123');
  });

  it('RESTORE: a real defect is shown as a RESTORE DEFECT and the verdict is not green', async () => {
    await toPreview(preview());
    fireEvent.click(screen.getByLabelText(/I have read what will change/));
    type('Owner password', 'x');
    api.startRestore.mockResolvedValue(done(shopResult(2), 'restore'));
    fireEvent.click(screen.getByTestId('fb-restore-go'));
    await screen.findByTestId('fb-result');
    expect(screen.getByTestId('fb-verdict')).toHaveTextContent('something did not match');
    expect(within(screen.getByTestId('fb-defects')).getAllByText('RESTORE DEFECT').length).toBeGreaterThan(1);
  });

  it('RESTORE: a failed restore keeps the Preview, shows the reason and clears the password', async () => {
    await toPreview(preview());
    fireEvent.click(screen.getByLabelText(/I have read what will change/));
    type('Owner password', 'owner-pass-123');
    api.startRestore.mockResolvedValue({ ...failed('RECONCILIATION_FAILED', 'The restored data does not reproduce the backup. Nothing was changed.'), kind: 'restore' });
    fireEvent.click(screen.getByTestId('fb-restore-go'));
    await screen.findByText(/Nothing was changed/);
    expect(screen.getByTestId('fb-preview')).toBeInTheDocument();
    expect((screen.getByLabelText('Owner password') as HTMLInputElement).value).toBe('');
  });

  it('RESTORE of this app\'s own backup: replaces everything, so the shop name must be typed too', async () => {
    await toPreview(preview({ kind: 'database', requiredAcknowledgements: ['acknowledgeReplace'], destination: { shop: 'My Shop', owner: '', fresh: false, replacesCurrentData: true, replaces: [], localUsers: 0 }, transformations: [], users: [], sourceAnomalies: [] }));
    expect(screen.getByTestId('fb-preview-source')).toHaveTextContent('replacing everything');
    const go = screen.getByTestId('fb-restore-go');
    fireEvent.click(screen.getByLabelText(/I have read what will change/));
    fireEvent.click(screen.getByLabelText(/I understand that the current shop data will be replaced/));
    type('Owner password', 'pw');
    expect(go).toBeDisabled();
    type('Type the shop name to confirm', 'my shop');
    expect(go).toBeEnabled();
    api.startRestore.mockResolvedValue(done({ kind: 'database', preRestoreBackup: 'pre.dump', pictures: { restored: 3, unchanged: 0, removed: 1 }, importedAs: 'x.dump', reload: true } as RestoreResult, 'restore'));
    fireEvent.click(go);
    await screen.findByTestId('fb-result');
    expect(api.startRestore).toHaveBeenCalledWith({ kind: 'upload', id: 'u1' }, PASS, { acknowledgeUserCollisions: false, acknowledgeReplace: true }, { password: 'pw', shopName: 'my shop' });
  });

  it('REPLACE: a shop that already holds data is not refused: a prominent warning, Current against After restore, and an explicit confirmation naming the shop', async () => {
    const current: Record<string, number | string> = { 'Items (SKUs)': 1214, 'Pictures found': 1214, 'Stock quantity on hand': '9000', Customers: 12, Suppliers: 3, 'Sales invoices': 40 };
    const pv = preview({
      canRestore: false, requiredAcknowledgements: ['acknowledgeReplace'], blockers: [{ code: 'REPLACE_NOT_CONFIRMED', message: 'confirm' }],
      destination: { shop: 'obo', owner: 'owner', fresh: false, replacesCurrentData: true, replaces: [{ label: 'Items', count: 1214 }, { label: 'Pictures and files', count: 1214 }], localUsers: 2 },
    });
    pv.figures = pv.figures.map((f) => (f.label in current ? { ...f, current: current[f.label] } : f));
    await toPreview(pv);
    const banner = screen.getByTestId('fb-replace-banner');
    expect(banner).toHaveTextContent('Replace current shop from backup');
    expect(banner).toHaveTextContent('replace the current shop');
    expect(banner).toHaveTextContent('A safety backup of the current shop will be created first');
    expect(screen.getByTestId('fb-replaces')).toHaveTextContent('Items 1,214');
    // the two columns
    expect(screen.getAllByText('Current').length).toBeGreaterThan(0);
    expect(screen.getAllByText('After restore').length).toBeGreaterThan(0);
    expect(screen.getByTestId('cur-Items (SKUs)')).toHaveTextContent('1,214');
    expect(screen.getByTestId('fig-Items (SKUs)')).toHaveTextContent('1,219');
    expect(screen.getByTestId('cur-Stock quantity on hand')).toHaveTextContent('9,000');
    // the restore cannot start until the sentence is ticked, the shop is named and the owner password is typed
    const go = screen.getByTestId('fb-restore-go');
    fireEvent.click(screen.getByLabelText(/I have read what will change/));
    type('Owner password', 'owner-pass-123');
    expect(go).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I understand that the current shop data will be replaced/));
    expect(go).toBeDisabled(); // the shop name is still missing
    type('Type the shop name to confirm', 'OBO');
    expect(go).toBeEnabled();
    api.startRestore.mockResolvedValue(done(shopResult(0), 'restore'));
    fireEvent.click(go);
    await screen.findByTestId('fb-result');
    expect(api.startRestore).toHaveBeenCalledWith({ kind: 'upload', id: 'u1' }, PASS, { acknowledgeUserCollisions: false, acknowledgeReplace: true }, { password: 'owner-pass-123', shopName: 'OBO' });
  });

  it('REPLACE: a fresh shop shows no replace warning and no Current column', async () => {
    await toPreview(preview());
    expect(screen.queryByTestId('fb-replace-banner')).toBeNull();
    expect(screen.queryByText('After restore')).toBeNull();
    expect(screen.queryByLabelText(/I understand that the current shop data will be replaced/)).toBeNull();
  });

  it('HISTORY: the safety backups made before restores are listed as Pre-restore safety backup, and the previous state can be put back with the shop name and owner password', async () => {
    api.history.mockResolvedValue({
      backups: [], restores: [], folder: 'f',
      safety: [{ filename: 'myshop_obo_20261015-120000_1.2.12_pre-restore.dump', createdAt: '2026-10-15T07:00:00Z', sizeInBytes: 7 * 1024 * 1024, appVersion: '1.2.12', verified: true }],
    });
    ui();
    tab('Backup History');
    const row = await screen.findByTestId('fb-safety-row');
    expect(row).toHaveTextContent('Pre-restore safety backup');
    expect(row).toHaveTextContent('verified');
    fireEvent.click(within(row).getByRole('button', { name: 'Restore previous state…' }));
    await screen.findByTestId('fb-undo');
    expect(screen.getByRole('button', { name: 'Restore previous state' })).toBeDisabled();
    expect(screen.getByTestId('fb-undo')).toHaveTextContent('Shop name: OBO');
  });

  it('RESUME: a restore that was running when MyShop reloaded the page is picked up again and its result is shown', async () => {
    sessionStorage.setItem('myshop.fullbackup.restoreJob', 'j-running');
    api.job.mockResolvedValue(done(shopResult(0), 'restore'));
    ui();
    await screen.findByTestId('fb-result');
    expect(api.job).toHaveBeenCalledWith('j-running');
    expect(screen.getByTestId('fb-verdict')).toHaveTextContent('Every check matched');
    expect(sessionStorage.getItem('myshop.fullbackup.restoreJob')).toBeNull();
    expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/passphrase|password/i);
  });

  it('HISTORY: backups with Verify / Save a copy / Restore for the owner; restores with their report', async () => {
    api.history.mockResolvedValue({
      backups: [{ id: 'a', filename: 'a.myshopbackup', createdAt: '2026-10-15T07:00:00Z', sizeInBytes: 5 * 1024 * 1024, sha256: 'x', shop: 'obostores', appVersion: '1.2.11', schemaVersion: 113, files: 12, rowCounts: null, secondCopy: true, encrypted: true }],
      restores: [{ restoreId: 'r1', restoredAt: '2026-10-15T08:00:00Z', sourceShop: 'obostores', backupCreatedAt: '2026-10-15T06:53:00Z', ok: true, preRestoreBackup: 'pre.dump', sourceSchema: 'cloud level 91' }],
      folder: 'C:\\ProgramData\\MyShop\\backups\\full',
    });
    api.report.mockResolvedValue({ ok: true });
    ui();
    tab('Backup History');
    const row = await screen.findByTestId('fb-history-row');
    expect(row).toHaveTextContent('obostores');
    expect(within(row).getByRole('button', { name: 'Verify' })).toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: 'Save a copy' }));
    await waitFor(() => expect(dl.downloadFullBackup).toHaveBeenCalledWith('a.myshopbackup'));
    expect(screen.getByTestId('fb-restore-row')).toHaveTextContent('all checks matched');
    fireEvent.click(within(screen.getByTestId('fb-restore-row')).getByRole('button', { name: 'Report' }));
    await waitFor(() => expect(dl.saveJson).toHaveBeenCalled());
  });
});

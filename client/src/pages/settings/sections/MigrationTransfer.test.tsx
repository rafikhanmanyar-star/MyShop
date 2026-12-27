import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MigrationAnalysis, MigrationPostResult } from '../../../services/migrationPackage';

const svc = vi.hoisted(() => ({
  downloadMigrationPackage: vi.fn(async () => 'x.zip'),
  previewMigrationPackage: vi.fn(),
  postMigrationPackage: vi.fn(),
  listMigrationPackages: vi.fn(async (): Promise<any[]> => []),
  getMigrationPackage: vi.fn(),
  saveBlob: vi.fn(),
}));
const edition = vi.hoisted(() => ({ cloud: false }));
vi.mock('../../../services/migrationPackage', () => svc);
vi.mock('../../../config/edition', () => ({ isCloud: () => edition.cloud }));

import { ConfirmProvider } from '../../../components/ui/ConfirmDialog';
import { ToastProvider } from '../../../components/ui/Toast';
import { MigrationExport, MigrationImport } from './MigrationTransfer';

const analysis = (patch: Partial<MigrationAnalysis> = {}): MigrationAnalysis => ({
  packageId: 'pkg-1', contentHash: 'h', exportedAt: '2026-10-14T10:00:00Z', formatVersion: 1,
  source: { edition: 'simple', appVersion: '1.2.9', schemaVersion: 112, shopName: 'Old Shop' },
  blocks: [], review: [], info: [],
  duplicate: { samePackage: null, sameContent: [] },
  skus: { total: 8, toCreate: 7, existing: [] },
  images: { referenced: 5, included: 3, missing: 1, corrupt: 1, missingList: [] },
  stock: { lines: 6, totalQuantity: '163', reportedValue: '48910', allItemsValue: '49270', batches: 7, batchLayerValue: '48300', syntheticBatches: 4 },
  warehouses: [{ code: 'MAIN', name: 'Main Store', used: true, suggested: { mode: 'map', warehouseId: 'w1', warehouseName: 'Main Store' } }],
  destStores: [{ id: 'w1', code: 'MAIN', name: 'Main Store' }],
  normalization: { linesAffected: 0, batchesAffected: 0, byKind: {}, excessUnits: '0', shortfallUnits: '0', originalLayerValue: '48300', normalizedLayerValue: '48300', difference: '0', rows: [] },
  negativeStock: [], duplicateBarcodes: [], acknowledgements: [],
  needsDecisions: 0, canPost: true,
  ...patch,
});
const result = (r: 'PASS' | 'FAIL' = 'PASS'): MigrationPostResult => ({
  packageId: 'pkg-1', result: r, backup: 'pre-migration.dump',
  counts: { skusCreated: 7, skusUpdated: 0, skusKept: 0, storesCreated: 0, categoriesCreated: 2, movements: 6, batches: 7, pictures: 3 },
  report: { result: r, generatedAt: 'now', packageId: 'pkg-1', contentHash: 'h', checks: [{ key: 'qty', label: 'Total quantity', expected: '163', actual: '163', diff: '0', ok: true }], quantities: [], images: { expected: 3, linked: 3, fileMatches: 3, mismatches: [], missingInPackage: [{ sku: 'A' }], corruptInPackage: [], skippedExistingSku: 0 }, excluded: [], notes: [] },
});
const ui = (el: React.ReactElement) => render(<ToastProvider><ConfirmProvider>{el}</ConfirmProvider></ToastProvider>);
const pick = (name = 'pkg.zip') => fireEvent.change(screen.getByLabelText(/Import a MyShop migration package/), { target: { files: [new File(['x'], name, { type: 'application/zip' })] } });

beforeEach(() => {
  Object.values(svc).forEach((f) => (f as any).mockClear?.());
  svc.listMigrationPackages.mockResolvedValue([]);
  edition.cloud = false;
});

describe('1.2.10 acknowledgements: stale batches, negative stock, duplicate barcodes', () => {
  const acked = () => analysis({
    acknowledgements: [
      { key: 'acknowledgeBatchRebuild', label: 'Rebuild stale batches to match source stock count', count: 246 },
      { key: 'acknowledgeNegativeStock', label: 'Preserve source negative stock as-is', count: 12 },
      { key: 'acknowledgeDuplicateBarcodes', label: 'Preserve duplicate source barcodes', count: 4 },
    ],
    normalization: {
      linesAffected: 246, batchesAffected: 300, byKind: { trim: 246 }, excessUnits: '2613', shortfallUnits: '0', originalLayerValue: '1642790.33', normalizedLayerValue: '1500000', difference: '-142790.33',
      rows: [{ sku: 'SKU-1', store: 'MAIN', kind: 'trim', stock: '8', originalBatchQty: '23', difference: '15', normalizedBatchQty: '8', batchesAffected: 2, affected: [] }],
    },
    negativeStock: [{ sku: 'NEG-1', store: 'MAIN', quantity: '-3', unitCost: '8', valueEffect: '-24', staleBatchQty: '2' }],
    duplicateBarcodes: [{ barcode: '8964002345656', skus: ['SKU-A', 'SKU-B'] }],
    review: [
      { code: 'BATCH_REBUILD', severity: 'review', message: 'SKU-1 in MAIN: rebuilt', sku: 'SKU-1', warehouse: 'MAIN', options: ['import', 'exclude'] },
      { code: 'NEGATIVE_STOCK', severity: 'review', message: 'NEG-1 negative', sku: 'NEG-1', warehouse: 'MAIN', options: ['import', 'exclude'] },
      { code: 'DUPLICATE_BARCODE', severity: 'review', message: 'dup', barcode: '8964002345656', skus: ['SKU-A', 'SKU-B'], options: ['import'] },
    ],
  });

  it('posting needs each acknowledgement, worded exactly; they are not per-line decisions; all three travel with the post', async () => {
    svc.previewMigrationPackage.mockResolvedValue({ stagingId: 's1', analysis: acked() });
    svc.postMigrationPackage.mockResolvedValue(result());
    ui(<MigrationImport />);
    pick();
    await screen.findByTestId('pv-acks');
    expect(screen.queryByTestId('pv-review')).toBeNull(); // nothing needs a line decision: the three kinds are settled by their acknowledgements
    expect(screen.getByTestId('pv-post')).toBeDisabled();
    // both batch-layer values are visible: the source's and the rebuilt one
    expect(screen.getByTestId('pv-layer-original').textContent).toBe('1642790.33');
    expect(screen.getByTestId('pv-layer-normalized').textContent).toBe('1500000');
    expect(screen.getByTestId('pv-negative').textContent).toMatch(/NEG-1.*-3.*-24/);
    expect(screen.getByTestId('pv-barcodes').textContent).toMatch(/8964002345656.*SKU-A, SKU-B/);
    const labels = ['Rebuild stale batches to match source stock count', 'Preserve source negative stock as-is', 'Preserve duplicate source barcodes'];
    for (let i = 0; i < labels.length; i++) {
      fireEvent.click(screen.getByLabelText(new RegExp(labels[i])));
      if (i < labels.length - 1) expect(screen.getByTestId('pv-post')).toBeDisabled();
    }
    expect(screen.getByTestId('pv-post')).toBeEnabled();
    fireEvent.click(screen.getByTestId('pv-post'));
    const buttons = await screen.findAllByRole('button', { name: 'Back up and post' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(svc.postMigrationPackage).toHaveBeenCalledTimes(1));
    const decisions = (svc.postMigrationPackage.mock.calls[0] as any)[1];
    expect(decisions).toMatchObject({ acknowledgeBatchRebuild: true, acknowledgeNegativeStock: true, acknowledgeDuplicateBarcodes: true });
  });
});

describe('Migration package screen', () => {
  it('export: one button, available in every edition; it downloads the package', async () => {
    edition.cloud = true;
    ui(<MigrationExport />);
    fireEvent.click(screen.getByRole('button', { name: 'Export MyShop Migration Package' }));
    await waitFor(() => expect(svc.downloadMigrationPackage).toHaveBeenCalledTimes(1));
  });

  it('import is never offered in Cloud', () => {
    edition.cloud = true;
    const { container } = ui(<MigrationImport />);
    expect(container.querySelector('[data-testid="migration-import"]')).toBeNull();
    expect(svc.listMigrationPackages).not.toHaveBeenCalled();
  });

  it('PREVIEW shows what will happen and writes nothing: SKUs, pictures found/missing, quantity, value, batches; posting is offered', async () => {
    svc.previewMigrationPackage.mockResolvedValue({ stagingId: 's1', analysis: analysis() });
    ui(<MigrationImport />);
    pick();
    await screen.findByTestId('migration-preview');
    expect(screen.getByTestId('pv-create').textContent).toBe('7');
    expect(screen.getByTestId('pv-img-found').textContent).toBe('3');
    expect(screen.getByTestId('pv-img-missing').textContent).toBe('1 / 1');
    expect(screen.getByTestId('pv-qty').textContent).toBe('163');
    expect(screen.getByTestId('pv-value').textContent).toBe('48910');
    expect(svc.postMigrationPackage).not.toHaveBeenCalled();
    expect(screen.getByTestId('pv-post')).toBeEnabled();
  });

  it('a package that was already posted cannot be posted: the warning is prominent and the button is disabled', async () => {
    svc.previewMigrationPackage.mockResolvedValue({
      stagingId: 's1',
      analysis: analysis({ canPost: false, blocks: [{ code: 'PACKAGE_ALREADY_POSTED', severity: 'block', message: 'This package was already posted.' }], duplicate: { samePackage: { postedAt: '2026-10-13T09:00:00Z', backup: 'b.dump' }, sameContent: [] } }),
    });
    ui(<MigrationImport />);
    pick();
    await screen.findByText(/This package was already posted/, { selector: 'b' });
    expect(screen.getByTestId('pv-post')).toBeDisabled();
  });

  it('the same content under a new package id needs a ticked acknowledgement', async () => {
    svc.previewMigrationPackage.mockResolvedValue({ stagingId: 's1', analysis: analysis({ duplicate: { samePackage: null, sameContent: [{ packageId: 'older', postedAt: '2026-10-01T09:00:00Z' }] } }) });
    ui(<MigrationImport />);
    pick();
    await screen.findByTestId('migration-preview');
    expect(screen.getByTestId('pv-post')).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I have checked: post anyway/));
    expect(screen.getByTestId('pv-post')).toBeEnabled();
  });

  it('review lines block posting until every one has a decision; "exclude" is always possible, "import" only where the server allows it', async () => {
    const review = [
      { code: 'QTY_PRECISION', severity: 'review' as const, message: 'SOAP in MAIN has 3 decimals.', sku: 'SOAP', warehouse: 'MAIN', options: ['exclude' as const] },
      { code: 'INACTIVE_WITH_STOCK', severity: 'review' as const, message: 'OLD is inactive but has stock.', sku: 'OLD', warehouse: 'MAIN', options: ['import' as const, 'exclude' as const] },
    ];
    svc.previewMigrationPackage.mockResolvedValue({ stagingId: 's1', analysis: analysis({ review, needsDecisions: 2 }) });
    svc.postMigrationPackage.mockResolvedValue(result());
    ui(<MigrationImport />);
    pick();
    await screen.findByTestId('pv-review');
    expect(screen.getByTestId('pv-post')).toBeDisabled();
    expect(screen.getAllByRole('radio', { name: /import/ })).toHaveLength(1); // only the inactive item may be imported
    fireEvent.click(screen.getAllByRole('radio', { name: /import/ })[0]);
    expect(screen.getByTestId('pv-post')).toBeDisabled(); // the precision line is still undecided
    fireEvent.click(screen.getByRole('button', { name: /Exclude all that are still undecided/ }));
    expect(screen.getByTestId('pv-post')).toBeEnabled();
    fireEvent.click(screen.getByTestId('pv-post'));
    const confirmButtons = await screen.findAllByRole('button', { name: 'Back up and post' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]); // the one in the confirmation dialog
    await waitFor(() => expect(svc.postMigrationPackage).toHaveBeenCalledTimes(1));
    const [stagingId, decisions] = svc.postMigrationPackage.mock.calls[0] as any;
    expect(stagingId).toBe('s1');
    expect(decisions.skus).toMatchObject({ SOAP: { stock: 'exclude' }, OLD: { stock: 'import' } });
    expect(decisions.warehouses).toEqual({ MAIN: { mode: 'map', warehouseId: 'w1' } });
    await screen.findByTestId('migration-result');
    expect(screen.getByTestId('result-verdict').textContent).toBe('Migration PASS');
  });

  it('a failed posting says why and leaves the preview in place to correct', async () => {
    svc.previewMigrationPackage.mockResolvedValue({ stagingId: 's1', analysis: analysis() });
    svc.postMigrationPackage.mockRejectedValue({ error: 'A backup could not be made before posting, so nothing was changed: disk full.', status: 409, data: {} });
    ui(<MigrationImport />);
    pick();
    await screen.findByTestId('migration-preview');
    fireEvent.click(screen.getByTestId('pv-post'));
    const buttons = await screen.findAllByRole('button', { name: 'Back up and post' });
    fireEvent.click(buttons[buttons.length - 1]);
    await screen.findByText(/nothing was changed: disk full/);
    expect(screen.getByTestId('migration-preview')).toBeInTheDocument();
  });

  it('the history of posted packages is listed on this PC with its verdict', async () => {
    svc.listMigrationPackages.mockResolvedValue([{ package_id: 'p1', source_shop: 'Old Shop', posted_at: '2026-10-13T09:00:00Z', result: 'PASS', backup_filename: 'b.dump' }]);
    ui(<MigrationImport />);
    await screen.findByTestId('migration-history');
    expect(screen.getByTestId('migration-history').textContent).toMatch(/Old Shop.*PASS/);
  });
});

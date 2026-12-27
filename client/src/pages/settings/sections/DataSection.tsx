import React, { useRef, useState } from 'react';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { downloadTemplate, type DataType } from '../../../services/dataExportImport';
import { canImportData } from '../../../shared/settingsAccess';
import { Notice, SectionHeading, Unavailable } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';
import { exportKind, importKind, type DataKind, type ImportOutcome } from './dataTransfer';
import { MigrationExport, MigrationImport } from './MigrationTransfer';
import { PortableExport, PortableImport } from './PortableTransfer';

const IMPORTS: { kind: DataKind; label: string }[] = [
  { kind: 'skus', label: 'Excel — items' },
  { kind: 'inventory', label: 'Excel — stock counts' },
  { kind: 'bills', label: 'Excel — purchase bills' },
  { kind: 'payments', label: 'Excel — bill payments' },
];

const EMPTY: Record<DataKind, string> = { skus: 'items', inventory: 'stock records', bills: 'purchase bills', payments: 'bill payments' };

/** Prototype row 3; the Excel customers & opening khata import is WP-09. */
const CUSTOMERS = (
  <div className="grid gap-1">
    <Button variant="secondary" disabled>
      Excel — customers &amp; opening khata
    </Button>
    <Unavailable owner="WP-09">Not available yet. Add customers and their opening khata in Khata.</Unavailable>
  </div>
);

/**
 * Data import / export (prototype `s-*-data`). Owner decision Q1: the accountant exports ("Data export");
 * import stays owner-only in the UI and the API. Cloud keeps import for the owner (Q3).
 * The portable .zip export/import (WP-12) is in PortableTransfer; customers & opening khata (WP-09) are unavailable.
 * "Clear all transactions" is unavailable (decision 10): the server refuses it until a verified
 * backup, owner re-authentication, enforcement and an audit record exist.
 */
export default function DataSection({ label, role }: SectionProps) {
  const canImport = canImportData(role);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{
    kind: DataKind;
    outcome: ImportOutcome;
  } | null>(null);
  const inputs = useRef<Partial<Record<DataKind, HTMLInputElement | null>>>({});

  const onFile = async (kind: DataKind, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(`import:${kind}`);
    setResult(null);
    const outcome = await importKind(kind, file);
    setResult({ kind, outcome });
    setBusy(null);
    if (outcome.ok) toast.success(`Imported ${outcome.imported} row(s)`);
  };

  const onExport = async (kind: DataKind) => {
    setBusy(`export:${kind}`);
    try {
      const n = await exportKind(kind);
      if (n) toast.success(`Exported ${n} row${n === 1 ? '' : 's'}`);
      else toast.info(`Nothing to export yet: there are no ${EMPTY[kind]}.`);
    } catch (e: any) {
      toast.error(e?.message || 'Export failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="max-w-[820px]">
      <SectionHeading>{label}</SectionHeading>
      <div className="grid grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
        {canImport ? (
          <Card title="Import">
            <div className="grid gap-3">
              <PortableImport />
              <MigrationImport />
              {IMPORTS.map(({ kind, label: text }, i) => (
                <React.Fragment key={kind}>
                  {i === 1 && CUSTOMERS}
                  <div className="grid gap-1">
                    <input
                      ref={(el) => {
                        inputs.current[kind] = el;
                      }}
                      type="file"
                      accept=".xlsx,.xls"
                      className="sr-only"
                      aria-label={`Import ${text}`}
                      onChange={(e) => void onFile(kind, e)}
                    />
                    <Button variant="secondary" loading={busy === `import:${kind}`} disabled={!!busy} onClick={() => inputs.current[kind]?.click()}>
                      {text}
                    </Button>
                    <button
                      type="button"
                      className="justify-self-start text-caption text-brand hover:underline"
                      onClick={() => downloadTemplate(kind as DataType)}
                    >
                      Download the template
                    </button>
                    {result?.kind === kind && <ImportResult outcome={result.outcome} />}
                  </div>
                </React.Fragment>
              ))}
            </div>
          </Card>
        ) : (
          <Notice className="self-start min-[901px]:order-2">You can export the shop's data. Importing data is done by the owner.</Notice>
        )}
        <Card title="Export" className="self-start">
          <div className="grid gap-3">
            <PortableExport />
            {canImport && <MigrationExport />}
            {IMPORTS.map(({ kind, label: text }) => (
              <Button key={kind} variant="secondary" loading={busy === `export:${kind}`} disabled={!!busy} onClick={() => void onExport(kind)}>
                {text}
              </Button>
            ))}
          </div>
        </Card>
        {canImport && (
          <div className="rounded-sm border border-danger px-3.5 py-3 min-[901px]:col-span-2">
            <b className="text-sm">Clear all transactions</b>
            <div className="text-xs text-fg-muted">
              Keeps items, pictures, customers and settings. Requires typing the shop name and the owner password.
            </div>
            <Button variant="danger" size="sm" className="mt-2" disabled>
              Clear…
            </Button>
            <Unavailable owner="WP-12 / WP-17" className="mt-1 block">
              Switched off to protect your records. Clearing all transactions is not available in this version.
            </Unavailable>
          </div>
        )}
      </div>
    </div>
  );
}

function ImportResult({ outcome }: { outcome: ImportOutcome }) {
  if (outcome.ok)
    return (
      <Notice tone="ok">
        Imported {outcome.imported} row(s).
        {outcome.created.length > 0 && <> Categories created: {outcome.created.join(', ')}.</>}
        {outcome.warnings.slice(0, 10).map((w, i) => (
          <div key={i}>
            Row {w.row}: {w.message}
          </div>
        ))}
      </Notice>
    );
  return (
    <Notice tone="warn">
      <b>Correct these rows and import again</b>
      <ul className="mt-1 max-h-32 overflow-y-auto">
        {outcome.errors.map((err, i) => (
          <li key={i}>
            {err.row > 0 ? `Row ${err.row}` : 'File'}: {err.field ? `[${err.field}] ` : ''}
            {err.message}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

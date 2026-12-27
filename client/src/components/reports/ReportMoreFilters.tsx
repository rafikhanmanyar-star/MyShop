/**
 * "More filters" for reports that read them (the executive dashboard): warehouse, customer, supplier, category, brand,
 * product, payment method, status, search, and saved filter presets. Same fields and calls as the earlier filter panel.
 */
import React, { useState } from 'react';
import Input from '../ui/Input';
import Select from '../ui/Select';
import Button from '../ui/Button';
import CategoryPicker from '../categories/CategoryPicker';
import type { ReportFilterState } from '../../types/reports';

export interface ReportMoreFiltersProps {
  filters: ReportFilterState;
  setFilters: React.Dispatch<React.SetStateAction<ReportFilterState>>;
  commitFiltersToUrl: (full: ReportFilterState) => void;
  setSearchDebounced: (q: string) => void;
  warehouses: { id: string; name: string }[];
  brands: { id: string; name: string }[];
  onSavePreset: (name: string) => Promise<void>;
  onLoadPresets: () => Promise<{ id: string; name: string }[]>;
  onApplyPreset: (id: string) => Promise<ReportFilterState | null>;
}

export default function ReportMoreFilters({
  filters,
  setFilters,
  commitFiltersToUrl,
  setSearchDebounced,
  warehouses,
  brands,
  onSavePreset,
  onLoadPresets,
  onApplyPreset,
}: ReportMoreFiltersProps) {
  const [presetName, setPresetName] = useState('');
  const [presetList, setPresetList] = useState<{ id: string; name: string }[] | null>(null);
  const set = (k: keyof ReportFilterState) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setFilters((prev) => ({ ...prev, [k]: e.target.value }));

  return (
    <div className="mt-3 border-t border-border pt-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
        <Select label="Warehouse" value={filters.warehouseId} onChange={set('warehouseId')}>
          <option value="">All warehouses</option>
          {warehouses.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </Select>
        <Input label="Customer ID" compact placeholder="Optional" value={filters.customerId} onChange={set('customerId')} />
        <Input label="Supplier ID" compact placeholder="Optional" value={filters.supplierId} onChange={set('supplierId')} />
        <div>
          <label htmlFor="report-filter-category" className="label mb-1.5 block">
            Category
          </label>
          <CategoryPicker
            id="report-filter-category"
            mode="filter"
            className="pr-7"
            showOn="reports"
            includeUncategorised={false}
            value={filters.categoryId}
            onChange={(v) => setFilters((prev) => ({ ...prev, categoryId: v }))}
          />
        </div>
        <Select label="Brand" value={filters.brandId} onChange={set('brandId')}>
          <option value="">All brands</option>
          {brands.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
        <Input label="Product ID" compact value={filters.productId} onChange={set('productId')} />
        <Select label="Payment method" value={filters.paymentMethod} onChange={set('paymentMethod')}>
          <option value="">Any</option>
          <option value="Cash">Cash</option>
          <option value="Card">Card</option>
          <option value="Bank">Bank</option>
        </Select>
        <Select label="Status" value={filters.status} onChange={set('status')}>
          <option value="all">Any</option>
          <option value="Completed">Completed</option>
          <option value="Void">Void</option>
        </Select>
        <Input label="Search" compact placeholder="Item code, memo, reference…" value={filters.search} onChange={(e) => setSearchDebounced(e.target.value)} />
      </div>

      <div className="mt-3 flex flex-wrap items-end gap-2">
        <Input label="Save these filters as" compact className="min-w-[200px] max-w-xs" placeholder="Name" value={presetName} onChange={(e) => setPresetName(e.target.value)} />
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={!presetName.trim()}
          onClick={async () => {
            await onSavePreset(presetName.trim());
            setPresetName('');
          }}
        >
          Save
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={async () => setPresetList(presetList ? null : await onLoadPresets())}>
          {presetList ? 'Hide saved filters' : 'Saved filters…'}
        </Button>
        {presetList && (
          <Select
            hideIcon
            aria-label="Saved filters"
            className="max-w-xs"
            value=""
            onChange={async (e) => {
              const id = e.target.value;
              if (!id) return;
              const loaded = await onApplyPreset(id);
              if (loaded) commitFiltersToUrl(loaded);
            }}
          >
            <option value="">Choose saved filters…</option>
            {presetList.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
      </div>
    </div>
  );
}

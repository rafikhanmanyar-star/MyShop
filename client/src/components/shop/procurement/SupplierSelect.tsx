import React, { useRef } from 'react';
import { UserPlus } from 'lucide-react';
import { useClickOutside } from '../../../hooks/useClickOutside';

export type VendorOption = {
  id: string;
  name: string;
  company_name?: string;
  companyName?: string;
  /** Shown as a sublabel on purchase bill list (e.g. category / segment). */
  description?: string;
};

function vendorLabel(v: VendorOption): string {
  const co = v.company_name ?? v.companyName;
  return co ? `${v.name} (${co})` : v.name;
}

export interface SupplierSelectProps {
  vendors: VendorOption[];
  supplierId: string;
  vendorSearch: string;
  vendorDisplayName: string;
  vendorDropdownOpen: boolean;
  disabled?: boolean;
  loadingData?: boolean;
  onVendorSearchChange: (q: string) => void;
  onOpenChange: (open: boolean) => void;
  onSelect: (v: VendorOption) => void;
  onAddSupplier: () => void;
  /** When true, blur does not clear typed search (e.g. while add-vendor modal is open). */
  preserveSearchOnBlur?: boolean;
}

export default function SupplierSelect({
  vendors,
  supplierId,
  vendorSearch,
  vendorDisplayName,
  vendorDropdownOpen,
  disabled,
  loadingData,
  onVendorSearchChange,
  onOpenChange,
  onSelect,
  onAddSupplier,
  preserveSearchOnBlur = false,
}: SupplierSelectProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  useClickOutside(containerRef, () => onOpenChange(false), vendorDropdownOpen && !disabled);

  const filtered = vendors.filter(
    (v) =>
      !vendorSearch ||
      v.name.toLowerCase().includes(vendorSearch.toLowerCase()) ||
      (v.company_name ?? v.companyName ?? '').toLowerCase().includes(vendorSearch.toLowerCase())
  );

  const inputValue = vendorDropdownOpen ? vendorSearch : vendorDisplayName || vendorSearch;

  return (
    <div ref={containerRef} className="relative flex flex-col gap-1">
      <div className="flex items-end justify-between gap-2">
        <label className="text-caption font-medium text-fg-muted">Supplier *</label>
        <button
          type="button"
          onClick={() => {
            onAddSupplier();
            onOpenChange(false);
          }}
          disabled={disabled}
          className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-caption font-semibold text-brand hover:bg-brand-soft disabled:opacity-50"
        >
          <UserPlus className="h-3.5 w-3.5" />
          New supplier
        </button>
      </div>
      <input
        type="text"
        value={inputValue}
        autoComplete="off"
        onChange={(e) => {
          if (disabled) return;
          onVendorSearchChange(e.target.value);
          onOpenChange(true);
        }}
        onClick={() => !disabled && onOpenChange(true)}
        onKeyDown={(e) => {
          if (disabled) return;
          if (!vendorDropdownOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            onOpenChange(true);
          }
        }}
        onBlur={(e) => {
          if (containerRef.current?.contains(e.relatedTarget as Node)) return;
          onOpenChange(false);
          if (!preserveSearchOnBlur && !supplierId && vendorSearch !== vendorDisplayName) {
            onVendorSearchChange('');
          }
          if (supplierId && !vendorSearch) onVendorSearchChange(vendorDisplayName);
        }}
        placeholder="Search supplier…"
        aria-label="Supplier"
        readOnly={disabled}
        className={`input h-9 read-only:bg-surface-2 disabled:cursor-not-allowed ${
          disabled ? '' : ''
        }`}
      />
      {vendorDropdownOpen && !disabled && (
        <ul className="absolute z-30 mt-1 max-h-56 w-full overflow-y-auto rounded-lg border border-border bg-surface-1 py-1 shadow-card custom-scrollbar">
          {filtered.length === 0 ? (
            <li className="px-3 py-2.5 text-sm text-fg-muted">
              {vendorSearch ? `No supplier matching "${vendorSearch}"` : 'Type to search'}
            </li>
          ) : (
            filtered.slice(0, 20).map((v) => (
              <li key={v.id}>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onSelect(v)}
                  className="w-full border-b border-border px-3 py-2 text-left text-sm text-fg last:border-0 hover:bg-surface-2"
                >
                  {vendorLabel(v)}
                </button>
              </li>
            ))
          )}
          <li className="border-t border-border">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onAddSupplier();
                onOpenChange(false);
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-semibold text-brand hover:bg-brand-soft"
            >
              <UserPlus className="h-4 w-4 shrink-0" />
              New supplier…
            </button>
          </li>
        </ul>
      )}
      {!loadingData && vendors.length === 0 && (
        <p className="text-caption text-warning">No suppliers yet. Add one with New supplier.</p>
      )}
    </div>
  );
}

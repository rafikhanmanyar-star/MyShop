import React, { useState } from 'react';

export const PRINTER_PRESETS = ['EPSON TM-T88VI', 'EPSON TM-T20II', 'Star TSP143III', 'XP-80C'] as const;

/**
 * Receipt printer name (today stored per shop in `pos_settings.default_printer_name`). Printer
 * discovery on this PC arrives with WP-11; until then: a preset, the system default or a typed name.
 */
export default function PrinterSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (name: string) => void;
  disabled?: boolean;
}) {
  const known = (PRINTER_PRESETS as readonly string[]).includes(value);
  const [custom, setCustom] = useState(!!value && !known);
  const selectValue = custom ? '__custom__' : known ? value : '';
  return (
    <div className="flex flex-col gap-2">
      <select
        id={id}
        className="input"
        value={selectValue}
        disabled={disabled}
        onChange={(e) => {
          const v = e.target.value;
          setCustom(v === '__custom__');
          onChange(v === '__custom__' ? '' : v);
        }}
      >
        <option value="">System default printer</option>
        {PRINTER_PRESETS.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
        <option value="__custom__">Other (type the name)…</option>
      </select>
      {custom && (
        <input
          aria-label="Printer name as shown in Windows"
          className="input"
          placeholder="Printer name as shown in Windows"
          value={value}
          readOnly={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

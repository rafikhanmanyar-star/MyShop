import React from 'react';

/**
 * NumberInput — right-aligned tabular figures, no spinner, no mouse-wheel change
 * (the global `installSuppressNumberInputWheel` guard applies to every type="number").
 *
 *   <NumberInput label="Qty" value={qty} onChange={(e) => setQty(e.target.value)} min={0} />
 */
export interface NumberInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  label?: string;
  hint?: string;
  error?: string;
  prefix?: string;
}

const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(function NumberInput(
  { label, hint, error, prefix, id, className = '', inputMode = 'decimal', ...props },
  ref
) {
  const autoId = React.useId();
  const inputId = id ?? autoId;
  const hintId = hint || error ? `${inputId}-hint` : undefined;
  return (
    <div className="flex flex-col gap-1">
      {label && (
        <label htmlFor={inputId} className="text-sm font-medium text-fg">
          {label}
        </label>
      )}
      <div className="relative">
        {prefix && (
          <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-fg-subtle">
            {prefix}
          </span>
        )}
        <input
          ref={ref}
          id={inputId}
          type="number"
          inputMode={inputMode}
          aria-invalid={error ? true : undefined}
          aria-describedby={hintId}
          className={`input num text-right [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none ${
            prefix ? 'pl-12' : ''
          } ${error ? 'border-danger' : ''} ${className}`}
          {...props}
        />
      </div>
      {(error || hint) && (
        <p id={hintId} className={`text-xs ${error ? 'text-danger' : 'text-fg-muted'}`}>
          {error ?? hint}
        </p>
      )}
    </div>
  );
});

export default NumberInput;

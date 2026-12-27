import React, { useState } from 'react';
import NumberInput, { type NumberInputProps } from './NumberInput';

/**
 * MoneyInput — currency prefix, value kept as a string (no float drift while typing),
 * normalised to 2 decimals on blur.
 *
 *   <MoneyInput label="Amount" value={amount} onValueChange={setAmount} currency="PKR" />
 */
export interface MoneyInputProps extends Omit<NumberInputProps, 'value' | 'onChange' | 'prefix'> {
  value: string;
  onValueChange: (value: string) => void;
  currency?: string;
}

/**
 * "12.5" → "12.50"; "" stays ""; invalid input → "". Rounds half away from zero at 2 dp on the
 * decimal string itself (so "1.005" → "1.01"; binary floats would give 1.00).
 */
export function normaliseMoney(raw: string): string {
  const trimmed = raw.trim();
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(trimmed);
  if (!m || (m[2] === '' && !m[3])) return '';
  const negative = m[1] === '-';
  const digits = `${m[2] || '0'}${(m[3] ?? '').padEnd(3, '0').slice(0, 3)}`; // integer part + 3 decimals
  let cents = BigInt(digits.slice(0, -1));
  if (Number(digits.slice(-1)) >= 5) cents += 1n;
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, '0');
  const out = `${whole}.${frac}`;
  return negative && cents !== 0n ? `-${out}` : out;
}

export default function MoneyInput({ value, onValueChange, currency = 'PKR', onBlur, step = '0.01', ...props }: MoneyInputProps) {
  const [focused, setFocused] = useState(false);
  return (
    <NumberInput
      {...props}
      prefix={currency}
      step={step}
      value={focused ? value : normaliseMoney(value)}
      onChange={(e) => onValueChange(e.target.value)}
      onFocus={(e) => {
        setFocused(true);
        props.onFocus?.(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onValueChange(normaliseMoney(value));
        onBlur?.(e);
      }}
    />
  );
}

import React from 'react';

/**
 * Badge — status label. `tone`: brand | ok | warn | bad | info | muted.
 * Legacy `variant` (default | success | warning | destructive | outline) still works.
 *
 *   <Badge tone="warn">Due in 3 days</Badge>
 */
export type BadgeTone = 'brand' | 'ok' | 'warn' | 'bad' | 'info' | 'muted';
export type BadgeVariant = 'default' | 'success' | 'warning' | 'destructive' | 'outline';

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  variant?: BadgeVariant;
}

const toneClass: Record<BadgeTone, string> = {
  brand: 'bg-brand-soft text-brand-soft-fg',
  ok: 'bg-success-soft text-success',
  warn: 'bg-warning-soft text-warning',
  bad: 'bg-danger-soft text-danger',
  info: 'bg-info-soft text-info',
  muted: 'bg-surface-3 text-fg-muted',
};

const legacyTone: Record<BadgeVariant, BadgeTone> = {
  default: 'muted',
  success: 'ok',
  warning: 'warn',
  destructive: 'bad',
  outline: 'muted',
};

export default function Badge({ tone, variant = 'default', className = '', children, ...props }: BadgeProps) {
  const t = tone ?? legacyTone[variant];
  const outline = !tone && variant === 'outline' ? 'border border-border bg-transparent' : '';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 text-tiny font-semibold ${toneClass[t]} ${outline} ${className}`}
      {...props}
    >
      {children}
    </span>
  );
}

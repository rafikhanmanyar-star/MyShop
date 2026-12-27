import React from 'react';

/**
 * Button — `variant`: primary | secondary | ghost | danger | ok (legacy `outline` = secondary);
 * `size`: sm | md | lg | xl (56 px, POS) | icon (legacy `default` = md). `kbd` shows a key hint.
 *
 *   <Button variant="primary" size="lg" kbd="F12" loading={saving}>Complete</Button>
 */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'ok' | 'outline';
export type ButtonSize = 'sm' | 'md' | 'lg' | 'xl' | 'icon' | 'default';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  kbd?: string;
}

const base =
  'inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap font-semibold transition-colors duration-150 ' +
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand ' +
  'disabled:cursor-not-allowed disabled:opacity-45';

const sizes: Record<Exclude<ButtonSize, 'default'>, string> = {
  // prototype v11: .btn.sm 5/10 · 12px · r8 | .btn 8/14 · 13px · r10 | .lg 10/16 · 14px | .xl 16/18 · 16px · r14 (56 px)
  sm: 'rounded-sm px-2.5 py-[5px] text-xs max-sm:min-h-11',
  md: 'rounded-md px-3.5 py-2 text-sm max-sm:min-h-11',
  lg: 'rounded-md px-4 py-2.5 text-base',
  xl: 'min-h-14 rounded-lg px-[18px] py-4 text-lg',
  icon: 'size-9 rounded-md p-0 max-sm:size-11',
};

const variants: Record<Exclude<ButtonVariant, 'outline'>, string> = {
  primary: 'border border-brand bg-brand text-brand-fg shadow-brand hover:bg-brand-hover',
  secondary: 'border border-border-strong bg-surface-1 text-fg shadow-btn hover:bg-surface-2',
  ghost: 'border border-transparent bg-transparent text-fg-muted hover:bg-surface-3 hover:text-fg',
  danger: 'border border-danger bg-danger text-white shadow-btn hover:opacity-90 dark:text-bg',
  ok: 'border border-success bg-success text-white shadow-ok hover:opacity-90 dark:text-bg',
};

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { children, className = '', variant = 'primary', size = 'md', loading = false, kbd, disabled, type, ...props },
  ref
) {
  const v = variant === 'outline' ? 'secondary' : variant;
  const s = size === 'default' ? 'md' : size;
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`${base} ${sizes[s]} ${variants[v]} ${className}`}
      {...props}
    >
      {loading && (
        <span aria-hidden className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
      )}
      {children}
      {kbd && (
        <kbd className="!rounded-[4px] !border-current !bg-transparent !text-current opacity-80">{kbd}</kbd>
      )}
    </button>
  );
});

export default Button;

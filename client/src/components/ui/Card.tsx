import React, { ReactNode } from 'react';

/**
 * Card — 14 px surface. Optional header: `title`, `subtitle`, `actions` (right side).
 *
 *   <Card title="Low stock" actions={<Button size="sm">Create PO</Button>} padding="none">…</Card>
 */
interface CardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  children?: ReactNode;
  padding?: 'none' | 'sm' | 'md' | 'lg';
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}

const paddingClass = {
  none: '',
  sm: 'p-4',
  md: 'p-5',
  lg: 'p-6',
};

const Card: React.FC<CardProps> = ({ children, className = '', padding = 'md', title, subtitle, actions, ...props }) => {
  const hasHeader = title != null || actions != null;
  return (
    <div className={`card transition-shadow duration-200 hover:shadow-soft ${hasHeader ? '' : paddingClass[padding]} ${className}`} {...props}>
      {hasHeader ? (
        <>
          <div className="flex items-center justify-between gap-2.5 border-b border-border px-4 py-3">
            <div className="min-w-0">
              {title != null && <h3 className="text-ui font-semibold text-fg">{title}</h3>}
              {subtitle != null && <p className="text-xs text-fg-muted">{subtitle}</p>}
            </div>
            {actions != null && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
          </div>
          <div className={padding === 'md' ? 'p-4' : paddingClass[padding]}>{children}</div>
        </>
      ) : (
        children
      )}
    </div>
  );
};

export default Card;

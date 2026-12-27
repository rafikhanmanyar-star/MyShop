import React from 'react';

/**
 * EmptyState — shown when a list or panel has nothing yet.
 *
 *   <EmptyState icon={<Receipt />} title="No expenses this month" action={<Button>Add expense</Button>} />
 */
export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}

export default function EmptyState({ icon, title, description, action, className = '' }: EmptyStateProps) {
  return (
    <div className={`flex flex-col items-center justify-center gap-2 p-[30px] text-center text-fg-subtle ${className}`}>
      {icon && <div className="mb-1 text-fg-decor [&_svg]:size-8" aria-hidden>{icon}</div>}
      <p className="text-base font-semibold text-fg">{title}</p>
      {description && <p className="max-w-sm text-sm text-fg-muted">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

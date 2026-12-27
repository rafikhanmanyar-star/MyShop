import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import CorrectionDialog from '../../corrections/CorrectionDialog';
import type { CorrectionEntity } from '../../../services/correctionsApi';

type Target = { entity: 'sale' | 'sales_return'; id: string };

/**
 * Sale and return corrections on Sales & Returns (prototype `c-simple-admin-sale-reverse`,
 * `c-network-admin-sale-return`, `c-network-admin-return-reverse`). Reverse only: Edit is shown unavailable
 * with its reason. "Partial return instead" opens the return form with the sale selected. A blocking message
 * that names documents (a sale's active returns) opens each of them here. `?correct=sale:<id>` or
 * `?correct=sales_return:<id>` (from Accounting's "Open source document") opens the dialog on arrival.
 */
export function useSaleCorrection(onDone: () => void) {
  const navigate = useNavigate();
  const [target, setTarget] = useState<Target | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    const c = searchParams.get('correct');
    if (!c) return;
    const [entity, id] = c.split(':');
    if ((entity === 'sale' || entity === 'sales_return') && id) setTarget({ entity, id });
    searchParams.delete('correct');
    setSearchParams(searchParams, { replace: true });
  }, [searchParams, setSearchParams]);

  const open = useCallback((entity: Target['entity'], id: string) => setTarget({ entity, id }), []);

  const dialog = target ? (
    <CorrectionDialog
      key={`${target.entity}:${target.id}`}
      open
      entity={target.entity}
      id={target.id}
      initialAction="reverse"
      onPartialReturn={(saleRef) => navigate('/sales-returns/new', { state: { prefillInvoice: saleRef } })}
      onOpenLinked={(entity: CorrectionEntity, id: string) => {
        if (entity === 'sale' || entity === 'sales_return') setTarget({ entity, id });
      }}
      onClose={() => setTarget(null)}
      onDone={() => onDone()}
    />
  ) : null;

  return { open, dialog };
}

/**
 * The POS page (all editions): WP-08 Option B screen. The previous three-column screen is kept for reference in
 * `pos/POSSalesContentLegacy.tsx` until the Option B walk-through is accepted, then removed.
 */
import React, { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { perfMark } from '../../utils/perfTrace';
import { usePOS } from '../../context/POSContext';
import PosScreen from './pos/optionB/PosScreen';
import './pos/POSStyles.css';

const POSSalesContent: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { setSearchQuery, setIsSalesHistoryModalOpen } = usePOS();

  useEffect(() => {
    perfMark('pos:page-mount');
    return () => perfMark('pos:page-unmount');
  }, []);

  /** Open the sales history on a specific receipt (e.g. from the Khata ledger). */
  useEffect(() => {
    const st = location.state as { openSaleInvoice?: string } | null | undefined;
    const inv = st?.openSaleInvoice?.trim();
    if (!inv) return;
    setSearchQuery(inv);
    setIsSalesHistoryModalOpen(true);
    navigate(location.pathname, { replace: true, state: null });
  }, [location.state, location.pathname, navigate, setSearchQuery, setIsSalesHistoryModalOpen]);

  /** Cloud voice orders: after the sale is linked, continue in the Order Center. */
  useEffect(() => {
    const onVoiceLinked = (e: Event) => {
      const mobileOrderId = (e as CustomEvent<{ mobileOrderId?: string }>).detail?.mobileOrderId;
      if (mobileOrderId) navigate(`/order-center?order=${encodeURIComponent(mobileOrderId)}&kind=cart`);
    };
    window.addEventListener('myshop:voice-invoice-linked', onVoiceLinked);
    return () => window.removeEventListener('myshop:voice-invoice-linked', onVoiceLinked);
  }, [navigate]);

  const voiceHint = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('myshop_pending_voice_order_id') : null;
  return (
    <div className="pos-page-root flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden">
      {voiceHint && (
        <div className="mx-3 mt-2 rounded-lg border border-info bg-info-soft px-4 py-2 text-sm text-info">
          <strong>Voice order:</strong> {sessionStorage.getItem('myshop_pending_voice_order_notes') || 'add items from the transcript'}
        </div>
      )}
      <PosScreen />
    </div>
  );
};

export default POSSalesContent;

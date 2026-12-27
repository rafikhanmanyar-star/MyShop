import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { hasFeature } from '../../config/edition';
import { CORRECTIONS_CHANGED_EVENT, correctionsApi } from '../../services/correctionsApi';

/**
 * Top-bar chip (plan §R.6): owners/accountants see how many corrections wait for their approval;
 * a cashier sees how many of their own requests are still waiting. Hidden at zero. Refreshes every 30 s.
 */
export default function CorrectionsChip() {
  const { user, isAuthenticated } = useAuth();
  const [n, setN] = useState(0);
  const enabled = isAuthenticated && hasFeature('corrections');
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = () =>
      correctionsApi
        .requestCount()
        .then((r) => live && setN(r.waiting))
        .catch(() => undefined);
    void load();
    const t = window.setInterval(load, 30_000);
    window.addEventListener(CORRECTIONS_CHANGED_EVENT, load);
    return () => {
      live = false;
      window.clearInterval(t);
      window.removeEventListener(CORRECTIONS_CHANGED_EVENT, load);
    };
  }, [enabled]);
  if (!enabled || n <= 0) return null;
  const cashier = user?.role === 'pos_cashier';
  return (
    <Link
      to="/approvals"
      className="shrink-0 rounded-full bg-warning-soft px-3 py-1 text-meta font-semibold text-warning hover:underline"
      title={cashier ? 'Your corrections waiting for approval' : 'Corrections waiting for your approval'}
    >
      {cashier ? `My requests · ${n} waiting` : `${n} waiting for approval`}
    </Link>
  );
}

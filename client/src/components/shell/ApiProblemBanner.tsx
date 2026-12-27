import React, { useEffect, useState } from 'react';
import { API_PROBLEM_EVENT, type ApiProblem } from '../../services/contextEvents';

const TEXT: Record<ApiProblem['kind'], { title: string; text: string }> = {
  'invalid-branch': {
    title: 'MyShop could not load your shop data',
    text: 'This computer is using a branch that is no longer part of the shop, and MyShop could not choose a valid one by itself. Your data is safe. Reload; if this stays, sign out and sign in again, or ask for support.',
  },
  'wrong-shop': {
    title: 'This sign-in belongs to a different shop',
    text: 'The saved sign-in does not match the shop on this computer. Sign out and sign in again.',
  },
};

/**
 * A request the service REJECTED for a context reason must never look like "no data". This banner says so, in words, until the screen is reloaded
 * (reloading repeats the repair). Distinct from the "service not reachable" banner, which covers an unavailable service.
 */
export default function ApiProblemBanner() {
  const [problem, setProblem] = useState<ApiProblem | null>(null);
  useEffect(() => {
    const on = (e: Event) => setProblem((e as CustomEvent<ApiProblem>).detail);
    window.addEventListener(API_PROBLEM_EVENT, on);
    return () => window.removeEventListener(API_PROBLEM_EVENT, on);
  }, []);
  if (!problem) return null;
  const t = TEXT[problem.kind];
  return (
    <div role="alert" data-testid="api-problem-banner" className="flex shrink-0 flex-wrap items-center gap-3 bg-danger px-4 py-2 text-sm text-white dark:text-bg">
      <span><b>{t.title}.</b> {t.text}</span>
      <button type="button" className="ml-auto rounded-md border border-white/60 px-2.5 py-1 text-xs font-semibold" onClick={() => window.location.reload()}>Reload</button>
    </div>
  );
}

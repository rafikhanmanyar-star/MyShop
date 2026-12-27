/**
 * Unsaved-changes guard for programmatic navigation (command palette, shortcuts). The app uses
 * BrowserRouter/HashRouter, not a data router, so `useBlocker` is unavailable; link clicks are
 * intercepted by SettingsLayout and programmatic callers ask `confirmLeave()` first.
 */
type Guard = () => Promise<boolean>;
let guard: Guard | null = null;

export function setLeaveGuard(next: Guard): () => void {
  guard = next;
  return () => {
    if (guard === next) guard = null;
  };
}

/** Resolves true when navigation may continue (nothing unsaved, or the user chose to leave). */
export function confirmLeave(): Promise<boolean> {
  return guard ? guard() : Promise.resolve(true);
}

/** Router path an in-app link points at, for both BrowserRouter and HashRouter (`#/x`). */
export function routerPathOf(anchor: HTMLAnchorElement): string | null {
  const href = anchor.getAttribute('href');
  if (!href || anchor.target === '_blank' || anchor.hasAttribute('download')) return null;
  let url: URL;
  try {
    url = new URL(anchor.href, window.location.href);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin) return null;
  if (url.hash.startsWith('#/')) return url.hash.slice(1);
  if (href.startsWith('#')) return null;
  return url.pathname + url.search;
}

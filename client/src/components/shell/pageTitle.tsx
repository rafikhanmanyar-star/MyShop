import React, { createContext, useContext, useEffect, useState } from 'react';

/** Lets a page replace the nav-derived top-bar title (e.g. "Return RV-12"). Cleared on unmount. */
const Ctx = createContext<{ title: string | null; setTitle: (t: string | null) => void } | null>(null);

export function PageTitleProvider({ children }: { children: React.ReactNode }) {
  const [title, setTitle] = useState<string | null>(null);
  return <Ctx.Provider value={{ title, setTitle }}>{children}</Ctx.Provider>;
}

export function usePageTitleOverride(): string | null {
  return useContext(Ctx)?.title ?? null;
}

export function useSetPageTitle(title: string | null | undefined) {
  const ctx = useContext(Ctx);
  const setTitle = ctx?.setTitle;
  useEffect(() => {
    if (!setTitle || !title) return;
    setTitle(title);
    return () => setTitle(null);
  }, [setTitle, title]);
}

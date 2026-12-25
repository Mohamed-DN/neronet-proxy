import { createContext, useContext, useMemo, useState } from 'react';

/**
 * The one piece of state that belongs to the shell rather than to a page: the enrolment dialog is opened from the
 * header and from the pages, so it outlives any one route. Everything else a page needs, it fetches.
 */

export interface ShellValue {
  enrollOpen: boolean;
  openEnroll: () => void;
  closeEnroll: () => void;
}

const ShellContext = createContext<ShellValue | null>(null);

export function ShellProvider({ children }: { children: React.ReactNode }) {
  const [enrollOpen, setEnrollOpen] = useState(false);
  const value = useMemo<ShellValue>(
    () => ({ enrollOpen, openEnroll: () => setEnrollOpen(true), closeEnroll: () => setEnrollOpen(false) }),
    [enrollOpen]
  );

  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

export function useShell(): ShellValue {
  const ctx = useContext(ShellContext);
  if (!ctx) {
    throw new Error('useShell must be used within a ShellProvider');
  }
  return ctx;
}

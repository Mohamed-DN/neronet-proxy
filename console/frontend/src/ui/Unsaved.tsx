import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

/** What would be lost now, by whoever says so: a change that waits for its button, or work that this page does. */
const held = new Map<symbol, 'change' | 'running'>();

/** Null when the page can be left without a question. */
export function atStake(): 'change' | 'running' | null {
  const all = [...held.values()];
  return all.includes('running') ? 'running' : (all[0] ?? null);
}
/** Once somebody said that it may be lost. */
export const letGo = () => held.clear();

// The browser asks in its own words when the tab closes.
const ask = (event: BeforeUnloadEvent) => {
  if (atStake()) event.preventDefault();
};

export interface UnsavedProps {
  when: boolean;
  /** What waits to be saved, by its label. Left out for work that would stop: that is seen anyway. */
  what?: string;
}

/** Stands beside "Save": says what waits for it, and has whoever leaves the page asked first (routes/LeaveGuard.tsx). */
export function Unsaved({ when, what }: UnsavedProps) {
  const { t } = useTranslation('ui');
  const kind = what === undefined ? 'running' : 'change';
  useEffect(() => {
    if (!when) return;
    const key = Symbol();
    held.set(key, kind);
    window.addEventListener('beforeunload', ask);
    return () => {
      held.delete(key);
      if (held.size === 0) window.removeEventListener('beforeunload', ask);
    };
  }, [when, kind]);
  return when && what ? <p className="text-body text-ink-muted">{t('unsaved.what', { what })}</p> : null;
}

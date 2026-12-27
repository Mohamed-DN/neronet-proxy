import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';

import type { PastState } from '../../../services/types';
import { keptMinute, readAt, writeAt } from './pastModel';

/**
 * The moment of the past the map shows (ADR 0094), or null for the present. It stands in the address, so it can be sent
 * to somebody and the browser's back button leaves it. The slider is ahead of the address: Safari refuses more than a
 * hundred new addresses in half a minute.
 */
export function usePast() {
  const [params, setParams] = useSearchParams();
  const text = params.get('at');
  const asked = readAt(text);
  const [held, setHeld] = useState<number | null>(null);
  const [states, setStates] = useState<ReadonlyMap<string, PastState> | null>(null);

  const write = (at: number | null, replace: boolean) =>
    setParams(
      (before) => {
        const after = new URLSearchParams(before);
        if (at === null) after.delete('at');
        else after.set('at', writeAt(at));
        return after;
      },
      { replace }
    );

  useEffect(() => {
    if (held === null) return;
    if (asked === null || writeAt(held) === text) {
      setHeld(null);
      return;
    }
    const timer = window.setTimeout(() => write(held, true), 300);
    return () => window.clearTimeout(timer);
    // `write` is new at every drawing and does the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [held, asked, text]);

  return {
    at: asked === null ? null : keptMinute(held ?? asked, Date.now()),
    /** Null until they are read: then nothing is known of any device. */
    states,
    setStates,
    open: () => write(Date.now(), false),
    move: setHeld,
    close: () => write(null, false)
  };
}

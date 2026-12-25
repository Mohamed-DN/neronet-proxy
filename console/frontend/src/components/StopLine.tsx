import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { ROUTES, type RouteId } from '../routes/paths';
import { cn } from '../ui';

export interface StopLineProps {
  /** The pages, in the order of the line. */
  stops: readonly RouteId[];
  hereId: RouteId | null;
  /** Names the landmark. */
  label: string;
  counts?: Partial<Record<RouteId, number>>;
  alerts?: Partial<Record<RouteId, number>>;
}

/**
 * The pages of a group as stops on one line. The line comes in from the edge of
 * the band and ends at the last stop; the page you are on is the filled stop.
 * The circle is decoration: `aria-current` and the weight of the name say it too.
 */
export function StopLine({ stops, hereId, label, counts = {}, alerts = {} }: StopLineProps) {
  const { t } = useTranslation('chrome');
  const list = useRef<HTMLOListElement>(null);

  // On a narrow screen the line scrolls sideways: bring the current stop into view.
  useEffect(() => {
    const scroller = list.current;
    const stop = scroller?.querySelector<HTMLElement>('[aria-current="page"]')?.parentElement;
    if (scroller && stop) scroller.scrollLeft = Math.max(0, stop.offsetLeft - 48);
  }, [hereId]);

  return (
    <nav aria-label={label} className="-mx-1 min-w-0">
      <ol ref={list} className="stop-line relative flex overflow-x-auto px-1">
        {stops.map((id, index) => {
          const here = id === hereId;
          const count = counts[id];
          const alert = alerts[id] ?? 0;
          return (
            <li key={id} className="group/stop relative shrink-0">
              {/* The stretch of line that leads to the next stop, and the one that comes in from the edge. */}
              {index < stops.length - 1 && (
                <span aria-hidden="true" className="absolute left-2 right-0 top-[17px] h-1 bg-ink" />
              )}
              {index > 0 && <span aria-hidden="true" className="absolute left-0 top-[17px] h-1 w-2 bg-ink" />}
              <Link
                to={ROUTES[id]}
                aria-current={here ? 'page' : undefined}
                className={cn(
                  'relative flex min-h-14 flex-col items-start justify-end rounded-control pb-1.5 pr-9 pt-7 text-body text-ink',
                  'focus-visible:outline-focus',
                  here ? 'font-extrabold' : 'font-medium hover:underline'
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'absolute left-0 top-[11px] h-4 w-4 rounded-pill border-[3.5px] border-ink transition-colors',
                    here ? 'bg-ink' : 'bg-signal group-hover/stop:bg-plate'
                  )}
                />
                <span className="flex items-baseline gap-1.5 whitespace-nowrap">
                  {t(`nav.items.${id}`)}
                  {count !== undefined && <span className="text-caption font-medium">{count}</span>}
                  {alert > 0 && (
                    <span className="rounded-pill bg-ink px-1.5 text-caption font-bold leading-[1.35] text-signal">
                      <span aria-hidden="true">{alert}</span>
                      <span className="sr-only">
                        {' '}
                        {t(id === 'services' ? 'nav.requestCount' : 'nav.alertCount', { count: alert })}
                      </span>
                    </span>
                  )}
                </span>
              </Link>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

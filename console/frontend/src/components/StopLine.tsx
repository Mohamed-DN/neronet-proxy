import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { ROUTES, type RouteId } from '../routes/paths';
import { cn } from '../ui';
import { useScrollEdges } from '../ui/useScrollEdges';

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
  const list = useScrollEdges<HTMLOListElement>();

  // On a narrow screen the line scrolls sideways. It stays at its start while the current stop's name
  // shows from there; otherwise it moves to the stop before, so that the first name shown is whole.
  useEffect(() => {
    const scroller = list.current;
    const stop = scroller?.querySelector<HTMLElement>('[aria-current="page"]')?.parentElement;
    if (!scroller || !stop) return;
    const place = () => {
      const room = scroller.clientWidth;
      const before = stop.previousElementSibling as HTMLElement | null;
      // A stop ends with 36 px of blank (pr-9); 32 px of an earlier one's are left in front, under the fade.
      // At the far edge the fade covers 32 px too, unless this is the last stop.
      const end = stop.offsetLeft + stop.offsetWidth;
      const first = before && end - before.offsetLeft <= room - 32 ? before : stop;
      scroller.scrollLeft = end - (stop.nextElementSibling ? 4 : 36) <= room ? 0 : first.offsetLeft - 32;
    };
    place();
    // The counts and the letters arrive after the first drawing and make the names wider.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    for (const item of scroller.children) observer.observe(item);
    return () => observer.disconnect();
  }, [hereId, list]);

  return (
    <nav aria-label={label} className="-mx-1 min-w-0">
      <ol ref={list} className="relative flex overflow-x-auto px-1">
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

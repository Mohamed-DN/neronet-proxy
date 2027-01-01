import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, History } from '../../../ui/icons';

import { apiRequest } from '../../../services/apiClient';
import { queryKeys } from '../../../services/queries';
import type { PastState, TopologyNode } from '../../../services/types';
import { Button } from '../../../ui/Button';
import { Hint } from '../../../ui/Hint';
import { Select } from '../../../ui/Select';
import { ErrorState } from '../../../ui/States';
import {
  MINUTE,
  PAST_DAYS,
  clock,
  dayStart,
  gapAt,
  lastChanges,
  nextChange,
  readDay,
  sameTimeOn,
  statesAt,
  type PastAnswer,
  type PastDay
} from './pastModel';
import './PastBar.css';

const LIST_MAX = 5;
const NOTHING: PastDay = { changes: [], gaps: [] };

function useDayName() {
  const { t, i18n } = useTranslation('topology');
  return (start: number) => {
    const now = Date.now();
    if (start === dayStart(now)) return t('past.today');
    if (start === dayStart(now, -1)) return t('past.yesterday');
    const name = new Intl.DateTimeFormat(i18n.language, { weekday: 'long' }).format(start);
    return name[0]!.toUpperCase() + name.slice(1);
  };
}

/** Over the map as long as it does not show the present. */
export function PastSign({ at, onNow }: { at: number; onNow: () => void }) {
  const { t } = useTranslation('topology');
  const dayName = useDayName();
  return (
    <div className="past-sign bg-surface-inverse text-content-inverse">
      <History aria-hidden="true" className="h-5 w-5 shrink-0" />
      <strong className="text-lead">{t('past.moment', { day: dayName(dayStart(at)), time: clock(at) })}</strong>
      <Button size="sm" className="ml-auto" onClick={onNow}>
        {t('past.now')}
      </Button>
    </div>
  );
}

export interface PastBarProps {
  at: number;
  onMove: (at: number) => void;
  /** The states of that minute, for the map; null while they are not known yet. */
  onStates: (states: ReadonlyMap<string, PastState> | null) => void;
  nodes: TopologyNode[];
  /** Only the changes of this device. */
  picked: TopologyNode | null;
  onEveryDevice: () => void;
}

/** The time under the map: a day, its 24 hours, and what changed in them (ADR 0094). */
export function PastBar({ at, onMove, onStates, nodes, picked, onEveryDevice }: PastBarProps) {
  const { t } = useTranslation('topology');
  const dayName = useDayName();
  const start = dayStart(at);
  const end = dayStart(at, 1);
  const length = (end - start) / MINUTE;
  const minute = (at - start) / MINUTE;
  const until = Math.min(end - 1, Date.now());

  const { data, isError, error, refetch } = useQuery({
    queryKey: [...queryKeys.statsPast, start],
    queryFn: ({ signal }) =>
      apiRequest<PastAnswer>(`/stats/past?from=${new Date(start).toISOString()}&to=${new Date(end).toISOString()}`, {
        signal
      }),
    staleTime: MINUTE
  });
  const names = useMemo(() => new Map(nodes.map((node) => [node.id, node.name || node.id])), [nodes]);
  const only = picked?.id;
  const whole = useMemo(() => (data ? readDay(data, names) : NOTHING), [data, names]);
  const day = useMemo(
    () => (only ? { ...whole, changes: whole.changes.filter(({ id }) => id === only) } : whole),
    [whole, only]
  );
  const gap = gapAt(day, minute);
  const inGap = Boolean(gap);
  // The states of the last change hold until the next one, so the map is drawn again only then.
  const since = lastChanges(whole, minute)[0]?.minute ?? 0;
  const states = useMemo(
    () => (data ? statesAt(data, [...names.keys()], since, inGap) : null),
    [data, names, since, inGap]
  );
  // Before the browser paints: the map never shows the states of one minute under the time of another.
  useLayoutEffect(() => onStates(states), [onStates, states]);
  useLayoutEffect(() => () => onStates(null), [onStates]);

  const time = (at: number) => clock(start + at * MINUTE);
  const latest = lastChanges(day, minute);
  const [all, setAll] = useState(false);
  const group = latest[0]?.minute;
  useEffect(() => setAll(false), [group, start, only]);
  const line = ({ id, state, minute }: (typeof latest)[number]) =>
    t(`past.line.${state}`, { name: names.get(id), time: time(minute) });

  // Somebody who does not see the map hears what a jump found; the slider says its own time.
  const [jumped, setJumped] = useState(false);
  const jump = (step: 1 | -1) => {
    const to = nextChange(day, minute, step);
    if (to === undefined) return;
    setJumped(true);
    onMove(start + to * MINUTE);
  };
  const slide = (to: number) => {
    setJumped(false);
    onMove(to);
  };
  const marks = [...new Set(day.changes.map((change) => change.minute))];
  const percent = (minutes: number) => `${(minutes / length) * 100}%`;
  const shown = all ? latest : latest.slice(0, LIST_MAX);
  const slider = useRef<HTMLInputElement>(null);
  // Whoever pressed the button looks for the time next; a page opened with a time in its address starts at the top.
  useEffect(() => {
    if (document.activeElement === document.body) return;
    slider.current?.focus({ preventScroll: true });
    slider.current?.closest('.mesh-map-panel')?.scrollIntoView({ block: 'start' });
  }, []);

  return (
    <>
      <div role="group" aria-label={t('past.button')} className="past-time">
        <div className="flex flex-wrap items-center gap-2 md:gap-3">
          <div className="w-32 md:w-36">
            <Select
              aria-label={t('past.day')}
              value={String(start)}
              onValueChange={(value) => slide(sameTimeOn(Number(value), at))}
              options={Array.from({ length: PAST_DAYS }, (_, back) => dayStart(Date.now(), -back)).map((value) => ({
                value: String(value),
                label: dayName(value)
              }))}
            />
          </div>
          <span aria-hidden="true" className="text-title font-bold tabular-nums">
            {time(minute)}
          </span>
          <span className="ml-auto flex gap-2">
            {([-1, 1] as const).map((step) => (
              <Button
                key={step}
                size="sm"
                icon={step < 0 ? ArrowLeft : ArrowRight}
                // Not `disabled`: the last jump would take the focus away with it.
                aria-disabled={nextChange(day, minute, step) === undefined || undefined}
                aria-label={t(step < 0 ? 'past.previous' : 'past.next')}
                onClick={() => jump(step)}
              >
                <span className="max-md:hidden">{t(step < 0 ? 'past.back' : 'past.on')}</span>
              </Button>
            ))}
          </span>
        </div>
        <div aria-hidden="true" className="past-strip">
          <span className="past-line" style={{ width: percent((until - start) / MINUTE) }} />
          {day.gaps.map(([from, to]) => (
            <span
              key={from}
              data-gap=""
              className="past-gap"
              style={{ left: percent(from), width: percent(to - from) }}
            />
          ))}
          <svg viewBox={`0 0 ${length} 1`} preserveAspectRatio="none">
            <path data-marks={marks.length} d={marks.map((mark) => `M${mark + 0.5} 0v1`).join('')} />
          </svg>
        </div>
        <input
          ref={slider}
          type="range"
          className="past-range"
          aria-label={t('past.time')}
          aria-valuetext={time(minute)}
          min={0}
          max={length - 1}
          value={minute}
          onChange={(event) => slide(Math.min(start + Number(event.target.value) * MINUTE, until))}
        />
        <div aria-hidden="true" className="past-hours">
          {[0, 6, 12, 18, 24].map((hour) => (
            <span key={hour} style={{ left: percent((new Date(start).setHours(hour) - start) / MINUTE) }}>
              {hour}
            </span>
          ))}
        </div>
      </div>
      {isError ? (
        <ErrorState title={t('past.failed')} error={error} onRetry={() => void refetch()} />
      ) : (
        data && (
          <div className="past-changes">
            <div className="flex flex-wrap items-center gap-1">
              <h2 className="text-body font-bold">
                {picked ? t('past.changesOf', { name: names.get(picked.id) }) : t('past.changes')}
              </h2>
              <Hint about={t('past.changes')}>{t('past.signs')}</Hint>
              {picked && (
                <Button size="sm" className="ml-2" onClick={onEveryDevice}>
                  {t('past.everyDevice')}
                </Button>
              )}
            </div>
            {gap || latest.length === 0 ? (
              <p>
                {gap ? t('past.gap', { from: time(gap[0]), to: time(gap[1]) }) : t('past.none', { time: time(minute) })}
              </p>
            ) : (
              <ul>
                {shown.map((change) => (
                  <li key={change.id}>{line(change)}</li>
                ))}
              </ul>
            )}
            {!gap && latest.length > shown.length && (
              <Button size="sm" onClick={() => setAll(true)}>
                {t('past.all', { count: latest.length })}
              </Button>
            )}
            <p role="status" className="sr-only">
              {jumped && `${time(minute)}. ${latest.slice(0, LIST_MAX).map(line).join('. ')}`}
            </p>
          </div>
        )
      )}
    </>
  );
}

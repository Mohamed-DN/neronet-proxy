import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link2 } from 'lucide-react';

import type { TopologyLink, TopologyNode } from '../../../services/types';
import { cn } from '../../../ui/cn';
import { StationSymbol, type StationKind } from '../../../ui/StationSymbol';
import type { LinkState } from '../topologyGraph';
import { isStopped, type RouteBranch, type RouteStop } from './routes';

/*
 * The lines that leave one device, drawn as the branches of a metro line: a trunk goes down from
 * the device, and each device it may reach hangs from it. Every state has its own drawing, so none
 * is told by colour alone:
 *
 *   direct        a full line that arrives
 *   via           the line enters an interchange (the gateway or relay) and leaves from there
 *   unmeasured    a thin line that arrives: allowed, and nobody measured the way
 *   offline       a dotted line
 *   blocked       a line that stops at a barrier, before the device
 *
 * It is a list: the drawing is hidden from assistive technology and the words say the same.
 */

const TRUNK = 13;
const BEND = 12;
/** Where the interchange of a `via` branch sits, and the trunk below it. */
const VIA_TRUNK = 41;
/** Rows of one branch shown before "show the others". */
export const BRANCH_LIMIT = 6;

const TONE: Record<LinkState, string> = {
  direct: 'text-success',
  relayed: 'text-success',
  unmeasured: 'text-ink-muted',
  offline: 'text-ink-muted',
  quarantined: 'text-danger',
  blocked: 'text-danger'
};

const stroke = { fill: 'none', stroke: 'currentColor', strokeLinejoin: 'round' } as const;

/** The stroke of a line in one state. */
function lineOf(state: LinkState) {
  if (state === 'offline')
    return { ...stroke, strokeWidth: 4, strokeDasharray: '0.5 7', strokeLinecap: 'round' } as const;
  if (state === 'unmeasured') return { ...stroke, strokeWidth: 2.5 } as const;
  return { ...stroke, strokeWidth: 5 } as const;
}

/** A short piece of line in one state, with its barrier when it stops: for the legend and the details. */
export function RouteSample({ state, className }: { state: LinkState; className?: string }) {
  const stopped = isStopped(state);
  return (
    <svg
      width="44"
      height="16"
      viewBox="0 0 44 16"
      aria-hidden="true"
      focusable="false"
      data-route-sample={state}
      className={cn('shrink-0', TONE[state], className)}
    >
      <path d={stopped ? 'M1 8H29' : 'M1 8H43'} {...lineOf(state)} />
      {stopped && <path d="M31 1V15" {...stroke} strokeWidth={5} />}
      {state === 'relayed' && (
        <rect x="16" y="2" width="12" height="12" rx="4" className="fill-plate" stroke="currentColor" strokeWidth={3} />
      )}
    </svg>
  );
}

/** The left part of a row: the trunk going past (or ending here) and the elbow to this stop. */
function Elbow({ state, last, trunk, through }: { state: LinkState; last: boolean; trunk: number; through: boolean }) {
  const stopped = isStopped(state);
  const end = stopped ? 58 : 70;
  return (
    <svg
      width="70"
      height="48"
      viewBox="0 0 70 48"
      aria-hidden="true"
      focusable="false"
      data-route={state}
      className="shrink-0 self-start"
    >
      {/* The first trunk keeps going when other branches follow this one. */}
      {through && <path d={`M${TRUNK} 0V48`} {...stroke} strokeWidth={5} className="text-ink" />}
      {!last && <path d={`M${trunk} 0V48`} {...stroke} strokeWidth={5} className="text-ink" />}
      {last && <path d={`M${trunk} 0V${24 - BEND}`} {...stroke} strokeWidth={5} className="text-ink" />}
      <path d={`M${trunk} ${24 - BEND}L${trunk + BEND} 24H${end}`} {...lineOf(state)} className={TONE[state]} />
      {stopped && <path d="M60 15V33" {...stroke} strokeWidth={5} className={TONE[state]} />}
    </svg>
  );
}

export interface RouteMapProps {
  branches: RouteBranch[];
  symbolOf: (node: TopologyNode) => { symbol: StationKind; tone: string };
  onStop: (id: string) => void;
  onLink: (link: TopologyLink) => void;
  from: string;
}

export function RouteMap({ branches, symbolOf, onStop, onLink, from }: RouteMapProps) {
  const { t } = useTranslation('topology');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  const row = (branch: RouteBranch, stop: RouteStop, last: boolean, lastBranch: boolean) => {
    const name = stop.node.name || stop.node.id;
    const { symbol, tone } = symbolOf(stop.node);
    const via = branch.kind === 'via';
    return (
      <li key={stop.node.id} className="flex min-h-12 items-stretch">
        <Elbow
          state={stop.state}
          last={last && (via || lastBranch)}
          trunk={via ? VIA_TRUNK : TRUNK}
          through={via && !lastBranch}
        />
        <button
          type="button"
          onClick={() => onStop(stop.node.id)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-control py-1.5 pr-1 text-left hover:bg-surface-hover focus-visible:outline-focus"
        >
          <StationSymbol kind={symbol} size={20} className={tone} />
          <span className="min-w-0 break-words text-body font-semibold text-ink">{name}</span>
          <span className="sr-only">, {t(`linkState.${stop.state}`)}</span>
        </button>
        <button
          type="button"
          aria-label={`${t('canvas.linkTitle')}: ${from} — ${name}`}
          title={t('inspector.openConnection')}
          onClick={() => onLink(stop.link)}
          className="flex w-10 shrink-0 items-center justify-center rounded-control text-ink-muted hover:bg-surface-hover hover:text-ink focus-visible:outline-focus"
        >
          <Link2 aria-hidden="true" size={16} />
        </button>
      </li>
    );
  };

  return (
    <div data-testid="route-map">
      {branches.map((branch, index) => {
        const lastBranch = index === branches.length - 1;
        const via = branch.kind === 'via';
        const all = open.has(branch.key);
        const stops = all ? branch.stops : branch.stops.slice(0, BRANCH_LIMIT);
        const rest = branch.stops.length - stops.length;
        const title = via
          ? t('route.via', { name: branch.via?.node?.name || branch.via?.id })
          : t(`linkState.${branch.kind as LinkState}`);
        return (
          <section key={branch.key} aria-label={`${title}, ${branch.stops.length}`} data-branch={branch.key}>
            <div className="flex min-h-11 items-stretch">
              <svg
                width={via ? 70 : 34}
                height="44"
                viewBox={`0 0 ${via ? 70 : 34} 44`}
                aria-hidden="true"
                focusable="false"
                className="shrink-0 text-ink"
              >
                {via ? (
                  <>
                    <path d={`M${TRUNK} 0V${lastBranch ? 22 - 14 : 44}`} {...stroke} strokeWidth={5} />
                    <path d={`M${TRUNK} 8L${TRUNK + 14} 22H${VIA_TRUNK}V44`} {...stroke} strokeWidth={5} />
                    <rect
                      x={VIA_TRUNK - 9}
                      y={13}
                      width="18"
                      height="18"
                      rx="6"
                      className="fill-plate"
                      stroke="currentColor"
                      strokeWidth={4}
                    />
                  </>
                ) : (
                  <path d={`M${TRUNK} 0V44`} {...stroke} strokeWidth={5} />
                )}
              </svg>
              <h4 className="flex min-w-0 flex-1 items-center gap-2 text-caption font-bold text-ink-muted">
                <span className="min-w-0 break-words">{title}</span>
                <span className="tabular-nums">{branch.stops.length}</span>
              </h4>
            </div>
            <ul>{stops.map((stop, i) => row(branch, stop, i === stops.length - 1 && rest === 0, lastBranch))}</ul>
            {rest > 0 && (
              <div className="flex items-stretch">
                {/* The trunks go on past the stops that are not listed yet. */}
                <svg
                  width="70"
                  height="44"
                  viewBox="0 0 70 44"
                  aria-hidden="true"
                  focusable="false"
                  className="shrink-0"
                >
                  {!(via && lastBranch) && (
                    <path d={`M${TRUNK} 0V${lastBranch ? 22 : 44}`} {...stroke} strokeWidth={5} className="text-ink" />
                  )}
                  {via && <path d={`M${VIA_TRUNK} 0V22`} {...stroke} strokeWidth={5} className="text-ink" />}
                </svg>
                <button
                  type="button"
                  onClick={() => setOpen((current) => new Set(current).add(branch.key))}
                  className="min-h-11 rounded-control px-1 text-body font-semibold text-ink underline underline-offset-4 hover:bg-surface-hover focus-visible:outline-focus"
                >
                  {t('route.more', { count: rest })}
                </button>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

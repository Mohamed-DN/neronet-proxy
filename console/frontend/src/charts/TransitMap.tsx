import { useEffect, useId, useRef, useState } from 'react';

import { cn } from '../ui/cn';
import { STATION_TONE, StationSymbol, type StationKind } from '../ui/StationSymbol';
import { prefersReducedMotion } from '../ui/motion';
import type { FlowParams } from './liveFlow';
import { pulseTone } from './pulseTone';
import { MAX_PLAYING, currentSpan, detectTransitions, snapshotService } from './transitEvents';
import { useMeasuredWidth } from './useMeasuredWidth';
import { VERTICAL_BELOW, VERTICAL_ROOM, layoutTransit, layoutVertical } from './transitLayout';
import { WayLine, curveBeside, type MapWay } from './ways';
import './TransitMap.css';

/*
 * The network drawn as a transit diagram: sub-networks as coloured lines,
 * devices as stations on them. The lines are an SVG, because they are lines; the
 * stations are real buttons laid over it, because a station is something you
 * focus and open. Labels are horizontal, in ink. All words come in as props and
 * the geometry comes from `layoutTransit`.
 */

export const LINE_STROKE = {
  red: 'stroke-line-red',
  green: 'stroke-line-green',
  blue: 'stroke-line-blue',
  orange: 'stroke-line-orange',
  violet: 'stroke-line-violet',
  sky: 'stroke-line-sky'
} as const;

export const LINE_FILL = {
  red: 'bg-line-red',
  green: 'bg-line-green',
  blue: 'bg-line-blue',
  orange: 'bg-line-orange',
  violet: 'bg-line-violet',
  sky: 'bg-line-sky'
} as const;

export type MapLineColour = keyof typeof LINE_STROKE;

export interface MapStation {
  id: string;
  /** The label drawn beside the stop. */
  label: string;
  symbol: StationKind;
  /** Colour class for the symbol: a status token, or ink while in service. */
  tone?: string;
  /** What a screen reader says: the name, the kind of stop and its status in words. */
  description: string;
}

export interface MapLine {
  key: string;
  heading: string;
  /** Muted words after the heading, such as the device count. */
  detail?: string;
  colour: MapLineColour;
  stations: MapStation[];
  /** The id of an exit, last in `stations`, that this line ends on. */
  endId?: string;
}

/** A gateway or exit several lines share: drawn once, with each of those lines through it. */
export interface MapHub extends MapStation {
  kind: 'interchange' | 'terminus';
  /** The lines it serves, by key. */
  lineKeys: string[];
}

/**
 * The map in edit mode ("Modifica la mappa"). A click on a stop chooses it (to move it, or to
 * cut it off into a new line) instead of opening it, a line's name opens that line's menu, and
 * stops and lines can also be dragged. Dragging is one way in, never the only one: the editor
 * offers the same changes from buttons and menus.
 */
export interface MapEdit {
  /** The chosen stops, by id. */
  selected: ReadonlySet<string>;
  /** A stop was chosen or unchosen. */
  onToggleStation: (id: string) => void;
  /** A line's name was activated: open its menu. */
  onOpenLine: (key: string) => void;
  /** Stops were dropped on a line. */
  onDropStations: (ids: string[], lineKey: string) => void;
  /** A line was dropped on another line's place: put it there. */
  onDropLine: (key: string, ontoKey: string) => void;
  /** The lines that take devices (not the "no sub-network" one). */
  droppable: ReadonlySet<string>;
  /** Words for a screen reader and for an empty line. */
  labels: {
    /** "Ufficio: modifica la linea" */
    line: (heading: string) => string;
    /** The stop's own description, with whether it is chosen. */
    station: (description: string, chosen: boolean) => string;
    /** Said under a line that has no device yet. */
    empty: string;
  };
}

export interface MapPick {
  id: string;
  /** Stops the picked one may not reach. */
  stopped: ReadonlySet<string>;
  /** What to say of them, after their own description. */
  stoppedLabel: string;
  /** Stops the picked one reaches through a relay: marked where the connections are not drawn. */
  relayed?: ReadonlySet<string>;
}

/** The connections drawn between the stops of a small network. */
export interface MapWays {
  ways: MapWay[];
  /** The id of the connection whose details are open. */
  selected?: string;
  onOpen: (id: string) => void;
}

export interface TransitMapProps {
  lines: MapLine[];
  hubs?: MapHub[];
  onOpenStation: (id: string) => void;
  /** Set while the map is being edited. */
  edit?: MapEdit;
  /**
   * Motion of the lines that carried measured traffic, by line key (see liveFlow).
   * A line that is absent does not move: unknown and quiet look the same, still.
   */
  flow?: ReadonlyMap<string, FlowParams>;
  /** Set while one stop is picked: it is marked, and the stops it cannot reach carry a barrier. */
  picked?: MapPick;
  /** Stops to draw faintly, such as those a search leaves out. */
  faint?: ReadonlySet<string>;
  /** Connections to draw beside the line on a narrow screen. A wide one has RingMap for that. */
  ways?: MapWays;
  /** The states are of another time: a change of them is not something that happens, so nothing lights up. */
  still?: boolean;
  /** How to move through the stops with the keyboard, for a screen reader. */
  help?: string;
  /** Names the diagram for a screen reader. */
  label: string;
  className?: string;
}

const FALLBACK_WIDTH = 880;

/** How long a connection event plays: the current, then the lamp. */
const ON_MS = 950;
const OFF_MS = 700;

interface StationFx {
  id: string;
  kind: 'on' | 'off';
  run: number;
}

// Width of the heading's pieces: the colour bar, its gap, and the gap before the detail.
const HEADING_BAR = 24 + 8;
const HEADING_DETAIL_GAP = 8;

const HEADING_FONT = '700 15px Overpass Variable, Overpass, sans-serif';
const DETAIL_FONT = '400 15px Overpass Variable, Overpass, sans-serif';

let measureContext: CanvasRenderingContext2D | null | undefined;

/** The width of a text in px. Measured on a canvas; where there is none (a test renderer) it is estimated. */
function textWidth(text: string, font: string): number {
  if (measureContext === undefined) {
    try {
      // jsdom has no canvas and complains when asked; the estimate below serves there.
      measureContext = /jsdom/i.test(navigator.userAgent) ? null : document.createElement('canvas').getContext('2d');
    } catch {
      measureContext = null;
    }
  }
  if (measureContext) {
    measureContext.font = font;
    const measured = measureContext.measureText(text).width;
    if (measured > 0) return measured;
  }
  return text.length * 7.8;
}

// The lines are drawn once per page load, the first time the map appears.
let drawnOnce = false;

export function TransitMap({
  lines,
  hubs = [],
  onOpenStation,
  edit,
  flow,
  picked,
  faint,
  ways,
  still = false,
  help,
  label,
  className
}: TransitMapProps) {
  const helpId = useId();
  const [frame, width] = useMeasuredWidth<HTMLDivElement>(FALLBACK_WIDTH);
  const [animate] = useState(() => {
    const first = !drawnOnce;
    drawnOnce = true;
    return first;
  });
  const [fontsTick, setFontsTick] = useState(0);
  useEffect(() => {
    // The names are measured in the real face, so measure again when it has loaded.
    void document.fonts?.ready.then(() => setFontsTick((n) => n + 1));
  }, []);
  // `fontsTick` only forces this measure to run again once the face has loaded.
  const headingRoom =
    fontsTick >= 0
      ? Math.ceil(
          Math.max(
            0,
            ...lines.map(
              (line) =>
                HEADING_BAR +
                textWidth(line.heading, HEADING_FONT) +
                (line.detail ? HEADING_DETAIL_GAP + textWidth(line.detail, DETAIL_FONT) : 0)
            )
          ) *
            1.05 +
            4
        )
      : 0;

  const layoutLines = lines.map((line) => ({
    key: line.key,
    stationIds: line.stations.map((station) => station.id),
    terminusId: line.endId
  }));
  const layoutHubs = hubs.map((hub) => ({ id: hub.id, kind: hub.kind, lineKeys: hub.lineKeys }));
  const vertical = width < VERTICAL_BELOW;
  const layout = vertical
    ? layoutVertical(layoutLines, width, layoutHubs, { beside: Boolean(ways) })
    : layoutTransit(layoutLines, width, layoutHubs, { headingRoom });
  const spotOf = new Map(layout.lines.flatMap((line) => line.stations.map((spot) => [spot.id, spot] as const)));
  // The connections drawn beside a vertical line.
  const arcs = (vertical ? (ways?.ways ?? []) : []).flatMap((way) => {
    const from = spotOf.get(way.from);
    const to = spotOf.get(way.to);
    const ofPicked = picked !== undefined && (way.from === picked.id || way.to === picked.id);
    const drawn = ofPicked || ways?.selected === way.id || ways!.ways.length <= BESIDE_MAX;
    return from && to && drawn ? [{ way, from, to, ofPicked }] : [];
  });
  const longestArc = Math.max(0, ...arcs.map(({ from, to }) => Math.abs(from.y - to.y)));
  const byKey = new Map(lines.map((line) => [line.key, line]));
  // Every stop that can be drawn: those of the lines, and the shared places (which become
  // ordinary stops when there is no room to draw them as shared).
  const everyStation = new Map<string, MapStation>();
  for (const line of lines) for (const station of line.stations) everyStation.set(station.id, station);
  for (const hub of hubs) everyStation.set(hub.id, hub);

  const reduced = prefersReducedMotion();
  const hidden = useDocumentHidden(Boolean(flow?.size));
  const fx = useStationEvents([...everyStation.values()], reduced, still);
  const fxOf = new Map(fx.map((event) => [event.id, event]));
  const [dropOver, setDropOver] = useState<string | null>(null);
  const placedIds = [...layout.lines.flatMap((line) => line.stations), ...layout.hubs].map((spot) => spot.id);
  const stopFocus = useStopFocus(frame, placedIds, picked?.id);
  const stationProps = (id: string) => ({
    ...stopFocus(id),
    picked: picked ? picked.id === id : undefined,
    stopped: picked?.stopped.has(id) ? picked.stoppedLabel : undefined,
    barrier: !(vertical && ways),
    relayed: !(vertical && ways) && (picked?.relayed?.has(id) ?? false),
    faint: faint?.has(id) ?? false
  });

  return (
    <div
      ref={frame}
      role="group"
      aria-label={label}
      aria-describedby={help ? helpId : undefined}
      data-testid="transit-map"
      className={cn('relative w-full', className)}
      style={{ height: layout.height }}
    >
      {help && (
        <p id={helpId} className="sr-only">
          {help}
        </p>
      )}
      {edit &&
        layout.lines.map((placed, index) => (
          <LaneZone
            key={`zone-${placed.key}`}
            edit={edit}
            laneKey={placed.key}
            top={placed.top}
            height={(layout.lines[index + 1]?.top ?? layout.height) - placed.top}
            over={dropOver === placed.key}
            setOver={setDropOver}
          />
        ))}

      <svg
        width={width}
        height={layout.height}
        viewBox={`0 0 ${width} ${layout.height}`}
        aria-hidden="true"
        focusable="false"
        className="pointer-events-none absolute inset-0"
      >
        {arcs.map(({ way, from, to, ofPicked }) => (
          <WayLine
            key={way.id}
            way={way}
            curve={curveBeside(from, to, VERTICAL_ROOM - 16, longestArc)}
            faint={picked !== undefined && !ofPicked}
            selected={ways?.selected === way.id}
            onOpen={ways?.onOpen}
          />
        ))}
        {layout.lines.map((placed) => {
          const line = byKey.get(placed.key)!;
          return (
            <path
              key={placed.key}
              d={placed.path}
              pathLength={1}
              data-line={placed.key}
              fill="none"
              strokeWidth={10}
              strokeLinecap="round"
              strokeLinejoin="round"
              className={cn(LINE_STROKE[line.colour], animate && 'transit-line-draw')}
            />
          );
        })}
        {!reduced &&
          flow &&
          layout.lines.map((placed) => {
            const params = flow.get(placed.key);
            if (!params) return null;
            const tone = pulseTone(byKey.get(placed.key)!.colour);
            return Array.from({ length: params.pulses }, (_, i) => (
              <path
                key={`${placed.key}-flow-${i}`}
                d={placed.path}
                pathLength={1}
                data-flow={placed.key}
                data-pulse={tone}
                fill="none"
                strokeWidth={4}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="map-flow"
                style={{
                  animationDuration: `${params.durationMs}ms`,
                  animationDelay: `${-Math.round((i * params.durationMs) / params.pulses)}ms`,
                  animationPlayState: hidden ? 'paused' : 'running'
                }}
              />
            ));
          })}
        {fx
          .filter((event) => event.kind === 'on')
          .map((event) => {
            const spot = findSpot(layout, event.id);
            if (!spot) return null;
            const { start, end } = currentSpan(spot.path, spot.others, spot);
            return (
              <path
                key={`current-${event.id}-${event.run}`}
                d={spot.path}
                data-current={event.id}
                fill="none"
                strokeWidth={4}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="map-current"
                style={
                  {
                    '--from': start === 0 ? 9 : -start,
                    '--to': -Math.max(end - 9, start)
                  } as React.CSSProperties
                }
              />
            );
          })}
        {layout.lines.flatMap((placed) =>
          placed.caps.map((cap, k) => (
            <path
              key={`${placed.key}-cap-${k}`}
              d={`M ${cap.x} ${cap.y - 14} V ${cap.y + 14}`}
              data-cap={placed.key}
              fill="none"
              strokeWidth={6}
              strokeLinecap="butt"
              className={LINE_STROKE[byKey.get(placed.key)!.colour]}
            />
          ))
        )}
      </svg>

      {layout.lines.map((placed) => {
        const line = byKey.get(placed.key)!;
        const heading = (
          <>
            <span aria-hidden="true" className={cn('h-1.5 w-6 shrink-0 rounded-pill', LINE_FILL[line.colour])} />
            <span className="min-w-0 truncate" title={line.heading}>
              {line.heading}
            </span>
            {line.detail && (
              <span className="shrink-0 whitespace-nowrap font-normal text-ink-muted">{line.detail}</span>
            )}
          </>
        );
        return (
          <div key={placed.key}>
            <p
              className="absolute z-10 flex items-center gap-2 text-body font-bold text-ink"
              style={{ left: placed.heading.x, top: placed.top, maxWidth: placed.headingMax }}
            >
              {edit && edit.droppable.has(placed.key) ? (
                <button
                  type="button"
                  data-line-heading={placed.key}
                  draggable
                  aria-label={edit.labels.line(line.heading)}
                  onClick={() => edit.onOpenLine(placed.key)}
                  onDragStart={(event) => {
                    event.dataTransfer.setData(LINE_TYPE, placed.key);
                    event.dataTransfer.effectAllowed = 'move';
                  }}
                  className="-mx-1 flex min-h-8 min-w-0 items-center gap-2 rounded-control px-1 text-left font-semibold text-ink underline decoration-dotted underline-offset-4 hover:bg-surface-hover focus-visible:outline-focus"
                >
                  {heading}
                </button>
              ) : (
                heading
              )}
            </p>
            {edit && line.stations.length === 0 && (
              <p
                className="absolute text-caption text-ink-muted"
                style={{ left: placed.heading.x + 32, top: placed.top + 38 }}
              >
                {edit.labels.empty}
              </p>
            )}
          </div>
        );
      })}

      {layout.lines.flatMap((placed) =>
        placed.stations.map((spot) => (
          <StationButton
            key={spot.id}
            spot={vertical ? { ...spot, labelMax: width - spot.x - 30, large: true } : spot}
            station={everyStation.get(spot.id)!}
            onOpen={onOpenStation}
            {...stationProps(spot.id)}
            fx={fxOf.get(spot.id)}
            edit={edit}
            laneKey={placed.key}
            setOver={setDropOver}
          />
        ))
      )}

      {layout.hubs.map((spot) => (
        <StationButton
          key={spot.id}
          spot={spot}
          station={everyStation.get(spot.id)!}
          onOpen={onOpenStation}
          {...stationProps(spot.id)}
          fx={fxOf.get(spot.id)}
          edit={edit}
          laneKey={spot.lineKeys[0]!}
          setOver={setDropOver}
          shared
        />
      ))}
    </div>
  );
}

/**
 * One stop is in the tab order and the arrows move between them, so a map of a hundred devices is
 * one step for the keyboard and not a hundred.
 */
export function useStopFocus(frame: React.RefObject<HTMLElement>, ids: string[], pickedId?: string) {
  const [current, setCurrent] = useState<string | null>(null);
  const tabStop = [current, pickedId].find((id) => id && ids.includes(id)) ?? ids[0];
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const from = event.currentTarget.dataset.stationId;
    if (from === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    const at = ids.indexOf(from);
    const next = {
      ArrowRight: at + 1,
      ArrowDown: at + 1,
      ArrowLeft: at - 1,
      ArrowUp: at - 1,
      Home: 0,
      End: ids.length - 1
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const id = ids[Math.max(0, Math.min(ids.length - 1, next))];
    [...(frame.current?.querySelectorAll<HTMLElement>('[data-station-id]') ?? [])]
      .find((button) => button.dataset.stationId === id)
      ?.focus();
  };
  return (id: string) => ({ tabIndex: id === tabStop ? 0 : -1, onFocus: () => setCurrent(id), onKeyDown });
}

/** On a phone, more connections than this are drawn only for the picked device. */
const BESIDE_MAX = 6;

const LABEL_SIDE = {
  above: 'bottom-full left-1/2 mb-0.5 -translate-x-1/2 text-center',
  below: 'left-1/2 top-full mt-0.5 -translate-x-1/2 text-center',
  left: 'right-full top-1/2 mr-1.5 -translate-y-1/2 text-right',
  right: 'left-full top-1/2 ml-1.5 -translate-y-1/2 text-left'
} as const;

export function StationButton({
  spot,
  station,
  onOpen,
  fx,
  edit,
  laneKey,
  setOver,
  shared = false,
  tabIndex,
  onFocus,
  onKeyDown,
  picked,
  stopped,
  barrier = true,
  relayed,
  faint,
  onHover
}: {
  spot: { id: string; x: number; y: number; side: keyof typeof LABEL_SIDE; labelMax?: number; large?: boolean };
  station: MapStation;
  onOpen: (id: string) => void;
  edit?: MapEdit;
  /** The line this stop is drawn on: where something dropped on the stop lands. */
  laneKey: string;
  setOver?: (key: string | null) => void;
  /** A connection event playing on this station: its lamp lights, or it dims. */
  fx?: StationFx;
  /** An interchange or terminus several lines share: its label gets a sheet-coloured plate so the lines behind it do not cut the words. */
  shared?: boolean;
  tabIndex: number;
  onFocus: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
  /** Whether this is the picked stop; undefined while none is. */
  picked?: boolean;
  /** Why the picked stop does not reach this one. */
  stopped?: string;
  /** Draw a barrier on a stop that is not reached. Off where the cut connection itself is drawn. */
  barrier?: boolean;
  /** The picked stop reaches this one through a relay. */
  relayed?: boolean;
  faint: boolean;
  onHover?: (id: string | null) => void;
}) {
  // A stop that stands for a whole line (a collapsed map) is not a device: it cannot be chosen.
  const editable = edit !== undefined && !spot.id.startsWith('line:');
  const chosen = editable && edit.selected.has(spot.id);
  const words = stopped ? `${station.description}, ${stopped}` : station.description;
  const accepts = edit?.droppable.has(laneKey) ?? false;
  const dropProps =
    editable && accepts
      ? {
          onDragOver: (event: React.DragEvent) => {
            if (!event.dataTransfer.types.includes(STATION_TYPE)) return;
            event.preventDefault();
            setOver?.(laneKey);
          },
          onDrop: (event: React.DragEvent) => dropStations(event, edit, laneKey, setOver)
        }
      : {};
  return (
    <button
      type="button"
      data-station-id={spot.id}
      data-shared={shared || undefined}
      data-chosen={chosen || undefined}
      data-picked={picked || undefined}
      data-stopped={stopped ? true : undefined}
      data-faint={faint || undefined}
      tabIndex={tabIndex}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      aria-label={editable ? edit.labels.station(station.description, chosen) : words}
      aria-pressed={editable ? chosen : picked}
      title={words}
      draggable={editable || undefined}
      onClick={() => (editable ? edit.onToggleStation(spot.id) : onOpen(spot.id))}
      onDragStart={
        editable
          ? (event) => {
              const ids = edit.selected.has(spot.id) ? [...edit.selected] : [spot.id];
              event.dataTransfer.setData(STATION_TYPE, JSON.stringify(ids));
              event.dataTransfer.effectAllowed = 'move';
            }
          : undefined
      }
      onDragEnd={editable ? () => setOver?.(null) : undefined}
      onPointerEnter={onHover && (() => onHover(spot.id))}
      onPointerLeave={onHover && (() => onHover(null))}
      {...dropProps}
      className="map-station absolute z-20 flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus-visible:outline-focus"
      style={{ left: spot.x, top: spot.y }}
    >
      {fx?.kind === 'on' && (
        <>
          <span aria-hidden="true" className="map-glow" key={`glow-${fx.run}`} />
          <span aria-hidden="true" className="map-spark" key={`spark-${fx.run}`} />
        </>
      )}
      <span
        data-fx={fx?.kind}
        className={cn(
          'relative flex h-7 w-7 items-center justify-center rounded-full bg-plate',
          (chosen || picked) && 'shadow-[0_0_0_2px_rgb(var(--color-ink)),0_0_0_4px_rgb(var(--color-signal))]',
          fx?.kind === 'on' && 'map-lamp-on',
          fx?.kind === 'off' && 'map-lamp-off'
        )}
      >
        <StationSymbol
          kind={station.symbol}
          size={shared ? 26 : 22}
          className={cn(station.tone ?? 'text-ink', (faint || stopped) && 'opacity-50')}
        />
      </span>
      {relayed && (
        <span
          aria-hidden="true"
          data-relayed
          className="absolute -right-1 -top-1 h-3.5 w-3.5 rounded-[5px] border-[3px] border-success bg-plate"
        />
      )}
      {/* The barrier: the line does not go on to this stop from the picked one. */}
      {stopped && barrier && (
        <span
          aria-hidden="true"
          className="absolute -left-1.5 top-0 h-8 w-[5px] rounded-pill bg-danger ring-2 ring-plate"
        />
      )}
      <span
        aria-hidden="true"
        style={spot.labelMax ? { maxWidth: spot.labelMax } : undefined}
        className={cn(
          'absolute truncate whitespace-nowrap font-semibold',
          spot.large ? 'text-body' : 'text-caption',
          LABEL_SIDE[spot.side],
          faint || stopped ? 'text-ink-muted' : 'text-ink',
          picked && 'rounded-control bg-signal px-2 font-bold text-on-signal',
          spot.labelMax
            ? 'w-max'
            : picked
              ? 'max-w-[170px]'
              : shared
                ? 'max-w-[140px] rounded-control bg-plate px-1.5'
                : 'w-[140px]'
        )}
      >
        {station.label}
      </span>
    </button>
  );
}

const STATION_TYPE = 'application/x-neronet-stations';
const LINE_TYPE = 'application/x-neronet-line';

function dropStations(event: React.DragEvent, edit: MapEdit, laneKey: string, setOver?: (key: string | null) => void) {
  event.preventDefault();
  setOver?.(null);
  const raw = event.dataTransfer.getData(STATION_TYPE);
  if (!raw) return;
  try {
    const ids = (JSON.parse(raw) as unknown[]).filter((id): id is string => typeof id === 'string');
    if (ids.length > 0) edit.onDropStations(ids, laneKey);
  } catch {
    // Not ours.
  }
}

/** The band of one line while editing: where stops and other lines can be dropped. */
function LaneZone({
  edit,
  laneKey,
  top,
  height,
  over,
  setOver
}: {
  edit: MapEdit;
  laneKey: string;
  top: number;
  height: number;
  over: boolean;
  setOver: (key: string | null) => void;
}) {
  if (!edit.droppable.has(laneKey)) return null;
  return (
    <div
      aria-hidden="true"
      data-lane-zone={laneKey}
      data-over={over || undefined}
      className={cn(
        'absolute left-0 right-0 rounded-control',
        over && 'bg-surface-hover outline outline-2 outline-ink'
      )}
      style={{ top, height }}
      onDragOver={(event) => {
        const types = event.dataTransfer.types;
        if (!types.includes(STATION_TYPE) && !types.includes(LINE_TYPE)) return;
        event.preventDefault();
        setOver(laneKey);
      }}
      onDragLeave={() => setOver(null)}
      onDrop={(event) => {
        const line = event.dataTransfer.getData(LINE_TYPE);
        if (line) {
          event.preventDefault();
          setOver(null);
          if (line !== laneKey) edit.onDropLine(line, laneKey);
          return;
        }
        dropStations(event, edit, laneKey, setOver);
      }}
    />
  );
}

/** The symbol colour a status uses on the map: a token for trouble, ink when all is well. */
export function mapTone(kind: StationKind): string | undefined {
  return kind === 'blocked' || kind === 'interrupted' || kind === 'unmeasured' ? STATION_TONE[kind] : undefined;
}

/** Where a station is drawn, with the path of its line and the other stops on it. */
function findSpot(layout: ReturnType<typeof layoutTransit>, id: string) {
  for (const placed of layout.lines) {
    const spot = placed.stations.find((station) => station.id === id);
    if (spot) {
      return { x: spot.x, y: spot.y, path: placed.path, others: placed.stations.filter((o) => o.id !== id) };
    }
  }
  const hub = layout.hubs.find((candidate) => candidate.id === id);
  const placed = hub && layout.lines.find((line) => line.key === hub.lineKeys[0]);
  if (hub && placed) return { x: hub.x, y: hub.y, path: placed.path, others: placed.stations };
  return null;
}

/** True while the page is in a background tab, so motion can stop. Only listens when `watch` is set. */
function useDocumentHidden(watch: boolean): boolean {
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.hidden);
  useEffect(() => {
    if (!watch) return;
    const update = () => setHidden(document.hidden);
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, [watch]);
  return hidden;
}

/**
 * Compares each refresh with the one before and plays an event for every station
 * that came into service (a current, then the lamp) or left it (a dim). Nothing
 * plays on the first render or under reduced motion; at most MAX_PLAYING lamps
 * run at once and the rest wait their turn.
 */
function useStationEvents(stations: MapStation[], reduced: boolean, still: boolean): StationFx[] {
  const previous = useRef<Map<string, boolean> | null>(null);
  const queue = useRef<StationFx[]>([]);
  const playing = useRef<StationFx[]>([]);
  const counter = useRef(0);
  const timers = useRef(new Set<number>());
  const [shown, setShown] = useState<StationFx[]>([]);

  const pump = useRef(() => {});
  pump.current = () => {
    let changed = false;
    while (queue.current.length > 0 && playing.current.filter((e) => e.kind === 'on').length < MAX_PLAYING) {
      const next = queue.current.shift()!;
      playing.current = [...playing.current.filter((e) => e.id !== next.id), next];
      changed = true;
      const timer = window.setTimeout(
        () => {
          timers.current.delete(timer);
          playing.current = playing.current.filter((e) => e !== next);
          setShown(playing.current);
          pump.current();
        },
        next.kind === 'on' ? ON_MS : OFF_MS
      );
      timers.current.add(timer);
    }
    if (changed) setShown(playing.current);
  };

  useEffect(
    () => () => {
      for (const timer of timers.current) window.clearTimeout(timer);
      timers.current.clear();
    },
    []
  );

  useEffect(() => {
    const now = snapshotService(stations);
    const changes = detectTransitions(previous.current, now);
    // Nor is the way back to the present a change.
    previous.current = still ? null : now;
    if (reduced || still || (changes.online.length === 0 && changes.offline.length === 0)) return;
    const make = (id: string, kind: 'on' | 'off'): StationFx => ({ id, kind, run: ++counter.current });
    queue.current.push(...changes.offline.map((id) => make(id, 'off')), ...changes.online.map((id) => make(id, 'on')));
    pump.current();
  });

  return shown;
}

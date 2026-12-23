import { useId, useState } from 'react';

import { cn } from '../ui/cn';
import { LINE_FILL, LINE_STROKE, StationButton, useStopFocus } from './TransitMap';
import type { MapLine, MapPick, MapStation, MapWays } from './TransitMap';
import { layoutRing } from './ringLayout';
import { useMeasuredWidth } from './useMeasuredWidth';
import { WayLine, curveInside, type MapWay } from './ways';
import './TransitMap.css';

/*
 * A small network as a circle line. The loop is the network, each stretch of it in the colour of
 * its group; the connections cross the inside, so the mesh itself is what the person sees. The
 * stops are the same buttons as on the long map (see TransitMap), with the same keyboard.
 */

export interface RingMapProps {
  lines: MapLine[];
  ways: MapWays;
  onOpenStation: (id: string) => void;
  picked?: MapPick;
  faint?: ReadonlySet<string>;
  help?: string;
  label: string;
}

const FALLBACK_WIDTH = 880;
/** Up to this many connections are all drawn in full. */
export const ALL_WAYS_MAX = 28;

export function RingMap({ lines, ways, onOpenStation, picked, faint, help, label }: RingMapProps) {
  const helpId = useId();
  const [frame, width] = useMeasuredWidth<HTMLDivElement>(FALLBACK_WIDTH);
  const [hovered, setHovered] = useState<string | null>(null);
  const stops = lines.flatMap((line) => line.stations.map((station) => ({ line, station })));
  const stationOf = new Map<string, MapStation>(stops.map(({ station }) => [station.id, station]));
  const ids = stops.map(({ station }) => station.id);
  const layout = layoutRing(
    lines.map((line) => ({ key: line.key, ids: line.stations.map((station) => station.id) })),
    width
  );
  const spotOf = new Map(layout.stops.map((stop) => [stop.id, stop]));
  const stopFocus = useStopFocus(frame, ids, picked?.id);
  // The connections of one device stand out: the one under the pointer, or the picked one.
  const subject = hovered ?? picked?.id ?? null;
  const ofSubject = (way: MapWay) => subject !== null && (way.from === subject || way.to === subject);
  // Too many to tell apart: they stay in the background, except those a rule cuts, until a device is looked at.
  const crowded = ways.ways.length > ALL_WAYS_MAX;
  const stepsBack = (way: MapWay) => (subject !== null ? !ofSubject(way) : crowded && way.kind !== 'blocked');
  // What stands out is drawn last, and a relay's mark over the lines that pass behind it.
  const order = (way: MapWay) =>
    (ways.selected === way.id ? 4 : stepsBack(way) ? 0 : 2) + (way.through || way.kind === 'relayed' ? 1 : 0);

  return (
    <div>
      <ul className="flex flex-wrap gap-x-6 gap-y-1">
        {lines.map((line) => (
          <li key={line.key} className="flex min-w-0 items-center gap-2 text-body font-bold text-ink">
            <span aria-hidden="true" className={cn('h-1.5 w-6 shrink-0 rounded-pill', LINE_FILL[line.colour])} />
            <span className="min-w-0 break-words">{line.heading}</span>
            {line.detail && <span className="shrink-0 font-normal text-ink-muted">{line.detail}</span>}
          </li>
        ))}
      </ul>
      <div
        ref={frame}
        role="group"
        aria-label={label}
        aria-describedby={help ? helpId : undefined}
        data-testid="transit-map"
        data-layout="ring"
        className="relative w-full"
        style={{ height: layout.height }}
      >
        {help && (
          <p id={helpId} className="sr-only">
            {help}
          </p>
        )}
        <svg
          width={width}
          height={layout.height}
          viewBox={`0 0 ${width} ${layout.height}`}
          aria-hidden="true"
          focusable="false"
          className="pointer-events-none absolute inset-0"
        >
          {[...ways.ways]
            .filter((way) => spotOf.has(way.from) && spotOf.has(way.to))
            .sort((a, b) => order(a) - order(b))
            .map((way) => (
              <WayLine
                key={way.id}
                way={way}
                curve={curveInside(spotOf.get(way.from)!, spotOf.get(way.to)!, layout.centre)}
                faint={stepsBack(way) && ways.selected !== way.id}
                selected={ways.selected === way.id}
                onOpen={ways.onOpen}
              />
            ))}
          {layout.stretches.map((stretch) => (
            <path
              key={stretch.key}
              d={stretch.path}
              data-line={stretch.key}
              fill="none"
              strokeWidth={10}
              strokeLinejoin="round"
              className={LINE_STROKE[lines.find((line) => line.key === stretch.key)!.colour]}
            />
          ))}
        </svg>
        {stops.map(({ line, station }) => (
          <StationButton
            key={station.id}
            spot={spotOf.get(station.id)!}
            station={stationOf.get(station.id)!}
            onOpen={onOpenStation}
            laneKey={line.key}
            {...stopFocus(station.id)}
            picked={picked ? picked.id === station.id : undefined}
            stopped={picked?.stopped.has(station.id) ? picked.stoppedLabel : undefined}
            barrier={false}
            faint={faint?.has(station.id) ?? false}
            onHover={setHovered}
          />
        ))}
      </div>
    </div>
  );
}

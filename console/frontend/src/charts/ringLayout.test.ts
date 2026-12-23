import { describe, expect, it } from 'vitest';

import { RING_MAX, layoutRing } from './ringLayout';
import { layoutVertical } from './transitLayout';
import { curveBeside, curveInside, splitCurve } from './ways';

const ids = (count: number, prefix = 's') => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

describe('layoutRing', () => {
  it('places every device once, with room for its name, at every size and width', () => {
    for (const width of [560, 640, 900, 1280])
      for (let count = 2; count <= RING_MAX; count++) {
        const { stops, height } = layoutRing([{ key: 'a', ids: ids(count) }], width);
        expect(new Set(stops.map((stop) => `${stop.x},${stop.y}`)).size).toBe(count);
        for (const stop of stops) {
          expect(stop.y).toBeGreaterThan(0);
          expect(stop.y).toBeLessThan(height);
          // The name stays inside the drawing.
          const [from, to] =
            stop.side === 'left'
              ? [stop.x - 22 - stop.labelMax, stop.x]
              : stop.side === 'right'
                ? [stop.x, stop.x + 22 + stop.labelMax]
                : [stop.x - stop.labelMax / 2, stop.x + stop.labelMax / 2];
          expect(from).toBeGreaterThanOrEqual(0);
          expect(to).toBeLessThanOrEqual(width);
        }
        // Names above or below never run into the next one, and stops at the side keep a line apart.
        for (const side of ['above', 'below'] as const) {
          const row = stops.filter((stop) => stop.side === side).sort((a, b) => a.x - b.x);
          row.slice(1).forEach((stop, i) => {
            expect(stop.x - row[i]!.x).toBeGreaterThanOrEqual((stop.labelMax + row[i]!.labelMax) / 2);
            expect(stop.x - row[i]!.x).toBeGreaterThan(80);
          });
        }
        for (const side of ['left', 'right'] as const) {
          const column = stops.filter((stop) => stop.side === side).sort((a, b) => a.y - b.y);
          column.slice(1).forEach((stop, i) => expect(stop.y - column[i]!.y).toBeGreaterThanOrEqual(40));
        }
      }
  });

  it('gives each group one unbroken stretch, and the stretches close the loop', () => {
    const { stretches } = layoutRing(
      [
        { key: 'a', ids: ids(5, 'a') },
        { key: 'empty', ids: [] },
        { key: 'b', ids: ids(1, 'b') },
        { key: 'c', ids: ids(3, 'c') }
      ],
      900
    );
    expect(stretches.map((stretch) => stretch.key)).toEqual(['a', 'b', 'c']);
    const ends = stretches.map(({ path }) => {
      const points = path.split(/[ML]/).filter(Boolean);
      return [points[0]!.trim(), points.at(-1)!.trim()];
    });
    ends.forEach(([, end], i) => expect(end).toBe(ends[(i + 1) % ends.length]![0]));
  });
});

describe('connections between stops', () => {
  const centre = { x: 100, y: 100 };

  it('cross the loop straight, and bend inside it between two stops of one side', () => {
    const middle = (curve: ReturnType<typeof curveInside>) => splitCurve(curve, 0.5)[0][3];
    const top = { x: 60, y: 0, side: 'above' };
    expect(middle(curveInside(top, { x: 60, y: 200, side: 'below' }, centre))).toEqual({ x: 60, y: 100 });
    expect(middle(curveInside(top, { x: 140, y: 0, side: 'above' }, centre)).y).toBeGreaterThan(20);
  });

  it('stay in the room left of a vertical line, and never run on each other', () => {
    const reach = (distance: number, longest: number) =>
      84 - splitCurve(curveBeside({ x: 84, y: 0 }, { x: 84, y: distance }, 68, longest), 0.5)[0][3].x;
    for (const longest of [46, 368, 15 * 46]) {
      expect(reach(longest, longest)).toBeLessThanOrEqual(68 + 1e-6);
      for (let distance = 46; distance < longest; distance += 46)
        expect(reach(distance + 46, longest) - reach(distance, longest)).toBeGreaterThan(3);
    }
  });
});

describe('layoutVertical', () => {
  it('lists every stop once down the page, a shared gateway first on its line', () => {
    const layout = layoutVertical(
      [
        { key: 'a', stationIds: ids(3, 'a') },
        { key: 'b', stationIds: ids(2, 'b') }
      ],
      358,
      [{ id: 'gw', kind: 'interchange', lineKeys: ['a', 'b'] }]
    );
    const stops = layout.lines.flatMap((line) => line.stations);
    expect(stops.map((stop) => stop.id)).toEqual(['gw', 'a0', 'a1', 'a2', 'b0', 'b1']);
    stops.slice(1).forEach((stop, i) => expect(stop.y - stops[i]!.y).toBeGreaterThanOrEqual(44));
    expect(layout.height).toBeGreaterThan(stops.at(-1)!.y + 20);
  });
});

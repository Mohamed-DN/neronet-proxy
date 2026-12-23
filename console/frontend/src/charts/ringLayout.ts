/*
 * A small network drawn as a circle line: the devices are stops around a loop with 45-degree
 * corners, and the connections between them cross the inside. Pure geometry, like transitLayout.
 *
 * Names are longer than they are tall, so the stops above and below need far more room between
 * them than the ones at the sides; the loop grows taller, not wider, when the row is full.
 */

export type RingSide = 'above' | 'below' | 'left' | 'right';

export interface RingStop {
  id: string;
  x: number;
  y: number;
  /** Where the name goes: outside the loop. */
  side: RingSide;
  /** The widest the name may be, in px. */
  labelMax: number;
}

export interface RingStretch {
  /** The group whose stops are on it. */
  key: string;
  path: string;
}

export interface RingLayout {
  width: number;
  height: number;
  centre: { x: number; y: number };
  stops: RingStop[];
  /** The loop, in one piece per group, each ending half way to the next group's first stop. */
  stretches: RingStretch[];
}

/** Room for the names beside the loop. */
const NAME_ROOM = 170;
const MAX_LOOP = 760;
const MIN_LOOP = 260;
/** The least distance between two stops with a name above or below. */
const ACROSS = 132;
/** The least distance between two stops at the side. */
const DOWN = 60;
const CORNER = 40;
const TOP = 52;
/** The most devices that are drawn as a loop. */
export const RING_MAX = 16;

type Point = [number, number];

/** How many stops go on each side, clockwise from the top. */
export function ringSides(count: number, across: number): { top: number; right: number; bottom: number; left: number } {
  let side = Math.max(1, Math.round(count * 0.2));
  while (count - 2 * side > 2 * across) side++;
  const right = Math.min(side, count);
  const left = Math.min(side, count - right);
  const rest = count - right - left;
  return { top: Math.ceil(rest / 2), right, bottom: Math.floor(rest / 2), left };
}

export function layoutRing(groups: Array<{ key: string; ids: string[] }>, width: number): RingLayout {
  const ids = groups.flatMap((group) => group.ids);
  const loop = Math.max(MIN_LOOP, Math.min(MAX_LOOP, width - 2 * NAME_ROOM));
  const across = Math.max(1, Math.floor((loop - 2 * CORNER) / ACROSS) + 1);
  const sides = ringSides(ids.length, across);
  const tall = Math.max(ids.length < 3 ? 160 : ids.length < 7 ? 280 : 330, sides.right * DOWN + 2 * CORNER);
  const left = Math.round((width - loop) / 2);
  const right = left + loop;
  const top = TOP;
  const bottom = top + tall;

  // The loop, clockwise from the start of its top side.
  const corners: Point[] = [
    [left + CORNER, top],
    [right - CORNER, top],
    [right, top + CORNER],
    [right, bottom - CORNER],
    [right - CORNER, bottom],
    [left + CORNER, bottom],
    [left, bottom - CORNER],
    [left, top + CORNER],
    [left + CORNER, top]
  ];
  const lengths = corners.slice(1).map(([x, y], i) => Math.hypot(x - corners[i]![0], y - corners[i]![1]));
  const starts = lengths.map((_, i) => lengths.slice(0, i).reduce((sum, length) => sum + length, 0));
  const total = lengths.reduce((sum, length) => sum + length, 0);

  // Each side is an edge of `corners`: its stops sit in the middle of equal shares of it.
  const spots: Array<{ at: number; side: RingSide; share: number }> = [];
  for (const [edge, side, count] of [
    [0, 'above', sides.top],
    [2, 'right', sides.right],
    [4, 'below', sides.bottom],
    [6, 'left', sides.left]
  ] as const) {
    const share = lengths[edge]! / Math.max(1, count);
    for (let k = 0; k < count; k++) spots.push({ at: starts[edge]! + share * (k + 0.5), side, share });
  }

  const pointAt = (distance: number): Point => {
    const at = ((distance % total) + total) % total;
    let edge = lengths.length - 1;
    while (edge > 0 && starts[edge]! > at) edge--;
    const t = (at - starts[edge]!) / lengths[edge]!;
    const [ax, ay] = corners[edge]!;
    const [bx, by] = corners[edge + 1]!;
    return [ax + (bx - ax) * t, ay + (by - ay) * t];
  };
  const slice = (from: number, to: number): string => {
    const points: Point[] = [pointAt(from)];
    for (const turn of [0, total, 2 * total])
      starts.forEach((start, i) => {
        if (start + turn > from && start + turn < to) points.push(corners[i]!);
      });
    points.push(pointAt(to));
    return points
      .map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`)
      .join(' ');
  };

  const stops = ids.map((id, i): RingStop => {
    const spot = spots[i]!;
    const [x, y] = pointAt(spot.at);
    const beside = spot.side === 'left' || spot.side === 'right';
    return {
      id,
      x,
      y,
      side: spot.side,
      labelMax: beside
        ? Math.max(80, left - 24)
        : Math.min(200, Math.floor(spot.share + (spot.share < ACROSS ? 0 : -8)))
    };
  });

  const filled = groups.filter((group) => group.ids.length > 0);
  let first = 0;
  const stretches = filled.map(({ key, ids: own }): RingStretch => {
    const last = first + own.length - 1;
    const start = first === 0 ? spots.at(-1)!.at - total : spots[first - 1]!.at;
    const end = last === ids.length - 1 ? spots[0]!.at + total : spots[last + 1]!.at;
    // The first stretch begins before the start of the loop: measure it one turn later.
    const turn = first === 0 ? total : 0;
    const path = slice((start + spots[first]!.at) / 2 + turn, (spots[last]!.at + end) / 2 + turn);
    first = last + 1;
    return { key, path: filled.length === 1 ? `${path} Z` : path };
  });
  return {
    width,
    height: bottom + TOP,
    centre: { x: (left + right) / 2, y: (top + bottom) / 2 },
    stops,
    stretches
  };
}

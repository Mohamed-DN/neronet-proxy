import { cn } from '../ui/cn';

/*
 * How the map draws the connection between two stops. The state is said by the drawing, never by
 * the colour alone:
 *
 *   direct        a full line
 *   relayed       a full line through an interchange
 *   unmeasured    a thin line
 *   offline       a dotted line
 *   blocked       a line cut in the middle, with a barrier on each side
 *   quarantined   a line cut beside the isolated device
 *
 * The curves are cubic, so a piece of one can be cut out exactly.
 */

export type WayKind = 'direct' | 'relayed' | 'unmeasured' | 'offline' | 'quarantined' | 'blocked';

export interface MapWay {
  id: string;
  from: string;
  to: string;
  kind: WayKind;
  /** The connection passes through a gateway or relay. */
  through?: boolean;
  /** For `quarantined`: the ends that are isolated. */
  isolated?: string[];
  /** What the pointer shows over it, such as "Laptop, NAS: direct". */
  description: string;
}

export const WAY_TONE: Record<WayKind, string> = {
  direct: 'text-success',
  relayed: 'text-success',
  unmeasured: 'text-ink-muted',
  offline: 'text-ink-muted',
  quarantined: 'text-danger',
  blocked: 'text-danger'
};

const stroke = { fill: 'none', stroke: 'currentColor', strokeLinejoin: 'round' } as const;

/** The stroke of a line in one state. */
export function wayStroke(kind: WayKind) {
  if (kind === 'offline')
    return { ...stroke, strokeWidth: 4, strokeDasharray: '0.5 7', strokeLinecap: 'round' } as const;
  if (kind === 'unmeasured') return { ...stroke, strokeWidth: 2.5 } as const;
  return { ...stroke, strokeWidth: 5 } as const;
}

export interface Point {
  x: number;
  y: number;
}
export type Curve = readonly [Point, Point, Point, Point];

const mix = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Cuts a curve at `t`: the piece before and the piece after. */
export function splitCurve([a, b, c, d]: Curve, t: number): [Curve, Curve] {
  const ab = mix(a, b, t);
  const bc = mix(b, c, t);
  const cd = mix(c, d, t);
  const abc = mix(ab, bc, t);
  const bcd = mix(bc, cd, t);
  const at = mix(abc, bcd, t);
  return [
    [a, ab, abc, at],
    [at, bcd, cd, d]
  ];
}

/** Between two stops of a loop: straight across it, or bent inside when both are on the same side. */
export function curveInside(a: Point & { side: string }, b: Point & { side: string }, centre: Point): Curve {
  const middle = mix(a, b, 0.5);
  const bend = a.side === b.side ? mix(middle, centre, 0.6) : middle;
  return [a, mix(a, bend, 2 / 3), mix(b, bend, 2 / 3), b];
}

/**
 * Between two stops of a vertical line: an arc on its left, wider the further apart they are.
 * `longest` is the greatest distance drawn: scaled to it, no two arcs from one stop run on each other.
 */
export function curveBeside(a: Point, b: Point, room: number, longest: number): Curve {
  const perPixel = Math.min(0.25, (room - 12) / Math.max(1, longest));
  const reach = (12 + Math.abs(a.y - b.y) * perPixel) * (4 / 3);
  return [a, { x: a.x - reach, y: a.y }, { x: b.x - reach, y: b.y }, b];
}

const round = (n: number) => Math.round(n * 10) / 10;
export const curvePath = ([a, b, c, d]: Curve) =>
  `M ${round(a.x)} ${round(a.y)} C ${round(b.x)} ${round(b.y)} ${round(c.x)} ${round(c.y)} ${round(d.x)} ${round(d.y)}`;

/** A short bar across the end of a curve. */
function barrier([, , c, d]: Curve): string {
  const length = Math.hypot(d.x - c.x, d.y - c.y) || 1;
  const nx = (-(d.y - c.y) / length) * 8;
  const ny = ((d.x - c.x) / length) * 8;
  return `M ${round(d.x - nx)} ${round(d.y - ny)} L ${round(d.x + nx)} ${round(d.y + ny)}`;
}

const reversed = ([a, b, c, d]: Curve): Curve => [d, c, b, a];

/** What is left of a stopped connection: up to the barrier in the middle, or beside the isolated end. */
function pieces(way: MapWay, curve: Curve): Curve[] {
  // The gaps are the same size on a short line and on a long one.
  const length = Math.max(1, Math.hypot(curve[3].x - curve[0].x, curve[3].y - curve[0].y));
  if (way.kind === 'blocked') {
    const half = Math.min(0.12, 10 / length);
    return [splitCurve(curve, 0.5 - half)[0], reversed(splitCurve(curve, 0.5 + half)[1])];
  }
  // The isolated device is left out of the line; with both isolated, both ends are cut.
  const from = way.isolated?.includes(way.from);
  const to = way.isolated?.includes(way.to);
  const gap = Math.min(0.35, 34 / length);
  if (from && to)
    return [reversed(splitCurve(curve, 0.5)[1]), splitCurve(curve, 0.5)[0]].map((c) => splitCurve(c, 1 - gap)[0]);
  return [from ? reversed(splitCurve(curve, gap)[1]) : splitCurve(curve, 1 - gap)[0]];
}

export function WayLine({
  way,
  curve,
  faint,
  selected,
  onOpen
}: {
  way: MapWay;
  curve: Curve;
  faint: boolean;
  selected: boolean;
  onOpen?: (id: string) => void;
}) {
  const stopped = way.kind === 'blocked' || way.kind === 'quarantined';
  const drawn = stopped ? pieces(way, curve) : [curve];
  const middle = splitCurve(curve, 0.5)[0][3];
  // The isolated stop already says so itself: its connections are thin, and do not outweigh the others.
  const base = wayStroke(way.kind);
  const weight = way.kind === 'quarantined' ? 2 : base.strokeWidth * 0.8;
  return (
    <g
      data-way={way.id}
      data-way-kind={way.kind}
      data-faint={faint || undefined}
      data-selected={selected || undefined}
      className={cn('map-way', WAY_TONE[way.kind])}
    >
      {selected && <path d={curvePath(curve)} fill="none" strokeWidth={13} className="stroke-signal" />}
      {drawn.map((piece, i) => (
        <g key={i}>
          <path d={curvePath(piece)} {...base} strokeWidth={weight} />
          {stopped && <path d={barrier(piece)} {...stroke} strokeWidth={weight + 0.5} />}
        </g>
      ))}
      {(way.through || way.kind === 'relayed') && !stopped && (
        <rect
          x={round(middle.x - 7)}
          y={round(middle.y - 7)}
          width="14"
          height="14"
          rx="4.5"
          className="fill-plate"
          stroke="currentColor"
          strokeWidth={3}
        />
      )}
      {onOpen && (
        // A wider place to click. The same connection opens from the device's details with the keyboard.
        <path
          d={curvePath(curve)}
          fill="none"
          stroke="transparent"
          strokeWidth={16}
          data-way-hit={way.id}
          className="pointer-events-auto cursor-pointer"
          onClick={() => onOpen(way.id)}
        >
          <title>{way.description}</title>
        </path>
      )}
    </g>
  );
}

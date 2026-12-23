import './LoginRoute.css';

/*
 * The mark, enlarged until it is a stretch of railway: the N of the logo as one
 * thick line that enters from the bottom edge, turns twice and leaves at the
 * top. It keeps the mark's geometry (45 degree diagonal, round joins). The stops
 * are holes in the line, so they show whatever ground it is drawn on.
 * Decoration: hidden from assistive technology.
 */

const LINE = 'M120 900V250L520 650V-60';

const STOPS: ReadonlyArray<readonly [number, number]> = [
  [120, 720],
  [120, 440],
  [253, 383],
  [387, 517],
  [520, 440]
];

export function LoginBrandMap({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 640 840"
      preserveAspectRatio="xMidYMid slice"
      className={className}
      aria-hidden="true"
      focusable="false"
      data-testid="login-map"
    >
      <path
        d={LINE}
        pathLength={1}
        fill="none"
        strokeWidth="76"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="login-line stroke-on-signal"
      />
      <g className="login-stops">
        {STOPS.map(([x, y]) => (
          <circle key={`${x}-${y}`} cx={x} cy={y} r="17" className="fill-signal" />
        ))}
        <circle cx="520" cy="190" r="46" strokeWidth="24" className="fill-paper stroke-on-signal" />
      </g>
    </svg>
  );
}

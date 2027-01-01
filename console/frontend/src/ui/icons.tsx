import { cn } from './cn';

/**
 * Every symbol of the console, drawn for NeroNet and for nothing else. None comes from an icon set, and none may be added
 * from one: draw it here, on the same grid.
 *
 * One line and one point. The line is the thing, the point is where it happens, as on the map a line has its stop.
 *
 * - The grid is 24, the drawing stays between 2 and 22, the line is 2.25 wide with round ends.
 * - A state has an outline of its own, so nobody has to tell colours apart: a ring that is open (works), a triangle
 *   (look here), a filled square (error), a switch (off), a clock (waiting), a question mark alone (unknown).
 * - What people know stays as it is: a bin is a bin.
 *
 * A symbol is as tall as its text to the eye (1.1 em with the air around the drawing) unless a class says otherwise. It is
 * hidden from screen readers: the word beside it, or the name of the button, says what it is. One that stands alone gets
 * an `aria-label`, and is then read as a picture with that name.
 */
export interface SymbolProps extends Omit<React.SVGProps<SVGSVGElement>, 'strokeWidth'> {
  size?: number | string;
}
export type SymbolIcon = (props: SymbolProps) => React.JSX.Element;

/** `points`: x, y and radius of each. `body`: what is filled; a hole in it is a shape inside the shape. */
const symbol = (line: string, points = '', body?: string, width = 2.25): SymbolIcon =>
  function Symbol({ size = '1.1em', className, ...props }) {
    const at = points ? points.split(' ') : [];
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        role={props['aria-label'] ? 'img' : undefined}
        aria-hidden={props['aria-label'] ? undefined : true}
        focusable="false"
        className={cn('shrink-0', className)}
        {...props}
      >
        {body && <path d={body} fillRule="evenodd" />}
        {line && (
          <path
            d={line}
            fill="none"
            stroke="currentColor"
            strokeWidth={width}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {at.map((x, i) => i % 3 === 0 && <circle key={i} cx={x} cy={at[i + 1]} r={at[i + 2]} />)}
      </svg>
    );
  };

export const AlertCircle = symbol(
  '',
  '19.3 4.7 2.3',
  'M7.5 3h7.1a4.9 4.9 0 0 0 6.4 6.4v7.1a4.5 4.5 0 0 1-4.5 4.5h-9A4.5 4.5 0 0 1 3 16.5v-9A4.5 4.5 0 0 1 7.5 3zM9.11 8.48L11.6 10.97L14.09 8.48A1.15 1.15 0 0 1 15.72 10.11L13.23 12.6L15.72 15.09A1.15 1.15 0 0 1 14.09 16.72L11.6 14.23L9.11 16.72A1.15 1.15 0 0 1 7.48 15.09L9.97 12.6L7.48 10.11A1.15 1.15 0 0 1 9.11 8.48Z'
);
export const ArrowDown = symbol('M12 8.6v11.2M5.9 13.9L12 20l6.1-6.1', '12 4.6 2');
export const ArrowDownLeft = symbol('M14.7 9.3L6 18M5.8 9.4v8.8h8.8', '17.6 6.4 2');
export const ArrowDownRight = symbol('M9.3 9.3L18 18M18.2 9.4v8.8H9.4', '6.4 6.4 2');
export const ArrowLeft = symbol('M15.4 12H4.2M10.1 5.9L4 12l6.1 6.1', '19.4 12 2');
export const ArrowRight = symbol('M8.6 12h11.2M13.9 5.9L20 12l-6.1 6.1', '4.6 12 2');
export const ArrowUp = symbol('M12 15.4V4.2M5.9 10.1L12 4l6.1 6.1', '12 19.4 2');
export const ArrowUpRight = symbol('M9.3 14.7L18 6M9.4 5.8h8.8v8.8', '6.4 17.6 2');
export const Building2 = symbol(
  'M5.2 20.6V5.4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v15.2M15.2 10.2h2a2 2 0 0 1 2 2v8.4M2.8 20.6h18.4M10.2 20.4v-3.2',
  '10.2 8.4 1.7 10.2 12.8 1.7'
);
export const Check = symbol('M4 12.8l5.2 5.2L18 7.6', '19.4 5.9 2.1');
export const ChevronDown = symbol('M5 9l7 7 7-7', '');
export const ChevronRight = symbol('M9 5l7 7-7 7', '');
export const ChevronUp = symbol('M5 15l7-7 7 7', '');
export const ChevronsUpDown = symbol('M7 9.2l5-5 5 5M7 14.8l5 5 5-5', '');
export const Circle = symbol('M12 3.3a8.7 8.7 0 1 1 0 17.4 8.7 8.7 0 0 1 0-17.4z', '');
export const CircleCheck = symbol('M14.6 3.9A9 9 0 1 0 19.9 11M7.6 12.2l3.5 3.5 6.9-8.2', '19.3 5.6 2.3');
export const CircleDot = symbol('M12 3.3a8.7 8.7 0 1 1 0 17.4 8.7 8.7 0 0 1 0-17.4z', '12 12 3.5');
export const CircleHelp = symbol(
  'M6.9 8.3a5.1 5.1 0 1 1 7.8 4.3c-1.8 1.2-2.7 1.8-2.7 3.2',
  '12 20.1 2.2',
  undefined,
  2.6
);
export const CircleOff = symbol(
  'M3.4 9.7a8.9 8.9 0 0 1 6-6M14.6 3.7a8.9 8.9 0 0 1 6 6M20.6 14.3a8.9 8.9 0 0 1-6 6M9.4 20.3a8.9 8.9 0 0 1-6-6',
  ''
);
export const Clock = symbol('M19.9 8.2A8.8 8.8 0 1 1 15.8 4M12 7.6V12l3 2.2', '18.9 5.1 1.9');
export const CloudOff = symbol(
  'M10.3 5.8a5.6 5.6 0 0 1 7.3 4.3 4 4 0 0 1 2.7 6.4M15.6 18.6H7.2a4.6 4.6 0 0 1-.9-9.1M4.2 4.2l15 15',
  '19.7 19.7 1.9'
);
export const Construction = symbol(
  'M3.8 7h16.4v6.4H3.8zM9.4 7l-3 6.4M15.8 7l-3 6.4M6.6 13.4v7M17.4 13.4v7',
  '6.6 4 1.5 17.4 4 1.5'
);
export const Copy = symbol(
  'M15.6 4.9v-.2A1.7 1.7 0 0 0 13.9 3H5a2 2 0 0 0-2 2v8.9c0 .9.8 1.7 1.7 1.7h.2M10.7 8.7h8.1a2 2 0 0 1 2 2v8.1a2 2 0 0 1-2 2h-8.1a2 2 0 0 1-2-2v-8.1a2 2 0 0 1 2-2z',
  '14.75 14.75 1.9'
);
export const Download = symbol(
  'M12 8v7.4M7.2 11.4L12 16l4.8-4.6M4 16.6v1.9a2.2 2.2 0 0 0 2.2 2.2h11.6a2.2 2.2 0 0 0 2.2-2.2v-1.9',
  '12 4.2 2'
);
export const Ellipsis = symbol('', '4.6 12 2 12 12 2 19.4 12 2');
export const ExternalLink = symbol(
  'M10 4.2H6.2A2.2 2.2 0 0 0 4 6.4v11.4A2.2 2.2 0 0 0 6.2 20h11.4a2.2 2.2 0 0 0 2.2-2.2V14M14.6 3.8h5.6v5.6M20 4l-7 7',
  '10.6 13.4 1.9'
);
export const EyeOff = symbol(
  'M6.3 7.2C4.6 8.4 3.3 10.1 2.5 12c1.7 3.9 5.3 6.4 9.5 6.4 1.5 0 2.9-.3 4.2-.9M10.3 5.7c5-.7 9.3 2 11.2 6.3-.4 1-1 1.9-1.7 2.7M4.2 3.8l14.6 15.4',
  '19.4 19.8 1.9'
);
export const FileLock2 = symbol(
  'M9.6 20.8H6.8a2.2 2.2 0 0 1-2.2-2.2V5.4a2.2 2.2 0 0 1 2.2-2.2h6.2l5.4 5.2M14.6 15.4v-1.2a2 2 0 0 1 4 0v1.2M13.8 15.4h5.6a1.2 1.2 0 0 1 1.2 1.2v3a1.2 1.2 0 0 1-1.2 1.2h-5.6a1.2 1.2 0 0 1-1.2-1.2v-3a1.2 1.2 0 0 1 1.2-1.2z',
  '13 8.4 1.6',
  undefined,
  2
);
export const Flame = symbol(
  'M12.6 2.9c.6 3.7 6 5.9 6 11.2a6.6 6.6 0 0 1-13.2 0c0-2.5 1.2-4.2 2.7-5.6.2 1.7.8 2.6 1.9 3.2-.4-3.5.5-6.7 2.6-8.8z',
  '12 16 2'
);
export const Globe = symbol(
  'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM3.4 12h17.2M12 3.2c-5 5-5 12.6 0 17.6',
  '15.3 12 2.1'
);
export const GripVertical = symbol('', '9 5.4 1.8 15 5.4 1.8 9 12 1.8 15 12 1.8 9 18.6 1.8 15 18.6 1.8');
export const History = symbol('M4.2 14.2A8.3 8.3 0 1 0 6.1 6.2M5.4 2.6v4.4h4.4M12 8v4.4l2.9 1.9', '');
export const House = symbol('M3.4 11.2L12 3.8l8.6 7.4M5.8 9.6v8.8a2 2 0 0 0 2 2h8.4a2 2 0 0 0 2-2V9.6', '12 14.2 2.2');
export const Info = symbol(
  'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM10.3 11.2H12v5.3M9.9 16.6h4.2',
  '11.9 7.6 1.6',
  undefined,
  2
);
export const KeyRound = symbol(
  'M7.6 11.2a4.9 4.9 0 1 1 0 9.8 4.9 4.9 0 0 1 0-9.8zM11.2 12.7l8.5-8.9M15.6 8.2l3 2.9M19.3 4.2l1.6 1.6',
  '7.6 16.1 1.6'
);
export const Laptop = symbol('M6.6 4.8h10.8a2 2 0 0 1 2 2v8.4H4.6V6.8a2 2 0 0 1 2-2zM2.4 19.3h19.2', '12 10 1.8');
export const Link2 = symbol('M10 7.2H7.3a4.8 4.8 0 0 0 0 9.6H10M14 7.2h2.7a4.8 4.8 0 0 1 0 9.6H14', '12 12 2');
export const List = symbol('M9.6 5.8h10.6M9.6 12h10.6M9.6 18.2h10.6', '4.7 5.8 1.8 4.7 12 1.8 4.7 18.2 1.8');
export const Loader = symbol('M19.9 8.2A8.8 8.8 0 1 1 15.8 4', '18.9 5.1 1.9');
export const Lock = symbol(
  'M7.6 10.2V7.6a4.4 4.4 0 0 1 8.8 0v2.6M6.4 10.2h11.2a2 2 0 0 1 2 2v6.6a2 2 0 0 1-2 2H6.4a2 2 0 0 1-2-2v-6.6a2 2 0 0 1 2-2z',
  '12 15.5 2'
);
export const LogOut = symbol(
  'M12.6 3.8H6.8a2.4 2.4 0 0 0-2.4 2.4v11.6a2.4 2.4 0 0 0 2.4 2.4h5.8M14 12h6.6M17 7.9l4.1 4.1-4.1 4.1',
  '10 12 2'
);
export const Mail = symbol(
  'M5 5.2h14a2 2 0 0 1 2 2v9.6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7.2a2 2 0 0 1 2-2zM3.6 7.4L10 12.2M20.4 7.4L14 12.2',
  '12 13.3 2.1'
);
export const Monitor = symbol(
  'M5 3.8h14a2 2 0 0 1 2 2v8.4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5.8a2 2 0 0 1 2-2zM12 16.2v4.2M7.8 20.6h8.4',
  '12 10 1.8'
);
export const MonitorSmartphone = symbol(
  'M11.4 16.4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h11.6a2 2 0 0 1 2 2M6.8 20.2h4.6M16.4 9.8h3.4a1.6 1.6 0 0 1 1.6 1.6v7.8a1.6 1.6 0 0 1-1.6 1.6h-3.4a1.6 1.6 0 0 1-1.6-1.6v-7.8a1.6 1.6 0 0 1 1.6-1.6z',
  '18.1 17.3 1.3'
);
export const Moon = symbol('M19.9 14.4A8.4 8.4 0 1 1 9.6 4.1a6.8 6.8 0 0 0 10.3 10.3z', '17.2 6.6 1.8');
export const Network = symbol(
  'M5.2 15.3v-1.1a2.2 2.2 0 0 1 2.2-2.2h9.2a2.2 2.2 0 0 1 2.2 2.2v1.1M12 8.2V12M5.2 15.9a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8zM18.8 15.9a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8z',
  '12 5.3 2.7'
);
export const Pencil = symbol(
  'M9.3 18.9l-4.6.4.5-4.6L16.1 3.9c.8-.8 2-.8 2.8 0l1.2 1.2c.8.8.8 2 0 2.8z',
  '18.8 19.1 1.9'
);
export const Play = symbol(
  'M8.8 4.8l10 5.9a1.5 1.5 0 0 1 0 2.6l-10 5.9a1.5 1.5 0 0 1-2.3-1.3V6.1a1.5 1.5 0 0 1 2.3-1.3z',
  '10.8 12 1.9'
);
export const Plus = symbol('M3.6 12h15M12 4v16', '19.2 12 2.3');
export const Printer = symbol(
  'M7.2 8V4.8a1.4 1.4 0 0 1 1.4-1.4h6.8a1.4 1.4 0 0 1 1.4 1.4V8M6.6 17H5.4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h13.2a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-1.2M7.2 14.2h9.6v6.4H7.2z',
  '16.8 11.2 1.3'
);
export const RefreshCcw = symbol('M4.2 14.2A8.3 8.3 0 1 0 6.1 6.2M5.4 2.6v4.4h4.4', '12 12 2');
export const RefreshCw = symbol('M19.8 14.2A8.3 8.3 0 1 1 17.9 6.2M18.6 2.6v4.4h-4.4', '12 12 2');
export const Route = symbol(
  'M8 18.6h7.6a3.3 3.3 0 0 0 0-6.6H8.4a3.3 3.3 0 0 1 0-6.6h6.8M5.4 16.2a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8z',
  '18.4 5.4 2.7'
);
export const Scissors = symbol(
  'M6.1 3.9a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2zM6.1 14.9a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2zM8.3 8L20.4 17.4M8.3 16l3.1-2.4M14.9 10.9l5.5-4.3',
  ''
);
export const Search = symbol('M10 3.2a6.9 6.9 0 1 1 0 13.8 6.9 6.9 0 0 1 0-13.8zM15 15l4 4', '19.4 19.4 2.3');
export const SearchX = symbol(
  'M10 3.2a6.9 6.9 0 1 1 0 13.8 6.9 6.9 0 0 1 0-13.8zM15 15l4 4M7.9 8l4.2 4.2M12.1 8l-4.2 4.2',
  '19.4 19.4 2.3'
);
export const Send = symbol('M20.4 3.6L3.6 9.9l7 3.5 3.5 7zM10.6 13.4l3.2-3.2', '15 9 1.3');
export const Settings = symbol(
  'M10.7 3.5a2.6 2.6 0 0 1 2.6 0l5.3 3.1a2.6 2.6 0 0 1 1.3 2.3v6.2a2.6 2.6 0 0 1-1.3 2.3l-5.3 3.1a2.6 2.6 0 0 1-2.6 0l-5.3-3.1a2.6 2.6 0 0 1-1.3-2.3V8.9a2.6 2.6 0 0 1 1.3-2.3z',
  '12 12 3.2'
);
export const Share2 = symbol(
  'M5.5 12h2.3c5 0 3.2-6.2 8.3-6.2M7.8 12c5 0 3.2 6.2 8.3 6.2M18.5 3.4a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8zM18.5 15.8a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8z',
  '4.9 12 2.5'
);
export const Shield = symbol(
  'M12 3.2c2.3 1.9 4.9 2.8 7.8 2.9v5.3c0 4.7-2.9 7.9-7.8 9.6-4.9-1.7-7.8-4.9-7.8-9.6V6.1c2.9-.1 5.5-1 7.8-2.9z',
  '12 12 2.1'
);
export const ShieldAlert = symbol(
  'M12 3.2c2.3 1.9 4.9 2.8 7.8 2.9v5.3c0 4.7-2.9 7.9-7.8 9.6-4.9-1.7-7.8-4.9-7.8-9.6V6.1c2.9-.1 5.5-1 7.8-2.9zM12 8v4.4',
  '12 16.1 1.7'
);
export const ShieldCheck = symbol(
  'M19.8 12.2c-.3 4.3-3.2 7.2-7.8 8.8-4.9-1.7-7.8-4.9-7.8-9.6V6.1C7.1 6 9.7 5.1 12 3.2c.9.8 1.9 1.4 2.9 1.9M8.3 11.7l3.2 3.2 5.6-6.3',
  '18.8 6.7 2.1'
);
export const Skull = symbol(
  'M8.2 17.4c-2.7-1.3-4.4-3.7-4.4-6.7C3.8 6.4 7.4 3.2 12 3.2s8.2 3.2 8.2 7.5c0 3-1.7 5.4-4.4 6.7v1.8a1.6 1.6 0 0 1-1.6 1.6H9.8a1.6 1.6 0 0 1-1.6-1.6zM12 17.6v3',
  '8.8 11.4 1.9 15.2 11.4 1.9'
);
export const Sliders = symbol('M3.4 7.4h7.2M18.8 7.4h1.8M3.4 16.6h1.8M13.4 16.6h7.2', '14.7 7.4 2.5 9.3 16.6 2.5');
export const Smartphone = symbol(
  'M8.6 2.8h6.8a2.2 2.2 0 0 1 2.2 2.2v14a2.2 2.2 0 0 1-2.2 2.2H8.6A2.2 2.2 0 0 1 6.4 19V5a2.2 2.2 0 0 1 2.2-2.2z',
  '12 16.7 1.7'
);
export const Sun = symbol(
  'M12 3v1.6M12 19.4V21M3 12h1.6M19.4 12H21M5.6 5.6l1.2 1.2M17.2 17.2l1.2 1.2M5.6 18.4l1.2-1.2M17.2 6.8l1.2-1.2',
  '12 12 4.4'
);
export const SwitchOff = symbol('M7.5 6.2h9a5.8 5.8 0 0 1 0 11.6h-9a5.8 5.8 0 0 1 0-11.6z', '7.9 12 2.5');
export const Terminal = symbol('M4.4 6l6 6-6 6M12.6 18.2h4.2', '19.8 18.2 1.8');
export const Trash2 = symbol(
  'M3.2 7.4h17.6M5.2 7.4l1 11.3a2.6 2.6 0 0 0 2.6 2.4h6.4a2.6 2.6 0 0 0 2.6-2.4l1-11.3M12 11.8v4.8',
  '12 5 2.7'
);
export const TriangleAlert = symbol(
  'M8.4 20.2H4.6c-1.4 0-2.2-1.4-1.5-2.6L10.5 4.5c.7-1.2 2.3-1.2 3 0l7.4 13.1c.7 1.2-.1 2.6-1.5 2.6h-3.8M12 9.2v5.4',
  '12 19.6 2'
);
export const Unlink = symbol(
  'M8.8 7.2H7.3a4.8 4.8 0 0 0 0 9.6h1.5M15.2 7.2h1.5a4.8 4.8 0 0 1 0 9.6h-1.5M14.2 19.3L9.8 4.7',
  ''
);
export const User = symbol('M4.2 20.6v-.8a7.8 6.6 0 0 1 15.6 0v.8', '12 6.9 3.7');
export const UserCheck = symbol('M2.6 20.6v-.7a6.8 6.2 0 0 1 12.2-3.8M14.8 10.8l2.3 2.3 4-4.8', '9.2 7.6 3.5');
export const UserPlus = symbol('M2.6 20.6v-.7a6.8 6.2 0 0 1 13.4-.6M15 10.4h6.6M18.3 7.1v6.6', '9.2 7.6 3.5');
export const Users = symbol(
  'M2.6 20v-.6a6.4 5.7 0 0 1 12.8 0v.6M17.1 13.7c2.6.4 4.3 2.4 4.3 5.3v1',
  '9 7.5 3.3 17.3 8.1 2.3'
);
export const WifiOff = symbol(
  'M2.8 9.3a13.6 13.6 0 0 1 4-2.5M11.4 5.7a13.7 13.7 0 0 1 9.8 3.6M6.3 13.3a8.6 8.6 0 0 1 3.9-2.2M4.3 3.6L18.6 18',
  '12 18.3 2.1 19.5 18.9 1.9'
);
export const X = symbol('M5.6 5.6l12.8 12.8M5.6 18.4L17 7', '18 6 2.3');
export const Zap = symbol('M13.2 3L5 13.4h5.8L9.6 21 19 9.8h-6.4z', '');

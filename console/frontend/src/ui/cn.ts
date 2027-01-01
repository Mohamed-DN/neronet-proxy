import { clsx, type ClassValue } from 'clsx';
import { createTailwindMerge } from 'tailwind-merge';

/*
 * Which classes set the same property. The library's own list has every utility of Tailwind and was twice as large as
 * the library itself, in the first load of every page; this one has those the console uses. cnGroups.test.ts compares the two
 * for each pair of classes in src, so a new class that is missing here fails there.
 */
const any = () => true;
const size = (value: string) => /^\d+(\.\d+)?$|^\[[\d.]+(px|rem)\]$/.test(value);
/** Groups in which every value of one prefix sets the same property, as in p-4. */
const same = (...prefixes: string[]) => Object.fromEntries(prefixes.map((prefix) => [prefix, [{ [prefix]: [any] }]]));
/** Groups of whole class names. */
const oneOf = (group: string, names: string) => ({ [group]: names.split(' ') });

const merge = createTailwindMerge(() => ({
  cacheSize: 500,
  theme: {},
  classGroups: {
    ...same('columns', 'inset', 'inset-x', 'inset-y', 'top', 'right', 'bottom', 'left', 'z', 'grid-cols', 'col-span'),
    ...same('gap', 'gap-x', 'gap-y', 'p', 'px', 'py', 'ps', 'pt', 'pr', 'pb', 'pl'),
    ...same('m', 'mx', 'my', 'ms', 'mt', 'mr', 'mb', 'ml', 'space-x', 'space-y', 'scroll-mt'),
    ...same('w', 'min-w', 'max-w', 'h', 'min-h', 'max-h', 'tracking', 'line-clamp', 'leading', 'bg', 'opacity'),
    ...same('underline-offset', 'animate', 'rotate', 'translate-x', 'translate-y', 'accent', 'cursor'),
    ...same('pointer-events', 'select', 'fill', 'stroke', 'justify', 'items', 'self', 'break-inside', 'content'),
    ...same('list', 'align', 'whitespace', 'break', 'overflow', 'overflow-x', 'overflow-y'),
    ...oneOf('display', 'block inline-block inline flex inline-flex table grid contents hidden'),
    ...oneOf('position', 'static fixed absolute relative sticky'),
    ...oneOf('visibility', 'visible invisible collapse'),
    ...oneOf('direction', 'flex-row flex-col flex-row-reverse flex-col-reverse'),
    ...oneOf('wrap', 'flex-wrap flex-nowrap'),
    ...oneOf('case', 'uppercase lowercase capitalize normal-case'),
    ...oneOf('sr', 'sr-only not-sr-only'),
    ...oneOf('family', 'font-mono font-sans'),
    flex: [{ flex: [any] }],
    grow: [{ grow: ['', any], 'flex-grow': ['', any] }],
    shrink: [{ shrink: ['', any], 'flex-shrink': ['', any] }],
    weight: [{ font: [any] }],
    'rounded-t': [{ 'rounded-t': ['', any] }],
    'rounded-b': [{ 'rounded-b': ['', any] }],
    rounded: [{ rounded: ['', any] }],
    transition: [{ transition: ['', any] }],
    decoration: ['underline', 'line-through', 'no-underline'],
    'decoration-style': [{ decoration: ['solid', 'dashed', 'dotted'] }],
    'decoration-width': [{ decoration: [size] }],
    ...oneOf('truncate', 'truncate'),
    ...oneOf('filter', 'filter'),
    ...oneOf('blur', 'blur'),
    'text-align': [{ text: ['left', 'center', 'right', 'start', 'end'] }],
    'text-wrap': [{ text: ['wrap', 'nowrap', 'balance', 'pretty'] }],
    // The semantic sizes of tailwind.config.js. Taken for colours, text-caption would remove text-accent-contrast from a
    // primary button.
    'text-size': [
      {
        text: [
          'micro',
          'caption',
          'label',
          'body',
          'lead',
          'heading',
          'title',
          'page',
          'display',
          'metric',
          'figure',
          '3xl',
          size
        ]
      }
    ],
    'text-color': [{ text: [any] }],
    'border-width': [{ border: ['', size] }],
    'border-y': [{ 'border-y': ['', size] }],
    'border-t': [{ 'border-t': ['', size] }],
    'border-b': [{ 'border-b': ['', size] }],
    'border-l': [{ 'border-l': ['', size] }],
    'border-style': [{ border: ['solid', 'dashed', 'dotted', 'none'] }],
    'border-collapse': [{ border: ['collapse', 'separate'] }],
    'border-color': [{ border: [any] }],
    'divide-y': [{ 'divide-y': ['', size] }],
    'divide-color': [{ divide: [any] }],
    'outline-style': [{ outline: ['none'] }],
    'outline-width': [{ outline: ['', size] }],
    'outline-color': [{ outline: [any] }],
    shadow: [{ shadow: ['', 'none', any] }],
    'ring-width': [{ ring: ['', size] }],
    'ring-color': [{ ring: [any] }]
  },
  conflictingClassGroups: {
    inset: ['inset-x', 'inset-y', 'top', 'right', 'bottom', 'left'],
    'inset-x': ['right', 'left'],
    'inset-y': ['top', 'bottom'],
    overflow: ['overflow-x', 'overflow-y'],
    flex: ['grow', 'shrink'],
    gap: ['gap-x', 'gap-y'],
    p: ['px', 'py', 'ps', 'pt', 'pr', 'pb', 'pl'],
    px: ['pr', 'pl'],
    py: ['pt', 'pb'],
    m: ['mx', 'my', 'ms', 'mt', 'mr', 'mb', 'ml'],
    mx: ['mr', 'ml'],
    my: ['mt', 'mb'],
    'text-size': ['leading'],
    rounded: ['rounded-t', 'rounded-b'],
    'line-clamp': ['display', 'overflow'],
    'border-width': ['border-y', 'border-t', 'border-b', 'border-l'],
    'border-y': ['border-t', 'border-b']
  },
  conflictingClassGroupModifiers: { 'text-size': ['leading'] },
  orderSensitiveModifiers: ['before', 'after', 'placeholder', 'file', 'marker', 'selection', 'backdrop']
}));

/**
 * Joins class names and lets a later one win over an earlier one for the same
 * Tailwind property, so a caller can pass `className="px-6"` to a component
 * whose default is `px-3` without the two fighting in the stylesheet.
 */
export function cn(...values: ClassValue[]): string {
  return merge(clsx(values));
}

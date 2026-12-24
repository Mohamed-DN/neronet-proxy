import postcss from 'postcss';
import tailwindcss, { type Config } from 'tailwindcss';
import { extendTailwindMerge } from 'tailwind-merge';
import { expect, it } from 'vitest';

import config from '../../tailwind.config.js';
import { cn } from './cn';

/** The library with every utility of Tailwind, and the names tailwind.config.js adds. */
const whole = extendTailwindMerge({
  extend: {
    theme: { radius: ['control', 'card', 'plate', 'pill'] },
    classGroups: {
      z: [{ z: ['sticky', 'drawer', 'overlay', 'popover', 'toast'] }],
      animate: [{ animate: ['pulse-subtle', 'shimmer'] }],
      'max-h': ['max-h-none'],
      grow: ['flex-grow', 'flex-grow-0'],
      shrink: ['flex-shrink', 'flex-shrink-0'],
      shadow: [{ shadow: ['raised', 'overlay', 'popover'] }],
      'font-size': [
        {
          text: ['micro', 'caption', 'label', 'body', 'lead', 'heading', 'title', 'page', 'display', 'metric', 'figure']
        }
      ]
    }
  }
});

it('joins every two classes of the console as the whole list of the library does', async () => {
  const { root } = await postcss([tailwindcss(config as unknown as Config)]).process(
    '@tailwind components; @tailwind utilities;',
    {
      from: undefined
    }
  );
  const classes = new Set<string>();
  root.walkRules((rule) => {
    for (const [, name = ''] of rule.selector.matchAll(/\.((?:\\2c |\\.|[\w-])+)/g)) {
      // Without its variants: hover:p-2 meets hover:p-4 as p-2 meets p-4.
      classes.add(
        name
          .replace(/\\2c /g, ',')
          .replace(/\\(.)/g, '$1')
          .replace(/^(?:[\w-]+(?:\[[^\]]*\])?:|\[[^\]]*\]:)+/, '')
      );
    }
  });
  expect(classes.size).toBeGreaterThan(400);
  const wrong: string[] = [];
  for (const a of classes) {
    for (const b of classes) {
      // The same class twice does nothing.
      if (a === b) continue;
      const pair = `${a} ${b}`;
      if (cn(pair) !== whole(pair)) wrong.push(`${pair}: ${cn(pair)}, not ${whole(pair)}`);
    }
  }
  expect(wrong.slice(0, 20)).toEqual([]);
}, 60_000);

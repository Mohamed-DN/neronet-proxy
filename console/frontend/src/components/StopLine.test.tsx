import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RouteId } from '../routes/paths';
import { StopLine } from './StopLine';

// jsdom lays nothing out: every stop is 120 px wide, in a line 300 px wide.
const scrolled = new WeakMap<Element, number>();
const layout: Record<string, PropertyDescriptor> = {
  offsetLeft: {
    get(this: HTMLElement) {
      return 120 * [...this.parentElement!.children].indexOf(this);
    }
  },
  offsetWidth: { get: () => 120 },
  clientWidth: { get: () => 300 },
  scrollLeft: {
    get(this: Element) {
      return scrolled.get(this) ?? 0;
    },
    set(this: Element, value: number) {
      scrolled.set(this, value);
    }
  }
};

describe('the line of stops on a narrow screen', () => {
  beforeEach(() => {
    for (const [name, property] of Object.entries(layout)) {
      Object.defineProperty(HTMLElement.prototype, name, { configurable: true, ...property });
    }
  });
  afterEach(() => {
    for (const name of Object.keys(layout)) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  });

  const scrollFor = (hereId: RouteId) => {
    const { container } = render(
      <MemoryRouter>
        <StopLine stops={['overview', 'topology', 'nodes', 'subnets']} hereId={hereId} label="Pages" />
      </MemoryRouter>
    );
    return container.querySelector('ol')!.scrollLeft;
  };

  it('stays at its start while the name of the current stop shows from there', () => {
    expect(scrollFor('topology')).toBe(0);
  });

  it('otherwise starts before the whole of the stop that comes before the current one', () => {
    // The second stop begins at 120; 32 px before it is the blank end of the first.
    expect(scrollFor('nodes')).toBe(88);
  });
});

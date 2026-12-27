import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useScrollEdges } from './useScrollEdges';

function Box() {
  return <div ref={useScrollEdges<HTMLDivElement>()} data-testid="box" />;
}

describe('the soft edge of what scrolls sideways', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is where something lies beyond, and nowhere when all fits', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
    const whole = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(250);
    render(<Box />);
    const box = screen.getByTestId('box');
    expect(box.dataset.more).toBe('end');

    box.scrollLeft = 60;
    fireEvent.scroll(box);
    expect(box.dataset.more).toBe('both');

    box.scrollLeft = 150;
    fireEvent.scroll(box);
    expect(box.dataset.more).toBe('start');

    whole.mockReturnValue(100);
    box.scrollLeft = 0;
    fireEvent.scroll(box);
    expect(box.dataset.more).toBeUndefined();
  });
});

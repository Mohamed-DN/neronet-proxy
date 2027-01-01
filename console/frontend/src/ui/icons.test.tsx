import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { KeyRound } from './icons';

describe('symbols', () => {
  it('is read by its name when it has one', () => {
    render(<KeyRound aria-label="From NeroID" />);
    expect(screen.getByRole('img', { name: 'From NeroID' })).not.toHaveAttribute('aria-hidden');
  });

  it('is hidden from screen readers when it has none', () => {
    const { container } = render(<KeyRound />);
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
});

import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../i18n';
import { renderUI } from '../test/harness';
import { stubLayout } from '../test/layout';
import { ResponsiveDetail } from './ResponsiveDetail';

afterEach(() => vi.unstubAllGlobals());

describe('the sign of an open item', () => {
  // It carries the actions of the item, so losing it at one size loses them.
  it.each(['phone', 'tablet', 'desktop'] as const)('is there on a %s', (size) => {
    stubLayout(size);
    renderUI(
      <ResponsiveDetail
        open
        onClose={() => {}}
        title="NAS"
        desktop="page"
        list={<p>list</p>}
        sign={<button type="button">Test connection</button>}
      >
        <p>facts</p>
      </ResponsiveDetail>
    );
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeInTheDocument();
    expect(screen.getByText('facts')).toBeInTheDocument();
  });
});

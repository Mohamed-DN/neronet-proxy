import { flushSync } from 'react-dom';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { renderUI } from '../test/harness';
import { Disclosure } from './Disclosure';

describe('a menu entry', () => {
  it('runs its action before the menu closes, as a browser delivers the click', async () => {
    const signOut = vi.fn();
    renderUI(
      <div data-testid="outside">
        <Disclosure trigger="Account">
          <button type="button" onClick={signOut}>
            Sign out
          </button>
        </Disclosure>
      </div>
    );
    // Between two listeners a browser lets React render what is pending; jsdom does not. Rendering here,
    // between the menu and the place where React listens, is that moment.
    screen.getByTestId('outside').addEventListener('click', () => flushSync(() => {}));

    await userEvent.click(screen.getByRole('button', { name: 'Account' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
  });

  it('leaves the menu open for a choice marked to keep it', async () => {
    renderUI(
      <Disclosure trigger="Account">
        <div data-keep-open="">
          <button type="button">Dark</button>
        </div>
      </Disclosure>
    );
    await userEvent.click(screen.getByRole('button', { name: 'Account' }));
    await userEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(screen.getByRole('button', { name: 'Dark' })).toBeInTheDocument();
  });
});

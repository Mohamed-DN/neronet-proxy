import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { renderUI } from '../test/harness';
import { HomeScreenHint } from './HomeScreenHint';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36';

function onDevice(userAgent: string, standalone = false) {
  vi.stubGlobal('navigator', { userAgent, platform: '', maxTouchPoints: 5, standalone, language: 'en' });
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('HomeScreenHint', () => {
  it('says on an iPhone where Safari keeps it, and does not come back once put away', async () => {
    onDevice(IPHONE);
    const { unmount } = renderUI(<HomeScreenHint />);
    expect(screen.getByText(/tap Share/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Do not show again' }));
    expect(screen.queryByTestId('home-screen-hint')).toBeNull();
    unmount();
    renderUI(<HomeScreenHint />);
    expect(screen.queryByTestId('home-screen-hint')).toBeNull();
  });

  it('turns the browser offer into a button on Android', async () => {
    onDevice(ANDROID);
    renderUI(<HomeScreenHint />);
    const offer = Object.assign(new Event('beforeinstallprompt'), { prompt: vi.fn(async () => {}) });
    act(() => void window.dispatchEvent(offer));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Add to home screen' }));
    expect(offer.prompt).toHaveBeenCalledOnce();
  });

  it('says nothing in the installed app or on a computer', () => {
    onDevice(IPHONE, true);
    const { unmount } = renderUI(<HomeScreenHint />);
    expect(screen.queryByTestId('home-screen-hint')).toBeNull();
    unmount();
    onDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0');
    renderUI(<HomeScreenHint />);
    expect(screen.queryByTestId('home-screen-hint')).toBeNull();
  });
});

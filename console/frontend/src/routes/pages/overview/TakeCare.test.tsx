import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../../../services/queries';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { TakeCare } from './TakeCare';

const GIB = 2 ** 30;

function show(alerts: unknown, storage: unknown) {
  const fetchMock = vi.fn(
    async (url: string) => new Response(JSON.stringify(url.includes('/alerts') ? alerts : storage), { status: 200 })
  );
  vi.stubGlobal('fetch', fetchMock);
  const view = renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <TakeCare />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...view, fetchMock };
}

describe('what somebody has to see to, on the overview', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is silent while alerts reach somebody and the disk has room', async () => {
    const { container, fetchMock } = show({ anybody_hears: true }, { servers: [], server_disk: null });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(container).toHaveTextContent('');
  });

  const mine = { public_key: 'BAAA', may_turn_on: true, browsers: [] };

  it('says that alerts reach nobody, and turns them on right there', async () => {
    const asked = vi.fn(async () => {
      throw new DOMException('no', 'NotAllowedError');
    });
    vi.stubGlobal('PushManager', class {});
    vi.stubGlobal('Notification', { permission: 'default' });
    const pushManager = { getSubscription: async () => null, subscribe: asked };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistration: async () => ({ pushManager }) }
    });
    try {
      show({ ...mine, anybody_hears: false, phone_hears: false }, { servers: [] });
      expect(await screen.findByText('Alerts reach nobody')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      await userEvent.click(await screen.findByRole('button', { name: 'Turn on alerts here' }));
      expect(asked).toHaveBeenCalledOnce();
      expect(await screen.findByRole('alert')).toHaveTextContent(/browser did not allow/);
    } finally {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });

  it('shows how to turn them on on a phone, when they reach a computer only', async () => {
    show({ ...mine, anybody_hears: true, phone_hears: false }, { servers: [] });
    expect(await screen.findByText('Alerts reach no phone')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on on the phone' }));
    const dialog = await screen.findByRole('dialog', { name: 'Alerts on the phone' });
    expect(dialog).toHaveTextContent(/Add to Home Screen/);
    expect(
      await screen.findByRole('img', { name: `Code that opens ${window.location.origin}/settings` })
    ).toBeVisible();
    await expectNoAxeViolations(dialog);
  });

  it('says when the server could not be reached, and offers what tells of it meanwhile', async () => {
    const stop = { stopped_at: '2026-12-25T02:12:00Z', back_at: '2026-12-25T02:40:00Z' };
    const { unmount } = show({ anybody_hears: true }, { server_stop: stop, server_watch: null });
    expect(await screen.findByRole('link', { name: 'Be told while it is off, too' })).toHaveAttribute(
      'href',
      '/settings'
    );
    unmount();
    const { unmount: next } = show(
      { anybody_hears: true },
      { server_stop: { ...stop, seen_by: 'Oracle' }, server_watch: { name: 'Oracle', ended: false } }
    );
    expect(await screen.findByText(/^Oracle could not reach the server: .*2026/)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    next();
    show({ anybody_hears: true }, { server_watch: { name: 'Oracle', ended: true } });
    expect(await screen.findByText('Oracle no longer watches the server from outside')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Choose a device again' })).toHaveAttribute('href', '/settings');
  });

  it('says from when to when the server was off, without alarm', async () => {
    show(
      { anybody_hears: true },
      { servers: [], server_stop: { stopped_at: '2026-12-25T02:12:00Z', back_at: '2026-12-25T02:40:00Z' } }
    );
    expect(await screen.findByText(/^The server was off: .*2026.* to .*2026/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says when everything on the server is erased, and where to stop that', async () => {
    show({ anybody_hears: true }, { servers: [], erases_at: '2026-12-27T10:00:00Z' });
    expect(await screen.findByRole('alert')).toHaveTextContent(/Everything on this server is erased on .*2026/);
    expect(screen.getByRole('link')).toHaveAttribute('href', '/nuke?tab=countdown');
  });

  it('says what stops when the disk of the server is full, and what to do', async () => {
    const { container } = show(
      { anybody_hears: true },
      { servers: [], server_disk: { level: 'low', free_bytes: 2.9 * GIB, total_bytes: 50 * GIB } }
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Little room is left on the disk of this server 2.9 GB of 50 GB are free.');
    expect(alert).toHaveTextContent(/nobody can sign in.*Free space/);
    await expectNoAxeViolations(container);
  });
});

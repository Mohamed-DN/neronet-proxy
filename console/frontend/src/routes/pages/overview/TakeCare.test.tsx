import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../../../services/queries';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { TakeCare } from './TakeCare';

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
      expect(await screen.findByText('Alerts have no recipient')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      await userEvent.click(await screen.findByRole('button', { name: 'Turn on in this browser' }));
      expect(asked).toHaveBeenCalledOnce();
      expect(await screen.findByRole('alert')).toHaveTextContent("didn't allow notifications");
    } finally {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });

  it('shows how to turn them on on a phone, when they reach a computer only', async () => {
    show({ ...mine, anybody_hears: true, phone_hears: false }, { servers: [] });
    expect(await screen.findByText('Alerts reach no phone')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Set up on phone' }));
    const dialog = await screen.findByRole('dialog', { name: 'Alerts on the phone' });
    expect(dialog).toHaveTextContent(/Add to Home Screen/);
    expect(
      await screen.findByRole('img', { name: `QR code to open ${window.location.origin}/alerts/where` })
    ).toBeVisible();
    await expectNoAxeViolations(dialog);
  });

  it('says when the server could not be reached, and offers what tells of it meanwhile', async () => {
    const stop = { stopped_at: '2026-12-25T02:12:00Z', back_at: '2026-12-25T02:40:00Z' };
    const { unmount } = show({ anybody_hears: true }, { server_stop: stop, server_watch: null });
    expect(await screen.findByRole('link', { name: 'Get alerts even when the server is off' })).toHaveAttribute(
      'href',
      '/alerts/where'
    );
    unmount();
    const { unmount: next } = show(
      { anybody_hears: true },
      { server_stop: { ...stop, seen_by: 'Oracle' }, server_watch: { ended: false } }
    );
    expect(await screen.findByText(/^Oracle couldn't reach the server from .*\d{2}:\d{2}/)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    next();
    show({ anybody_hears: true }, { server_watch: { ended: true } });
    expect(await screen.findByText('No device monitors the server from outside anymore.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Choose a device' })).toHaveAttribute('href', '/alerts/where');
  });

  it('says from when to when the server was off, without alarm', async () => {
    show(
      { anybody_hears: true },
      { servers: [], server_stop: { stopped_at: '2026-12-25T02:12:00Z', back_at: '2026-12-25T02:40:00Z' } }
    );
    expect(await screen.findByText(/^The server was off from .*\d{2}:\d{2}.* to .*\d{2}:\d{2}/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says when everything on the server is erased, and where to stop that', async () => {
    show({ anybody_hears: true }, { servers: [], erases_at: '2026-12-27T10:00:00Z' });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /all data on this server will be erased on .*\d{2}:\d{2}/
    );
    expect(screen.getByRole('link')).toHaveAttribute('href', '/nuke?tab=countdown');
  });

  it('says what stops when the disk of the server is full, and what to do', async () => {
    const { container } = show(
      { anybody_hears: true },
      { servers: [], server_disk: { level: 'low', free_bytes: 2.9e9, total_bytes: 2e12 } }
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Server disk space is low. 2.9 GB of 2.0 TB free.');
    expect(alert).toHaveTextContent(/no one can sign in, no device can join/);
    await expectNoAxeViolations(container);
  });
});

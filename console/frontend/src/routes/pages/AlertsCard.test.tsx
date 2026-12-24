import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { AlertsCard } from './AlertsCard';

const ENDPOINT = 'https://updates.push.services.mozilla.com/wpush/v2/abc';
const browser = (id: string, label: string, hash: string) => ({
  id,
  label,
  endpoint_hash: hash,
  created_at: '2026-12-20T10:00:00Z',
  sent_at: null,
  failed_at: null as string | null
});

async function hashOf(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A browser that can be told, and the control plane's list. Returns what was sent to it. */
function setUp({
  browsers = [] as ReturnType<typeof browser>[],
  worker = true,
  permission = 'default',
  outcome = 'sent',
  old = false,
  refusing = false,
  notMember = false,
  mayTurnOn = true,
  leftOver = false
} = {}) {
  const sent: string[] = [];
  let subscribed = browsers.length > 0;
  const subscription = {
    endpoint: ENDPOINT,
    toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'k', auth: 'a' } }),
    unsubscribe: async () => {
      subscribed = false;
      return true;
    }
  };
  const pushManager = {
    getSubscription: async () => (subscribed ? subscription : null),
    subscribe: async () => {
      if (permission === 'refused') throw new DOMException('no', 'NotAllowedError');
      subscribed = true;
      return subscription;
    }
  };
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: async () => (worker ? { pushManager } : undefined) }
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') sent.push(`${method} ${String(url).replace(/^.*\/api/, '')} ${init?.body ?? ''}`.trim());
      if (method === 'PUT') browsers.push(browser('alr-1', 'Firefox (Linux)', await hashOf(ENDPOINT)));
      if (method === 'DELETE') browsers.splice(0);
      const body =
        old || (notMember && method === 'PUT')
          ? { error: 'no', code: 'not_a_member' }
          : method === 'GET'
            ? { public_key: 'BAAA', browsers, may_turn_on: mayTurnOn }
            : { outcome };
      return new Response(JSON.stringify(body), {
        status: old ? 404 : method !== 'PUT' ? 200 : notMember ? 403 : refusing ? 409 : 200,
        headers: { 'Content-Type': 'application/json' }
      });
    })
  );
  const view = renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <AlertsCard leftOver={leftOver} />
    </QueryClientProvider>
  );
  return { sent, isSubscribed: () => subscribed, ...view };
}

describe('alerts on this browser', () => {
  it('says why an account that is no member of the organisation cannot turn them on', async () => {
    const { isSubscribed } = setUp({ notMember: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on alerts here' }));
    expect(await screen.findByText(/not a member of this organisation/)).toBeInTheDocument();
    expect(isSubscribed()).toBe(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('turns them on, tries them and turns them off', async () => {
    const { sent, container, isSubscribed } = setUp();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on alerts here' }));
    expect(await screen.findByText('Alerts are on here.')).toBeInTheDocument();
    expect(sent[0]).toMatch(/^PUT \/alerts\/browser .*"keys":\{"p256dh":"k","auth":"a"\}.*"language":"en"/);
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('button', { name: 'Send a trial' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/^Sent/);
    await userEvent.click(screen.getByRole('button', { name: /^Turn off alerts on/ }));
    expect(await screen.findByRole('button', { name: 'Turn on alerts here' })).toBeInTheDocument();
    await waitFor(() => expect(isSubscribed()).toBe(false));
    expect(sent.slice(1)).toEqual(['POST /alerts/browser/alr-1/trial', 'DELETE /alerts/browser/alr-1']);
  });

  it('says that the browser said no', async () => {
    const { sent } = setUp({ permission: 'refused' });
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on alerts here' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('did not allow them');
    expect(sent).toEqual([]);
  });

  it('does not blame the browser, nor leave it subscribed, when the server refuses it', async () => {
    const { isSubscribed } = setUp({ refusing: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on alerts here' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Alerts could not be turned on/);
    expect(isSubscribed()).toBe(false);
  });

  it('says that a trial did not leave', async () => {
    setUp({ browsers: [browser('alr-1', 'Firefox', await hashOf(ENDPOINT))], outcome: 'failed' });
    await userEvent.click(await screen.findByRole('button', { name: 'Send a trial' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('was not sent');
  });

  it('explains what is missing where it cannot work', async () => {
    const { unmount } = setUp({ permission: 'denied' });
    expect(await screen.findByText(/blocks notifications/)).toBeInTheDocument();
    unmount();
    setUp({ worker: false });
    expect(await screen.findByText(/must be open over HTTPS/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('lists the other browsers, with one that did not get its last alert', async () => {
    const phone = { ...browser('alr-2', 'Safari (iPhone)', 'other'), failed_at: '2026-12-21T10:00:00Z' };
    const { sent } = setUp({ browsers: [phone] });
    expect(await screen.findByText('The last alert did not arrive')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Turn off alerts on Safari (iPhone)' }));
    await waitFor(() => expect(sent).toEqual(['DELETE /alerts/browser/alr-2']));
  });

  it('lets who is no longer an administrator remove their browsers, and only that', async () => {
    const left = { mayTurnOn: false, leftOver: true };
    const { sent, container } = setUp({ ...left, browsers: [browser('alr-1', 'Firefox', await hashOf(ENDPOINT))] });
    expect(await screen.findByText(/no longer an administrator/)).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('button', { name: 'Turn off alerts on Firefox' }));
    await waitFor(() => expect(screen.queryByRole('heading')).not.toBeInTheDocument());
    expect(sent).toEqual(['DELETE /alerts/browser/alr-1']);
  });

  it('shows an administrator nothing where the left over ones are', async () => {
    setUp({ leftOver: true, browsers: [browser('alr-1', 'Firefox', 'other')] });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('is not there with a control plane that has no alerts', async () => {
    setUp({ old: true });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });
});

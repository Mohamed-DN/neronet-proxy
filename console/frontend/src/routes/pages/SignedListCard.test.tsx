import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { SignedListCard } from './SignedListCard';

const show = (role = 'super-admin') =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <SignedListCard orgId="org-1" user={{ role }} />
    </QueryClientProvider>
  );
const LIST = {
  organization_id: 'org-1',
  serial: 5,
  uploaded_at: '2026-12-20T10:00:00Z',
  devices: [],
  waiting: { new: ['Tablet'], changed: [], removed: ['Old phone'] },
  checked_by: ['Home server']
};

describe('SignedListCard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });
  const answer = (put: () => Response, list: unknown = LIST) => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? put() : new Response(JSON.stringify(list), { status: 200 })
    );
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };
  const sent = (fetch: ReturnType<typeof answer>) => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT');

  it('says which devices wait for a signature, and who checks the list', async () => {
    answer(() => new Response('{}', { status: 200 }));
    const { container } = show();
    expect(await screen.findByText('New: Tablet')).toBeInTheDocument();
    expect(screen.getByText('Removed: Old phone')).toBeInTheDocument();
    expect(screen.queryByText(/^Changed/)).toBeNull();
    expect(screen.getByText('Verified by: Home server')).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('hands in the list that comes back from neronet-sign', async () => {
    const fetch = answer(() => new Response('{}', { status: 200 }));
    sessionStorage.setItem('neronet-signing', 'pass');
    window.history.replaceState(null, '', `/settings?signing=pass#signed-list=${btoa('{"signed":1}')}`);
    show();
    expect(await screen.findByText(/Signed list uploaded/)).toBeInTheDocument();
    expect(JSON.parse(String(sent(fetch)[0]?.[1]?.body))).toEqual({ bundle: '{"signed":1}' });
    expect(window.location.hash).toBe('');
  });

  it('says what to do about a list that is refused', async () => {
    const fetch = answer(() => new Response('{"error":"no","code":"older_list"}', { status: 409 }), {
      ...LIST,
      checked_by: []
    });
    show();
    expect(await screen.findByText(/protection is not active/)).toBeInTheDocument();
    await userEvent.upload(screen.getByLabelText('Upload signed list', { selector: 'input' }), [
      // jsdom's File cannot be read.
      Object.assign(new File([''], 'devices-signed.json', { type: 'application/json' }), {
        text: async () => '{"signed":1}\n'
      })
    ]);
    expect(await screen.findByText(/If it isn't yours, remove it first/)).toBeInTheDocument();
    await waitFor(() => expect(JSON.parse(String(sent(fetch)[0]?.[1]?.body)).bundle).toBe('{"signed":1}'));
  });

  it('leads to neronet-sign only after saying that it has to be open', async () => {
    answer(() => new Response('{}', { status: 200 }));
    const assign = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      hash: '',
      search: '',
      pathname: '/settings',
      origin: 'https://net.example',
      assign
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Sign on this computer' }));
    expect(await screen.findByText(/Open neronet-sign on this computer/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /from GitHub/ })).toHaveAttribute(
      'href',
      expect.stringContaining('/releases')
    );
    expect(assign).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(assign).toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/127\.0\.0\.1:7643\/#/));
  });

  it('is absent for whoever may not decide it', () => {
    answer(() => new Response('{}', { status: 200 }));
    show('user');
    expect(screen.queryByText('Signed list of devices')).toBeNull();
  });
});

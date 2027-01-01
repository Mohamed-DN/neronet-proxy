import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import type { SplitDevice } from '../../services/queries/splitDns';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { SplitDnsCard } from './SplitDnsCard';

const HOME: SplitDevice = {
  id: 'n-home',
  name: 'Home',
  online: true,
  ready: true,
  domains: [],
  resolver: null,
  state: null
};
const ON: SplitDevice = { ...HOME, domains: ['home.example.com'], resolver: '192.168.7.5:53', state: 'on' };

/** The server: it reads `device`, and answers a change with `change`. */
function serve(device: SplitDevice | null, change: [number, unknown] = [200, {}]) {
  const sent: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return new Response(JSON.stringify({ devices: device ? [device] : [] }));
      sent.push({ url: String(url).replace(/^.*\/api/, ''), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(change[1]), { status: change[0] });
    })
  );
  return sent;
}
const show = (role = 'owner') =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <SplitDnsCard user={{ role } as never} />
      </MemoryRouter>
    </QueryClientProvider>
  );
const domains = () => screen.findByRole('textbox', { name: 'Domains' });
const address = () => screen.getByRole('textbox', { name: 'DNS server address' });
const save = () => screen.getByRole('button', { name: 'Save' });

describe('SplitDnsCard', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('says when NeroNet needs a name that moved below a domain', async () => {
    serve({ ...ON, in_use: 'gw.home.example.com' });
    show();
    expect(await screen.findByText(/^NeroNet needs gw\.home\.example\.com/)).toBeInTheDocument();
  });

  it('sends the domains and the address, and shows them as they were kept', async () => {
    const sent = serve(HOME, [200, { devices: [{ ...ON, state: null }] }]);
    const { container } = show();
    expect(await domains()).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
    expect(save()).toBeDisabled();
    await userEvent.type(await domains(), '*.Home.example.com');
    expect(save()).toBeDisabled();
    await userEvent.type(address(), '192.168.7.5');
    await userEvent.click(save());
    expect(await screen.findByText("Waiting for the DNS server's first response")).toBeInTheDocument();
    expect(sent).toEqual([
      { url: '/split-dns/devices/n-home', body: { domains: ['*.Home.example.com'], resolver: '192.168.7.5' } }
    ]);
    expect(await domains()).toHaveValue('home.example.com');
    expect(address()).toHaveValue('192.168.7.5');
    await expectNoAxeViolations(container);
  });

  it('turns it off', async () => {
    const sent = serve(ON, [200, { devices: [HOME] }]);
    show();
    expect(await screen.findByText('On: the DNS server is responding')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(address()).toHaveValue(''));
    expect(sent[0]?.body).toEqual({ domains: [] });
    expect(screen.queryByText('On: the DNS server is responding')).toBeNull();
  });

  it.each([
    [400, { code: 'not_a_domain', domain: 'com' }, /^com can't be used/],
    [409, { code: 'domain_in_use', domain: 'console.example.com' }, /^NeroNet needs console\.example\.com/],
    [400, { code: 'domain_count' }, /up to 16 domains/],
    [400, { code: 'not_a_home_address' }, /^Enter a local network address/],
    [409, { code: 'device_too_old' }, /Reload the page/]
  ])('says what was refused: %s %o', async (status, body, words) => {
    serve(ON, [status, { error: 'no', ...body }]);
    show();
    await userEvent.type(await domains(), '\ncom');
    await userEvent.click(save());
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(await domains()).toHaveValue('home.example.com\ncom');
  });

  it('says that the DNS server is silent, or the device away', async () => {
    serve({ ...ON, state: 'silent' });
    const { unmount } = show();
    expect(await screen.findByText(/^The DNS server isn't responding/)).toBeInTheDocument();
    unmount();
    serve({ ...ON, online: false });
    show();
    expect(await screen.findByText('Device not connected')).toBeInTheDocument();
  });

  it('is closed for an old device and for who may only read, and shows the way without a gateway', async () => {
    serve({ ...HOME, ready: false });
    const old = show();
    expect(await domains()).toBeDisabled();
    expect(screen.getByText('Update NeroNet on this device.')).toBeInTheDocument();
    old.unmount();
    serve(ON);
    const reader = show('auditor');
    expect(await domains()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    reader.unmount();
    serve(null);
    show();
    expect(await screen.findByText('A gateway or an exit node is required.')).toBeInTheDocument();
  });
});

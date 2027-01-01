import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import type { FilterDevice, NameFilterData } from '../../services/queries/nameFilter';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { NameFilterCard } from './NameFilterCard';

const HOME: FilterDevice = {
  id: 'n-home',
  name: 'Home',
  online: true,
  ready: true,
  mode: 'none',
  resolver: null,
  state: null,
  entries: 0
};
const DATA: NameFilterData = {
  lists: [
    { id: 'ads', on: true, entries: 104000, fetched_at: '2026-12-24T10:00:00Z', failing: false },
    { id: 'ads_strict', on: false, entries: 0, fetched_at: null, failing: false },
    { id: 'danger', on: true, entries: 279000, fetched_at: '2026-12-24T10:00:00Z', failing: false }
  ],
  exceptions: ['shop.example'],
  devices: [HOME]
};
const withDevice = (part: Partial<FilterDevice>, more: Partial<NameFilterData> = {}) => ({
  ...DATA,
  ...more,
  devices: [{ ...HOME, ...part }]
});

/** The server: it reads `data`, and answers a change with `change`. */
function serve(data: NameFilterData, change: [number, unknown] = [200, data]) {
  const sent: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return new Response(JSON.stringify(data));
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
        <NameFilterCard user={{ role } as never} />
      </MemoryRouter>
    </QueryClientProvider>
  );
async function choose(option: string) {
  await userEvent.click(await screen.findByRole('combobox', { name: 'Home' }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

describe('NameFilterCard', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is off, and shows no list, until somebody turns it on', async () => {
    const sent = serve(DATA, [200, withDevice({ mode: 'lists' })]);
    const { container } = show();
    expect(await screen.findByRole('combobox', { name: 'Home' })).toHaveTextContent('No filtering');
    expect(screen.queryByRole('checkbox')).toBeNull();
    await choose('NeroNet blocklists');
    expect(await screen.findByText('Downloading the blocklists')).toBeInTheDocument();
    expect(sent).toEqual([{ url: '/name-filter/devices/n-home', body: { mode: 'lists' } }]);
    expect(screen.getByRole('checkbox', { name: 'Ads and trackers' })).toBeChecked();
    await expectNoAxeViolations(container);
  });

  it('says that nothing is blocked when no list is chosen', async () => {
    serve(withDevice({ mode: 'lists', state: 'loading' }, { lists: DATA.lists.map((l) => ({ ...l, on: false })) }));
    show();
    expect(await screen.findByText('No category selected')).toBeInTheDocument();
    expect(screen.queryByText('Downloading the blocklists')).toBeNull();
  });

  it('asks for the address before it uses the filter of the home', async () => {
    const sent = serve(DATA, [200, withDevice({ mode: 'own', resolver: '192.168.7.5:53', state: 'on' })]);
    show();
    await choose('Custom DNS server');
    expect(sent).toEqual([]);
    await userEvent.type(screen.getByRole('textbox', { name: 'DNS server address' }), '192.168.7.5');
    await userEvent.click(screen.getByRole('button', { name: 'Use this DNS server' }));
    expect(await screen.findByText('On: the DNS server is responding')).toBeInTheDocument();
    expect(sent).toEqual([{ url: '/name-filter/devices/n-home', body: { mode: 'own', resolver: '192.168.7.5' } }]);
  });

  it('says which address it needs', async () => {
    serve(DATA, [400, { error: 'refused', code: 'not_a_home_address' }]);
    show();
    await choose('Custom DNS server');
    await userEvent.type(screen.getByRole('textbox', { name: 'DNS server address' }), '9.9.9.9');
    await userEvent.click(screen.getByRole('button', { name: 'Use this DNS server' }));
    expect(await screen.findByText(/Enter a local network address, for example 192\.168\.7\.5/)).toBeInTheDocument();
  });

  it.each([
    [{ mode: 'lists', state: 'on', entries: 383000 }, 'On: 383,000 domains blocked'],
    [{ mode: 'lists', state: 'failed' }, /It retries automatically/],
    [{ mode: 'own', state: 'silent' }, /filtering is paused and all traffic is allowed/],
    [{ mode: 'own', state: 'silent', online: false }, 'Device not connected'],
    [{ ready: false }, 'Update NeroNet on this device.']
  ] as [Partial<FilterDevice>, string | RegExp][])('says how the filter is doing: %o', async (part, words) => {
    serve(withDevice(part));
    show();
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it('keeps one of the two lists for ads', async () => {
    const strict = {
      ...DATA,
      lists: DATA.lists.map((l) => (l.id === 'danger' ? l : { ...l, on: l.id === 'ads_strict' }))
    };
    const on = { mode: 'lists', state: 'on' } as const;
    const sent = serve(withDevice(on), [200, withDevice(on, { lists: strict.lists })]);
    show();
    await userEvent.click(await screen.findByRole('checkbox', { name: /^Strict protection/ }));
    expect(sent.at(-1)?.body).toEqual({ lists: ['danger', 'ads_strict'] });
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Strict protection/ })).toBeChecked());
    await userEvent.click(screen.getByRole('checkbox', { name: /^Strict protection/ }));
    expect(sent.at(-1)?.body).toEqual({ lists: ['danger', 'ads'] });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ads and trackers' }));
    expect(sent.at(-1)?.body).toEqual({ lists: ['danger'] });
  });

  it('saves the exceptions, one on each line', async () => {
    const sent = serve(withDevice({ mode: 'lists', state: 'on' }), [400, { error: 'refused', code: 'not_a_name' }]);
    show();
    const field = await screen.findByRole('textbox', { name: 'Allowed domains' });
    expect(screen.getByRole('button', { name: 'Save allowed domains' })).toBeDisabled();
    await userEvent.type(field, '\nbank.example');
    await userEvent.click(screen.getByRole('button', { name: 'Save allowed domains' }));
    expect(sent.at(-1)?.body).toEqual({ exceptions: ['shop.example', 'bank.example'] });
    expect(await screen.findByText(/One line isn't a valid domain/)).toBeInTheDocument();
  });

  it('is only read by who may not change it', async () => {
    serve(withDevice({ mode: 'lists', state: 'on' }));
    const { container } = show('auditor');
    expect(await screen.findByRole('combobox', { name: 'Home' })).toBeDisabled();
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled();
    expect(within(container).queryByRole('button', { name: 'Save allowed domains' })).toBeNull();
  });
});

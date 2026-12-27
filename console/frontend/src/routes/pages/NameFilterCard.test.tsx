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
    expect(await screen.findByRole('combobox', { name: 'Home' })).toHaveTextContent('Block nothing');
    expect(screen.queryByRole('checkbox')).toBeNull();
    await choose("Block with NeroNet's lists");
    expect(await screen.findByText('The device is getting the lists')).toBeInTheDocument();
    expect(sent).toEqual([{ url: '/name-filter/devices/n-home', body: { mode: 'lists' } }]);
    expect(screen.getByRole('checkbox', { name: 'Ads and trackers' })).toBeChecked();
    await expectNoAxeViolations(container);
  });

  it('says that nothing is blocked when no list is chosen', async () => {
    serve(withDevice({ mode: 'lists', state: 'loading' }, { lists: DATA.lists.map((l) => ({ ...l, on: false })) }));
    show();
    expect(await screen.findByText('Nothing is blocked: choose below what to block')).toBeInTheDocument();
    expect(screen.queryByText('The device is getting the lists')).toBeNull();
  });

  it('asks for the address before it uses the filter of the home', async () => {
    const sent = serve(DATA, [200, withDevice({ mode: 'own', resolver: '192.168.1.5:53', state: 'on' })]);
    show();
    await choose('Use the filter I have at home');
    expect(sent).toEqual([]);
    await userEvent.type(screen.getByRole('textbox', { name: 'Address of the filter' }), '192.168.1.5');
    await userEvent.click(screen.getByRole('button', { name: 'Use this filter' }));
    expect(await screen.findByText('On: your filter answers')).toBeInTheDocument();
    expect(sent).toEqual([{ url: '/name-filter/devices/n-home', body: { mode: 'own', resolver: '192.168.1.5' } }]);
  });

  it('says which address it needs', async () => {
    serve(DATA, [400, { error: 'refused', code: 'not_a_home_address' }]);
    show();
    await choose('Use the filter I have at home');
    await userEvent.type(screen.getByRole('textbox', { name: 'Address of the filter' }), '9.9.9.9');
    await userEvent.click(screen.getByRole('button', { name: 'Use this filter' }));
    expect(await screen.findByText(/Write an address of the home network/)).toBeInTheDocument();
  });

  it.each([
    [{ mode: 'lists', state: 'on', entries: 383000 }, 'On: 383,000 addresses blocked'],
    [{ mode: 'lists', state: 'failed' }, /Not on yet/],
    [{ mode: 'own', state: 'silent' }, /everything passes for now/],
    [{ mode: 'own', state: 'silent', online: false }, 'The device is not connected'],
    [{ ready: false }, 'Update NeroNet on this device first.']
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
    await userEvent.click(await screen.findByRole('checkbox', { name: /^Stricter/ }));
    expect(sent.at(-1)?.body).toEqual({ lists: ['danger', 'ads_strict'] });
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Stricter/ })).toBeChecked());
    await userEvent.click(screen.getByRole('checkbox', { name: /^Stricter/ }));
    expect(sent.at(-1)?.body).toEqual({ lists: ['danger', 'ads'] });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ads and trackers' }));
    expect(sent.at(-1)?.body).toEqual({ lists: ['danger'] });
  });

  it('saves the exceptions, one on each line', async () => {
    const sent = serve(withDevice({ mode: 'lists', state: 'on' }), [400, { error: 'refused', code: 'not_a_name' }]);
    show();
    const field = await screen.findByRole('textbox', { name: 'Never block' });
    expect(screen.getByRole('button', { name: 'Save the exceptions' })).toBeDisabled();
    await userEvent.type(field, '\nbank.example');
    await userEvent.click(screen.getByRole('button', { name: 'Save the exceptions' }));
    expect(sent.at(-1)?.body).toEqual({ exceptions: ['shop.example', 'bank.example'] });
    expect(await screen.findByText(/One line is not the name of a site/)).toBeInTheDocument();
  });

  it('is only read by who may not change it', async () => {
    serve(withDevice({ mode: 'lists', state: 'on' }));
    const { container } = show('auditor');
    expect(await screen.findByRole('combobox', { name: 'Home' })).toBeDisabled();
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled();
    expect(within(container).queryByRole('button', { name: 'Save the exceptions' })).toBeNull();
  });
});

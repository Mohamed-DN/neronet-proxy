import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../../../i18n';
import { createQueryClient } from '../../../services/queries/client';
import type { PastState, TopologyNode } from '../../../services/types';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import AuthContext, { type AuthValue } from '../../../context/AuthContext';
import TopologyRoute from '../TopologyRoute';
import { writeAt, type PastAnswer } from './pastModel';

const OWNER = {
  user: { id: 'usr', username: 'usr', role: 'user', org_role: 'owner' },
  status: 'authenticated'
} as unknown as AuthValue;
const NOW = new Date(2026, 11, 27, 15, 0, 20);
const yesterday = (hour: number, minute = 0) => new Date(2026, 11, 26, hour, minute).getTime();

const node = (id: string, name: string): TopologyNode => ({
  id,
  name,
  role: 'CLIENT_ORIGIN',
  country: null,
  overlay_ipv4: `10.200.0.${id.length}`,
  is_healthy: true,
  is_quarantined: false,
  latency_ms: null,
  compartment_id: 'cmp',
  compartment_name: 'Home',
  is_ghost_vault: false
});
const NAS = node('nas', 'NAS');
const PC = node('pcs', 'Desktop');
const PHONE = node('phone', 'Phone');

let nodes: TopologyNode[];
let states: Record<string, Array<[number, PastState]>>;
let gaps: Array<[number, number]>;
let refuse: boolean;
let shown: boolean;
let asked: string[];

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

let address: string;
let goBack: () => void;
function Address() {
  address = useLocation().search;
  const navigate = useNavigate();
  goBack = () => navigate(-1);
  return null;
}

function open(at?: number) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
  return renderUI(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={OWNER}>
        <MemoryRouter initialEntries={[`/topology${at === undefined ? '' : `?at=${writeAt(at)}`}`]}>
          <Address />
          <TopologyRoute />
        </MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>
  );
}

const slider = () => screen.findByRole('slider', { name: 'Time' });
const stop = (name: string) =>
  within(screen.getByTestId('transit-map')).getByRole('button', { name: new RegExp(`^${name},`) });
const list = () => screen.getAllByRole('listitem').map((item) => item.textContent);
const loaded = () => screen.findByRole('heading', { name: /^Changes/ });

describe('the map of yesterday', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    nodes = [NAS, PC, PHONE];
    gaps = [];
    refuse = false;
    shown = true;
    asked = [];
    states = {
      nas: [
        [0, 'on'],
        [yesterday(21, 38), 'off'],
        [yesterday(23), 'on']
      ],
      pcs: [
        [0, 'off'],
        [yesterday(18, 5), 'on'],
        [yesterday(21, 38), 'blocked']
      ]
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/stats/topology'))
          return json({
            nodes,
            links: [{ source: 'nas', target: 'pcs', is_visible: true, transport: 'direct' }],
            policy_is_open: true
          });
        if (url.includes('/api/privacy')) return json({ show_past: shown });
        if (!url.includes('/api/stats/past')) return json({});
        asked.push(url);
        if (refuse) return json({ error: 'no' }, 500);
        const params = new URL(url, 'http://x').searchParams;
        const [from, to] = ['from', 'to'].map((name) => Date.parse(params.get(name)!) / 1000) as [number, number];
        const inside = (time: number) => time / 1000 >= from && time / 1000 < to;
        const answer: PastAnswer = {
          now: NOW.getTime() / 1000,
          from,
          to,
          gaps: gaps.filter(([start]) => inside(start)).map(([a, b]) => [a / 1000, b / 1000]),
          devices: Object.entries(states).map(([id, [first, ...changes]]) => ({
            id,
            states: [
              [from, first![1]],
              ...changes.filter(([time]) => inside(time)).map(([t, s]): [number, PastState] => [t / 1000 + 20, s])
            ]
          }))
        };
        return json(answer);
      })
    );
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    cleanup();
    await i18n.changeLanguage('en');
  });

  it('is not there when it was turned off, and an address with a moment shows the present', async () => {
    shown = false;
    open(yesterday(22));
    expect(await screen.findByRole('button', { name: 'Map' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'History' })).toBeNull());
    expect(screen.getByRole('button', { name: 'Map' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('slider', { name: 'Time' })).toBeNull();
    expect(document.querySelector('.mesh-map-panel')).not.toHaveAttribute('data-past');
  });

  it('asks for nothing until somebody looks back, then opens at this minute and moves the focus to the time', async () => {
    const user = userEvent.setup();
    open();
    await screen.findByTestId('transit-map');
    expect(asked).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'History' }));
    const time = await slider();
    expect(time).toHaveFocus();
    expect(time).toHaveAttribute('aria-valuetext', '15:00');
    expect(screen.getByText('Today, 15:00')).toBeVisible();
    expect(address).toBe(`?at=${writeAt(NOW.getTime())}`);
    expect(asked).toHaveLength(1);
  });

  it('paints the stops with the states of the minute in the address', async () => {
    const { container } = open(yesterday(21, 40));
    await loaded();
    expect(screen.getByText('Yesterday, 21:40')).toBeVisible();
    expect(stop('NAS')).toHaveAccessibleName(/Not connected$/);
    expect(stop('Desktop')).toHaveAccessibleName(/Blocked$/);
    // Not there yet, and not counted as anything.
    expect(stop('Phone')).toHaveAccessibleName(/Absent$/);
    expect(stop('Phone')).toHaveAttribute('data-faint');
    const counts = within(screen.getByRole('list', { name: 'Device status' })).getAllByRole('listitem');
    expect(counts.map((item) => item.textContent)).toEqual(['Not connected 1', 'Blocked 1']);
    expect(list()).toEqual(expect.arrayContaining(['NAS: disconnected at 21:38', 'Desktop: blocked at 21:38']));
    await expectNoAxeViolations(container);
  });

  it('never shows the states of today while the past is not read', async () => {
    refuse = true;
    open(yesterday(12));
    expect(await screen.findByRole('alert')).toHaveTextContent("History isn't available");
    expect(stop('NAS')).toHaveAccessibleName(/Not measured$/);
    expect(screen.queryByText(/No changes/)).not.toBeInTheDocument();
  });

  it('moves with the slider and says the time as a time; the address follows', async () => {
    open(yesterday(12));
    const time = await slider();
    await loaded();
    expect(stop('NAS')).toHaveAccessibleName(/, Connected$/);
    expect(time).toHaveAttribute('type', 'range');
    expect(time).toHaveAttribute('max', '1439');
    fireEvent.change(time, { target: { value: String(21 * 60 + 38) } });
    expect(time).toHaveAttribute('aria-valuetext', '21:38');
    expect(stop('NAS')).toHaveAccessibleName(/Not connected$/);
    await waitFor(() => expect(address).toBe(`?at=${writeAt(yesterday(21, 38))}`));
    expect(asked).toHaveLength(1);
  });

  it('does not go beyond this minute', async () => {
    open(NOW.getTime() - 3_600_000);
    fireEvent.change(await slider(), { target: { value: '1400' } });
    expect(await slider()).toHaveAttribute('aria-valuetext', '15:00');
  });

  it('jumps from change to change, says what it found, and keeps the focus at the last one', async () => {
    const user = userEvent.setup();
    const { container } = open(yesterday(12));
    await loaded();
    expect(screen.getByText('No changes up to 12:00')).toBeVisible();
    const next = screen.getByRole('button', { name: 'Next change' });
    const previous = screen.getByRole('button', { name: 'Previous change' });
    expect(previous).toHaveAttribute('aria-disabled', 'true');
    next.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Yesterday, 18:05')).toBeVisible();
    expect(container.querySelector('.past-changes [role="status"]')).toHaveTextContent(
      '18:05. Desktop: connected at 18:05'
    );
    await user.keyboard('{Enter}{Enter}');
    expect(screen.getByText('Yesterday, 23:00')).toBeVisible();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    expect(next).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Yesterday, 23:00')).toBeVisible();
    await user.click(previous);
    expect(screen.getByText('Yesterday, 21:38')).toBeVisible();
    expect(container.querySelector('[data-marks]')).toHaveAttribute('data-marks', '3');
  });

  it('follows one device when its stop is picked', async () => {
    const user = userEvent.setup();
    open(yesterday(12));
    await loaded();
    await user.click(stop('NAS'));
    expect(screen.getByRole('heading', { name: /^Changes of NAS/ })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Next change' }));
    expect(screen.getByText('Yesterday, 21:38')).toBeVisible();
    expect(screen.queryByText('Desktop: blocked at 21:38')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'All devices' }));
    expect(screen.getByText('Desktop: blocked at 21:38')).toBeVisible();
  });

  it('says that nobody measured, and calls no device off or absent for it', async () => {
    gaps = [[yesterday(3), yesterday(4, 10)]];
    const { container } = open(yesterday(3, 30));
    await loaded();
    expect(screen.getByText('Not measured from 03:00 to 04:10')).toBeVisible();
    for (const name of ['NAS', 'Desktop', 'Phone']) expect(stop(name)).toHaveAccessibleName(/Not measured$/);
    expect(container.querySelectorAll('[data-gap]')).toHaveLength(1);
  });

  it('shows a handful of changes and the way to all', async () => {
    const user = userEvent.setup();
    nodes = Array.from({ length: 9 }, (_, i) => node(`d${i}`, `Device ${i}`));
    states = Object.fromEntries(
      nodes.map(({ id }) => [
        id,
        [
          [0, 'on'],
          [yesterday(10), 'off']
        ]
      ])
    );
    open(yesterday(10));
    await loaded();
    expect(screen.getAllByText(/disconnected at 10:00$/, { selector: 'li' })).toHaveLength(5);
    await user.click(screen.getByRole('button', { name: 'Show all (9)' }));
    expect(screen.getAllByText(/disconnected at 10:00$/, { selector: 'li' })).toHaveLength(9);
  });

  it('draws no connection and offers nothing that changes the network', async () => {
    const user = userEvent.setup();
    const { container } = open(yesterday(21, 40));
    await loaded();
    expect(container.querySelector('[data-past]')).not.toBeNull();
    expect(screen.queryByRole('heading', { name: /^Connections/ })).not.toBeInTheDocument();
    expect(container.querySelectorAll('[data-way]')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Edit the map' })).not.toBeInTheDocument();
    expect(screen.queryByText('Default rule: Allow')).not.toBeInTheDocument();
    await user.click(stop('NAS'));
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /connection/i })).not.toBeInTheDocument();
  });

  it('goes back to the present by its button, by "Map" and by the browser', async () => {
    const user = userEvent.setup();
    open();
    await screen.findByTestId('transit-map');
    const past = screen.getByRole('button', { name: 'History' });
    const live = async () => {
      await waitFor(() => expect(screen.queryByRole('slider')).not.toBeInTheDocument());
      expect(address).toBe('');
      expect(stop('Phone')).toHaveAccessibleName(/, Connected$/);
      expect(screen.getByRole('button', { name: 'Edit the map' })).toBeVisible();
    };
    await user.click(past);
    await slider();
    await user.click(screen.getByRole('button', { name: 'Back to now' }));
    await live();
    expect(past).toHaveFocus();
    await user.click(past);
    await slider();
    await user.click(screen.getByRole('button', { name: 'Map' }));
    await live();
    await user.click(past);
    fireEvent.change(await slider(), { target: { value: '60' } });
    await waitFor(() => expect(address).toBe(`?at=${writeAt(new Date(2026, 11, 27, 1).getTime())}`));
    goBack();
    await live();
  });

  it('keeps the time of day on another day, in Italian with 24 hours too', async () => {
    const user = userEvent.setup();
    await i18n.changeLanguage('it');
    open(yesterday(21, 40));
    expect(await screen.findByText('Ieri, 21:40')).toBeVisible();
    await user.click(screen.getByRole('combobox', { name: 'Giorno' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Oggi',
      'Ieri',
      'Venerdì',
      'Giovedì',
      'Mercoledì',
      'Martedì',
      'Lunedì'
    ]);
    await user.click(screen.getByRole('option', { name: 'Martedì' }));
    expect(screen.getByText('Martedì, 21:40')).toBeVisible();
  });
});

import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../../context/AuthContext';
import { createQueryClient } from '../../../services/queries/client';
import type { PersonsWay } from '../../../services/queries/serviceCheck';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { ShellProvider } from '../../shell';
import TopologyRoute from '../TopologyRoute';
import { endOf } from './reachModel';

const WELL: PersonsWay = {
  id: 'chk-1',
  device: 'connected',
  allowed: true,
  person: { id: 'usr-anna', name: 'anna' },
  devices: [{ id: 'phone', name: 'Phone', connected: true }],
  via: 'phone',
  access: [{ subject: 'user' }],
  computer: { id: 'nas', name: 'NAS', on: true },
  program: 'answers'
};
const PHONE = WELL.devices[0]!;
const NODES = ['Phone', 'NAS', 'Laptop'].map((name, i) => ({
  id: name.toLowerCase(),
  name,
  role: 'CLIENT_ORIGIN',
  country: 'IT',
  overlay_ipv4: `100.64.0.${i + 1}`,
  is_healthy: true,
  is_quarantined: false,
  latency_ms: 4,
  compartment_id: 'cmp-1',
  compartment_name: 'Home'
}));
const LINKS = [
  { source: 'phone', target: 'nas', is_visible: true },
  { source: 'laptop', target: 'nas', is_visible: true }
];

let answers: Partial<PersonsWay>[];
let later: Partial<PersonsWay>;
let refused: { status: number; code: string } | null;
const calls: { call: string; body: unknown }[] = [];
const posted = (end: string) => calls.filter(({ call }) => call.startsWith('POST') && call.endsWith(end));
const where = () => screen.getByTestId('where').textContent;

function Where() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="where">{pathname + search}</output>
      <button onClick={() => navigate(-1)}>history back</button>
    </>
  );
}

function show(at = '/topology?person=usr-anna&service=svc-1', role = 'admin') {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
  const auth = { user: { id: 'usr-me', role: 'user', org_role: role, organization_id: 'org-1' } };
  return renderUI(
    <AuthContext.Provider value={auth as unknown as AuthValue}>
      <QueryClientProvider client={client}>
        <ShellProvider>
          <MemoryRouter initialEntries={[at]}>
            <Where />
            <Routes>
              <Route path="/topology" element={<TopologyRoute />} />
              <Route path="*" element={null} />
            </Routes>
          </MemoryRouter>
        </ShellProvider>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
}

const line = () => screen.findByRole('list', { name: 'From anna to Photos' });
const states = async () => {
  const stops = within(await line()).getAllByRole('listitem');
  return stops.map((s) => `${s.dataset.stop}:${s.dataset.state}`);
};

beforeEach(() => {
  answers = [WELL];
  later = WELL;
  refused = null;
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace(/^.*\/api/, '');
      const method = init?.method ?? 'GET';
      calls.push({ call: `${method} ${path}`, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
      if (path.startsWith('/stats/topology')) return json({ nodes: NODES, links: LINKS });
      if (path.endsWith('/members')) {
        return json({
          members: [
            { user_id: 'usr-bruno', username: 'bruno' },
            { user_id: 'usr-anna', username: 'anna' }
          ]
        });
      }
      if (path === '/services') return json({ services: [{ id: 'svc-1', name: 'Photos', access: [], requests: [] }] });
      if (path.endsWith('/checks')) {
        if (refused) return json({ error: 'no', code: refused.code }, refused.status);
        const next = answers.length > 1 ? answers.shift() : answers[0];
        return json({ ...WELL, ...next, id: `chk-${posted('/checks').length}` }, 201);
      }
      if (path.includes('/checks/') && method === 'GET') return json({ ...WELL, ...later, id: path.split('/').pop() });
      return json({});
    })
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('whether a person gets to a service', () => {
  it('fills every stop and says one line when all is well, and marks the way on the map', async () => {
    const { container } = show();
    expect(await screen.findByText('Access allowed')).toBeInTheDocument();
    expect(await states()).toEqual(['device:passed', 'access:passed', 'computer:passed', 'program:passed']);
    expect(within(await line()).queryByRole('button')).not.toBeInTheDocument();
    expect(posted('/services/svc-1/checks')[0]!.body).toEqual({ person: 'usr-anna' });
    await waitFor(() => expect(container.querySelector('[data-station-id="phone"][data-picked]')).not.toBeNull());
    // The map is only marked: the details of the device stay closed.
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  const nas = { id: 'nas', name: 'NAS' };
  it.each<[string, Partial<PersonsWay>, string, RegExp, string | null, string?]>([
    ['no device', { devices: [], via: null }, 'device', /No device is assigned to anna/, 'Open devices', '/nodes'],
    [
      'device away',
      { devices: [{ ...PHONE, connected: false, heard: new Date(Date.now() - 7_200_000).toISOString() }] },
      'device',
      /Phone isn't connected.*2 hours ago/,
      'Open the device',
      '/nodes/phone'
    ],
    ['device blocked', { devices: [{ ...PHONE, held: 'isolated' }] }, 'device', /Phone is blocked/, 'Open the device'],
    [
      'device waiting',
      { devices: [{ ...PHONE, held: 'waiting' }] },
      'device',
      /Phone is waiting for an administrator/,
      'Open the device'
    ],
    ['no access', { access: [], allowed: false }, 'access', /anna doesn't have access to Photos/, 'Allow'],
    [
      'a rule',
      { allowed: false, reason: 'rule', rule: { id: 'acl-1', description: 'No photos' } },
      'access',
      /Blocked by the rule “No photos”/,
      'Open the rules',
      '/acls'
    ],
    [
      'sub-networks',
      { allowed: false, reason: 'subnet' },
      'access',
      /Phone and NAS are in network segments/,
      'Open network segments',
      '/subnets'
    ],
    [
      'a version too old for a whole network',
      { allowed: false, reason: 'outdated', outdated: ['Gateway'] },
      'access',
      /Blocked until you update NeroNet on Gateway/,
      'Open devices'
    ],
    [
      'hours',
      { allowed: false, reason: 'hours' },
      'access',
      /Outside the service's schedule/,
      'Open services',
      '/services'
    ],
    ['a reason of a newer server', { allowed: false, reason: 'moon' }, 'access', /Access is blocked/, 'Open the rules'],
    [
      'computer off',
      { computer: { ...nas, on: false }, program: 'unknown' },
      'computer',
      /NAS is off or has no internet/,
      'Open the device',
      '/nodes/nas'
    ],
    [
      'computer held',
      { computer: { ...nas, on: false, held: true }, program: 'unknown' },
      'computer',
      /NAS is blocked or waiting/,
      'Open the device',
      '/nodes/nas'
    ],
    ['program silent', { program: 'silent' }, 'program', /Restart the program on NAS/, null],
    ['a thing at home', { computer: { ...nas, on: true, beside: true }, program: 'silent' }, 'program', /it's on/, null]
  ])('ends at the stop with one repair: %s', async (_, found, stop, words, button, leads) => {
    answers = [found];
    const user = userEvent.setup();
    show();
    const ending = within(await line())
      .getAllByRole('listitem')
      .filter((s) => s.dataset.state === 'end');
    expect(ending.map((s) => s.dataset.stop)).toEqual([stop]);
    expect(ending[0]).toHaveTextContent(words);
    expect(screen.queryByText('Access allowed')).not.toBeInTheDocument();
    const buttons = within(await line()).queryAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(button ? [button] : []);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    await expectNoAxeViolations(await line());
    if (leads) {
      buttons[0]!.focus();
      await user.keyboard('{Enter}');
      expect(where()).toBe(leads);
    }
  });

  it('gives the access after a question with both names, and looks again', async () => {
    answers = [{ access: [], allowed: false }, WELL];
    const user = userEvent.setup();
    show();
    (await screen.findByRole('button', { name: 'Allow' })).focus();
    await user.keyboard('{Enter}');
    const question = await screen.findByRole('dialog', { name: 'Allow anna to use Photos?' });
    expect(question).toHaveTextContent('1 week');
    expect(posted('/access')).toEqual([]);
    await user.click(within(question).getByRole('button', { name: 'Allow' }));
    expect(await screen.findByText('Access allowed')).toBeInTheDocument();
    expect(posted('/services/svc-1/access').map((c) => c.body)).toEqual([
      { access: [{ subject: 'user', id: 'usr-anna', minutes: 10_080 }] }
    ]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toHaveFocus());
  });

  it('waits for the computer to try, and says so meanwhile', async () => {
    answers = [{ program: 'asked' }];
    later = { program: 'asked' };
    show();
    expect(await screen.findByText(/Checking from NAS/)).toBeInTheDocument();
    expect(await states()).toEqual(['device:passed', 'access:passed', 'computer:passed', 'program:open']);
    later = WELL;
    expect(await screen.findByText('Access allowed', undefined, { timeout: 4_000 })).toBeInTheDocument();
  });

  it('turns on what sleeps and looks again by itself', async () => {
    const asleep = { computer: { ...WELL.computer, beside: true, wakes: true }, program: 'silent' } as const;
    answers = [asleep, asleep, WELL];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    show();
    await user.click(await screen.findByRole('button', { name: 'Wake' }));
    expect(await screen.findByText(/Waking up/)).toBeInTheDocument();
    expect(posted('/checks/chk-1/wake')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Wake' })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(8_100));
    expect(posted('/checks')).toHaveLength(2);
    expect(screen.getByText(/Waking up/)).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(8_100));
    expect(await screen.findByText('Access allowed')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(posted('/checks')).toHaveLength(3);
  });

  it('keeps the choice in the address, asks again when one changes, and Back undoes it', async () => {
    const user = userEvent.setup();
    show('/topology');
    const open = await screen.findByRole('button', { name: 'Test access' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    await user.click(open);
    await user.click(await screen.findByRole('combobox', { name: 'User' }));
    await user.click(await screen.findByRole('option', { name: 'anna' }));
    expect(posted('/checks')).toHaveLength(0);
    await user.click(screen.getByRole('combobox', { name: 'Service' }));
    await user.click(await screen.findByRole('option', { name: 'Photos' }));
    expect(where()).toBe('/topology?person=usr-anna&service=svc-1');
    await line();
    await user.click(screen.getByRole('combobox', { name: 'User' }));
    await user.click(await screen.findByRole('option', { name: 'bruno' }));
    expect(where()).toBe('/topology?person=usr-bruno&service=svc-1');
    await waitFor(() =>
      expect(posted('/checks').map((c) => c.body)).toEqual([{ person: 'usr-anna' }, { person: 'usr-bruno' }])
    );
    await user.click(screen.getByRole('button', { name: 'history back' }));
    expect(where()).toBe('/topology?person=usr-anna&service=svc-1');
    await waitFor(() => expect(posted('/checks')).toHaveLength(3));
    await user.click(screen.getByRole('button', { name: 'Test access' }));
    expect(where()).toBe('/topology');
    expect(screen.queryByRole('combobox', { name: 'User' })).not.toBeInTheDocument();
  });

  it('looks again at a press, and says a refusal', async () => {
    refused = { status: 429, code: 'too_many_checks' };
    const user = userEvent.setup();
    show();
    expect(await screen.findByText(/^Couldn't test access\. ./)).toHaveAttribute('role', 'alert');
    refused = null;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Access allowed')).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't test access/)).not.toBeInTheDocument();
  });

  it('takes the answer of an older server, which is about somebody else, for none', async () => {
    answers = [{ person: undefined, devices: undefined }];
    show();
    expect(await screen.findByText(/^Couldn't test access/)).toBeInTheDocument();
    expect(screen.queryByText('Access allowed')).not.toBeInTheDocument();
  });

  it('is not there for who may not ask, whatever the address says', async () => {
    show(undefined, 'network_admin');
    expect(await screen.findByRole('button', { name: 'List' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Test access' })).not.toBeInTheDocument();
    expect(posted('/checks')).toHaveLength(0);
  });

  it('says that a whole network cannot be asked, and that rules close a part of it', () => {
    expect(endOf({ ...WELL, program: 'unknown' })).toMatchObject({ at: 'program', why: 'unseen', open: true });
    expect(endOf({ ...WELL, program: 'unknown', partly: true })).toMatchObject({ why: 'partly', repair: 'rules' });
  });
});

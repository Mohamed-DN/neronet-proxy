import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../../i18n';
import StandInNote from '../../../components/StandInNote';
import { createQueryClient } from '../../../services/queries/client';
import type { Blocked, StandIn } from '../../../services/queries/standIn';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import SurvivalCard from './SurvivalCard';

const HOME = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join('');
const JUDGE = 'a'.repeat(64);
const STANDBY = 'b'.repeat(64);
const now = '2026-12-28T04:00:00Z';

const off: StandIn = {
  on: false,
  prepared: true,
  home: { key: HOME, print: 'x' },
  telegram: true,
  backup_days: 30,
  closed: [],
  held: []
};
const ready: StandIn = {
  ...off,
  on: true,
  phase: 'home',
  judge: { url: 'https://witness.example.org', key: JUDGE, print: 'aaaa-1111', heard_at: now, trouble: null },
  stand_in: { url: 'https://standby.example.org', key: STANDBY, print: 'bbbb-2222', heard_at: now, trouble: null },
  box: { ready: true, sent_at: now },
  codes: { left: 8 },
  devices: { all: 14, able: 12 }
};

type Answer = Partial<StandIn> & { status?: number; error?: string; code?: string };

/** The server, which answers with `first`, and each change in turn with the next of `answers`. */
function show(first: Answer, ...answers: (Answer | { codes: string[] })[]) {
  const sent: { what: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const changes = init?.method && init.method !== 'GET';
      if (changes) sent.push({ what: `${init.method} ${url}`, body: JSON.parse(String(init.body ?? '{}')) });
      const body = (changes ? answers.shift() : first) as Answer;
      if (changes && 'on' in body) first = body;
      return new Response(JSON.stringify(body), { status: body.status ?? 200 });
    })
  );
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const view = renderUI(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <StandInNote />
        <SurvivalCard user={{ id: 'u1', username: 'ada', role: 'super-admin', totp_enabled: true }} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...view, sent };
}

const proofOf = async (scope: HTMLElement) => {
  await userEvent.type(within(scope).getByLabelText(/password/i, { selector: 'input' }), 'secret');
  await userEvent.type(within(scope).getByRole('textbox', { name: /code/i }), '123 456');
};
const PROOF = { current_password: 'secret', totp_code: '123456' };

describe('survival mode', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is set up with the addresses and keys of the two other servers', async () => {
    const { sent, container } = show(
      { on: false, prepared: false },
      off,
      { status: 409, error: 'x', code: 'no_telegram_chat' },
      ready
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Set up' }));
    // As the other computer shows it (TestKeyFingerprint in pkg/control).
    expect(await screen.findByText('Fingerprint: 630d-cd29-66c4-3366-9112-5448-bbb2-5b4f')).toBeVisible();
    // Whether hidden segments exist or not.
    expect(screen.getByText(/^A device in a hidden segment isn't shown on the standby server's page/)).toBeVisible();
    const turnOn = screen.getByRole('button', { name: 'Turn on' });
    const witness = screen.getByRole('group', { name: /Witness server/ });
    const standby = screen.getByRole('group', { name: /Standby server/ });
    const fill = async (group: HTMLElement, url: string, key: string) => {
      await userEvent.type(within(group).getByRole('textbox', { name: /Address/ }), url);
      await userEvent.type(within(group).getByRole('textbox', { name: /Key/ }), key);
    };
    await fill(witness, 'https://witness.example.org', JUDGE);
    await fill(standby, 'http://standby.example.org', JUDGE);
    expect(within(standby).getByText('Enter an address that starts with https://.')).toBeVisible();
    expect(screen.getByText(/^Each server has its own key/)).toBeVisible();
    expect(turnOn).toBeDisabled();
    for (const box of within(standby).getAllByRole('textbox')) await userEvent.clear(box);
    await fill(standby, 'https://standby.example.org', ` ${STANDBY.toUpperCase()} `);
    expect(screen.queryByText(/^Each server has its own key/)).toBeNull();
    await proofOf(container);
    await expectNoAxeViolations(container);
    await userEvent.click(turnOn);
    expect(await screen.findByText(/^Connect your chat to Oracle bot first/)).toBeVisible();
    await userEvent.click(turnOn);
    expect(await screen.findByText('Ready')).toBeVisible();
    expect(sent.map(({ what }) => what)).toEqual([
      'POST /api/stand-in/prepare',
      'PUT /api/stand-in',
      'PUT /api/stand-in'
    ]);
    expect(sent[2]?.body).toEqual({
      judge_url: 'https://witness.example.org',
      judge_key: JUDGE,
      stand_in_url: 'https://standby.example.org',
      stand_in_key: STANDBY,
      backup_days: 30,
      ...PROOF
    });
  });

  it.each([true, false])('offers only the way to the channels without a chat (keys made: %s)', async (prepared) => {
    show({ on: false, prepared, telegram: false });
    expect(await screen.findByText(/^Connect your chat to Oracle bot first/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Notification channels' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Set up' })).toBeNull();
  });

  it('says that the standby server keeps old blocks, and how that ends', async () => {
    const old = /^The standby server still has blocks from before the witness server was changed/;
    const { unmount } = show({ ...ready, list: { missing: false, trouble: 'other_judge', left: ['laptop', 'phone'] } });
    expect(await screen.findByText(old)).toBeVisible();
    expect(screen.getByText('Blocked only there: laptop, phone.')).toBeVisible();
    // Before the password, and only once the key is another one.
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const keys = await screen.findAllByLabelText(/^Key/);
    const ends = /^With the new key, blocks on the standby server/;
    expect(screen.queryByText(ends)).toBeNull();
    await userEvent.clear(keys[1]!);
    await userEvent.type(keys[1]!, 'ab'.repeat(32));
    expect(screen.getByText(ends)).toBeVisible();
    unmount();
    show({ ...ready, list: { missing: false, trouble: null } });
    expect(await screen.findByText('8 left')).toBeVisible();
    expect(screen.queryByText(old)).toBeNull();
  });

  it.each([true, false])(
    'says before switching off that blocks which are only there end (any there: %s)',
    async (any) => {
      show({ ...ready, list: { missing: false, trouble: any ? 'other_judge' : null, left: any ? ['laptop'] : [] } });
      await userEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
      const dialog = within(await screen.findByRole('dialog'));
      expect(Boolean(dialog.queryByText(/^Blocks on the standby server that didn't reach this one end/))).toBe(any);
      expect(Boolean(dialog.queryByText('Blocked only there: laptop.'))).toBe(any);
    }
  );

  it('says that the chat for the questions is gone, and how to use another', async () => {
    show({ ...ready, telegram: false });
    expect(await screen.findByText(/^The chat that gets the questions is no longer connected/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('button', { name: 'Save' })).toBeVisible();
    expect(screen.queryByText(/^Connect your chat to Oracle bot first/)).toBeNull();
  });

  it.each<[string, Partial<StandIn>]>([
    ['Setting up', { phase: null, box: { ready: false, sent_at: null } }],
    ['Not ready', { judge: { ...ready.judge!, trouble: 'silent' } }],
    ['Waiting for a reply', { phase: 'question' }],
    ['Standby active', { phase: 'survival' }],
    ['Switching back', { phase: 'return' }],
    ['Switching back', { list: { missing: true } }],
    ['Test running', { drill_until: now }]
  ])('says how it stands: %s', async (words, how) => {
    const { container } = show({ ...ready, ...how });
    expect(await screen.findByText(words)).toBeVisible();
    expect(screen.queryByText('Ready')).toBeNull();
    // Nothing is changed while another server commands, and a test begins only when all are ready.
    const away = ['survival', 'return'].includes(how.phase ?? '');
    expect(Boolean(screen.queryByRole('button', { name: 'Turn off' }))).toBe(!away);
    expect(Boolean(screen.queryByRole('button', { name: 'Edit' }))).toBe(!away);
    expect(screen.queryByRole('button', { name: 'Start test' })).toBeNull();
    // This server sends no new codes while it is silent or another commands.
    const speaks = ['Setting up', 'Not ready'].includes(words);
    expect(Boolean(screen.queryByRole('button', { name: 'Generate codes' }))).toBe(speaks);
    await expectNoAxeViolations(container);
  });

  it('does not say Ready when the server stops answering', async () => {
    show({ status: 500, error: 'x' });
    expect(await screen.findByText("Couldn't load the state of survival mode")).toBeVisible();
    expect(screen.queryByText(/^(Ready|Off)$/)).toBeNull();
  });

  it('shows new codes once, after password and code', async () => {
    const { sent } = show({ ...ready, codes: { left: 0 } }, { codes: ['abcd-efgh', 'ijkl-mnop'] });
    expect(await screen.findByText(/^Without codes you can't block/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Generate codes' }));
    await proofOf(await screen.findByRole('dialog'));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Generate codes' }));
    expect(await screen.findByText(/abcd-efgh\s+ijkl-mnop/)).toBeVisible();
    expect(sent).toEqual([{ what: 'POST /api/stand-in/codes', body: PROOF }]);
    await userEvent.click(screen.getByRole('button', { name: 'I saved the codes' }));
    await waitFor(() => expect(screen.queryByText(/abcd-efgh/)).toBeNull());
  });

  it('begins and ends a test', async () => {
    const { sent } = show(ready, { ...ready, drill_until: now }, ready);
    await userEvent.click(await screen.findByRole('button', { name: 'Start test' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/^For 25 minutes/)).toBeVisible();
    await proofOf(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start test' }));
    await userEvent.click(await screen.findByRole('button', { name: 'End test' }));
    expect(await screen.findByText('Ready')).toBeVisible();
    expect(sent).toEqual([
      { what: 'POST /api/stand-in/drill', body: PROOF },
      { what: 'DELETE /api/stand-in/drill', body: {} }
    ]);
  });

  it('is turned off with the password, and tells that the witness has not heard of it', async () => {
    const { sent } = show(ready, { ...off, judge_still_on: true }, off);
    for (const [button, title] of [
      ['Turn off', 'Turn off survival mode?'],
      ['Ignore', 'Ignore the witness server?']
    ] as const) {
      await userEvent.click(await screen.findByRole('button', { name: button }));
      const dialog = await screen.findByRole('dialog', { name: title });
      await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
      await userEvent.click(within(dialog).getByRole('button', { name: button }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(screen.queryByText(/^The witness server hasn't confirmed/)).toBeNull();
    expect(sent.map(({ what }) => what)).toEqual(['DELETE /api/stand-in', 'DELETE /api/stand-in']);
  });

  it('lists what was blocked and unblocks it, without a hint at what is left out', async () => {
    const phone: Blocked = {
      id: 'e1',
      kind: 'device',
      person: null,
      devices: ['Phone'],
      closed_at: now,
      lifted_at: null
    } as const;
    const eve = { ...phone, id: 'e2', kind: 'person', person: 'eve', devices: ['Laptop'], unknown: 3 } as Blocked;
    const closed = [phone, eve, { ...phone, id: 'e3', devices: [] }];
    const { sent, container } = show(
      { ...ready, closed: [...closed] },
      { ...ready, closed: [{ ...phone, lifted_at: now }, eve] }
    );
    const list = await screen.findByRole('list', { name: 'Blocked from the standby server' });
    expect(within(list).getByText(/^User · .* · Laptop$/)).toBeVisible();
    expect(within(list).getByText('Removed device')).toBeVisible();
    expect(list.textContent).not.toMatch(/\b3\b|others|unknown/i);
    await expectNoAxeViolations(container);
    await userEvent.click(within(list).getByRole('button', { name: 'Unblock Phone' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Unblock' }));
    expect(await screen.findByText('Unblocked')).toBeVisible();
    expect(sent[0]?.what).toBe('POST /api/stand-in/closed/e1/lift');
  });

  it('asks about what a blocked user made here meanwhile', async () => {
    const thing = { kind: 'device', name: 'Tablet', stopped: true, because_of: 'eve', made_at: now } as const;
    const { sent } = show(
      {
        ...ready,
        held: [
          { ...thing, id: 'h1' },
          { ...thing, id: 'h2', kind: 'rule', name: null },
          { ...thing, id: 'h3', kind: 'change', name: 'USER_REGISTER', stopped: false }
        ]
      },
      { status: 409, error: 'x', code: 'cannot_come_back' },
      ready,
      ready
    );
    const list = await screen.findByRole('list', { name: 'To approve' });
    // What was already applied is not offered for a yes.
    expect(within(list).getAllByRole('button', { name: /^Approve/ })).toHaveLength(2);
    expect(within(list).queryByText('USER_REGISTER')).toBeNull();
    await userEvent.click(within(list).getByRole('button', { name: 'Approve Tablet' }));
    expect(await screen.findByText('Couldn\'t restore "Tablet". Create it again.')).toBeVisible();
    await userEvent.click(within(list).getByRole('button', { name: /^Reject Access rule/ }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(screen.queryByRole('list', { name: 'To approve' })).toBeNull());
    expect(sent).toEqual([
      { what: 'POST /api/stand-in/held/h1', body: { decision: 'yes' } },
      { what: 'POST /api/stand-in/held/h2', body: { decision: 'leave' } }
    ]);
  });

  it.each<[string | null, Partial<StandIn>]>([
    [null, {}],
    ['The standby server is active.', { phase: 'survival' }],
    ['The standby server is active. Nothing can be added for now.', { phase: 'survival', additions_wait: true }],
    [
      'The list of blocks from the standby server is missing. Nothing can be added until it arrives.',
      { additions_wait: true }
    ]
  ])('tells it on every page: %s', async (words, how) => {
    show({ ...ready, ...how });
    await screen.findByText('Supported devices');
    const note = screen.queryAllByRole('status').find((one) => one.querySelector('a'));
    expect(note?.textContent ?? null).toBe(words && `${words} Survival mode`);
  });
});

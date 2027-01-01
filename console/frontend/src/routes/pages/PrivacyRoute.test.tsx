import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../../services/queries/client';
import type { PrivacyData } from '../../services/queries/privacy';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import PrivacyRoute from './PrivacyRoute';

let data: PrivacyData;
let answer: { status: number; extra: Partial<PrivacyData> };
let sent: unknown[];

beforeEach(() => {
  data = {
    history_days: 365,
    record_addresses: true,
    show_past: true,
    may_change: true,
    keeps: { sessions_days: 1, apps_days: 90, requests_days: 90, decoys_days: 90, alerts_days: 7, traffic_days: 7 },
    history: { events: 12, oldest: '2026-03-01T10:00:00Z', copies: 0, on_hold: false }
  };
  answer = { status: 200, extra: {} };
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      let status = 200;
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        sent.push(body);
        status = answer.status;
        if (status === 200) data = { ...data, ...body, ...answer.extra };
      }
      return Promise.resolve(
        new Response(JSON.stringify(status === 200 ? data : { error: 'no' }), {
          status,
          headers: { 'content-type': 'application/json' }
        })
      );
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

async function open(readOnly = false) {
  const client = createQueryClient();
  const view = renderUI(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <PrivacyRoute readOnly={readOnly} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await screen.findByRole('heading', { name: 'Kept' });
  return { ...view, client };
}

const term = (name: string) => screen.getByRole('radio', { name });

describe('privacy page', () => {
  it('says what is kept and until when', async () => {
    const { container } = await open();
    expect(screen.getByText('12 entries', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('1 day')).toBeInTheDocument();
    expect(screen.getByText('365 days')).toBeInTheDocument();
    expect(screen.queryByText(/also copied/)).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('asks before it deletes, and deletes nothing when told no', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(term('30 days'));
    const dialog = await screen.findByRole('dialog');
    expect(sent).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: /cancel/i }));
    expect(sent).toEqual([]);
    expect(term('1 year')).toBeChecked();

    await user.click(term('30 days'));
    await user.click(await screen.findByRole('button', { name: 'Delete and keep 30 days' }));
    await waitFor(() => expect(term('30 days')).toBeChecked());
    expect(sent).toEqual([{ history_days: 30, record_addresses: true, show_past: true }]);
  });

  it('keeps the log longer without asking', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(term('Unlimited'));
    await waitFor(() => expect(sent).toEqual([{ history_days: null, record_addresses: true, show_past: true }]));
  });

  it('stops writing addresses, and says when that was not saved', async () => {
    const user = userEvent.setup();
    await open();
    answer.status = 500;
    await user.click(screen.getByRole('switch', { name: 'Network addresses' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save the change");
    const addresses = () => screen.getByRole('switch', { name: 'Network addresses' });
    expect(addresses()).toBeChecked();
    answer.status = 200;
    await user.click(addresses());
    await waitFor(() => expect(addresses()).not.toBeChecked());
    expect(sent.at(-1)).toEqual({ history_days: 365, record_addresses: false, show_past: true });
  });

  it('turns the past on the map off, and tells it to who only reads', async () => {
    const user = userEvent.setup();
    const view = await open();
    const past = () => screen.getByRole('switch', { name: 'Connection history' });
    answer.status = 500;
    await user.click(past());
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save the change");
    expect(past()).toBeChecked();
    answer.status = 200;
    await user.click(past());
    await waitFor(() => expect(past()).not.toBeChecked());
    expect(sent.at(-1)).toEqual({ history_days: 365, record_addresses: true, show_past: false });
    view.unmount();

    data = { ...data, may_change: false };
    await open();
    expect(screen.queryByRole('switch')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Traffic and connection times/ }));
    expect(await screen.findAllByText(/“Connection history” is off/)).not.toHaveLength(0);
  });

  it('says why nothing was deleted', async () => {
    const user = userEvent.setup();
    await open();
    answer.extra = { stopped: 'HASH_TAMPERED' };
    await user.click(term('90 days'));
    await user.click(await screen.findByRole('button', { name: 'Delete and keep 90 days' }));
    expect(await screen.findByText(/was altered/)).toBeInTheDocument();
  });

  it('has no controls in the portal, not even for who runs the server', async () => {
    await open(true);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('shows a member the same list without the controls', async () => {
    data = { ...data, may_change: false, history: undefined };
    await open();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getByText(/Only whoever runs the server can change this/)).toBeInTheDocument();
  });
});

describe('a later read that fails', () => {
  it('keeps the question that is open', async () => {
    const { client } = await open();
    await userEvent.click(term('30 days'));
    await screen.findByRole('dialog');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 502 }))
    );
    await act(() => client.refetchQueries());

    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.getByRole('button', { name: 'Delete and keep 30 days' })).toBeInTheDocument();
  });
});

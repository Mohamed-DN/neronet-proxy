import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../../i18n';
import { createQueryClient } from '../../../services/queries/client';
import type { DevicePerson } from '../../../services/types';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { DevicePersonCard } from './DevicePersonCard';

const ANNA = { id: 'usr-1', username: 'anna' };
const LUCA = { id: 'usr-2', username: 'luca' };
const nobody: DevicePerson = { assigned: null, nobody: false, signed_in: [], person_id: null, members: [ANNA, LUCA] };

function show(person: DevicePerson | null, sent: unknown[] = [], refusal = 404) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(person ?? { error: 'no' }), {
        status: person ? 200 : refusal,
        headers: { 'Content-Type': 'application/json' }
      });
    })
  );
  return renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <DevicePersonCard id="n1" />
    </QueryClientProvider>
  );
}

describe('whose device it is', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [nobody, /^Nobody: services/],
    [{ ...nobody, nobody: true, signed_in: [ANNA] }, /^Nobody: an administrator chose so/],
    [{ ...nobody, assigned: ANNA, person_id: 'usr-1' }, /belongs to anna, chosen/],
    [{ ...nobody, assigned: ANNA, declared: true, person_id: 'usr-1' }, /anna added it and said that only they use it/],
    [{ ...nobody, signed_in: [LUCA], person_id: 'usr-2' }, /belongs to luca, who signed in/],
    [{ ...nobody, signed_in: [ANNA, LUCA] }, /anna, luca have signed in/],
    [{ ...nobody, assigned: ANNA, signed_in: [LUCA] }, /anna was chosen, but luca signed in/],
    [{ ...nobody, assigned: { id: 'gone', username: 'ugo' } }, /ugo was chosen, but is no longer active/]
  ])('says it in a sentence (%#)', async (person, sentence) => {
    show(person);
    expect(await screen.findByText(sentence)).toBeInTheDocument();
  });

  it('names a person', async () => {
    const sent: unknown[] = [];
    const { container } = show(nobody, sent);
    const save = await screen.findByRole('button', { name: 'Save the person' });
    expect(save).toBeDisabled();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('combobox'));
    await userEvent.click(await screen.findByRole('option', { name: 'luca' }));
    await userEvent.click(save);
    await waitFor(() => expect(sent).toEqual([{ user_id: 'usr-2' }]));
    expect(await screen.findByText(/^Saved/)).toBeInTheDocument();
  });

  it('tells nobody from whoever signs in, and changes one for the other', async () => {
    const sent: unknown[] = [];
    show({ ...nobody, signed_in: [ANNA], person_id: 'usr-1' }, sent);
    const choice = await screen.findByRole('combobox');
    expect(choice).toHaveTextContent('Whoever signs in with the app');
    await userEvent.click(choice);
    await userEvent.click(await screen.findByRole('option', { name: 'Nobody' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save the person' }));
    await waitFor(() => expect(sent).toEqual([{ user_id: null }]));
  });

  it('gives it back to whoever signs in', async () => {
    const sent: unknown[] = [];
    show({ ...nobody, nobody: true }, sent);
    const choice = await screen.findByRole('combobox');
    expect(choice).toHaveTextContent('Nobody');
    await userEvent.click(choice);
    await userEvent.click(await screen.findByRole('option', { name: 'Whoever signs in with the app' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save the person' }));
    await waitFor(() => expect(sent).toEqual([{ user_id: null, signed_in: true }]));
  });

  it('offers an older server only what it can keep', async () => {
    show({ ...nobody, nobody: undefined });
    await userEvent.click(await screen.findByRole('combobox'));
    expect(await screen.findByRole('option', { name: 'Nobody' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /signs in/ })).toBeNull();
  });

  it.each([404, 403])('stays away when the server has no such page for this account (%i)', async (status) => {
    const { container } = show(null, [], status);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((settled) => setTimeout(settled, 50));
    expect(container.querySelector('h2')).toBeNull();
  });

  it('says so when it cannot be read, and tries again', async () => {
    show(null, [], 500);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    const before = vi.mocked(fetch).mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(before));
  });
});

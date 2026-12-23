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
const nobody: DevicePerson = { assigned: null, signed_in: [], person_id: null, members: [ANNA, LUCA] };

function show(person: DevicePerson | null, sent: unknown[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(person ?? { error: 'no' }), {
        status: person ? 200 : 404,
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

  it('stays away on a server that does not know the feature', async () => {
    const { container } = show(null);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.querySelector('h2')).toBeNull();
  });
});

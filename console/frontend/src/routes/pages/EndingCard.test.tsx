import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import type { Organization } from '../../services/types';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { EndingCard } from './EndingCard';

const show = (part: Partial<Organization>) =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <EndingCard organization={{ id: 'org-1', name: 'Casa', slug: 'casa', ...part } as Organization} />
    </QueryClientProvider>
  );
const field = () => screen.getByRole('textbox', { name: 'Ending' });

describe('EndingCard', () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (status: number, body: unknown) => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };

  it('shows what the names will look like, says what a change does, and saves it', async () => {
    const fetch = answer(200, { organization: {} });
    const { container } = show({ search_domain: null });
    expect(screen.getByText(/nerofs\.casa\.neronet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save: Names in the network' })).toBeDisabled();
    await userEvent.type(field(), '.Casa.Example.com');
    expect(screen.getByText(/nerofs\.casa\.example\.com/)).toBeInTheDocument();
    expect(screen.getByText(/old names go on working for 30 days/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('button', { name: 'Save: Names in the network' }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ search_domain: 'casa.example.com' });
  });

  it('says why a whole domain is refused and what to write instead', async () => {
    answer(400, { error: 'refused', code: 'whole_domain' });
    show({ search_domain: 'casa.internal' });
    await userEvent.clear(field());
    await userEvent.type(field(), 'example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Save: Names in the network' }));
    expect(await screen.findByText(/Use a part of it, such as casa\.example\.com/)).toBeInTheDocument();
  });

  it('is absent for a control plane that does not know it', () => {
    show({});
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

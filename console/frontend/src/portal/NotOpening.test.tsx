import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Troubles } from '../routes/pages/services/Troubles';
import type { ServiceCheck } from '../services/queries/serviceCheck';
import type { NetworkService } from '../services/queries/services';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import NotOpening from './NotOpening';

const FOUND: ServiceCheck = {
  id: 'chk-1',
  device: 'connected',
  allowed: true,
  computer: { name: 'nas', on: true },
  program: 'asked'
};
const calls: string[] = [];

function show(ui: React.ReactElement, first: unknown, later: unknown = first) {
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url.replace(/^.*\/api/, '')}`);
      return new Response(JSON.stringify(url.endsWith('/checks') ? first : later), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    })
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderUI(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}
const dialog = <NotOpening service={{ id: 'svc-1', name: 'Photos' }} onClose={() => {}} />;

afterEach(() => vi.unstubAllGlobals());

describe('why a service does not open', () => {
  it('waits for the computer, says what it found and sends it', async () => {
    const user = userEvent.setup();
    show(dialog, FOUND, { ...FOUND, program: 'silent' });
    expect(await screen.findByText(/The program doesn't answer/)).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
    await user.click(screen.getByRole('button', { name: 'Tell an administrator' }));
    expect(await screen.findByText('Sent.')).toBeInTheDocument();
    expect(calls.at(0)).toBe('POST /services/svc-1/checks');
    expect(calls.at(-1)).toBe('POST /services/svc-1/checks/chk-1/tell');
  });

  it('says that the computer waits for an administrator, and not that it is off', async () => {
    show(dialog, { ...FOUND, computer: { name: 'nas', on: false, held: true }, program: 'unknown' });
    expect(await screen.findByText('nas is waiting for administrator approval')).toBeInTheDocument();
    expect(screen.queryByText(/no Internet/)).not.toBeInTheDocument();
  });

  it('says nothing of the program of a computer that is off, and does not ask again', async () => {
    const since = new Date(Date.now() - 2 * 3_600_000).toISOString();
    show(dialog, { ...FOUND, device: 'away', computer: { name: 'nas', on: false, since }, program: 'unknown' });
    expect(await screen.findByText(/nas does not answer.*2 hours ago/)).toBeInTheDocument();
    expect(screen.getByText(/None of your devices is connected/)).toBeInTheDocument();
    expect(screen.queryByText(/program/)).not.toBeInTheDocument();
    expect(calls).toEqual(['POST /services/svc-1/checks']);
  });

  it('sends nothing while the computer is still looking', async () => {
    show(dialog, FOUND);
    expect(await screen.findByText(/Checking whether the program on nas answers/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tell an administrator' })).toBeDisabled();
  });

  it('says what to try when all is well', async () => {
    show(dialog, { ...FOUND, program: 'answers' });
    expect(await screen.findByText(/Everything looks fine here/)).toBeInTheDocument();
  });

  it('shows an administrator who could not open what, until it is settled', async () => {
    const user = userEvent.setup();
    const services = [
      {
        id: 'svc-1',
        name: 'Photos',
        troubles: [
          { ...FOUND, program: 'silent', user_id: 'usr-1', username: 'anna', told_at: new Date().toISOString() }
        ]
      }
    ] as unknown as NetworkService[];
    show(
      <MemoryRouter>
        <Troubles services={services} mayDecide />
      </MemoryRouter>,
      {}
    );
    expect(screen.getByRole('link', { name: 'Show on map: anna, Photos' })).toHaveAttribute(
      'href',
      '/topology?person=usr-1&service=svc-1'
    );
    expect(screen.getByText('anna cannot open Photos')).toBeInTheDocument();
    expect(screen.getByText('A device of anna is connected')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Photos is resolved for anna' }));
    await waitFor(() => expect(calls).toContain('DELETE /services/svc-1/troubles/chk-1'));
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { expectNoAxeViolations, renderUI } from '../test/harness';
import FamilySheetRoute from './FamilySheetRoute';

vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'usr-1', username: 'anna' } }) }));

const GRANTED = { granted: true, description: '', protocol: 'TCP', device_name: 'nas', available: true };
const SERVICES = [
  { ...GRANTED, id: 's1', name: 'Photos', kind: 'web', port: 80, host: 'photos.home.example', address: '100.64.0.9' },
  { ...GRANTED, id: 's2', name: 'Old printer', kind: 'web', port: 80, host: '100.64.0.7', address: '100.64.0.7' },
  { ...GRANTED, id: 's3', name: 'Way to the files', kind: 'files_smb', port: 445, host: 'fs.x', for_spaces: ['Home'] },
  { id: 's4', name: 'Not mine', kind: 'web', description: '', granted: false, asked: false }
];
const SPACES = [
  { id: 'a', name: 'anna', status: 'open', host: 'fs.example.org', password: 'ready' },
  { id: 'b', name: 'old', status: 'closed' }
];

function show(connected: boolean, servicesStatus = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const [body, status] = url.includes('/services/')
        ? [{ services: SERVICES }, servicesStatus]
        : url.includes('/spaces/')
          ? [{ providers: [], spaces: SPACES }, 200]
          : [{ available: true, connected }, 200];
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    })
  );
  return renderUI(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <FamilySheetRoute />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('FamilySheetRoute', () => {
  it('names what the person opens and holds no address in numbers', async () => {
    const { container } = show(false);
    expect(await screen.findByText('http://photos.home.example/')).toBeInTheDocument();
    expect(screen.getByText('smb://fs.example.org/anna')).toBeInTheDocument();
    expect(screen.getByText('On Windows: \\\\fs.example.org\\anna')).toBeInTheDocument();
    expect(screen.getByText('Old printer')).toBeInTheDocument();
    for (const absent of ['Not mine', 'Way to the files', /old$/, /NeroID/]) {
      expect(screen.queryByText(absent)).not.toBeInTheDocument();
    }
    expect(container.textContent).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    await expectNoAxeViolations(container);
  });

  it('speaks of NeroID only to who is connected, and prints', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    show(true);
    expect(await screen.findByText(/You also sign in with NeroID/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Print' }));
    expect(print).toHaveBeenCalledOnce();
  });

  it('is not printed with a part missing', async () => {
    show(false, 500);
    expect(await screen.findByText("Couldn't prepare the sheet. Try again.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Print' })).not.toBeInTheDocument();
  });
});

import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../../../services/queries';
import type { StorageServer } from '../../../services/queries/storage';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { StorageCard } from './StorageCard';

const HOUR_AGO = Math.floor(Date.now() / 1000) - 3600;
const server = (extra: Partial<StorageServer>): StorageServer => ({
  node_id: 'n1',
  device_name: 'nas',
  server: 's1',
  heard_at: new Date(Date.now() - 20 * 60_000).toISOString(),
  state: 'heard',
  open: [],
  ...extra
});

function show(servers: StorageServer[] | undefined) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ servers }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  const view = renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <StorageCard />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...view, fetchMock };
}

describe('the storage servers on the overview', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('says nothing where there is none', async () => {
    const { fetchMock } = show([]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('leads to the file servers for one without a device', async () => {
    show([server({ node_id: undefined, provider_id: 'spp-1', device_name: 'Home' }), server({})]);
    expect(await screen.findByRole('link', { name: 'Home' })).toHaveAttribute('href', '/services');
    expect(screen.getByRole('link', { name: 'nas' })).toHaveAttribute('href', '/nodes/n1');
  });

  it('has words for the log of who changes what, and says that changes wait for it', async () => {
    const codes = ['audit-broken', 'audit-stops-changes', 'audit-damaged', 'audit-short', 'audit-crowded', 'disk-worn'];
    show([server({ open: codes.map((code) => ({ code, severity: 'warning', since: HOUR_AGO, subject: 'a' })) })]);
    expect(await screen.findByText(/so it makes none/)).toBeInTheDocument();
    expect(screen.getAllByText(/^(A part of the log|A disk may fail|The log|Very much|Reading works)/)).toHaveLength(6);
    expect(screen.queryByText(/reports a problem/)).toBeNull();
  });

  it('says that all is well, or what is wrong, the worst first and each kind once', async () => {
    const problem = (code: string, severity: string, subject: string) => ({ code, severity, since: HOUR_AGO, subject });
    const { container } = show([
      server({
        open: [
          problem('backup-unknown', 'notice', 'a'),
          problem('disk-low', 'warning', 'a'),
          problem('disk-low', 'warning', 'b'),
          problem('constructor', 'dire', 'a'),
          problem('disk-errors', 'urgent', 'a')
        ]
      }),
      server({ node_id: 'n2', device_name: 'attic' })
    ]);
    const card = within(await screen.findByRole('region', { name: 'Disks' }));
    const [nas, attic] = card.getAllByRole('listitem').filter((item) => within(item).queryByRole('link'));
    expect(
      within(nas!)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual([
      expect.stringMatching(/^UrgentA disk gives errors1 hour ago/),
      expect.stringMatching(/^WarningNeroFS reports a problem1 hour ago.*"constructor"/),
      expect.stringMatching(/^WarningLittle room is left on a disk \(2\)1 hour ago/),
      expect.stringMatching(/^NoteNobody checks the backups/)
    ]);
    expect(attic).toHaveTextContent('atticAll is well');
    await expectNoAxeViolations(container);
  });

  it('does not say that all is well when nothing is known', async () => {
    show([server({ state: 'unheard' })]);
    expect(await screen.findByText('No news')).toBeInTheDocument();
    expect(screen.getByText(/Last heard 20 minutes ago/)).toBeInTheDocument();
    expect(screen.queryByText('All is well')).toBeNull();
  });

  it('says that a server was stopped on purpose', async () => {
    show([server({ state: 'stopped' })]);
    expect(await screen.findByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText(/NeroFS was stopped 20 minutes ago/)).toBeInTheDocument();
    expect(screen.queryByText('All is well')).toBeNull();
  });

  it('tells a silent server from one that is well', async () => {
    show([server({ state: 'silent' })]);
    expect(await screen.findByText('Does not answer')).toBeInTheDocument();
    expect(screen.getByText(/NeroFS last answered 20 minutes ago/)).toBeInTheDocument();
    expect(screen.queryByText('All is well')).toBeNull();
  });
});

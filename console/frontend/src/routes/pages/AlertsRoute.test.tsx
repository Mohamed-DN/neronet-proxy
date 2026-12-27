import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import texts from '../../i18n/locales/en/alerts.json';
import { createQueryClient } from '../../services/queries';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import AlertsRoute from './AlertsRoute';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function show(log: unknown, { status = 200, past = true } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => (url === '/api/alerts/log' ? json(log, status) : json({ show_past: past, keeps: {} })))
  );
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  return renderUI(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AlertsRoute />
      </MemoryRouter>
    </QueryClientProvider>
  );
}
const at = '2026-12-27T15:02:11.120Z';

describe('AlertsRoute', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('says since when, and leads to the one place that helps', async () => {
    const { container } = show({
      now: [
        { kind: 'request', since: at, count: 2, name: 'Photos', target: { type: 'service', id: 's1' } },
        { kind: 'silent', since: at, name: 'nas', target: { type: 'device', id: 'node-1' } },
        { kind: 'from-a-newer-server', since: at }
      ],
      past: [
        {
          kind: 'silent',
          since: at,
          ended_at: '2026-12-27T16:02:11.120Z',
          name: 'pc',
          target: { type: 'device', id: 'node-2' }
        }
      ]
    });
    const now = within(await screen.findByRole('list', { name: 'Active' }));
    expect(now.getByRole('link', { name: 'Answer: Access request: Photos (2)' })).toHaveAttribute('href', '/services');
    expect(now.getByRole('link', { name: 'View: Device not responding: nas' })).toHaveAttribute(
      'href',
      '/nodes/node-1'
    );
    expect(now.getAllByText(/^Since .*\d{2}:\d{2}$/)).toHaveLength(3);
    expect(now.getByText('Other alert')).toBeInTheDocument();
    // What is over needs nobody.
    const past = within(screen.getByRole('list', { name: 'Resolved, last 7 days' }));
    expect(past.getByText('Device not responding: pc')).toBeInTheDocument();
    expect(past.getByText(/Dec.* \d{2}:\d{2} – \d{2}:\d{2}$/)).toBeInTheDocument();
    expect(past.queryByRole('link')).toBeNull();
    await expectNoAxeViolations(container);
  });

  it('says that there is nothing, and why silent devices are missing only when the past is off', async () => {
    const { unmount } = show({ now: [], past: [] });
    expect(await screen.findByText('No active alerts')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resolved, last 7 days/ })).toBeNull();
    unmount();
    show({ now: [{ kind: 'silent', count: 1, name: 'nas' }], past: [] }, { past: false });
    expect(await screen.findByRole('button', { name: /Resolved, last 7 days/ })).toBeInTheDocument();
    expect(await screen.findByText('Device not responding: nas')).toBeInTheDocument();
    expect(screen.queryByText(/^Since/)).toBeNull();
  });

  it('tells whoever works in an organization that alerts them of nothing', async () => {
    show({ code: 'not_a_member' }, { status: 403 });
    expect(await screen.findByText('No alerts in this organization')).toBeInTheDocument();
  });

  it('has a title for every kind that the server knows, except the two trials', () => {
    const words = readFileSync('../backend/services/alertWords.js', 'utf8');
    const english = words.slice(words.indexOf('en: {'), words.indexOf('  it: {'));
    const kinds = [...english.matchAll(/^ {4}'?([a-z-]+)'?: \[/gm)].map((match) => match[1]);
    expect(kinds.length).toBeGreaterThan(20);
    expect(Object.keys(texts.kinds).sort()).toEqual(kinds.filter((kind) => !kind?.endsWith('trial')).sort());
  });
});

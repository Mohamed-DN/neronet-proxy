import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { setLanguage } from '../../i18n';
import { renderUI } from '../../test/harness';
import { layoutMesh } from './topologyGraph';
import { ConnectionMethodValue, ExitStateValue, LocationValue, ResponseValue, countryOptions } from './liveValues';
import type { ClientTransport, TopologyNode } from '../../services/types';

const NOW = Date.parse('2026-11-23T10:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

afterEach(async () => {
  await setLanguage('en');
});

describe('location', () => {
  it('says Location unknown when nobody stated a country, in English and in Italian', async () => {
    const { unmount } = renderUI(<LocationValue countryCode={null} />);
    expect(screen.getByText('Location unknown')).toBeInTheDocument();
    unmount();
    await setLanguage('it');
    renderUI(<LocationValue countryCode={undefined} />);
    expect(screen.getByText('Posizione sconosciuta')).toBeInTheDocument();
  });

  it('shows a stated country with who stated it, never a default', () => {
    const { unmount } = renderUI(<LocationValue countryCode="IT" source="declared" withSource />);
    expect(screen.getByText('Italy · stated by an administrator')).toBeInTheDocument();
    unmount();
    renderUI(<LocationValue countryCode="DE" source="agent" withSource />);
    expect(screen.getByText("Germany · set by the device's operator")).toBeInTheDocument();
  });

  it('offers real countries for the select, by name', () => {
    const options = countryOptions('en');
    expect(options.length).toBeGreaterThan(200);
    expect(options.find((o) => o.value === 'IT')?.label).toBe('Italy');
    expect(options.some((o) => o.value === 'ZZ')).toBe(false);
  });
});

describe('response time', () => {
  it('shows the figure with its age, no reply with its age, or not measured', async () => {
    const { unmount } = renderUI(<ResponseValue rttMs={12.5} measuredAt={ago(20)} now={NOW} />);
    expect(screen.getByText(/12\.5 ms · 20 seconds ago/)).toBeInTheDocument();
    unmount();
    const second = renderUI(<ResponseValue rttMs={null} measuredAt={ago(45)} now={NOW} />);
    expect(screen.getByText(/No reply · 45 seconds ago/)).toBeInTheDocument();
    second.unmount();
    renderUI(<ResponseValue rttMs={null} measuredAt={null} now={NOW} />);
    expect(screen.getByText('Not measured')).toBeInTheDocument();
    expect(screen.queryByText(/ms/)).not.toBeInTheDocument();
  });

  it('is worded in Italian', async () => {
    await setLanguage('it');
    renderUI(<ResponseValue rttMs={null} measuredAt={ago(30)} now={NOW} />);
    expect(screen.getByText(/Nessuna risposta · 30 secondi fa/)).toBeInTheDocument();
  });

  it('ages as the clock moves', () => {
    const first = renderUI(<ResponseValue rttMs={3} measuredAt={ago(20)} now={NOW} />);
    expect(screen.getByText(/20 seconds ago/)).toBeInTheDocument();
    first.rerender(<ResponseValue rttMs={3} measuredAt={ago(20)} now={NOW + 100_000} />);
    expect(screen.getByText(/2 minutes ago/)).toBeInTheDocument();
  });
});

describe('the map groups unknown locations once', () => {
  const node = (id: string, country: string | null): TopologyNode => ({
    id,
    name: id,
    role: 'CLIENT_ORIGIN',
    country,
    overlay_ipv4: null,
    is_healthy: true,
    is_quarantined: false,
    latency_ms: null,
    compartment_id: null,
    compartment_name: '',
    is_ghost_vault: false
  });

  it('puts every device without a country in one group with the unknown label, and none in an empty group', () => {
    const layout = layoutMesh([node('a', 'IT'), node('b', null), node('c', null), node('d', 'DE')], [], 'country', {
      otherLabel: 'Location unknown'
    });
    const labels = layout.groups.map((g) => g.label).sort();
    expect(labels).toEqual(['DE', 'IT', 'Location unknown']);
    expect(layout.groups.find((g) => g.label === 'Location unknown')?.count).toBe(2);
    expect(layout.groups.every((g) => g.label !== '')).toBe(true);
  });
});

describe('app connection method and exit state', () => {
  const report = (over: Partial<ClientTransport> = {}): ClientTransport => ({
    method: 'udp',
    since: ago(120),
    udp_failed_reason: null,
    exit_state: null,
    reported_at: ago(5),
    ...over
  });

  it('names a direct UDP connection and how long it has been so', () => {
    renderUI(<ConnectionMethodValue transport={report()} now={NOW} />);
    expect(screen.getByText('Direct (UDP) · since 2 minutes ago')).toBeInTheDocument();
  });

  it('names the relay and says why UDP was left, for each reason', () => {
    const reasons = {
      no_handshake: 'UDP got no answer',
      went_quiet: 'UDP went quiet',
      not_allowed: 'UDP is not allowed for this device',
      error: 'UDP did not work'
    } as const;
    for (const [reason, text] of Object.entries(reasons)) {
      const { unmount } = renderUI(
        <ConnectionMethodValue
          transport={report({ method: 'relay', udp_failed_reason: reason as keyof typeof reasons })}
          now={NOW}
        />
      );
      expect(screen.getByText(`Through the relay · ${text} · since 2 minutes ago`)).toBeInTheDocument();
      unmount();
    }
  });

  it('does not invent a reason for a device that is on UDP, or a time that was not given', () => {
    renderUI(<ConnectionMethodValue transport={report({ since: null, udp_failed_reason: 'went_quiet' })} now={NOW} />);
    expect(screen.getByText('Direct (UDP)')).toBeInTheDocument();
  });

  it('says whether the exit answers, and nothing when there is no exit', () => {
    const { container, rerender } = renderUI(<ExitStateValue state="answering" />);
    expect(screen.getByText('Answering')).toBeInTheDocument();
    rerender(<ExitStateValue state="not_answering" />);
    expect(screen.getByText('Not answering')).toHaveAttribute('data-exit-state', 'not_answering');
    rerender(<ExitStateValue state="waiting" />);
    expect(screen.getByText('Waiting for the exit')).toBeInTheDocument();
    rerender(<ExitStateValue state="active" />);
    expect(screen.getByText('Not checked yet')).toBeInTheDocument();
    rerender(<ExitStateValue state={null} />);
    expect(container.querySelector('[data-exit-state]')).toBeNull();
  });

  it('is worded in Italian', async () => {
    await setLanguage('it');
    renderUI(
      <ConnectionMethodValue transport={report({ method: 'relay', udp_failed_reason: 'no_handshake' })} now={NOW} />
    );
    expect(screen.getByText(/Tramite relay · UDP non ha avuto risposta · da 2 minuti fa/)).toBeInTheDocument();
  });
});

import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../../../i18n';
import { createQueryClient } from '../../../services/queries/client';
import type { MeshNode } from '../../../services/types';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { DeviceKeyCard } from './DeviceKeyCard';
import { WaitingDevices } from './WaitingDevices';
import { holdOf, knowsAdmission, waitingDevices } from '../../../services/admission';
import { fleetCounts } from '../../../services/queries/nodes';
import { connectionReason } from './connectionState';

const FINGERPRINT = '0f1e-2d3c-4b5a-6978-8796-a5b4-c3d2-e1f0';
const held = (part: Partial<MeshNode> = {}) =>
  ({
    id: 'new',
    name: 'Office NAS',
    is_quarantined: true,
    admission_hold: 'pending_approval',
    quarantine_reason: 'admission:pending_approval',
    key_fingerprint: FINGERPRINT,
    ...part
  }) as MeshNode;

describe('holdOf', () => {
  it('is a hold only while nobody blocked the device on top of it', () => {
    expect(holdOf(held())).toBe('pending_approval');
    expect(holdOf(held({ quarantine_reason: 'Stolen' }))).toBeNull();
    expect(connectionReason(held({ quarantine_reason: 'Stolen' }), [])).toBe('blocked');
    expect(holdOf({ id: 'old' } as MeshNode)).toBeNull();
  });

  it('is not counted among the blocked devices', () => {
    const counts = fleetCounts([held(), held({ quarantine_reason: 'Stolen' })]);
    expect(counts).toMatchObject({ waiting: 1, quarantined: 1 });
  });

  it('counts as waiting what somebody still has to decide', () => {
    const list = [held(), held({ admission_hold: 'rejected' }), held({ admission_hold: 'key_expired' })];
    expect(waitingDevices(list)).toHaveLength(2);
    expect(knowsAdmission([{ id: 'old' } as MeshNode])).toBe(false);
    expect(knowsAdmission([{ id: 'in', admission_hold: null } as MeshNode])).toBe(true);
  });
});

describe('deciding about a device', () => {
  let sent: Array<[string, unknown]> = [];
  let answer = { status: 200, body: {} as unknown };

  beforeEach(() => {
    sent = [];
    answer = { status: 200, body: { node: held({ admission_hold: null }) } };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        sent.push([`${init?.method} ${url}`, JSON.parse(String(init?.body ?? 'null'))]);
        return new Response(JSON.stringify(answer.body), {
          status: answer.status,
          headers: { 'Content-Type': 'application/json' }
        });
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = (element: React.ReactElement) =>
    renderUI(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>{element}</MemoryRouter>
      </QueryClientProvider>
    );

  it('shows the fingerprint to compare and approves', async () => {
    const { container } = show(<WaitingDevices nodes={[held()]} mayDecide />);
    expect(screen.getByRole('heading', { name: 'Pending approval' })).toBeInTheDocument();
    expect(screen.getByText(FINGERPRINT)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('button', { name: 'Approve: Office NAS' }));
    await waitFor(() => expect(sent).toEqual([['POST /api/nodes/new/approve', {}]]));
  });

  it('says where the device shows its fingerprint, and that the WireGuard app does not', () => {
    const { unmount } = show(<WaitingDevices nodes={[held()]} mayDecide />);
    expect(screen.getByText('Compare the key fingerprint with the one on the device.')).toBeVisible();
    expect(screen.getByText(/NeroNet shows it on the device at startup/)).toBeInTheDocument();
    unmount();
    show(<WaitingDevices nodes={[held({ device_kind: 'profile' })]} mayDecide />);
    expect(screen.getByText('Check the name and the user.')).toBeVisible();
    expect(screen.getByText(/The WireGuard app doesn't show it/)).toBeInTheDocument();
  });

  it('says when somebody else has already decided', async () => {
    answer = { status: 409, body: { error: 'x', code: 'already_rejected' } };
    show(<WaitingDevices nodes={[held()]} mayDecide />);
    await userEvent.click(screen.getByRole('button', { name: 'Reject: Office NAS' }));
    expect(await screen.findByText(/This device has already been approved or rejected/)).toBeInTheDocument();
  });

  it('sends whoever approves a device of a blocked person to the person', async () => {
    answer = { status: 409, body: { error: 'x', code: 'person_blocked' } };
    show(<WaitingDevices nodes={[held()]} mayDecide />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve: Office NAS' }));
    expect(await screen.findByText(/Unblock them first/)).toBeInTheDocument();
  });

  it('offers no buttons to a role that cannot decide, and nothing when nobody waits', () => {
    const { unmount } = show(<WaitingDevices nodes={[held()]} mayDecide={false} />);
    expect(screen.queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument();
    unmount();
    show(<WaitingDevices nodes={[held({ admission_hold: null, is_quarantined: false })]} mayDecide />);
    expect(screen.queryByTestId('waiting-devices')).not.toBeInTheDocument();
  });

  it('shows until when a key is good and changes how long it lasts', async () => {
    const user = userEvent.setup();
    const device = held({
      admission_hold: null,
      key_expires_at: '2027-06-20T12:00:00Z',
      key_auto_renew: true,
      key_lifetime_days: 180
    });
    show(<DeviceKeyCard device={device} mayChange />);
    expect(
      screen.getByText(/Valid until Jun 20(, 2027)?. Every contact from the device extends it/)
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save: Device key' })).toBeDisabled();
    await user.click(screen.getByRole('combobox', { name: 'Key expiry' }));
    await user.click(await screen.findByRole('option', { name: 'Never' }));
    await user.click(screen.getByRole('button', { name: 'Save: Device key' }));
    await waitFor(() => expect(sent).toEqual([['PUT /api/nodes/new/key-expiry', { expires_at: null }]]));
  });

  const replaceable = (part: Partial<MeshNode> = {}) =>
    held({ admission_hold: null, key_rotation_supported: true, key_rotation_requested: false, ...part });

  it('asks a device for a new key, and says when one was asked for', async () => {
    const { unmount } = show(
      <DeviceKeyCard device={replaceable({ key_rotated_at: '2026-11-02T12:00:00Z' })} mayChange />
    );
    expect(screen.getByText(/Replaced on Nov 2(, 2026)?/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Replace key now' }));
    await waitFor(() => expect(sent).toEqual([['POST /api/nodes/new/rotate-key', {}]]));
    unmount();
    show(<DeviceKeyCard device={replaceable({ key_rotation_requested: true })} mayChange />);
    expect(screen.getByText(/New key requested/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace key now' })).not.toBeInTheDocument();
  });

  it('moves focus to the text that takes the place of the button', async () => {
    function Page() {
      const [asked, setAsked] = useState(false);
      return (
        <>
          <DeviceKeyCard device={replaceable({ key_rotation_requested: asked })} mayChange />
          <button onClick={() => setAsked(true)}>the list was read again</button>
        </>
      );
    }
    show(<Page />);
    await userEvent.click(screen.getByRole('button', { name: 'Replace key now' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: 'the list was read again' }));
    await waitFor(() => expect(screen.getByText(/New key requested/)).toHaveFocus());
  });

  it('warns before it replaces a key on the signed list', async () => {
    answer = { status: 409, body: { error: 'x', code: 'signed_list_in_use' } };
    show(<DeviceKeyCard device={replaceable()} mayChange />);
    await userEvent.click(screen.getByRole('button', { name: 'Replace key now' }));
    await screen.findByText(/refused until the owner signs a new list/);
    answer = { status: 202, body: {} };
    await userEvent.click(screen.getByRole('button', { name: 'Replace key' }));
    await waitFor(() => expect(sent[1]).toEqual(['POST /api/nodes/new/rotate-key', { sign_again: true }]));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('offers no new key where the server would refuse it or the role may not ask', () => {
    const { unmount } = show(<DeviceKeyCard device={replaceable()} mayChange={false} />);
    expect(screen.queryByRole('button', { name: 'Replace key now' })).not.toBeInTheDocument();
    unmount();
    show(
      <DeviceKeyCard
        device={replaceable({ key_rotation_supported: false, profile_gateway_endpoint: '203.0.113.7:51820' })}
        mayChange
      />
    );
    expect(screen.queryByRole('button', { name: 'Replace key now' })).not.toBeInTheDocument();
    expect(screen.getByText(/in the profiles of the phones that connect through the device/)).toBeInTheDocument();
  });

  it('shows no key card for a control plane that sends none of it', () => {
    show(<DeviceKeyCard device={{ id: 'old' } as MeshNode} mayChange />);
    expect(screen.queryByText('Legend')).not.toBeInTheDocument();
  });
});

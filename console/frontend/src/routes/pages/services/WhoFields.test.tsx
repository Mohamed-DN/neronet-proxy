import { useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../../../services/queries/client';
import type { MeshNode } from '../../../services/types';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { AssignDevice } from './AssignDevice';
import { WhoFields } from './WhoFields';

const members = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, name: `p${i}`, user_id: `u${i}` }));
const GROUPS = [
  { id: 'g-home', name: 'Home', members: members(2) },
  { id: 'g-media', name: 'Media', members: members(1), provider: { name: 'media', full_name: 'm', state: 'fine' } },
  // Older names on the server: the page calls them by what they follow.
  { id: 'g-admins', name: 'Administrators (role)', members: members(1), follows: 'admins' }
];
const PEOPLE = ['zoe', 'anna', 'luca', 'sara'].map((username) => ({ id: `usr-${username}`, username }));
const device = (id: string, name: string) => ({ id, name, overlay_ipv4: '100.64.0.9', role: 'CLIENT_ORIGIN' });
const NODES = [device('n-nas', 'nas'), device('n-pc', 'pc')] as unknown as MeshNode[];

describe('WhoFields', () => {
  const changed = vi.fn();
  beforeEach(() => {
    changed.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ groups: GROUPS }), { headers: { 'Content-Type': 'application/json' } })
      )
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  function Held({ start }: { start: string[] }) {
    const [value, setValue] = useState(start);
    const onChange = (next: string[]) => {
      changed(next);
      setValue(next);
    };
    return <WhoFields value={value} onChange={onChange} people={PEOPLE} nodes={NODES} host="n-nas" />;
  }
  const show = async (start: string[] = []) => {
    const view = renderUI(
      <QueryClientProvider client={createQueryClient()}>
        <Held start={start} />
      </QueryClientProvider>
    );
    await screen.findByRole('checkbox', { name: 'Home' });
    return view;
  };
  const part = (name: string) => within(screen.getByText(name, { selector: 'summary' }).closest('details')!);

  it('orders the choice by groups, users and devices, and leaves out the device the service runs on', async () => {
    const { container } = await show();
    const names = (name: string) =>
      part(name)
        .getAllByRole('checkbox', { hidden: true })
        .map((box) => (box as HTMLInputElement).labels?.[0]?.textContent);
    expect([...container.querySelectorAll('summary')].map((s) => s.textContent)).toEqual([
      'Groups3',
      'Users4',
      'Devices1'
    ]);
    expect(names('Groups')).toEqual(['Home', 'Media', 'Administrators']);
    expect(names('Users')).toEqual(['anna', 'luca', 'sara', 'zoe']);
    expect(names('Devices')).toEqual(['pc']);
    expect(part('Groups').getByLabelText('Synced with NeroID')).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('keeps several of every kind, and says that a group also lets in whoever joins it later', async () => {
    await show();
    expect(screen.queryByText(/added to a selected group later/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Home' }));
    expect(screen.getByText(/added to a selected group later/)).toBeInTheDocument();
    await userEvent.click(part('Users').getByLabelText('anna'));
    await userEvent.click(part('Devices').getByLabelText('pc'));
    expect(changed).toHaveBeenLastCalledWith(['group:g-home', 'user:usr-anna', 'device:n-pc']);
    await userEvent.click(part('Users').getByLabelText('anna'));
    expect(changed).toHaveBeenLastCalledWith(['group:g-home', 'device:n-pc']);
  });

  it('starts again with nobody after "everyone", never with everybody by mistake', async () => {
    await show(['group:g-home']);
    await userEvent.click(screen.getByRole('radio', { name: 'Everyone on the network' }));
    expect(changed).toHaveBeenLastCalledWith(['everyone']);
    expect(screen.queryByRole('checkbox', { name: 'Home' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Selected only' }));
    expect(changed).toHaveBeenLastCalledWith([]);
  });

  it('finds a name in every list once there are many', async () => {
    await show();
    await userEvent.type(screen.getByRole('searchbox'), 'AN');
    expect(screen.getAllByRole('checkbox', { hidden: true })).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: 'anna' })).toBeInTheDocument();
  });
});

describe('AssignDevice', () => {
  const show = (node?: MeshNode) =>
    renderUI(
      <QueryClientProvider client={createQueryClient()}>
        <AssignDevice device={{ id: 'n-pc', name: 'pc' }} node={node} person={{ id: 'usr-anna', username: 'anna' }} />
      </QueryClientProvider>
    );

  it('assigns nothing while what tells the device apart cannot be shown', async () => {
    show();
    await userEvent.click(screen.getByRole('button'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('alert')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Assign' })).toBeDisabled();
  });
});

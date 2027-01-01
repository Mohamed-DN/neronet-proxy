import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../../i18n';
import { createQueryClient } from '../../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { PlansCard } from './PlansCard';

const device = { id: 'nod-1', name: 'Home', address: '100.64.0.9', owner: 'marco' };
const service = {
  id: 'svc-1',
  name: 'Photos',
  description: '',
  kind: 'web_secure',
  protocol: 'TCP',
  port: 20443,
  requestable: false,
  lan_host: '192.168.7.60',
  lan_port: 443,
  home_address: false,
  wake: false,
  host: 'photos.home.internal',
  device
};
const anna = { subject: 'user', user: { id: 'u-1', name: 'anna', role: 'member' }, hours: null };
const family = {
  subject: 'group',
  group: {
    id: 'g-1',
    name: 'Family',
    members: [
      { user_id: 'u-1', name: 'anna' },
      { node_id: 'n-2', name: 'Bruno', address: '100.64.0.12', owner: 'anna', was: 'Tablet' }
    ]
  },
  hours: null
};
const plan = (fields: object = {}) => ({
  id: 'mgp-1',
  mark: 'm'.repeat(64),
  created_at: '2027-01-01T17:52:00Z',
  ends_at: '2027-01-02T17:52:00Z',
  key: { id: 'mgk-1', name: 'Automation', made_by: 'marco' },
  steps: [
    {
      do: 'service.create',
      service,
      access: [
        { ...anna, minutes: null },
        { ...family, minutes: 1440 }
      ]
    },
    { do: 'device.rename', before: { ...device, was: 'Router' }, device: { ...device, name: 'Gate' } }
  ],
  ...fields
});

type Answer = { status: number; body: unknown };
const show = (lists: unknown[][], post: Answer = { status: 200, body: {} }, get = 200) => {
  let asked = 0;
  const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'POST'
      ? new Response(JSON.stringify(post.body), { status: post.status })
      : new Response(JSON.stringify({ plans: lists[Math.min(asked++, lists.length - 1)] }), { status: get })
  );
  vi.stubGlobal('fetch', fetch);
  const view = renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <PlansCard />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const posts = () =>
    fetch.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([url, init]) => [url, JSON.parse(String(init?.body))]);
  return { ...view, fetch, posts };
};

describe('PlansCard', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is not there when nothing waits, nor with a server that has no such keys', async () => {
    for (const status of [200, 404]) {
      const { fetch, container, unmount } = show([[]], undefined, status);
      await waitFor(() => expect(fetch).toHaveBeenCalled());
      await waitFor(() => expect(container.querySelector('section, [role=alert]')).toBeNull());
      expect(screen.queryByText('Changes to approve')).toBeNull();
      unmount();
    }
  });

  it('tells where a service leads, who gets in and for how long, and every former name', async () => {
    const { container } = show([[plan()]]);
    const list = await screen.findByRole('list', { name: 'Changes to approve: Automation' });
    const [made, renamed] = within(list).getAllByRole('listitem');
    expect(made).toHaveTextContent('Create the service "Photos"');
    expect(made).toHaveTextContent('192.168.7.60:443, through Home (100.64.0.9) of marco, port 20443');
    expect(made).toHaveTextContent('Type: Web page with HTTPSNetwork name: photos.home.internal');
    expect(made).toHaveTextContent('Access: anna (User), no expiration');
    expect(made).toHaveTextContent(
      'Access: group Family (anna, device Bruno, recently renamed from "Tablet" (100.64.0.12) of anna), 1 day'
    );
    expect(renamed).toHaveTextContent('Rename the device "Home"Recently renamed. Before: Router');
    expect(renamed).toHaveTextContent('New name: Gate');
    await expectNoAxeViolations(container);
  });

  it('tells each difference of a changed service, also one it has no word for', async () => {
    show([
      [
        plan({
          steps: [
            {
              do: 'service.update',
              before: { ...service, tunnel: 'a' },
              service: { ...service, lan_host: '192.168.7.99', requestable: true, tunnel: 'b' },
              access: [{ subject: 'everyone', expires_at: null, hours: null }]
            },
            {
              do: 'group.add',
              before: { ...family.group, members: [] },
              group: family.group,
              uses: {
                services: [{ id: 's', name: 'NAS' }],
                rules: [{ id: 'r', description: null, action: 'ACCEPT', enabled: true }],
                unseen: true
              }
            }
          ]
        })
      ]
    ]);
    const list = await screen.findByRole('list', { name: /Automation/ });
    const [changed, added] = within(list).getAllByRole('listitem');
    expect(changed).toHaveTextContent(/Address: from 192\.168\.7\.60:443.* to 192\.168\.7\.99:443/);
    expect(changed).toHaveTextContent('Access on request: from no to yes');
    expect(changed).toHaveTextContent('tunnel: from a to b');
    expect(changed).toHaveTextContent('Already has access: The whole network');
    expect(added).toHaveTextContent('Added: anna, device Bruno');
    expect(added).toHaveTextContent("Also applies to: NAS, an access rule (allows), items you can't see");
  });

  it('warns that taking somebody out of a group opens what a rule blocks', async () => {
    const take = (rule: object) => ({
      do: 'group.take',
      before: family.group,
      group: { ...family.group, members: [] },
      uses: { services: [], rules: [{ id: 'r', description: 'No guests', ...rule }], unseen: false }
    });
    show([
      [
        plan({
          steps: [
            take({ action: 'DROP', enabled: true }),
            take({ action: 'DROP', enabled: false }),
            take({ action: 'ACCEPT', enabled: true }),
            { do: 'group.create', group: { name: 'Work', description: 'Only for work', members: [] } }
          ]
        })
      ]
    ]);
    const [blocks, off, allows, made] = within(await screen.findByRole('list', { name: /Automation/ })).getAllByRole(
      'listitem'
    );
    expect(blocks).toHaveTextContent('Warning: a rule blocks this group. Whoever is removed is no longer blocked.');
    expect(blocks).toHaveTextContent('Also applies to: rule "No guests" (blocks)');
    expect(off).toHaveTextContent('rule "No guests" (off)');
    expect(off).not.toHaveTextContent('Warning');
    expect(allows).not.toHaveTextContent('Warning');
    expect(made).toHaveTextContent('Note: Only for work');
  });

  it('approves the very list that was read, by its mark', async () => {
    const user = userEvent.setup();
    const { posts } = show([[plan()], []]);
    await user.click(await screen.findByRole('button', { name: 'Approve all' }));
    await waitFor(() => expect(posts()).toEqual([['/api/manage-keys/plans/mgp-1/approve', { mark: 'm'.repeat(64) }]]));
    expect(await screen.findByText('Changes applied')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Changes to approve')).toBeNull());
  });

  it('keeps the reason in sight when nothing was done, also when the list is gone', async () => {
    const user = userEvent.setup();
    show([[plan()], []], { status: 409, body: { error: 'x', code: 'changed_meanwhile' } });
    await user.click(await screen.findByRole('button', { name: 'Approve all' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The network changed after the request.');
    await waitFor(() => expect(screen.queryByText('Changes to approve')).toBeNull());
    expect(screen.getByRole('alert')).toHaveTextContent('No changes were applied.');
  });

  it('rejects, and with a second yes ends the key too', async () => {
    const user = userEvent.setup();
    const { posts } = show([[plan({ steps: [plan().steps[1]] })]]);
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(posts()).toEqual([['/api/manage-keys/plans/mgp-1/reject', { revoke: false }]]));
    await user.click(screen.getByRole('button', { name: 'Reject and revoke the key' }));
    expect(posts()).toHaveLength(1);
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reject and revoke the key' })
    );
    await waitFor(() => expect(posts()[1]).toEqual(['/api/manage-keys/plans/mgp-1/reject', { revoke: true }]));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });
});

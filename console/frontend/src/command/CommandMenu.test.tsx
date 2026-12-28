import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../services/queries';
import { queryKeys } from '../services/queries/keys';
import type { MeshNode } from '../services/types';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import type { ThemeName } from '../ui/tokens';
import en from '../i18n/locales/en/command.json';
import { FINDABLE } from '../routes/pages/settings/cards';
import CommandMenu from './CommandMenu';

const auth = vi.hoisted(() => ({ user: null as unknown }));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: auth.user, role: null, isAuthenticated: true, switchRole: () => {}, logout: async () => {} })
}));

const OWNER = { id: 'u1', username: 'ana', role: 'user', org_role: 'owner' };
const AUDITOR = { id: 'u2', username: 'lee', role: 'user', org_role: 'auditor' };
const DEVICES: MeshNode[] = [{ id: 'node-7', name: 'branch-router-west', overlay_ipv4: '100.64.1.7' }];

const CTRL_K = '{Control>}k{/Control}';

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname + location.hash}</output>;
}

function renderMenu({
  role = OWNER,
  theme = 'light' as ThemeName,
  devices = DEVICES,
  modules
}: { role?: unknown; theme?: ThemeName; devices?: MeshNode[]; modules?: boolean } = {}) {
  auth.user = role;
  const queryClient = createQueryClient();
  queryClient.setQueryData(queryKeys.nodes, devices);
  queryClient.setQueryData(queryKeys.features, { cloud_pc: false });
  if (modules !== undefined) {
    queryClient.setQueryData(
      [...queryKeys.organization('org-1'), 'modules'],
      ['nuke', 'deniability'].map((module_id) => ({ module_id, enabled: modules }))
    );
  }
  const onAddDevice = vi.fn();
  const view = renderUI(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/overview']}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <CommandMenu onAddDevice={onAddDevice} />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
    { theme }
  );
  return { ...view, onAddDevice };
}

describe('CommandMenu (Ctrl/Cmd+K)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('Ctrl+K opens the menu and focuses the input', async () => {
    const user = userEvent.setup();
    renderMenu();

    await user.keyboard(CTRL_K);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('combobox')).toHaveFocus();
  });

  it('finds the two cards of one’s own account by the words people use, where the organisation has them', async () => {
    const user = userEvent.setup();
    const role = { ...OWNER, organization_id: 'org-1' };
    renderMenu({ role, modules: true });
    await user.keyboard(CTRL_K);
    const box = within(await screen.findByRole('dialog')).getByRole('combobox');
    for (const words of ['multipassword', 'duress', 'panic', 'ghost vault', 'discreet mode', 'hidden segment']) {
      await user.clear(box);
      await user.type(box, words);
      expect(screen.getByRole('option', { name: 'Additional passwords' })).toBeInTheDocument();
    }
    for (const words of ['dead man switch', 'timer', 'countdown']) {
      await user.clear(box);
      await user.type(box, words);
      expect(screen.getByRole('option', { name: "Dead man's switch" })).toBeInTheDocument();
    }
    await user.click(screen.getByRole('option', { name: "Dead man's switch" }));
    expect(screen.getByTestId('where')).toHaveTextContent('/account');
  });

  it('leads a member to the page they have, and offers neither where they are off', async () => {
    const user = userEvent.setup();
    const role = { ...OWNER, org_role: 'member', organization_id: 'org-1' };
    const off = renderMenu({ role, modules: false });
    await user.keyboard(CTRL_K);
    await user.type(within(await screen.findByRole('dialog')).getByRole('combobox'), 'nuke');
    expect(screen.queryByRole('option', { name: /Emergency|Dead man/ })).toBeNull();
    off.unmount();

    renderMenu({ role, modules: true });
    await user.keyboard(CTRL_K);
    await user.type(within(await screen.findByRole('dialog')).getByRole('combobox'), 'nuke');
    await user.click(screen.getByRole('option', { name: 'Additional passwords' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/me');
  });

  it('finds the glossary by the words of somebody who needs help', async () => {
    const user = userEvent.setup();
    renderMenu();

    await user.keyboard(CTRL_K);
    await user.type(within(await screen.findByRole('dialog')).getByRole('combobox'), 'help');

    expect(screen.getByRole('option', { name: /Glossary/ })).toBeInTheDocument();
  });

  it('Cmd+K opens the menu on a Mac keyboard', async () => {
    const user = userEvent.setup();
    renderMenu();

    await user.keyboard('{Meta>}k{/Meta}');

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('typing "dev" lists Devices, and Enter opens the device list', async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.keyboard(CTRL_K);

    await user.keyboard('dev');
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByRole('option', { name: 'Devices' })).toBeInTheDocument();

    await user.keyboard('{Enter}');

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/nodes'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('an auditor does not see Users or Add device', async () => {
    const user = userEvent.setup();
    renderMenu({ role: AUDITOR });
    await user.keyboard(CTRL_K);

    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByRole('option', { name: 'Devices' })).toBeInTheDocument();
    expect(within(listbox).queryByRole('option', { name: 'Users' })).not.toBeInTheDocument();
    expect(within(listbox).queryByRole('option', { name: 'Add device' })).not.toBeInTheDocument();
  });

  it('a device name match opens that device', async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.keyboard(CTRL_K);

    await user.keyboard('branch');
    const listbox = await screen.findByRole('listbox');
    await user.click(within(listbox).getByRole('option', { name: 'branch-router-west' }));

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/nodes/node-7'));
  });

  it('Add device runs the enrol action and closes the menu', async () => {
    const user = userEvent.setup();
    const { onAddDevice } = renderMenu();
    await user.keyboard(CTRL_K);

    await user.keyboard('add device');
    console.log(
      'DBG26',
      document.querySelector('[role=listbox]')?.textContent ?? 'none',
      (document.querySelector('[role=combobox]') as HTMLInputElement)?.value
    );
    await user.keyboard('{Enter}');

    expect(onAddDevice).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('the trigger names the menu and shows the shortcut, not a raw key', async () => {
    renderMenu();

    const trigger = screen.getByRole('button', { name: 'Search pages, settings and devices' });
    expect(trigger).toHaveTextContent('Search');
    expect(trigger).toHaveTextContent('Ctrl K');
  });

  it('says so when nothing matches, quoting what was typed', async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.keyboard(CTRL_K);

    await user.keyboard('zzq');

    expect(await screen.findByRole('status')).toHaveTextContent('Nothing found for “zzq”.');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('the open menu has no axe violations in light and dark themes', async () => {
    const user = userEvent.setup();
    for (const theme of ['light', 'dark'] as const) {
      const { unmount } = renderMenu({ theme });
      await user.keyboard(CTRL_K);
      await screen.findByRole('dialog');
      await expectNoAxeViolations(document.body, theme);
      unmount();
    }
  });

  it('finds a setting by its title and by another word for it, and goes to its card', async () => {
    const user = userEvent.setup();
    renderMenu();
    await user.keyboard(CTRL_K);
    await user.type(await screen.findByRole('combobox'), 'adblock');
    await user.click(await screen.findByRole('option', { name: en.cards.filter.title }));
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/filter');
  });

  it('knows every card, and offers none to a role without the page or the card', async () => {
    const user = userEvent.setup();
    expect(Object.keys(en.cards).sort()).toEqual(FINDABLE.map(([id]) => id).sort());
    const { unmount } = renderMenu();
    await user.keyboard(CTRL_K);
    await user.type(await screen.findByRole('combobox'), 'oidc');
    expect(await screen.findByRole('status')).toHaveTextContent('Nothing found');
    unmount();
    renderMenu({ role: AUDITOR });
    await user.keyboard(CTRL_K);
    await user.type(await screen.findByRole('combobox'), 'adblock');
    expect(await screen.findByRole('status')).toHaveTextContent('Nothing found');
  });
});

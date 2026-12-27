import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import OwnDevices from './OwnDevices';

const device = (id: string, on: boolean) => ({
  id,
  name: id,
  added_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  added_from: id === 'Phone' ? '203.0.113.7' : null,
  on
});
type Answer = { status?: number; body: unknown };

function render(own: unknown, change: (method: string, body: unknown) => Answer = () => ({ body: {} })) {
  const sent: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      let answer: Answer = { body: { own_devices: own } };
      if (method !== 'GET') {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        sent.push({ method, url, body });
        answer = change(method, body);
      }
      return new Response(JSON.stringify(answer.body), {
        status: answer.status ?? 200,
        headers: { 'content-type': 'application/json' }
      });
    })
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = renderUI(
    <QueryClientProvider client={client}>
      <OwnDevices />
    </QueryClientProvider>
  );
  return { ...view, sent, client };
}

const reach = (name: string) => screen.getByRole('switch', { name: `${name} reaches my devices` });

describe('the devices of one person among themselves', () => {
  beforeEach(async () => void (await i18n.changeLanguage('en')));
  afterEach(() => vi.unstubAllGlobals());

  it('is not there while the organization does not want it, or with nothing to reach', async () => {
    for (const own of [null, { may_confirm: true, devices: [device('Laptop', false)] }]) {
      const { client, unmount } = render(own);
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(screen.queryByRole('switch')).toBeNull();
      unmount();
    }
  });

  it('names the device, asks for a code, and says when the code is wrong', async () => {
    const user = userEvent.setup();
    const { sent, container } = render(
      { may_confirm: true, devices: [device('Laptop', true), device('Phone', false)] },
      (_method, body) =>
        (body as { totp_code: string }).totp_code === '123456'
          ? { body: { own_devices: { may_confirm: true, devices: [device('Laptop', true), device('Phone', true)] } } }
          : { status: 400, body: { error: 'no', code: 'second_factor_invalid' } }
    );
    await screen.findByText('Phone');
    await expectNoAxeViolations(container);
    await user.click(reach('Phone'));
    const dialog = await screen.findByRole('dialog', { name: 'Let Phone reach your other devices?' });
    expect(within(dialog).getByText('Added 3 days ago from the address 203.0.113.7.')).toBeInTheDocument();
    const code = within(dialog).getByLabelText(/6-digit verification code/);
    await user.type(code, '000000');
    await user.click(within(dialog).getByRole('button', { name: 'Yes, only mine' }));
    expect(await within(dialog).findByText(/The code is wrong/)).toBeInTheDocument();
    await user.clear(code);
    await user.type(code, '123456');
    await user.click(within(dialog).getByRole('button', { name: 'Yes, only mine' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(reach('Phone')).toBeChecked();
    expect(sent.at(-1)).toEqual({ method: 'PUT', url: '/api/devices/Phone/own', body: { totp_code: '123456' } });
  });

  it('is taken back with one tap, also by somebody who cannot switch one on', async () => {
    const { sent } = render({ may_confirm: false, devices: [device('Laptop', true), device('Phone', false)] }, () => ({
      body: { own_devices: { may_confirm: false, devices: [device('Laptop', false), device('Phone', false)] } }
    }));
    await screen.findByText('Ask an administrator to turn one on.');
    expect(reach('Phone')).toBeDisabled();
    await userEvent.click(reach('Laptop'));
    await waitFor(() => expect(reach('Laptop')).not.toBeChecked());
    expect(sent).toEqual([{ method: 'DELETE', url: '/api/devices/Laptop/own', body: null }]);
  });
});

import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import { Passkeys } from './Passkeys';

const PHONE = {
  id: 'pk-1',
  name: 'Phone',
  host: 'localhost',
  created_at: '2026-01-02T10:00:00Z',
  last_used_at: '2026-02-03T10:00:00Z'
};
const NEW = { ...PHONE, id: 'pk-2', name: 'Laptop', last_used_at: null };
const QUESTION = {
  challenge: '-_8',
  rp: { id: 'localhost' },
  user: { id: 'AQI', name: 'anna' },
  excludeCredentials: [{ id: 'AwQ', type: 'public-key' }]
};

let own: Record<string, unknown>;
let answers: Record<string, { status: number; body?: unknown }>;
let sent: Array<{ what: string; body: unknown }>;
const create = vi.fn();
const named = (name: string) => Object.assign(new Error(name), { name });

beforeEach(() => {
  own = { passkeys: [PHONE], code_needed: false, not_now: null };
  answers = { 'POST /passkeys/start': { status: 200, body: QUESTION }, 'POST /passkeys': { status: 201, body: NEW } };
  sent = [];
  create.mockReset().mockResolvedValue({
    id: 'new-key',
    type: 'public-key',
    response: {
      clientDataJSON: new Uint8Array([255, 254]).buffer,
      attestationObject: new Uint8Array([1]).buffer,
      getTransports: () => ['internal']
    }
  });
  vi.stubGlobal('PublicKeyCredential', class {});
  Object.defineProperty(navigator, 'credentials', { value: { create }, configurable: true });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${String(url).replace(/^.*\/api/, '')}`;
      if (what.startsWith('GET')) sent.push({ what, body: null });
      else sent.push({ what, body: JSON.parse(String(init?.body ?? 'null')) });
      const { status, body } = what.startsWith('GET') ? { status: 200, body: own } : (answers[what] ?? { status: 204 });
      return new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
      });
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const page = (changed = false) => (
  <QueryClientProvider client={createQueryClient()}>
    <Passkeys changed={changed} />
  </QueryClientProvider>
);
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));
const field = (name: RegExp) => screen.getByLabelText(name, { selector: 'input' });
const written = () => sent.filter(({ what }) => !what.startsWith('GET'));

describe('one’s own passkeys', () => {
  it('lists them with when they were made and used, and where another one works', async () => {
    own.passkeys = [PHONE, { ...NEW, host: 'old.example.org' }];
    const { container } = renderUI(page());
    expect(await screen.findByText('Phone')).toHaveTextContent(/Added .* · Last used /);
    expect(screen.getByText('Laptop')).toHaveTextContent(/Added [^·]* · old\.example\.org$/);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(sent[0]!.what).toBe('GET /passkeys?host=localhost');
    await expectNoAxeViolations(container);
  });

  it('asks for the password, has the device make one, and sends it with its name', async () => {
    own.code_needed = true;
    const { container } = renderUI(page());
    await press('Add passkey');
    await userEvent.type(field(/^Name/), 'Laptop');
    await userEvent.type(field(/Your password/), 'mine');
    await userEvent.type(field(/verification code/), '123 456');
    await expectNoAxeViolations(container);
    answers['POST /passkeys/start'] = { status: 400, body: { code: 'second_factor_invalid' } };
    const form = within(screen.getByRole('form', { name: 'Add passkey' }));
    await userEvent.click(form.getByRole('button', { name: 'Add passkey' }));
    expect(await screen.findByText(/Wrong code\. Wait for the next one/)).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();

    answers['POST /passkeys/start'] = { status: 200, body: QUESTION };
    await userEvent.click(form.getByRole('button', { name: 'Add passkey' }));
    await waitFor(() => expect(screen.queryByRole('form')).not.toBeInTheDocument());
    const { publicKey } = create.mock.calls[0]![0];
    expect([...publicKey.challenge]).toEqual([251, 255]);
    expect([...publicKey.user.id]).toEqual([1, 2]);
    expect([...publicKey.excludeCredentials[0].id]).toEqual([3, 4]);
    expect(written().slice(1)).toEqual([
      { what: 'POST /passkeys/start', body: { current_password: 'mine', totp_code: '123456' } },
      {
        what: 'POST /passkeys',
        body: {
          name: 'Laptop',
          response: {
            id: 'new-key',
            rawId: 'new-key',
            type: 'public-key',
            response: { transports: ['internal'], clientDataJSON: '__4', attestationObject: 'AQ' }
          }
        }
      }
    ]);
    expect(sent.at(-1)!.what).toBe('GET /passkeys?host=localhost');
  });

  it('says nothing when the person closes the browser’s window, and what to do in other cases', async () => {
    renderUI(page());
    await press('Add passkey');
    await userEvent.type(field(/^Name/), 'Laptop');
    await userEvent.type(field(/Your password/), 'mine');
    const again = async () => {
      const button = within(screen.getByRole('form')).getByRole('button', { name: 'Add passkey' });
      await userEvent.click(button);
      await waitFor(() => expect(button).toBeEnabled());
    };
    create.mockRejectedValueOnce(named('NotAllowedError'));
    await again();
    expect(create).toHaveBeenCalledTimes(1);
    for (const alert of screen.queryAllByRole('alert')) expect(alert).toBeEmptyDOMElement();
    create.mockRejectedValueOnce(named('InvalidStateError'));
    await again();
    expect(await screen.findByText('This device already has a passkey for your account.')).toBeInTheDocument();
    answers['POST /passkeys'] = { status: 400, body: { code: 'passkey_question_over' } };
    await again();
    expect(await screen.findByText('More than 5 minutes have passed. Try again.')).toBeInTheDocument();
    answers['POST /passkeys/start'] = { status: 400, body: { code: 'own_password_wrong' } };
    await again();
    expect(await screen.findByText('Incorrect password. Try again.')).toBeInTheDocument();
  });

  it('says why none can be added now, and what comes first', async () => {
    own.not_now = 'authenticator_first';
    const { unmount } = renderUI(page());
    expect(await screen.findByText('Set up the authenticator app first.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add passkey' })).not.toBeInTheDocument();
    unmount();

    own.not_now = null;
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(own), { status: 200 }));
    renderUI(page());
    expect(await screen.findByText(/an up-to-date browser, and NeroNet opened by name/)).toBeInTheDocument();
  });

  it('after a new password shows those that still open the account, and removes one after asking', async () => {
    renderUI(page(true));
    expect(await screen.findByRole('status')).toHaveTextContent('These passkeys still work for your account.');
    await press('Remove: Phone');
    const dialog = await screen.findByRole('dialog', { name: 'Remove "Phone"?' });
    expect(dialog).toHaveTextContent('Sessions opened with it end, except this one.');
    expect(written()).toEqual([]);
    own.passkeys = [];
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByText('Phone')).not.toBeInTheDocument());
    expect(written()).toEqual([{ what: 'DELETE /passkeys/pk-1', body: null }]);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

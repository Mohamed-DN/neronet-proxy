import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider } from '../context/AuthContext';
import { clearSession, readAccessToken } from '../services/authToken';
import i18n from '../i18n';
import { renderUI } from '../test/harness';
import { testRouter } from '../test/router';
import LoginRoute from './LoginRoute';
import { LOGIN_PATH, ROUTES } from './paths';

// The console could not sign in an account with MFA: the login answer carried an
// mfa_token instead of a session and the page reported "The control plane did not
// return a session". With MFA required for administrators, that locked them out.

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const USER = { id: 'u1', username: 'admin', role: 'super-admin' };

/* The copy comes from the translations, so a wording change does not break these tests. */
const L = (key: string) => i18n.t(key, { ns: 'chrome' });

function renderLogin() {
  const router = testRouter(
    [
      { path: LOGIN_PATH, element: <LoginRoute /> },
      { path: ROUTES.overview, element: <h1>Overview</h1> }
    ],
    LOGIN_PATH
  );
  renderUI(router.element((routed) => <AuthProvider>{routed}</AuthProvider>));
}

async function submitPassword() {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Username or e-mail'), 'admin');
  await user.type(screen.getByLabelText('Password'), 'pw');
  await user.click(screen.getByRole('button', { name: L('login.submit') }));
  return user;
}

describe('sign-in with MFA', () => {
  let calls: { url: string; body: Record<string, unknown> }[];

  beforeEach(() => {
    calls = [];
  });

  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  function stub(login: unknown) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ url, body });
        if (url === '/api/auth/refresh') return json({ error: 'Missing token for refresh' }, 401);
        if (url === '/api/auth/login') return json(login);
        if (url === '/api/auth/mfa/setup') {
          return json({
            secret: 'JBSWY3DPEHPK3PXP',
            qrDataUrl: 'data:image/png;base64,AAAA',
            otpauthUri: 'otpauth://totp/x',
            recoveryCodes: ['aaaa-1111', 'bbbb-2222']
          });
        }
        if (url === '/api/auth/mfa/verify') {
          return body.code === '123456' || body.recovery_code === 'aaaa-1111'
            ? json({ token: 'session-token', user: USER })
            : json({ error: 'Invalid TOTP code' }, 401);
        }
        if (url === '/api/auth/me') return json({ user: USER });
        return json({});
      }) as unknown as typeof fetch
    );
  }

  it('asks for the authenticator code and completes the sign-in with it', async () => {
    stub({ mfa_required: true, mfa_setup_required: false, mfa_token: 'pending-1' });
    renderLogin();

    const user = await submitPassword();
    await user.type(await screen.findByLabelText(L('login.mfa.codeLabel')), '123 456');
    await user.click(screen.getByRole('button', { name: L('login.mfa.submit') }));

    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect(calls.find((c) => c.url === '/api/auth/mfa/verify')?.body).toEqual({
      mfa_token: 'pending-1',
      code: '123456'
    });
    expect(readAccessToken()).toBe('session-token');
  });

  it('accepts a recovery code instead', async () => {
    stub({ mfa_required: true, mfa_setup_required: false, mfa_token: 'pending-2' });
    renderLogin();

    const user = await submitPassword();
    await user.click(await screen.findByRole('button', { name: L('login.mfa.useRecovery') }));
    await user.type(screen.getByLabelText(L('login.mfa.recoveryLabel')), 'aaaa-1111');
    await user.click(screen.getByRole('button', { name: L('login.mfa.submit') }));

    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
  });

  it('enrols an authenticator when the account has none, showing the key and the recovery codes', async () => {
    stub({ mfa_required: true, mfa_setup_required: true, mfa_token: 'pending-3' });
    renderLogin();

    const user = await submitPassword();
    expect(await screen.findByAltText(L('login.mfa.qrAlt'))).toBeInTheDocument();
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeInTheDocument();
    expect(screen.getByText('bbbb-2222')).toBeInTheDocument();
    expect(calls.find((c) => c.url === '/api/auth/mfa/setup')?.body).toEqual({ mfa_token: 'pending-3' });

    await user.type(screen.getByLabelText(L('login.mfa.codeLabel')), '123456');
    await user.click(screen.getByRole('checkbox', { name: L('login.mfa.savedCodes') }));
    await user.click(screen.getByRole('button', { name: L('login.mfa.enrolSubmit') }));

    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
  });

  it('does not confirm the enrolment until the recovery codes are acknowledged as saved', async () => {
    stub({ mfa_required: true, mfa_setup_required: true, mfa_token: 'pending-5' });
    renderLogin();

    const user = await submitPassword();
    await user.type(await screen.findByLabelText(L('login.mfa.codeLabel')), '123456');
    const confirm = screen.getByRole('button', { name: L('login.mfa.enrolSubmit') });
    expect(confirm).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: L('login.mfa.savedCodes') }));
    expect(confirm).toBeEnabled();
    expect(calls.some((c) => c.url === '/api/auth/mfa/verify')).toBe(false);
  });

  it('copies all the recovery codes with one button', async () => {
    stub({ mfa_required: true, mfa_setup_required: true, mfa_token: 'pending-6' });
    renderLogin();
    const user = await submitPassword();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    await user.click(await screen.findByRole('button', { name: L('login.mfa.copyCodes') }));

    expect(writeText).toHaveBeenCalledWith('aaaa-1111\nbbbb-2222');
    expect(await screen.findByText(L('login.mfa.copied'))).toBeInTheDocument();
  });

  it('asks before "Back to password" throws away recovery codes that were just shown', async () => {
    stub({ mfa_required: true, mfa_setup_required: true, mfa_token: 'pending-7' });
    renderLogin();
    const user = await submitPassword();

    await user.click(await screen.findByRole('button', { name: L('login.mfa.startOver') }));
    expect(screen.getByText('bbbb-2222')).toBeInTheDocument();
    expect(screen.getByText(L('login.mfa.discardWarning'))).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: L('login.mfa.discardConfirm') }));
    expect(await screen.findByLabelText('Username or e-mail')).toBeInTheDocument();
    expect(screen.queryByText('bbbb-2222')).not.toBeInTheDocument();
  });

  it('shows a wrong code and stays on the MFA step', async () => {
    stub({ mfa_required: true, mfa_setup_required: false, mfa_token: 'pending-4' });
    renderLogin();

    const user = await submitPassword();
    await user.type(await screen.findByLabelText(L('login.mfa.codeLabel')), '000000');
    await user.click(screen.getByRole('button', { name: L('login.mfa.submit') }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Code is wrong. Try again.');
    expect(screen.queryByText('Invalid TOTP code')).not.toBeInTheDocument();
    expect(screen.getByLabelText(L('login.mfa.codeLabel'))).toBeInTheDocument();
    expect(readAccessToken()).toBeNull();
  });
});

describe('sign-in errors in plain words', () => {
  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  it('says the server cannot be reached, with no raw browser error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/auth/login') throw new TypeError('Failed to fetch');
        return json({});
      }) as unknown as typeof fetch
    );
    renderLogin();

    const user = await submitPassword();
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('login.unreachable', { ns: 'chrome' }));
    expect(screen.queryByText(/Failed to fetch/)).not.toBeInTheDocument();
    expect(user).toBeDefined();
  });

  it.each([
    ['en', 900, 'Too many tries. Try again in 15 minutes.'],
    ['it', 900, 'Troppi tentativi. Riprova tra 15 minuti.'],
    ['it', 45, 'Troppi tentativi. Riprova tra 1 minuto.']
  ])(
    'says in %s how long to wait after too many tries (%s s), not that the password is wrong',
    async (lng, seconds, words) => {
      await i18n.changeLanguage(lng);
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === '/api/auth/login') {
            return json(
              { error: 'too many sign-in attempts; wait before trying again', retry_after_seconds: seconds },
              429
            );
          }
          return json({ error: 'Missing token for refresh' }, 401);
        }) as unknown as typeof fetch
      );
      renderLogin();
      const user = userEvent.setup();
      await user.type(await screen.findByLabelText(L('login.username')), 'admin');
      await user.type(screen.getByLabelText(L('login.password')), 'pw');
      await user.click(screen.getByRole('button', { name: L('login.submit') }));
      expect(await screen.findByRole('alert')).toHaveTextContent(words);
      expect(screen.getByRole('alert').textContent).toBe(words);
      await i18n.changeLanguage('en');
    }
  );

  it('says it for the codes of the second step too', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/auth/login') return json({ mfa_required: true, mfa_token: 'pending-8' });
        if (url === '/api/auth/mfa/verify') {
          return json({ error: 'too many second-factor attempts; sign in again', retry_after_seconds: 600 }, 429);
        }
        return json({ error: 'Missing token for refresh' }, 401);
      }) as unknown as typeof fetch
    );
    renderLogin();
    const user = await submitPassword();
    await user.type(await screen.findByLabelText(L('login.mfa.codeLabel')), '000000');
    await user.click(screen.getByRole('button', { name: L('login.mfa.submit') }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many tries. Try again in 10 minutes.');
  });

  it('says the name or the password is wrong, not the raw server text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/auth/login') return json({ error: 'Invalid username or password' }, 401);
        return json({});
      }) as unknown as typeof fetch
    );
    renderLogin();

    await submitPassword();
    expect(await screen.findByRole('alert')).toHaveTextContent('Username or password is wrong. Try again.');
    expect(screen.queryByText('Invalid username or password')).not.toBeInTheDocument();
  });
});

describe('a refusal that is not a wrong password', () => {
  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  it('does not say that the password is wrong', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/auth/login'
          ? json({ error: 'Account is suspended or revoked' }, 403)
          : json({ error: 'Missing token for refresh' }, 401)
      ) as unknown as typeof fetch
    );
    renderLogin();
    await submitPassword();
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('login.failed', { ns: 'chrome' }));
  });
});

describe('language on the sign-in page', () => {
  beforeEach(() => {
    // No session: without an answer the page would wait for the server instead of showing the form.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: 'Missing token for refresh' }, 401))
    );
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await i18n.changeLanguage('en');
  });

  it('switches the whole page when English or Italiano is chosen', async () => {
    await i18n.changeLanguage('it');
    renderLogin();
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: i18n.t('login.subtitle', { ns: 'chrome', lng: 'it' }) })
      ).toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: 'Italiano' })).toHaveAttribute('aria-pressed', 'true');

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'English' }));

    expect(
      await screen.findByRole('button', { name: i18n.t('login.submit', { ns: 'chrome', lng: 'en' }) })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: i18n.t('login.subtitle', { ns: 'chrome', lng: 'en' }) })
    ).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: i18n.t('login.subtitle', { ns: 'chrome', lng: 'it' }) })).toBeNull();
    expect(screen.getByRole('button', { name: 'English' })).toHaveAttribute('aria-pressed', 'true');
    expect(document.documentElement.lang).toBe('en');

    await user.click(screen.getByRole('button', { name: 'Italiano' }));
    expect(
      await screen.findByRole('button', { name: i18n.t('login.submit', { ns: 'chrome', lng: 'it' }) })
    ).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('it');
  });
});

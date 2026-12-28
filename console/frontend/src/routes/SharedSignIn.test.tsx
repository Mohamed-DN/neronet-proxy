import { StrictMode } from 'react';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SharedAccountCard from '../components/SharedAccountCard';
import { AuthProvider, useAuth } from '../context/AuthContext';
import '../i18n';
import { clearSession, readAccessToken } from '../services/authToken';
import { askAgainNextTime, browser, readArrival, setArrival, SHARED_RETURN_PATH } from '../services/sharedSignIn';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import { testRouter } from '../test/router';
import EnterRoute from './EnterRoute';
import LoginRoute from './LoginRoute';
import { ENTER_PATH, LOGIN_PATH, ROUTES } from './paths';
import SharedReturnRoute from './SharedReturnRoute';

const USER = { id: 'u1', username: 'anna', role: 'user', org_role: 'member' };
const LEFT = 'neronet-shared-sign-in';
const NEROID = 'https://iam.example.org/ui/oauth2?state=s';
const ACCOUNT = {
  available: true,
  host: 'iam.example.org',
  connected: false,
  connected_at: null,
  has_password: true,
  may_use_password: true,
  this_session_is_shared: false
};

type Answer = { status?: number; body?: unknown };
let answers: Record<string, Answer>;
let sent: Array<{ path: string; body: Record<string, unknown> }>;
let router: ReturnType<typeof testRouter>;
const bodies = (path: string) => sent.filter((one) => one.path === path).map((one) => one.body);

beforeEach(() => {
  sent = [];
  answers = {
    '/auth/refresh': { status: 401, body: { error: 'Missing token for refresh' } },
    '/shared-sign-in': { body: { enabled: true, host: 'iam.example.org' } },
    '/shared-sign-in/start': { body: { authUrl: NEROID } },
    '/shared-sign-in/account': { body: ACCOUNT },
    '/auth/oidc/callback': { body: { token: 'session', user: USER } }
  };
  vi.spyOn(browser, 'go').mockImplementation(() => undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).replace(/^.*\/api/, '');
      sent.push({ path, body: init?.body ? JSON.parse(String(init.body)) : {} });
      const { status = 200, body = {} } = answers[path] ?? { status: 404 };
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    })
  );
});

afterEach(() => {
  clearSession();
  setArrival();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A page that only somebody signed in sees. */
function Inside() {
  const { isAuthenticated, logout } = useAuth();
  if (!isAuthenticated) return <p>Nobody is signed in</p>;
  return (
    <>
      <SharedAccountCard />
      <button onClick={() => void logout()}>Sign out here</button>
    </>
  );
}

function open(path: string) {
  router = testRouter(
    [
      { path: LOGIN_PATH, element: <LoginRoute /> },
      { path: SHARED_RETURN_PATH, element: <SharedReturnRoute /> },
      { path: ENTER_PATH, element: <EnterRoute /> },
      { path: ROUTES.me, element: <Inside /> },
      { path: '*', element: <h1>A page</h1> }
    ],
    path
  );
  return renderUI(
    <StrictMode>
      {router.element((routed) => (
        <AuthProvider>{routed}</AuthProvider>
      ))}
    </StrictMode>
  );
}

const signedIn = () => {
  answers['/auth/refresh'] = { body: { token: 'kept' } };
  answers['/auth/me'] = { body: { user: USER } };
};
const left = (purpose: string, next: string) => sessionStorage.setItem(LEFT, JSON.stringify({ purpose, next }));
const back = (code: string) => open(`${SHARED_RETURN_PATH}?code=${code}&state=s`);
const neroId = () => screen.findByRole('button', { name: 'Sign in with NeroID' });

describe('the link from NeroID', () => {
  const where = () => `${router.location.pathname}${router.location.search}`;
  const toLogin = (next: string) => `${LOGIN_PATH}?next=${encodeURIComponent(next)}`;

  it.each([
    ['me', ROUTES.me],
    ['dispositivo', ROUTES.meAdd]
  ])('leaves for NeroID by itself, once in a tab: %s', async (word, next) => {
    const { unmount } = open(`${ENTER_PATH}?a=${word}`);
    await waitFor(() => expect(browser.go).toHaveBeenCalledWith(NEROID));
    expect(bodies('/shared-sign-in/start')).toEqual([{}]);
    expect(JSON.parse(sessionStorage.getItem(LEFT)!)).toEqual({ purpose: 'sign_in', next });
    // Back from there, from a page that the browser kept.
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await waitFor(() => expect(where()).toBe(toLogin(next)));
    unmount();
    open(`${ENTER_PATH}?a=${word}`);
    await waitFor(() => expect(where()).toBe(toLogin(next)));
    expect(bodies('/shared-sign-in/start')).toHaveLength(1);
  });

  it('keeps whoever is signed in, and only goes to the page', async () => {
    signedIn();
    open(`${ENTER_PATH}?a=dispositivo`);
    await waitFor(() => expect(where()).toBe(ROUTES.meAdd));
    expect(bodies('/shared-sign-in/start')).toEqual([]);
  });

  it.each(['', '?a=', '?a=users', '?a=//evil.example', '?a=/nuke', '?a=toString', '?next=%2Fnuke'])(
    'is the ordinary sign-in page for anything else: %s',
    async (search) => {
      open(`${ENTER_PATH}${search}`);
      await waitFor(() => expect(where()).toBe(LOGIN_PATH));
      await neroId();
      expect(bodies('/shared-sign-in/start')).toEqual([]);
    }
  );

  it('shows the ordinary page when NeroID cannot be reached or is off', async () => {
    answers['/shared-sign-in/start'] = { status: 404, body: { error: 'x', code: 'not_enabled' } };
    open(`${ENTER_PATH}?a=me`);
    await waitFor(() => expect(where()).toBe(toLogin(ROUTES.me)));
    expect(browser.go).not.toHaveBeenCalled();
  });

  it('still asks who it is after "Not you?" when the first try does not go through', async () => {
    askAgainNextTime();
    answers['/shared-sign-in/start'] = { status: 503, body: { error: 'x', code: 'unreachable' } };
    open(`${ENTER_PATH}?a=me`);
    await waitFor(() => expect(where()).toBe(toLogin(ROUTES.me)));
    await userEvent.click(await neroId());
    await waitFor(() => expect(bodies('/shared-sign-in/start')).toEqual([{ fresh: true }, { fresh: true }]));
    // NeroID asked and answered: the next sign-in is an ordinary one again.
    cleanup();
    left('sign_in', ROUTES.me);
    back('asked-1');
    await waitFor(() => expect(sessionStorage.getItem('neronet-shared-sign-in-again')).toBeNull());
  });

  it('asks NeroID who it is after "Not you?"', async () => {
    askAgainNextTime();
    open(`${ENTER_PATH}?a=me`);
    await waitFor(() => expect(bodies('/shared-sign-in/start')).toEqual([{ fresh: true }]));
  });
});

describe('the button on the sign-in page', () => {
  it('does not ask without end when something in front of the server refuses the question', async () => {
    answers['/shared-sign-in'] = { status: 401, body: { error: 'no' } };
    open(LOGIN_PATH);
    await waitFor(() => expect(bodies('/shared-sign-in').length).toBeGreaterThan(0));
    await new Promise((done) => setTimeout(done, 200));
    // Strict mode resumes twice, and each end draws the page anew.
    expect(bodies('/shared-sign-in').length).toBeLessThanOrEqual(2);
    expect(bodies('/auth/refresh')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /NeroID/ })).toBeNull();
  });

  it('is not there while the shared sign-in is off', async () => {
    answers['/shared-sign-in'] = { body: { enabled: false } };
    open(LOGIN_PATH);
    await waitFor(() => expect(bodies('/shared-sign-in').length).toBeGreaterThan(0));
    await screen.findByRole('button', { name: 'Sign in' });
    expect(screen.queryByRole('button', { name: 'Sign in with NeroID' })).toBeNull();
  });

  it('goes to NeroID and remembers where to come back to, with the fragment', async () => {
    const { container } = open(`${LOGIN_PATH}?next=%2Fdrop%3Fa%3D1#key`);
    const button = await neroId();
    await expectNoAxeViolations(container);
    await userEvent.click(button);
    await waitFor(() => expect(browser.go).toHaveBeenCalledWith(NEROID));
    expect(bodies('/shared-sign-in/start')).toEqual([{}]);
    expect(JSON.parse(sessionStorage.getItem(LEFT)!)).toEqual({ purpose: 'sign_in', next: '/drop?a=1#key' });
  });

  it('asks who comes for the first time whether they have an account, before one is made', async () => {
    answers['/auth/oidc/callback'] = { status: 401, body: { error: 'x', code: 'first_time' } };
    left('sign_in', '/drop');
    const { container } = back('first-1');
    expect(await screen.findByText(/^This is your first sign-in from NeroID/)).toHaveAttribute('role', 'status');
    await expectNoAxeViolations(container);
    await userEvent.click(await screen.findByRole('button', { name: 'Create a new account' }));
    await waitFor(() => expect(bodies('/shared-sign-in/start')).toEqual([{ is_new: true }]));
    expect(JSON.parse(sessionStorage.getItem(LEFT)!)).toEqual({ purpose: 'sign_in', next: '/drop' });
  });

  it('leads who has an account to where it is connected', async () => {
    answers['/auth/oidc/callback'] = { status: 401, body: { error: 'x', code: 'first_time' } };
    answers['/auth/login'] = { body: { token: 'session', user: USER } };
    left('sign_in', '/drop');
    back('first-2');
    await screen.findByText(/^This is your first sign-in from NeroID/);
    await userEvent.type(screen.getByLabelText(/name/i), 'anna');
    await userEvent.type(screen.getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(router.location.pathname).toBe(ROUTES.me));
    expect(await screen.findByRole('button', { name: 'Connect NeroID' })).toBeInTheDocument();
  });

  it('has NeroID ask again after the server wanted a fresh sign-in, also after going back from there', async () => {
    askAgainNextTime();
    open(LOGIN_PATH);
    await userEvent.click(await neroId());
    await waitFor(() => expect(bodies('/shared-sign-in/start')).toEqual([{ fresh: true }]));
    window.dispatchEvent(new Event('pageshow'));
    await waitFor(async () => expect(await neroId()).not.toHaveAttribute('aria-disabled'));
    await userEvent.click(await neroId());
    await waitFor(() => expect(bodies('/shared-sign-in/start')).toHaveLength(2));
    expect(bodies('/shared-sign-in/start')[1]).toEqual({ fresh: true });
  });

  it('is pointed at when the password is right but no longer the way in', async () => {
    answers['/auth/login'] = { status: 403, body: { error: 'x', code: 'use_shared_sign_in' } };
    open(LOGIN_PATH);
    const button = await neroId();
    await userEvent.type(screen.getByLabelText('Username or e-mail'), 'anna');
    await userEvent.type(screen.getByLabelText('Password'), 'right{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Your account signs in with NeroID only');
    expect(button).toHaveFocus();
  });
});

describe('signing in with a passkey', () => {
  const OFFER = '/auth/passkeys/offer?host=localhost';
  const get = vi.fn();
  const button = () => screen.findByRole('button', { name: 'Sign in with a passkey' });

  beforeEach(() => {
    answers[OFFER] = { body: { offered: true } };
    answers['/auth/passkeys/sign-in/start'] = { body: { challenge: 'AQI', rpId: 'localhost' } };
    answers['/auth/passkeys/sign-in'] = { body: { token: 'session', user: USER } };
    get.mockReset().mockResolvedValue({
      id: 'key',
      type: 'public-key',
      response: { signature: new Uint8Array([1]).buffer, userHandle: null }
    });
    vi.stubGlobal('PublicKeyCredential', class {});
    Object.defineProperty(navigator, 'credentials', { value: { get }, configurable: true });
  });

  it('asks for no name and opens the page that was wanted', async () => {
    const { container } = open(`${LOGIN_PATH}?next=${encodeURIComponent(ROUTES.me)}`);
    await button();
    await expectNoAxeViolations(container);
    await userEvent.click(await button());
    await waitFor(() => expect(router.location.pathname).toBe(ROUTES.me));
    expect(readAccessToken()).toBe('session');
    expect([...get.mock.calls[0]![0].publicKey.challenge]).toEqual([1, 2]);
    expect(bodies('/auth/passkeys/sign-in')).toEqual([
      { response: { id: 'key', rawId: 'key', type: 'public-key', response: { signature: 'AQ' } } }
    ]);
  });

  it('is there only when the server offers it and the browser can', async () => {
    answers[OFFER] = { body: { offered: false } };
    const { unmount } = open(LOGIN_PATH);
    await neroId();
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).toBeNull();
    unmount();
    answers[OFFER] = { body: { offered: true } };
    Reflect.deleteProperty(window, 'PublicKeyCredential');
    sent = [];
    open(LOGIN_PATH);
    await neroId();
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).toBeNull();
    expect(bodies(OFFER)).toEqual([]);
  });

  it('says nothing when the person closes the window, and what to do when it is refused', async () => {
    open(LOGIN_PATH);
    get.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    await userEvent.click(await button());
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(async () => expect(await button()).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
    for (const [status, code, words] of [
      [401, 'passkey_unknown', "This passkey isn't linked to an account here"],
      [401, 'passkey_copied', 'may have been copied'],
      [403, 'suspended', 'is blocked'],
      [403, 'use_shared_sign_in', 'Your account signs in with NeroID only'],
      [500, null, "Couldn't sign in."]
    ] as const) {
      answers['/auth/passkeys/sign-in'] = { status, body: { error: 'no', code } };
      await userEvent.click(await button());
      expect(await screen.findByRole('alert')).toHaveTextContent(words);
      expect(readAccessToken()).toBeNull();
    }
  });
});

describe('coming back from NeroID', () => {
  it('sends the code once and goes on to the page that was asked for', async () => {
    const strip = vi.spyOn(window.history, 'replaceState');
    left('sign_in', '/nodes');
    back('one');
    expect(await screen.findByRole('heading', { name: 'A page' })).toBeInTheDocument();
    expect(router.location.pathname).toBe('/nodes');
    expect(bodies('/auth/oidc/callback')).toEqual([{ code: 'one', state: 's' }]);
    expect(readAccessToken()).toBe('session');
    // The router writes its own state first, without an address.
    expect(strip.mock.calls.find(([, , url]) => url)?.[2]).not.toContain('one');
    expect(sessionStorage.getItem(LEFT)).toBeNull();
  });

  it('says why not, keeps the page asked for, and lets another person try', async () => {
    answers['/auth/oidc/callback'] = { status: 401, body: { error: 'x', code: 'no_access' } };
    left('sign_in', '/drop?a=1#key');
    back('two');
    expect(await screen.findByRole('alert')).toHaveTextContent("you don't have a role in NeroNet yet");
    const { search, hash } = router.location;
    expect([new URLSearchParams(search).get('next'), hash]).toEqual(['/drop?a=1', '#key']);
    await userEvent.click(await neroId());
    await waitFor(() => expect(bodies('/shared-sign-in/start')).toEqual([{ fresh: true }]));
  });

  it('says how long to wait after too many tries on the way back', async () => {
    answers['/auth/oidc/callback'] = { status: 429, body: { error: 'x', retry_after_seconds: 300 } };
    left('sign_in', '/nodes');
    back('five');
    expect((await screen.findByRole('alert')).textContent).toBe('Too many tries. Try again in 5 minutes.');
  });

  it('shows its own words for an error in the address', async () => {
    left('sign_in', '/nodes');
    open(`${SHARED_RETURN_PATH}?error=access_denied&error_description=Call+this+number`);
    expect(await screen.findByRole('alert')).toHaveTextContent('NeroID stopped the sign-in');
    expect(document.body).not.toHaveTextContent('Call this number');
    expect(bodies('/auth/oidc/callback')).toEqual([]);
  });

  it('does not speak of a session that is over when the sign-in was refused without a code', async () => {
    answers['/auth/oidc/callback'] = { status: 401, body: { error: 'x' } };
    left('sign_in', '/nodes');
    back('three');
    expect(await screen.findByRole('alert')).toHaveTextContent("NeroID didn't confirm the sign-in");
  });

  it('goes through the second step of NeroNet', async () => {
    answers['/auth/oidc/callback'] = { body: { mfa_required: true, mfa_token: 'm1' } };
    answers['/auth/mfa/verify'] = { body: { token: 'session', user: USER } };
    left('sign_in', '/nodes');
    back('four');
    await userEvent.type(await screen.findByLabelText(/Verification code/), '123456{Enter}');
    expect(await screen.findByRole('heading', { name: 'A page' })).toBeInTheDocument();
    expect(bodies('/auth/mfa/verify')).toEqual([{ mfa_token: 'm1', code: '123456' }]);
  });

  it('keeps nothing of a second step that was set up, once it is done and after signing out', async () => {
    const waiting = { mfa_required: true, mfa_setup_required: true, mfa_token: 'm2' };
    answers['/auth/oidc/callback'] = { body: waiting };
    answers['/auth/mfa/setup'] = {
      body: { secret: 'NEWSECRET', qrDataUrl: 'data:,', otpauthUri: 'otpauth://x', recoveryCodes: ['one'] }
    };
    answers['/auth/mfa/verify'] = { status: 401, body: { error: 'x', code: 'invalid_code' } };
    answers['/auth/logout'] = {};
    left('sign_in', ROUTES.me);
    back('eight');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox'));
    await user.type(screen.getByLabelText(/Verification code/), '000000{Enter}');
    await screen.findByRole('alert');
    expect(readArrival().mfa?.token).toBe('m2');
    answers['/auth/mfa/verify'] = { body: { token: 'session', user: USER } };
    await user.type(screen.getByLabelText(/Verification code/), '123456{Enter}');
    expect(await screen.findByRole('button', { name: 'Connect NeroID' })).toBeInTheDocument();
    expect(JSON.stringify(readArrival())).toBe('{}');

    setArrival({ mfa: { token: 'm3', enrolment: null } });
    await user.click(screen.getByRole('button', { name: 'Sign out here' }));
    await screen.findByText('Nobody is signed in');
    expect(readArrival().mfa).toBeUndefined();
  });

  it('says why a session that came from there has ended', async () => {
    // What the refused renewal notes: browserSession.test.ts.
    setArrival({ problem: 'provider_session_over' });
    open(LOGIN_PATH);
    expect(await screen.findByRole('alert')).toHaveTextContent('Your NeroID session has ended');
  });
});

describe('connecting an account', () => {
  it('asks for the password, goes to NeroID and comes back to the same page', async () => {
    signedIn();
    answers['/shared-sign-in/account/connect'] = { body: { authUrl: NEROID } };
    const { container } = open(ROUTES.me);
    await userEvent.click(await screen.findByRole('button', { name: 'Connect NeroID' }));
    expect(screen.getByRole('form', { name: 'Connect NeroID' })).toHaveFocus();
    expect(screen.getByText(/you sign in with NeroID only/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.type(screen.getByLabelText(/Your NeroNet password/), 'mine');
    await userEvent.click(screen.getByRole('button', { name: 'Continue to NeroID' }));
    await waitFor(() => expect(browser.go).toHaveBeenCalledWith(NEROID));
    expect(bodies('/shared-sign-in/account/connect')).toEqual([{ current_password: 'mine' }]);
    expect(JSON.parse(sessionStorage.getItem(LEFT)!)).toEqual({ purpose: 'connect', next: ROUTES.me });
  });

  it('finishes with the session, not as a sign-in, and says so', async () => {
    signedIn();
    answers['/shared-sign-in/account/connect/finish'] = { body: ACCOUNT };
    answers['/shared-sign-in/account'] = {
      body: { ...ACCOUNT, connected: true, connected_at: '2026-12-24T10:00:00Z', may_use_password: false }
    };
    left('connect', ROUTES.me);
    back('five');
    expect(await screen.findByText('Done: your account is connected.')).toBeInTheDocument();
    expect(screen.getByText(/Your NeroNet password no longer opens this account/)).toBeInTheDocument();
    expect(bodies('/shared-sign-in/account/connect/finish')).toEqual([{ code: 'five', state: 's' }]);
    expect(bodies('/auth/oidc/callback')).toEqual([]);
  });

  it('says why it was not connected', async () => {
    signedIn();
    answers['/shared-sign-in/account/connect/finish'] = { status: 409, body: { code: 'connected_elsewhere' } };
    left('connect', ROUTES.me);
    back('six');
    expect(await screen.findByRole('alert')).toHaveTextContent('already connected to another NeroNet account');
  });

  it('does not turn into a sign-in when the session has ended meanwhile', async () => {
    left('connect', ROUTES.me);
    back('seven');
    expect(await screen.findByRole('alert')).toHaveTextContent('Start again here');
    expect(bodies('/auth/oidc/callback')).toEqual([]);
  });

  it('offers no way out of NeroID to an account without a password', async () => {
    signedIn();
    answers['/shared-sign-in/account'] = { body: { ...ACCOUNT, connected: true, has_password: false } };
    open(ROUTES.me);
    expect(await screen.findByText(/it has no NeroNet password/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Disconnect NeroID' })).toBeNull();
  });
});

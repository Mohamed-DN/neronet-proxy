import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Two tabs of one browser renew the same session at the same moment, against a control plane that keeps
// the real rules: a newer intent supersedes an older one, and a renewal is admitted for the selection only.

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let selected: { sid: string; issuance_id: string };
let latest: string;
let renewals: string[];

async function tab() {
  vi.resetModules();
  vi.stubEnv('VITE_BROWSER_PROTOCOL', '2');
  const browser = await import('./browserContext');
  browser.resetBrowserContextForTests();
  const token = await import('./authToken');
  const api = await import('./apiClient');
  await browser.ensureBrowserContext();
  browser.followSelection({ sid: 'family', issuance_id: 'S1' });
  token.storeSession({ token: 'S1', role: 'user' });
  return { browser, token, api };
}

/** A lock as navigator.locks gives it: one holder at a time for each name, across the tabs. */
function fakeLocks(grantAfterMs: number) {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request(name: string, work: () => Promise<unknown>) {
      const turn = (queues.get(name) ?? Promise.resolve()).then(async () => {
        if (grantAfterMs) await later(grantAfterMs);
        return work();
      });
      queues.set(
        name,
        turn.catch(() => undefined)
      );
      return turn;
    }
  };
}

beforeEach(() => {
  localStorage.removeItem('neronet-browser-context');
  selected = { sid: 'family', issuance_id: 'S1' };
  latest = '';
  renewals = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (url === '/api/auth/browser/context') return json(200, { context_id: 'ctx', latest_intent: '0', selected });
      if (url === '/api/auth/browser/intent') {
        if (body.expected_issuance_id !== selected.issuance_id) return json(409, { error: 'changed' });
        latest = body.operation_id;
        return json(200, { state: 'registered' });
      }
      if (url === '/api/auth/refresh') {
        renewals.push(headers['X-NeroNet-Browser-Issuance']!);
        await later(15);
        if (headers['X-NeroNet-Browser-Issuance'] !== selected.issuance_id)
          return json(409, { code: 'browser_selection_changed' });
        if (body.operation_id !== latest) return json(409, { error: 'superseded' });
        await later(15); // committed by the newest; its answer is still on the way
        selected = { sid: 'family', issuance_id: `after-${selected.issuance_id}` };
        return json(200, { selected });
      }
      return json(404, { error: 'unexpected ' + url });
    })
  );
});
afterEach(() => {
  Reflect.deleteProperty(navigator, 'locks');
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('two tabs renewing at the same moment', () => {
  it.each([0, 20])('stay signed in and spend the credential once (lock granted after %s ms)', async (grantAfterMs) => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks(grantAfterMs) });
    const one = await tab();
    const two = await tab();
    const outcomes = await Promise.all([one.api.resumeSession(), two.api.resumeSession()]);
    expect(outcomes).toEqual(['after-S1', 'after-S1']);
    expect(one.token.readAccessToken()).toBe('after-S1');
    expect(two.token.readAccessToken()).toBe('after-S1');
    expect(renewals).toEqual(['S1']);
  });

  it('does not adopt what another family left in the shared record', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks(0) });
    const one = await tab();
    selected = { sid: 'another-principal', issuance_id: 'B' };
    localStorage.setItem(
      'neronet-browser-context',
      JSON.stringify({ contextId: 'ctx', intent: '3', selected, tombstone: null })
    );
    expect(await one.api.resumeSession()).toBeNull();
    expect(one.token.readAccessToken()).toBeNull();
    expect(renewals).toEqual([]);
  });

  it('signs out when the binding of the context is refused, instead of waiting for ever', async () => {
    const one = await tab();
    const fetched = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url === '/api/auth/browser/intent') return json(401, { error: 'Invalid browser context binding' });
      if (url === '/api/auth/browser/context')
        return json(200, { context_id: 'ctx', latest_intent: '0', selected: null });
      return fetched(url, init);
    });
    expect(await one.api.resumeSession()).toBeNull();
    expect(one.token.readAccessToken()).toBeNull();
  });
});

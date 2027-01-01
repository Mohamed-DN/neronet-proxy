import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { browserLabel } from './browserAlerts';

type Handler = (event: Record<string, unknown>) => void;

/** public/sw.js in a worker of its own, and what it shows or opens. */
function worker(pages: Array<{ url: string; focus: () => void }> = []) {
  const handlers: Record<string, Handler> = {};
  // The type leaves out what Safari does not have.
  const shown: Array<[string, NotificationOptions & { renotify?: boolean }]> = [];
  const openWindow = vi.fn();
  const self = {
    addEventListener: (name: string, handler: Handler) => (handlers[name] = handler),
    location: { origin: 'https://nero.example' },
    registration: {
      showNotification: async (title: string, options: NotificationOptions) => shown.push([title, options])
    },
    clients: { matchAll: async () => pages, openWindow }
  };
  new Function('self', readFileSync('public/sw.js', 'utf8'))(self);
  const fire = async (name: string, event: Record<string, unknown>) => {
    let done: unknown;
    handlers[name]?.({ ...event, waitUntil: (promise: unknown) => (done = promise) });
    await done;
  };
  return { fire, shown, openWindow };
}
const message = (value: unknown) => ({ data: { json: () => value } });

describe('an alert as it is shown', () => {
  it('has words for what the server says, in the language of whoever asked for it', async () => {
    const { fire, shown } = worker();
    await fire('push', message({ kind: 'decoy', count: 2, language: 'it' }));
    await fire('push', message({ kind: 'silent', count: 1, language: 'en' }));
    await fire('push', message({ kind: 'silent-storage', count: 1, language: 'it' }));
    await fire('push', message({ kind: 'administrator', count: 1, language: 'it' }));
    await fire('push', message({ kind: 'silent-files', count: 1, language: 'en' }));
    await fire('push', message({ kind: 'erase-soon', count: 1, language: 'it' }));
    expect(shown.map(([title, options]) => [title, options.data])).toEqual([
      ['Accesso a un honeypot (2)', '/decoys'],
      ['Important device unreachable', '/nodes'],
      ['NeroFS non risponde', '/'],
      ['Nuovo amministratore o password modificata', '/users'],
      ['File server unreachable', '/'],
      ['Cancellazione definitiva imminente', '/nuke?tab=countdown']
    ]);
  });

  it('says from when to when the server was off, and whether all is back', async () => {
    const { fire, shown } = worker();
    const [from, to] = [new Date(2026, 11, 25, 3, 12), new Date(2026, 11, 25, 3, 40)].map((d) => d.toISOString());
    await fire('push', message({ kind: 'server-off', count: 1, language: 'it', from, to, away: 0 }));
    await fire('push', message({ kind: 'server-off', count: 1, language: 'en', from, to, away: 2 }));
    expect(shown.map(([title, options]) => [title, options.body?.replace(/\s/g, ' '), options.data])).toEqual([
      ['Server riavviato', '3:12 – 3:40. Tutti i dispositivi sono di nuovo connessi.', '/'],
      ['Server back on', '3:12 AM – 3:40 AM. Devices not connected yet: 2.', '/nodes']
    ]);
  });

  it('says that the server does not answer, and in its place that it is back', async () => {
    const { fire, shown } = worker();
    const [from, to] = [new Date(2026, 11, 26, 9, 7), new Date(2026, 11, 26, 9, 14)].map((d) => d.toISOString());
    await fire('push', message({ kind: 'server-silent', count: 1, language: 'it' }));
    await fire('push', message({ kind: 'server-off', count: 1, language: 'it', from, to }));
    await fire('push', message({ kind: 'server-away', count: 1, language: 'it', from, to }));
    await fire('push', message({ kind: 'server-trial', count: 1, language: 'en' }));
    expect(shown.map(([title, options]) => [title, options.body, options.tag])).toEqual([
      ['Server non raggiungibile', 'Non risponde da circa 5 minuti.', 'server'],
      ['Server riavviato', '9:07 – 9:14.', 'server'],
      ['Server di nuovo raggiungibile', 'Il server era acceso ma non raggiungibile: 9:07 – 9:14.', 'server'],
      ['External bot test successful', 'If the server stops responding, you get an alert here.', 'server-trial']
    ]);
  });

  it('shows something for whatever arrives, because the browser requires it', async () => {
    const { fire, shown } = worker();
    await fire('push', { data: null });
    await fire('push', message({ kind: 'constructor' }));
    await fire('push', message(null));
    expect(shown.map(([title]) => title)).toEqual(Array(3).fill('New alert'));
    // Without a sound where nothing can be read: whoever stole a signature could send as many as they like (ADR 0085).
    expect(shown.map(([, options]) => [options.silent, options.renotify])).toEqual([
      [true, false],
      [false, true],
      [false, true]
    ]);
  });

  it('opens the page it is about, and leaves a page in use alone', async () => {
    const focus = vi.fn();
    const { fire, openWindow } = worker([{ url: 'https://nero.example/services?x=1', focus }]);
    const click = (data: string) => fire('notificationclick', { notification: { close: () => {}, data } });
    await click('/services');
    expect(focus).toHaveBeenCalledOnce();
    expect(openWindow).not.toHaveBeenCalled();
    await click('/decoys');
    expect(openWindow).toHaveBeenCalledWith('https://nero.example/decoys');
  });
});

describe('the name of a browser', () => {
  it.each([
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 Version/26.1 Mobile/15E148 Safari/604.1',
      'Safari (iPhone)'
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      'Edge (Windows)'
    ],
    ['Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36', 'Chrome (Android)'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0', 'Firefox (Linux)'],
    ['curl', 'Browser']
  ])('%s', (agent, name) => expect(browserLabel(agent)).toBe(name));
});

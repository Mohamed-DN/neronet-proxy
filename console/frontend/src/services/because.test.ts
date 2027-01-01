import { afterEach, describe, expect, it } from 'vitest';

import i18n from '../i18n';
import en from '../i18n/locales/en/ui.json';
import it_ from '../i18n/locales/it/ui.json';
import { ApiError } from './apiClient';
import { because, causeOf, worthRetrying } from './because';

const status = (code: number) => new ApiError('Compartment has members', code);

describe('why something was not done', () => {
  afterEach(() => i18n.changeLanguage('en'));

  it.each([
    [status(0), 'unreachable'],
    [status(400), 'refused'],
    [status(401), 'session'],
    [status(403), 'forbidden'],
    [status(404), 'gone'],
    [status(409), 'changed'],
    [status(410), 'gone'],
    [status(422), 'refused'],
    [status(429), 'many'],
    [status(500), 'fault'],
    [status(503), 'fault'],
    [new TypeError('Failed to fetch'), 'unreachable'],
    [new Error('x is undefined'), 'page'],
    [null, 'page']
  ])('%s is %s', (error, cause) => expect(causeOf(error)).toBe(cause));

  it('says what, why and what to do, in both languages, and never in the words of the server', async () => {
    expect(because('Nothing was changed.', status(403))).toBe(
      "Nothing was changed. Your role doesn't allow it. Ask an administrator or whoever runs the server."
    );
    await i18n.changeLanguage('it');
    expect(because('Non è cambiato nulla.', status(403))).toBe(
      'Non è cambiato nulla. Il tuo ruolo non lo permette. Chiedi a un amministratore o a chi gestisce il server.'
    );
    expect(because('', status(500))).not.toContain('Compartment');
  });

  it('says how long to wait after too many tries, where the server says', () => {
    const limited = (details?: unknown) => new ApiError('too many requests', 429, null, details);
    expect(because('', limited({ retry_after_seconds: 61 }))).toBe('Too many attempts. Try again in 2 minutes.');
    expect(because('Not saved.', limited())).toBe('Not saved. Too many attempts. Try again in a few minutes.');
  });

  it('asks to try again only where that can help', () => {
    for (const cause of ['session', 'forbidden', 'gone', 'changed', 'refused'] as const) {
      expect(en.why[cause]).not.toMatch(/try again/i);
      expect(it_.why[cause]).not.toMatch(/riprova/i);
    }
    expect(worthRetrying(status(403))).toBe(false);
    expect(worthRetrying(status(500))).toBe(true);
  });
});

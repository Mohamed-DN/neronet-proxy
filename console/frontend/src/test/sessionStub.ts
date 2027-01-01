import { vi } from 'vitest';

export interface Sent {
  method: string;
  url: string;
  body: unknown;
}

/**
 * A server for the cards about one's own account: GET answers by the end of the address, everything else is noted and
 * answered with what `next` holds, or 200.
 */
export function stubServer(reads: Record<string, unknown>) {
  const sent: Sent[] = [];
  const asked: string[] = [];
  const next: Array<{ status: number; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const address = String(url).replace(/^.*\/api/, '');
      const method = init?.method ?? 'GET';
      let answer: { status: number; body: unknown };
      if (method === 'GET') {
        asked.push(address);
        const found = Object.keys(reads).find((end) => address.endsWith(end));
        answer = { status: found ? 200 : 404, body: found ? reads[found] : {} };
      } else {
        sent.push({ method, url: address, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        answer = next.shift() ?? { status: 200, body: {} };
      }
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'content-type': 'application/json' }
      });
    })
  );
  return { sent, asked, next };
}

export const modules = (enabled: boolean) => ({
  modules: ['nuke', 'deniability'].map((module_id) => ({ module_id, enabled }))
});

import { apiRequest } from './apiClient';

/** The most the server gives in one answer (utils/pagination.js); the first one holds what it gives unasked. */
const AT_ONCE = 500;

/**
 * A whole list, however many answers it takes. The server gives a hundred entries unless asked for more, and a list
 * that ends there without a word looks complete.
 */
export async function readAll<T extends { id: string }>(path: string, key: string, signal: AbortSignal): Promise<T[]> {
  // By id: something removed or added between two answers moves the others, and one could come twice.
  const all = new Map<string, T>();
  for (let offset = 0; ; ) {
    const part = offset === 0 ? path : `${path}?limit=${AT_ONCE}&offset=${offset}`;
    const body = await apiRequest<Record<string, unknown> | T[] | null>(part, { signal });
    if (Array.isArray(body)) return body;
    const items = Array.isArray(body?.[key]) ? (body[key] as T[]) : [];
    for (const item of items) all.set(item.id, item);
    offset += items.length;
    if (!body?.has_more || items.length === 0) return [...all.values()];
  }
}

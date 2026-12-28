import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';

import { ApiError } from '../apiClient';
import { answerLost } from '../because';

/**
 * The cache the whole console shares.
 *
 * Defaults worth stating. A 4xx is never retried: the control plane has
 * answered, and asking again with the same argument gets the same answer while
 * spending an operator's attention on a spinner. A transport failure is retried
 * twice, because a control plane restart is a second or two.
 *
 * A query that has failed still carries the last answer it received, which is
 * how TanStack Query is meant to work and is exactly what must not reach the
 * screen here: a console that keeps drawing the fleet it saw ten minutes ago is
 * a console reporting a mesh that may no longer exist. `QueryBoundary` puts the
 * error ahead of the data for that reason, and is the only thing pages render a
 * query through.
 */
export function createQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    // 403 and 404 are answers: the right is gone, or the thing is. What was read before leaves the screen with it, while
    // a server that does not answer leaves it there (ReloadFailed).
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (error instanceof ApiError && [403, 404].includes(error.status) && query.state.data !== undefined) {
          query.setState({ data: undefined });
        }
      }
    }),
    // With the answer lost the change may have been made: every list on screen is read again, so it can be checked.
    mutationCache: new MutationCache({
      onError: (error) => {
        if (answerLost(error)) void client.invalidateQueries();
      }
    }),
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: true,
        retry(failureCount: number, error: unknown) {
          if (error instanceof ApiError && error.isClientError) return false;
          // Half a minute has gone by already: say so, instead of waiting for it twice more.
          if ((error as { code?: unknown }).code === 'no_answer') return false;
          return failureCount < 2;
        }
      },
      mutations: {
        retry: false,
        // Offline it is sent and fails at once. Held back (the default) it would run by itself later, unasked.
        networkMode: 'always'
      }
    }
  });
  return client;
}

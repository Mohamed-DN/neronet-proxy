import { useQuery } from '@tanstack/react-query';

import { apiDelete, apiGet, apiPost, apiPut } from '../apiClient';
import { queryKeys } from './keys';
import { useServiceMutation } from './services';

/** One page, open to whoever has the link, in any browser and until its end (ADR 0092). Never the secret in it. */
export interface PageLink {
  id: string;
  service: { id: string; name: string };
  /** The whole name of the page. */
  name: string;
  ends_at: string;
  created_by: { id: string; name: string } | null;
  last_used_at: string | null;
  /** Whether it lets somebody in now. */
  open: boolean;
}

/** The device that takes the visitors from the Internet. */
export interface Entrance {
  /** Null for a device that this administrator may not know of. */
  node_id: string | null;
  name: string | null;
  online: boolean | null;
  /** Null where it cannot be told. */
  same_as_door?: boolean | null;
  same_as_console?: boolean | null;
  /** What keeps it from taking visitors now. */
  unfit?: string | null;
}

export interface Links {
  entrance: Entrance | null;
  can_be_entrance: Array<{ node_id: string; name: string }>;
  links: PageLink[];
  can_make: boolean;
  reason?: string;
}

export interface NewLink {
  link: PageLink;
  dns: { name: string; type: string; value: string | null };
}

export const useLinks = (enabled = true) =>
  useQuery({
    queryKey: queryKeys.servicesLinks,
    enabled,
    queryFn: ({ signal }) => apiGet<Links>('/links', { signal }),
    // A link ends by itself.
    refetchInterval: 30_000
  });

export const useMakeLink = () =>
  useServiceMutation((body: { service_id: string; secret_sha256: string; minutes: number; password: string }) =>
    apiPost<NewLink>('/links', body)
  );

export const useTakeBackLink = () => useServiceMutation((id: string) => apiDelete(`/links/${encodeURIComponent(id)}`));

export const useChooseEntrance = () =>
  useServiceMutation((body: { node_id: string | null; password: string }) => apiPut<Links>('/links/entrance', body));

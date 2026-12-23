import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** What a service is, in the words of whoever uses it. The server knows the same list (ADR 0053). */
export const SERVICE_KINDS = [
  'web',
  'web_secure',
  'files_smb',
  'files_nfs',
  'desktop',
  'ssh',
  'printer',
  'camera',
  'other'
] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

export type AccessSubject = 'user' | 'device' | 'everyone';

/** Somebody let in, and whether it comes to anything: a rule, a sub-network or an unknown device may still stop it. */
export interface ServiceAccess {
  id: string;
  subject: AccessSubject;
  user_id: string | null;
  node_id: string | null;
  username: string | null;
  device_name: string | null;
  /** Null when it has no end. */
  expires_at: string | null;
  devices: number;
  devices_open: number;
  kept_out_by_rule: { id: string; description: string | null } | null;
  other_subnet: boolean;
}

export interface ServiceRequest {
  id: string;
  user_id: string;
  username: string;
  minutes: number;
  reason: string;
  created_at: string;
  /** How many devices are known to be this person's. */
  devices: number;
}

export interface NetworkService {
  id: string;
  node_id: string;
  name: string;
  description: string;
  kind: ServiceKind;
  protocol: 'TCP' | 'UDP';
  port: number;
  requestable: boolean;
  device_name: string;
  address: string | null;
  device_blocked: boolean;
  /** Set for a thing of the home network, such as a printer: the port of the device leads there (ADR 0058). */
  lan_host?: string | null;
  lan_port?: number | null;
  /** What the device last said of it; null until it has said something. */
  lan_state?: 'answers' | 'no_answer' | 'port_in_use' | 'not_offered' | null;
  access: ServiceAccess[];
  requests: ServiceRequest[];
}

export type ServiceFields = Pick<NetworkService, 'name' | 'description' | 'kind' | 'protocol' | 'requestable'> & {
  node_id: string;
} & (
    | { port: number }
    // The server chooses the port of the device.
    | { lan_host: string; lan_port: number }
  );

export interface AccessToGive {
  subject: AccessSubject;
  id?: string;
  /** Null for an access without an end. */
  minutes: number | null;
}

/** A service as the person who may use it sees it. Where it is comes only with the access. */
export type MyService = { id: string; name: string; description: string; kind: ServiceKind } & (
  | { granted: false; asked: boolean }
  | {
      granted: true;
      protocol: 'TCP' | 'UDP';
      port: number;
      device_name: string;
      /** The device only leads to it: what answers is beside it, in the home network. */
      at_home?: boolean;
      host: string;
      address: string;
      available: boolean;
      needs_device: boolean;
      expires_at: string | null;
    }
);

// An access ends by itself, so both lists are read again while they are on screen.
const REFRESH_MS = 30_000;

export function useServices(enabled = true): UseQueryResult<NetworkService[], Error> {
  return useQuery({
    queryKey: queryKeys.servicesAll,
    enabled,
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ services?: NetworkService[] }>('/services', { signal });
      return Array.isArray(res?.services) ? res.services : [];
    },
    staleTime: 10_000,
    refetchInterval: REFRESH_MS
  });
}

export function useMyServices(): UseQueryResult<MyService[], Error> {
  return useQuery({
    queryKey: queryKeys.servicesMine,
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ services?: MyService[] }>('/services/mine', { signal });
      return Array.isArray(res?.services) ? res.services : [];
    },
    refetchInterval: REFRESH_MS
  });
}

/** Every change to a service changes who reaches what, so the previews of the rules are read again too. */
function useServiceMutation<T>(request: (input: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.services }),
        queryClient.invalidateQueries({ queryKey: queryKeys.acl })
      ])
  });
}

const pathOf = (id: string) => `/services/${encodeURIComponent(id)}`;

export const useCreateService = () =>
  useServiceMutation((body: ServiceFields & { access: AccessToGive[] }) =>
    apiRequest('/services', { method: 'POST', body })
  );

export const useUpdateService = () =>
  useServiceMutation(({ id, ...body }: Omit<ServiceFields, 'node_id'> & { id: string }) =>
    apiRequest(pathOf(id), { method: 'PUT', body })
  );

export const useDeleteService = () => useServiceMutation((id: string) => apiRequest(pathOf(id), { method: 'DELETE' }));

export const useGiveAccess = () =>
  useServiceMutation(({ service, ...body }: AccessToGive & { service: string }) =>
    apiRequest(`${pathOf(service)}/access`, { method: 'POST', body })
  );

export const useWithdrawAccess = () =>
  useServiceMutation(({ service, access }: { service: string; access: string }) =>
    apiRequest(`${pathOf(service)}/access/${encodeURIComponent(access)}`, { method: 'DELETE' })
  );

export const useAnswerRequest = () =>
  useServiceMutation(({ request, approve }: { request: string; approve: boolean }) =>
    apiRequest(`/services/requests/${encodeURIComponent(request)}/${approve ? 'approve' : 'deny'}`, { method: 'POST' })
  );

export const useAskForService = () =>
  useServiceMutation(({ service, ...body }: { service: string; minutes: number; reason: string }) =>
    apiRequest(`${pathOf(service)}/requests`, { method: 'POST', body })
  );

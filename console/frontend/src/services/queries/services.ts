import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { groupName } from '../groupName';
import { apiRequest } from '../apiClient';
import type { Hours } from '../../i18n/hours';
import { queryKeys } from './keys';
import type { Trouble } from './serviceCheck';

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
/** `network` is a whole home network (ADR 0061). It has a form of its own, so it is not in the list to choose from. */
export type ServiceKind = (typeof SERVICE_KINDS)[number] | 'network';

export type AccessSubject = 'user' | 'device' | 'group' | 'everyone';

/** Somebody let in, and whether it comes to anything: a rule, a sub-network or an unknown device may still stop it. */
export interface ServiceAccess {
  id: string;
  subject: AccessSubject;
  user_id: string | null;
  node_id: string | null;
  username: string | null;
  device_name: string | null;
  /** For a group (ADR 0082); `devices` are then those of all who are in it. */
  group_id?: string | null;
  group_name?: string | null;
  group_follows?: string | null;
  /** Null when it has no end. */
  expires_at: string | null;
  /** The days and hours it holds on, and whether it rests now because of them (ADR 0091). */
  hours?: Hours | null;
  outside_hours?: boolean;
  devices: number;
  devices_open: number;
  kept_out_by_rule: { id: string; description: string | null } | null;
  other_subnet: boolean;
  /** For a whole network: the devices whose version of NeroNet does not know it yet. */
  outdated?: string[];
}

/** Something in a home network that has a name. */
export interface HomeThing {
  name: string;
  host: string;
}

/** A device of a home that can carry its network. One does; another takes over when it is gone. */
export interface HomeCarrier {
  node_id: string;
  name: string;
  active: boolean;
  /** Whether its machine still agrees. */
  offers: boolean;
  /** Whether it is where the active one is, by the address the Internet sees. Only then does it take over. */
  beside: boolean;
  online: boolean;
}

export interface HomeNetwork {
  /** The network at home, and the range of the mesh that stands for it address by address. */
  lan_network: string;
  mapped_network: string;
  lan_names: HomeThing[];
  carriers: HomeCarrier[];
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

export interface NetworkService extends Partial<HomeNetwork> {
  id: string;
  node_id: string;
  name: string;
  description: string;
  kind: ServiceKind;
  protocol: 'TCP' | 'UDP' | 'ALL';
  /** Null for a whole network. */
  port: number | null;
  requestable: boolean;
  device_name: string;
  address: string | null;
  /** The first part of its name in the network, and the whole of it (ADR 0062). Null for a whole network. */
  dns_label?: string | null;
  host?: string | null;
  /** The gateways of the phones that do not answer such names yet, by name. */
  outdated?: string[];
  device_blocked: boolean;
  /** The shared folder of a file service, which its address then leads into. */
  folder?: string | null;
  /** Set for a thing of the home network, such as a printer: the port of the device leads there (ADR 0058). */
  lan_host?: string | null;
  lan_port?: number | null;
  /** Phones may open it at its home address from outside too (ADR 0067), and the gateways that cannot do that yet. */
  home_address?: boolean;
  home_address_waits?: string[];
  /** Whether it is woken when somebody opens it (ADR 0073). `unknown` until its device has seen it on. */
  wake?: 'off' | 'unable' | 'unknown' | 'ready';
  /** The owner's signed list does not have it as it is now; `waits` are the devices to update before signing again. */
  sign_again?: { waits: string[] };
  /** What the device last said of it; null until it has said something. */
  lan_state?: 'answers' | 'no_answer' | 'port_in_use' | 'not_offered' | null;
  /** Set for a web page that the door opens over https (ADR 0064). */
  page?: {
    /** Whether the device with the door serves it now. */
    open: boolean;
    /** What the door last said of it; null until it has said something. */
    state: 'answers' | 'no_answer' | 'other_key' | 'refused' | 'no_certificate' | 'door_closed' | 'unsigned' | null;
    /** The keys accepted for a program that speaks https itself, and the one it shows with `other_key`. */
    keys: string[];
    seen_key: string | null;
  };
  access: ServiceAccess[];
  requests: ServiceRequest[];
  /** Absent from an older control plane. */
  troubles?: Trouble[];
}

/** The device that opens the pages of the network over https, and those that could. */
export interface Door {
  node_id: string | null;
  name: string | null;
  /** A device that this administrator may not know of has the door. */
  hidden?: boolean;
  ready: boolean;
  ending: string;
  ending_public: boolean;
  devices: { id: string; name: string; owner?: string }[];
}

/** How the certificate of the door stands (ADR 0066). Off, nothing but the authority is known. */
export type DoorCertificate =
  | { on: false; authority: string }
  | {
      on: true;
      authority: string;
      name: string;
      /** What the person has to make in their own domain, once. */
      records: { type: string; name: string; value: string; flags?: number; tag?: string }[];
      until: string | null;
      in_use: boolean;
      /** It is for a key that the device with the door does not have, which gets its own after `next_try_at`. */
      other_key?: boolean;
      next_try_at?: string;
      /** The door is days behind with it, although nothing failed. */
      late?: boolean;
      door_asked: boolean;
      /** The public lists of certificates (ADR 0070), and what was found there that this server did not order. */
      lists?: {
        on: boolean;
        seen_at: string | null;
        failing?: boolean;
        more?: boolean;
        strange: { key: string; names: string[]; issuer: string; until: string }[];
      };
      problem: string | null;
      /** CAA records beside ours, which let others order too, and those an administrator accepted. */
      others: string[];
      accepted: string[] | null;
      /** The words of the authority, for a refusal of it. */
      detail: string | null;
      /** False right after it was turned on: the token of the person could not be ended, so they have to. */
      token_forgotten?: boolean;
    };

export type ServiceFields = Pick<NetworkService, 'name' | 'description' | 'kind' | 'protocol' | 'requestable'> & {
  node_id: string;
  page?: boolean;
  folder?: string;
  /** Left out, the server makes one from the name. */
  dns_label?: string;
} & (
    | { port: number }
    // The server chooses the port of the device.
    | { lan_host: string; lan_port: number; home_address: boolean; wake?: boolean }
  );

/** What can be said of a whole network when it is opened, and changed later. */
export type HomeFields = Pick<NetworkService, 'name' | 'description' | 'requestable'> & { lan_names: HomeThing[] };

export interface AccessToGive {
  subject: AccessSubject;
  id?: string;
  /** Null for an access without an end. */
  minutes: number | null;
  hours?: Hours;
  time_zone?: string;
  /** The request in their own words that it answers (openRequests.ts). */
  answers?: string;
}

/** A service as the person who may use it sees it. Where it is comes only with the access. */
export type MyService = {
  id: string;
  name: string;
  description: string;
  kind: ServiceKind;
} /** `refused`: the last answer was no. `at_once`: an administrator, who waits for nobody. */ & (
  | { granted: false; asked: boolean; refused?: boolean; at_once?: boolean }
  | {
      granted: true;
      protocol: 'TCP' | 'UDP' | 'ALL';
      port: number | null;
      device_name: string;
      /** The device only leads to it: what answers is beside it, in the home network. */
      at_home?: boolean;
      /** The shared folder it leads into. */
      folder?: string;
      /** Opening it wakes it when it sleeps. */
      wakes?: boolean;
      /** Set for a whole network. */
      home?: {
        network: string;
        mapped: string;
        things: { name: string; host: string; home_address: string; address: string }[];
      };
      host: string;
      address: string;
      available: boolean;
      /** `hours`: it is not open only because of the time. */
      reason?: string;
      hours?: Hours | null;
      needs_device: boolean;
      expires_at: string | null;
      /** It came with a space on these file servers, and is only the way there. */
      for_spaces?: string[];
    }
);

// An access ends by itself, so both lists are read again while they are on screen.
const REFRESH_MS = 30_000;

/** `poll` is off for who only counts what waits: the page that shows the services reads them again by itself. */
export function useServices(enabled = true, poll = true): UseQueryResult<NetworkService[], Error> {
  return useQuery({
    queryKey: queryKeys.servicesAll,
    enabled,
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ services?: NetworkService[] }>('/services', { signal });
      return (Array.isArray(res?.services) ? res.services : []).map((service) => ({
        ...service,
        access: service.access?.map((one) =>
          one.group_name ? { ...one, group_name: groupName({ name: one.group_name, follows: one.group_follows }) } : one
        )
      }));
    },
    staleTime: 10_000,
    refetchInterval: poll && REFRESH_MS
  });
}

export function useDoor(): UseQueryResult<Door, Error> {
  return useQuery({
    queryKey: queryKeys.servicesDoor,
    queryFn: ({ signal }) => apiRequest<Door>('/services/door', { signal }),
    staleTime: 10_000
  });
}

export function useDoorCertificate(): UseQueryResult<DoorCertificate, Error> {
  return useQuery({
    queryKey: queryKeys.servicesCertificate,
    queryFn: ({ signal }) => apiRequest<DoorCertificate>(CERTIFICATE, { signal }),
    staleTime: 10_000,
    refetchInterval: REFRESH_MS
  });
}

/** Asks the authority itself, so only when somebody is about to agree. */
export function useCertificateTerms(): UseQueryResult<{ authority: string; terms: string | null }, Error> {
  return useQuery({
    queryKey: [...queryKeys.servicesCertificate, 'terms'],
    queryFn: ({ signal }) => apiRequest(`${CERTIFICATE}/terms`, { signal }),
    staleTime: Infinity,
    retry: false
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
export function useServiceMutation<T, R = unknown>(request: (input: T) => Promise<R>) {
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

const CERTIFICATE = '/services/door/certificate';
const pathOf = (id: string) => `/services/${encodeURIComponent(id)}`;

export const useCreateService = () =>
  useServiceMutation(
    (
      body: (ServiceFields | (HomeFields & { node_id: string; kind: 'network'; lan_network: string })) & {
        access: AccessToGive[];
      }
    ) => apiRequest('/services', { method: 'POST', body })
  );

export const useUpdateService = () =>
  useServiceMutation(({ id, ...body }: (Omit<ServiceFields, 'node_id'> | HomeFields) & { id: string }) =>
    apiRequest(pathOf(id), { method: 'PUT', body })
  );

export const useDeleteService = () => useServiceMutation((id: string) => apiRequest(pathOf(id), { method: 'DELETE' }));

/** Without a device the door is closed, which asks for no password. */
export const useChooseDoor = () =>
  useServiceMutation((body: { node_id: string | null; current_password?: string }) =>
    apiRequest('/services/door', { method: 'PUT', body })
  );

export const useStartCertificate = () =>
  useServiceMutation(
    (body: { desec_token: string; agreed: boolean; current_password: string }): Promise<DoorCertificate> =>
      apiRequest(CERTIFICATE, { method: 'POST', body })
  );

export const useCheckCertificate = () =>
  useServiceMutation((body: { accept_others?: string[]; current_password?: string }) =>
    apiRequest(`${CERTIFICATE}/check`, { method: 'POST', body })
  );

export const useCertificateLists = () =>
  useServiceMutation((body: { watch?: boolean; known?: string[]; current_password: string }) =>
    apiRequest(`${CERTIFICATE}/lists`, { method: 'POST', body })
  );

export const useStopCertificate = () =>
  useServiceMutation(() => apiRequest<{ token_forgotten: boolean }>(CERTIFICATE, { method: 'DELETE' }));

export const useAcceptPageKey = () =>
  useServiceMutation(({ id, ...body }: { id: string; keys: string[]; current_password: string }) =>
    apiRequest(`${pathOf(id)}/page-keys`, { method: 'PUT', body })
  );

/** Adds a device to the ones that can carry a home network, or takes it out. */
export const useChangeCarrier = () =>
  useServiceMutation(({ service, node, add }: { service: string; node: string; add: boolean }) =>
    add
      ? apiRequest(`${pathOf(service)}/devices`, { method: 'POST', body: { node_id: node } })
      : apiRequest(`${pathOf(service)}/devices/${encodeURIComponent(node)}`, { method: 'DELETE' })
  );

export const useGiveAccess = () =>
  useServiceMutation(({ service, access }: { service: string; access: AccessToGive[] }) =>
    apiRequest(`${pathOf(service)}/access`, { method: 'POST', body: { access } })
  );

export const useWithdrawAccess = () =>
  useServiceMutation(({ service, access }: { service: string; access: string }) =>
    apiRequest<{ still_in?: Array<{ id: string; name: string }> } | null>(
      `${pathOf(service)}/access/${encodeURIComponent(access)}`,
      { method: 'DELETE' }
    )
  );

export const useAnswerRequest = () =>
  useServiceMutation(
    ({
      request,
      approve,
      ...body
    }: { request: string; approve: boolean } & Pick<AccessToGive, 'hours' | 'time_zone'>) =>
      apiRequest(`/services/requests/${encodeURIComponent(request)}/${approve ? 'approve' : 'deny'}`, {
        method: 'POST',
        ...(body.hours ? { body } : {})
      })
  );

export const useAskForService = () =>
  useServiceMutation(({ service, ...body }: { service: string; minutes: number; reason: string }) =>
    apiRequest(`${pathOf(service)}/requests`, { method: 'POST', body })
  );

export const useTakeBackService = () =>
  useServiceMutation((service: string) => apiRequest(`${pathOf(service)}/requests`, { method: 'DELETE' }));

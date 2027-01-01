import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import type { Hours } from '../../i18n/hours';
import { ApiError, apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** What a management key can be made for (ADR 0108), in the order of the page. The server knows the same list. */
export const MANAGE_AREAS = {
  services: true,
  devices: true,
  groups: true,
  rules: false,
  users: false,
  alerts: false,
  log: false
} as const;
export type ManageArea = keyof typeof MANAGE_AREAS;
export type ManageLevel = 'read' | 'write';
export type ManageAbilities = Partial<Record<ManageArea, ManageLevel>>;

export interface ManageKey {
  id: string;
  name: string;
  can: ManageAbilities;
  created_at: string;
  /** Null when it has no end. */
  expires_at: string | null;
  last_used_on: string | null;
  asked_from: string | null;
  made_by: string | null;
  words: string[];
  /** It rests until its maker signs in with NeroID again. */
  waits_for_sign_in: boolean;
  /** It works for a year: somebody should say whether it still has to. */
  still_needed: boolean;
  ended_at: string | null;
  ended_why: 'person' | 'maker' | 'password' | 'restore' | 'time' | 'unused' | null;
}

/** The program that shows a code. */
export interface AskingProgram {
  fingerprint: string;
  program: string;
  from: string;
  ends_at: string;
  words: string[];
}

export interface NewManageKey {
  name: string;
  can: ManageAbilities;
  days: number | null;
  code: string;
  fingerprint: string;
  current_password: string;
  totp_code?: string;
}

export interface ShownDevice {
  id?: string;
  name: string;
  address?: string | null;
  owner?: string | null;
  /** What it was called before a key renamed it lately. */
  was?: string;
}
/** A person by name; a device with `node_id` and all that tells a device. */
export interface ShownMember extends Omit<ShownDevice, 'id'> {
  user_id?: string;
  node_id?: string;
}
export interface ShownGroup {
  id?: string;
  name: string;
  description?: string;
  follows?: string;
  members: ShownMember[];
}
/** The fields of a service stand as the server keeps them: the page tells every one of them, known to it or not. */
export interface ShownService {
  name: string;
  was?: string;
  device: ShownDevice;
  [field: string]: unknown;
}
export interface ShownAccess {
  subject: string;
  user?: { id: string; name: string; role: string | null };
  device?: ShownDevice;
  group?: ShownGroup;
  minutes?: number | null;
  expires_at?: string | null;
  hours: Hours | null;
}
export interface ShownRule {
  id: string;
  description: string | null;
  action: string;
  enabled: boolean;
}
interface ShownUses {
  services: { id: string; name: string }[];
  rules: ShownRule[];
  unseen: boolean;
}

/** One change, in what the server worked out: nothing in it was said by the program. */
export type PlanStep =
  | { do: 'service.create'; service: ShownService; access: ShownAccess[] }
  | { do: 'service.update'; before: ShownService; service: ShownService; access: ShownAccess[] }
  | { do: 'service.delete'; service: ShownService; access: ShownAccess[] }
  | { do: 'access.give'; service: ShownService; access: ShownAccess[]; before: ShownAccess[] }
  | { do: 'access.take'; service: ShownService; access: ShownAccess[]; still: { name: string }[] }
  | { do: 'device.rename'; before: ShownDevice; device: ShownDevice }
  | { do: 'group.create' | 'group.delete'; group: ShownGroup }
  | { do: 'group.add' | 'group.take'; before: ShownGroup; group: ShownGroup; uses: ShownUses };

export interface ManagePlan {
  id: string;
  steps: PlanStep[];
  /** Stands for exactly these steps. The approval sends it back. */
  mark: string;
  created_at: string;
  ends_at: string;
  key: { id: string; name: string; made_by: string | null };
}

/** Null with an older server, which has no such keys. */
const orNone = async <T>(request: Promise<T>): Promise<T | null> => {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
};

export function useManageKeys(enabled: boolean): UseQueryResult<ManageKey[] | null, Error> {
  return useQuery({
    queryKey: queryKeys.manageKeys,
    enabled,
    queryFn: async ({ signal }) =>
      (await orNone(apiRequest<{ keys: ManageKey[] }>('/manage-keys', { signal })))?.keys ?? null
  });
}

/** Asked again every half minute: a program prepares them while the page stands open. */
export function useManagePlans(): UseQueryResult<ManagePlan[] | null, Error> {
  return useQuery({
    queryKey: queryKeys.managePlans,
    queryFn: async ({ signal }) =>
      (await orNone(apiRequest<{ plans: ManagePlan[] }>('/manage-keys/plans', { signal })))?.plans ?? null,
    refetchInterval: 30_000
  });
}

export const useLookAtProgram = () =>
  useMutation({
    mutationFn: async (code: string) =>
      (await apiRequest<{ program: AskingProgram }>('/manage-keys/look', { method: 'POST', body: { code } })).program
  });

function useManageMutation<I, O>(request: (input: I) => Promise<O>, everything = false) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    // What was approved may be in any list of the console.
    onSettled: () => queryClient.invalidateQueries(everything ? undefined : { queryKey: queryKeys.manageKeys })
  });
}

const at = (id: string) => `/manage-keys/${encodeURIComponent(id)}`;
const planAt = (id: string) => `/manage-keys/plans/${encodeURIComponent(id)}`;

export const useMakeManageKey = () =>
  useManageMutation((body: NewManageKey) => apiRequest('/manage-keys', { method: 'POST', body }));
export const useEndManageKey = () => useManageMutation((id: string) => apiRequest(at(id), { method: 'DELETE' }));
export const useKeepManageKey = () =>
  useManageMutation((id: string) => apiRequest(`${at(id)}/keep`, { method: 'POST', body: {} }));
export const useApprovePlan = () =>
  useManageMutation(
    ({ id, mark }: Pick<ManagePlan, 'id' | 'mark'>) =>
      apiRequest(`${planAt(id)}/approve`, { method: 'POST', body: { mark } }),
    true
  );
export const useRejectPlan = () =>
  useManageMutation(({ id, revoke }: { id: string; revoke: boolean }) =>
    apiRequest(`${planAt(id)}/reject`, { method: 'POST', body: { revoke } })
  );

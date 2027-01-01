import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import type { AclImpact } from '../types';
import { groupName } from '../groupName';
import { queryKeys } from './keys';

/** One person or one device. A person stands for the devices that are theirs (ADR 0082). */
export type NewMember = { user_id: string } | { node_id: string };

export interface GroupMember {
  id: string;
  name: string;
  user_id?: string;
  node_id?: string;
  /** For a person: how many devices are known to be theirs. */
  devices?: number;
}

export interface GroupUses {
  services: Array<{ id: string; name: string }>;
  rules: Array<{ id: string; description: string | null; action: string; enabled: boolean }>;
  /** Something uses it that this person may not see. */
  unseen: boolean;
}

export interface AccessGroup {
  id: string;
  name: string;
  description: string;
  members: GroupMember[];
  uses: GroupUses;
  /** It holds whoever has this role in the organisation, by itself (ADR 0106): nobody puts anybody in or takes anybody out. */
  follows?: 'admins' | 'users';
  /** NeroID fills it (ADR 0089): by which group there, and whether it says of late who is in it. */
  provider?: {
    name: string;
    full_name: string;
    state: 'fine' | 'silent' | 'closed' | 'off';
    answered_at: string | null;
  };
}

export const isUsed = ({ uses }: AccessGroup) => uses.services.length + uses.rules.length > 0 || uses.unseen;

export function useGroups(): UseQueryResult<AccessGroup[], Error> {
  return useQuery({
    queryKey: queryKeys.aclGroups,
    queryFn: async ({ signal }) =>
      ((await apiRequest<{ groups?: AccessGroup[] } | null>('/groups', { signal }))?.groups ?? []).map((group) => ({
        ...group,
        name: groupName(group)
      })),
    staleTime: 15_000
  });
}

export type MembersChange = { group: string } & ({ add: NewMember[] } | { remove: string });

const pathOf = (id: string) => `/groups/${encodeURIComponent(id)}`;

/**
 * Which devices would reach, or no longer reach, which. Null asks nothing.
 * Once the change is being saved it is not asked again: it would be about something that has happened.
 */
export function useGroupPreview(change: MembersChange | null, saving: boolean): UseQueryResult<AclImpact, Error> {
  return useQuery({
    queryKey: ['group-preview', change] as const,
    queryFn: ({ signal }) => {
      const { group, ...body } = change!;
      return apiRequest<AclImpact>(`${pathOf(group)}/preview`, { method: 'POST', body, signal });
    },
    enabled: change !== null && !saving,
    staleTime: 0,
    gcTime: 0,
    retry: false
  });
}

function useGroupMutation<T>(request: (input: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.acl });
      void queryClient.invalidateQueries({ queryKey: queryKeys.services });
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsTopology });
    }
  });
}

export const useCreateGroup = () =>
  useGroupMutation((body: { name: string; description: string; members: NewMember[] }) =>
    apiRequest('/groups', { method: 'POST', body })
  );

export const useRenameGroup = () =>
  useGroupMutation(({ id, ...body }: { id: string; name: string; description: string }) =>
    apiRequest(pathOf(id), { method: 'PUT', body })
  );

export const useDeleteGroup = () => useGroupMutation((id: string) => apiRequest(pathOf(id), { method: 'DELETE' }));

/** With null as the name NeroID fills it no longer, and it is empty. */
export const useTieGroup = () =>
  useGroupMutation(({ id, ...body }: { id: string; name: string | null; current_password: string }) =>
    apiRequest(`/shared-sign-in/groups/${encodeURIComponent(id)}`, { method: 'PUT', body })
  );

export const useAddMembers = () =>
  useGroupMutation(({ id, members }: { id: string; members: NewMember[] }) =>
    apiRequest(`${pathOf(id)}/members`, { method: 'POST', body: { members } })
  );

export const useRemoveMember = () =>
  useGroupMutation(({ id, member }: { id: string; member: string }) =>
    apiRequest(`${pathOf(id)}/members/${encodeURIComponent(member)}`, { method: 'DELETE' })
  );

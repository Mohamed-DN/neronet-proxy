import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';
import { useUsers } from './users';

export type MemberRole = 'owner' | 'admin' | 'network_admin' | 'auditor' | 'member';

/** A person of an organisation, as routes/organizations.js lists them. */
export interface Member {
  user_id: string;
  username: string;
  email: string | null;
  role: MemberRole;
  status: string;
  platform_role: string;
  /** Comes in through NeroID. */
  shared_sign_in?: boolean;
  /** Has a password here, also beside NeroID. */
  has_password?: boolean;
}

/** What became of somebody's devices and account when they were removed; the lists hold device ids. */
export interface Removal {
  /** The role they had when they were removed. */
  role?: MemberRole;
  held: string[];
  kept: string[];
  account_suspended: boolean;
}

const path = (orgId: string, userId?: string) =>
  `/organizations/${encodeURIComponent(orgId)}/members${userId ? `/${encodeURIComponent(userId)}` : ''}`;
export const membersKey = (orgId: string) => [...queryKeys.organization(orgId), 'members'] as const;

export function useMembers(orgId: string | null): UseQueryResult<Member[], Error> {
  return useQuery({
    queryKey: membersKey(orgId ?? ''),
    enabled: Boolean(orgId),
    queryFn: async ({ signal }) => (await apiRequest<{ members: Member[] }>(path(orgId ?? ''), { signal })).members
  });
}

export interface Person {
  id: string;
  username: string;
}

/** The people a rule can name: every account for a platform administrator, those of the organisation for others. */
export function usePeople(user: { role?: string; organization_id?: string | null } | null | undefined): Person[] {
  const everyone = user?.role === 'super-admin';
  const users = useUsers({ enabled: everyone });
  const members = useMembers(everyone ? null : (user?.organization_id ?? null));
  return everyone ? (users.data ?? []) : (members.data ?? []).map((m) => ({ id: m.user_id, username: m.username }));
}

type Change =
  | { kind: 'role'; userId: string; role: MemberRole }
  | { kind: 'add'; userId: string; role: MemberRole }
  | { kind: 'remove'; userId: string };

/** Changes who belongs to an organisation. Only a removal answers with a Removal. */
export function useChangeMember(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (change: Change) => {
      if (change.kind === 'remove') return apiRequest<Removal>(path(orgId, change.userId), { method: 'DELETE' });
      return change.kind === 'add'
        ? apiRequest<unknown>(path(orgId), { method: 'POST', body: { user_id: change.userId, role: change.role } })
        : apiRequest<unknown>(path(orgId, change.userId), { method: 'PUT', body: { role: change.role } });
    },
    // Also after a refusal: somebody else may have changed the list.
    onSettled: () => {
      for (const queryKey of [membersKey(orgId), queryKeys.users, queryKeys.nodes, queryKeys.statsOverview]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }
  });
}

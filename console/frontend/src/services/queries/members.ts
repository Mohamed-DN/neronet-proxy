import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { agreeing } from '../accessChange';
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
  /** NeroID gives them their role here again at every renewal. */
  role_from_provider?: boolean | null;
  /** Has a password here, also beside NeroID. */
  has_password?: boolean;
  /** Blocked by this organisation, which can therefore lift it. */
  blocked_here?: boolean | null;
  /** By an owner: an administrator does not lift it. */
  blocked_by_owner?: boolean | null;
  /** Told to owners only. */
  has_authenticator?: boolean;
}

/** Somebody who was removed and belongs nowhere else. */
export type Removed = Pick<Member, 'user_id' | 'username' | 'email'>;

/** What lifting a block leaves to do: devices that wait for a yes, and spaces to open on the file server. */
export interface Unblocked {
  waiting: number;
  spaces: string[];
}

/** What became of somebody's devices and account when they were removed; the lists hold device ids. */
export interface Removal {
  /** The role they had when they were removed. */
  role?: MemberRole;
  held: string[];
  kept: string[];
  account_suspended: boolean;
  /** Groups they left that a rule blocks: put back, they are in none of them. */
  left_blocking?: Array<{ id: string; name: string }>;
  /** The names of their keys for other programs, which ended with them. */
  ended_keys?: string[];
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

export const useRemovedMembers = (orgId: string | null): UseQueryResult<Removed[], Error> =>
  useQuery({
    queryKey: [...membersKey(orgId ?? ''), 'removed'],
    enabled: Boolean(orgId),
    queryFn: async ({ signal }) =>
      (
        await apiRequest<{ removed: Removed[] }>(`/organizations/${encodeURIComponent(orgId ?? '')}/removed-members`, {
          signal
        })
      ).removed
  });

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
  | { kind: 'remove'; userId: string }
  | { kind: 'block'; userId: string }
  | { kind: 'unblock'; userId: string };

/**
 * Changes who belongs to an organisation and who may come in. A removal and a block answer with a Removal, lifting a
 * block with an Unblocked.
 */
export function useChangeMember(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (change: Change) => {
      if (change.kind === 'remove') return apiRequest<Removal>(path(orgId, change.userId), { method: 'DELETE' });
      if (change.kind === 'block' || change.kind === 'unblock') {
        return agreeing((body) =>
          apiRequest<unknown>(`${path(orgId, change.userId)}/${change.kind}`, { method: 'POST', body })
        );
      }
      const { role, userId } = change;
      return agreeing((agreed) =>
        change.kind === 'add'
          ? apiRequest<unknown>(path(orgId), { method: 'POST', body: { user_id: userId, role, ...agreed } })
          : apiRequest<unknown>(path(orgId, userId), { method: 'PUT', body: { role, ...agreed } })
      );
    },
    // Also after a refusal: somebody else may have changed the list.
    onSettled: () => {
      for (const queryKey of [membersKey(orgId), queryKeys.users, queryKeys.nodes, queryKeys.statsOverview]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }
  });
}

export function useResetAuthenticator(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, ...body }: { userId: string; current_password: string; code: string }) =>
      apiRequest(`${path(orgId, userId)}/reset-authenticator`, { method: 'POST', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: membersKey(orgId) })
  });
}

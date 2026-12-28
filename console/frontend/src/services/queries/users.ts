import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import type {
  CreateOrgPayload,
  CreateUserPayload,
  DeviceWithoutHybrid,
  Organization,
  OrganizationModule,
  OrganizationSettingsUpdate,
  QrOnboardingData,
  UserAccount
} from '../types';
import { queryKeys } from './keys';

/**
 * Every account of the installation. The server gives them to a platform administrator only; others read the people
 * of their organisation (services/queries/members.ts).
 */
export function useUsers({ enabled = true } = {}): UseQueryResult<UserAccount[], Error> {
  return useQuery({
    enabled,
    queryKey: queryKeys.users,
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ users?: UserAccount[] } | UserAccount[]>('/users', { signal });
      if (Array.isArray(res)) return res;
      return res?.users || [];
    },
    staleTime: 10_000
  });
}

/**
 * Fetch a single user by ID.
 */
export function useUser(id: string): UseQueryResult<UserAccount, Error> {
  return useQuery({
    queryKey: queryKeys.user(id),
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ user?: UserAccount } | UserAccount>(`/users/${encodeURIComponent(id)}`, {
        signal
      });
      if ((res as any)?.user) return (res as any).user;
      return res as UserAccount;
    },
    enabled: Boolean(id)
  });
}

/**
 * Create a new user tenant account.
 */
export function useCreateUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: CreateUserPayload) => {
      const res = await apiRequest<{ user: UserAccount }>('/users', {
        method: 'POST',
        body: payload
      });
      return res.user;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.users });
      queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
    }
  });
}

/**
 * Delete a user and revoke all credentials.
 */
export function useDeleteUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ userId, password }: { userId: string; password?: string }) => {
      await apiRequest(`/users/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        body: password ? { current_password: password } : undefined
      });
      return userId;
    },
    onSuccess: (userId) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.users });
      queryClient.removeQueries({ queryKey: queryKeys.user(userId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
    }
  });
}

/** One's own password. The session it is done in goes on, the others end. */
export const useChangeOwnPassword = () =>
  useMutation({
    mutationFn: ({ id, ...body }: { id: string; password: string; current_password: string }) =>
      apiRequest(`/users/${encodeURIComponent(id)}`, { method: 'PUT', body })
  });

/**
 * Revoke all active sessions and refresh tokens for a user.
 */
export function useRevokeUserSessions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      const res = await apiRequest<{ ok: boolean; revoked_count?: number }>(
        `/users/${encodeURIComponent(userId)}/revoke-sessions`,
        { method: 'POST' }
      );
      return res;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.users });
      queryClient.invalidateQueries({ queryKey: queryKeys.auditEvents() });
    }
  });
}

/**
 * Generate a WireGuard client QR onboarding profile for a user.
 */
export function useGenerateQrOnboarding() {
  return useMutation({
    mutationFn: async (userId: string) => {
      const res = await apiRequest<QrOnboardingData>(`/users/${encodeURIComponent(userId)}/onboard-qr`, {
        method: 'GET'
      });
      return res;
    }
  });
}

/**
 * Update split-tunneling app bypass list for a user.
 */
export function useUpdateSplitTunneling() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ userId, bypassApps }: { userId: string; bypassApps: string[] }) => {
      const res = await apiRequest<{ user: UserAccount }>(`/users/${encodeURIComponent(userId)}/split-tunneling`, {
        method: 'PUT',
        body: { bypass_apps: bypassApps }
      });
      return res.user;
    },
    onSuccess: (user) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.users });
      queryClient.setQueryData(queryKeys.user(user.id), user);
    }
  });
}

/**
 * Fetch all organizations.
 */
export function useOrganizations(): UseQueryResult<Organization[], Error> {
  return useQuery({
    queryKey: queryKeys.organizations,
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ organizations?: Organization[] } | Organization[]>('/organizations', { signal });
      if (Array.isArray(res)) return res;
      return res?.organizations || [];
    },
    staleTime: 30_000
  });
}

/**
 * Create a new multi-tenant organization.
 */
export function useCreateOrganization() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: CreateOrgPayload) => {
      const res = await apiRequest<{ organization: Organization }>('/organizations', {
        method: 'POST',
        body: payload
      });
      return res.organization;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.organizations });
    }
  });
}

/**
 * One organization, as the caller may see it (their own, or any for the super-admin).
 */
export function useOrganization(orgId: string | null | undefined): UseQueryResult<Organization, Error> {
  return useQuery({
    queryKey: queryKeys.organization(orgId ?? ''),
    enabled: Boolean(orgId),
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ organization: Organization }>(
        `/organizations/${encodeURIComponent(orgId ?? '')}`,
        {
          signal
        }
      );
      return res.organization;
    }
  });
}

/**
 * The feature modules and whether each is on for the organization.
 */
export function useOrganizationModules(orgId: string | null | undefined): UseQueryResult<OrganizationModule[], Error> {
  return useQuery({
    queryKey: [...queryKeys.organization(orgId ?? ''), 'modules'],
    enabled: Boolean(orgId),
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ modules: OrganizationModule[] }>(
        `/organizations/${encodeURIComponent(orgId ?? '')}/modules`,
        { signal }
      );
      return res.modules || [];
    }
  });
}

/** Whether this organisation has a feature module, so that a page does not learn it from a refused request. */
export function useModuleOn(organizationId: unknown, moduleId: 'nuke' | 'deniability'): boolean {
  const modules = useOrganizationModules(organizationId as string | undefined);
  return Boolean(modules.data?.some((m) => m.module_id === moduleId && m.enabled));
}

/** Sets or removes emergency passwords. Nothing that was typed stays in the cache. */
export function useSetHiddenPasswords() {
  return useMutation({
    mutationFn: (body: { current_password: string; [field: string]: string | string[] }) =>
      apiRequest('/auth/setup-passwords', { method: 'POST', body }),
    gcTime: 0
  });
}

/**
 * Change the settings the control plane applies to the organization's nodes.
 */
/** Which devices "only post-quantum" would leave out: worked out by the server, which knows them all. */
export function useHybridDevices(orgId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...queryKeys.organization(orgId), 'post-quantum'],
    queryFn: () =>
      apiRequest<{ devices: number; without: DeviceWithoutHybrid[]; others: boolean; seen: string }>(
        `/organizations/${encodeURIComponent(orgId)}/post-quantum`
      ),
    enabled
  });
}

export function useUpdateOrganizationSettings(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: OrganizationSettingsUpdate) => {
      const res = await apiRequest<{ organization: Organization }>(`/organizations/${encodeURIComponent(orgId)}`, {
        method: 'PUT',
        body: payload
      });
      return res.organization;
    },
    onSuccess: (org) => {
      queryClient.setQueryData(queryKeys.organization(orgId), org);
      queryClient.invalidateQueries({ queryKey: queryKeys.organizations });
    }
  });
}

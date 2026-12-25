import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** What the owner signs, and how the list that is here differs from the devices as they are (ADR 0047). */
export interface DeviceList {
  organization_id: string;
  uploaded_at: string | null;
  serial: number | null;
  devices: unknown[];
  /** Names; null without a list. Absent from an older control plane. */
  waiting?: { new: string[]; changed: string[]; removed: string[] } | null;
  checked_by?: string[];
}

const path = (orgId: string) => `/organizations/${encodeURIComponent(orgId)}/device-list`;

export function useDeviceList(orgId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.deviceList(orgId),
    queryFn: ({ signal }) => apiRequest<DeviceList>(path(orgId), { signal }),
    enabled
  });
}

function useListChange<Arg>(orgId: string, send: (arg: Arg) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: send,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.deviceList(orgId) });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    }
  });
}

export const useHandInList = (orgId: string) =>
  useListChange(orgId, (bundle: string) => apiRequest(path(orgId), { method: 'PUT', body: { bundle } }));

export const useRemoveList = (orgId: string) =>
  useListChange(orgId, (_: void) => apiRequest(path(orgId), { method: 'DELETE' }));

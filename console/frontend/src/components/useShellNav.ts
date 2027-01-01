import { useLocation } from 'react-router';

import { useAuth } from '../context/AuthContext';
import type { RouteId } from '../routes/paths';
import { canSeeRoute, locate, visibleGroups, type NavGroup } from '../routes/navModel';
import { useAlertsLog } from '../services/queries/alertsLog';
import { useOpenRequests } from '../services/queries/openRequests';
import { useServices } from '../services/queries/services';
import { useFileServers } from '../services/queries/spaces';
import { effectiveRole, mayDecideAccess } from '../services/roles';
import type { Features } from '../services/types';

export interface ShellNavInput {
  features: Features;
  nodeCount: number | null;
  quarantinedCount: number;
  highRiskCount: number;
}

function stopsOf(groups: NavGroup[], here: ReturnType<typeof locate>): RouteId[] {
  if (!here) return [];
  const group = groups.find((entry) => entry.key === here.group);
  return group ? group.items.map((item) => item.id) : [here.id];
}

/**
 * What the sign bar and the phone's tab bar draw: the groups this role may see, the
 * stops of the current one, whether it sees Settings, where the address is, and the
 * counts that sit next to entries. It asks `routes/navModel.ts`, which asks
 * `services/roles.ts`, so no size can show a page the role cannot use.
 */
export function useShellNav({ features, nodeCount, quarantinedCount, highRiskCount }: ShellNavInput) {
  const { user } = useAuth();
  const role = effectiveRole(user);
  const { pathname } = useLocation();
  const here = locate(pathname);
  const groups = visibleGroups(role, features, here?.id);

  // Who waits for a yes, for those who can say it. Read when the console is opened or looked at again, never polled here.
  const decides = mayDecideAccess(user);
  const services = useServices(decides, false);
  const open = useOpenRequests(decides, false).data?.length ?? 0;
  const servers = useFileServers(decides, false);
  const told = canSeeRoute('alerts', role, features);
  const toSee = useAlertsLog(told).data?.now?.length ?? 0;
  const waiting =
    (services.data ?? []).reduce((n, service) => n + (service.requests?.length ?? 0), open) +
    (servers.data ?? [])
      .flatMap((server) => server.spaces)
      .filter((space) => space.status === 'waiting' || space.password_asked_at).length;

  const counts: Partial<Record<RouteId, number>> = nodeCount === null ? {} : { nodes: nodeCount };
  const alerts: Partial<Record<RouteId, number>> = {
    alerts: told ? toSee : 0,
    risk: highRiskCount,
    audit: quarantinedCount,
    // A role can change while the page is open, and what was read then stays in the cache.
    services: decides ? waiting : 0
  };

  return {
    groups,
    showSettings: canSeeRoute('settings', role, features),
    canSeeRisk: canSeeRoute('risk', role, features),
    here,
    // A page outside the groups (Settings, the glossary) is a line with one stop.
    stops: stopsOf(groups, here),
    counts,
    alerts
  };
}

import { useLocation } from 'react-router';

import { useAuth } from '../context/AuthContext';
import type { RouteId } from '../routes/paths';
import { canSeeRoute, locate, visibleGroups, type NavGroup } from '../routes/navModel';
import { effectiveRole } from '../services/roles';
import type { Features } from '../services/types';

export interface ShellNavInput {
  features: Features;
  nodeCount: number;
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
  const groups = visibleGroups(role, features);

  const counts: Partial<Record<RouteId, number>> = { nodes: nodeCount };
  const alerts: Partial<Record<RouteId, number>> = { risk: highRiskCount, audit: quarantinedCount };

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

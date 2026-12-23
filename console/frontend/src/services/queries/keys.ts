/**
 * Every cache key in one place, so that an invalidation from the live channel
 * and the hook that filled the cache cannot drift apart.
 */
export const queryKeys = {
  features: ['features'] as const,
  nodes: ['nodes'] as const,
  node: (id: string) => ['nodes', id] as const,
  nodePerson: (id: string) => ['nodes', id, 'person'] as const,
  statsOverview: ['stats', 'overview'] as const,
  statsTimeseries: (range: string) => ['stats', 'timeseries', range] as const,
  statsTopology: ['stats', 'topology'] as const,
  statsGeoMatrix: ['stats', 'geo-matrix'] as const,
  riskSummary: ['risk', 'summary'] as const,
  peering: ['peering'] as const,
  acl: ['acl'] as const,
  aclRules: ['acl', 'rules'] as const,
  aclDefaultPolicy: ['acl', 'default-policy'] as const,
  aclTests: ['acl', 'tests'] as const,
  aclCompiled: (nodeId: string) => ['acl', 'compiled', nodeId] as const,
  services: ['services'] as const,
  servicesAll: ['services', 'all'] as const,
  servicesMine: ['services', 'mine'] as const,
  decoys: ['decoys'] as const,
  privacy: ['privacy'] as const,
  alerts: ['alerts'] as const,
  storage: ['storage'] as const,
  compartments: ['compartments'] as const,
  // Under the compartments prefix, so invalidating compartments refreshes it too.
  compartmentPeerings: ['compartments', 'peerings'] as const,
  compartment: (id: string) => ['compartments', id] as const,
  auditEvents: (limit?: number) => ['audit', 'events', limit ?? 100] as const,
  auditVerify: ['audit', 'verify'] as const,
  auditCheckpoints: ['audit', 'checkpoints'] as const,
  auditSiem: ['audit', 'siem'] as const,
  nukeStatus: ['nuke', 'status'] as const,
  nukeLegalHolds: ['nuke', 'legal-holds'] as const,
  nukeDualAuth: ['nuke', 'dual-auth'] as const,
  nukeOwnerDms: ['nuke', 'owner-dms'] as const,
  users: ['users'] as const,
  user: (id: string) => ['users', id] as const,
  organizations: ['organizations'] as const,
  organization: (id: string) => ['organizations', id] as const
};

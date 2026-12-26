/**
 * What the erasure of the platform does with each table (ADR 0081). A table that is in neither list is not ours and is
 * left alone; tests/platform_erasure.test.js fails when a migration adds one without saying here which it is.
 */

/** The version of the schema, counters that devices compare and that never go back, and that this machine runs. */
const KEPT = ['_migrations', 'mesh_epochs', 'server_alive', 'server_disk'];

/** Emptied row by row, where that is needed, in this order: a node bans its key and ends its sessions when it goes. */
const ERASED = [
  'cloud_pcs',
  'custom_domains',
  'peering_agreements',
  'geofencing_policies',
  'node_telemetry_history',
  'node_metric_samples',
  'node_native_telemetry',
  'node_certificates',
  'node_credentials',
  'node_key_history',
  'mesh_link_configs',
  'network_routes',
  'refresh_tokens',
  'access_token_revocations',
  'app_refresh_nonces',
  'app_sessions',
  'app_device_codes',
  'console_mfa_challenges',
  'console_browser_operations',
  'console_browser_issuances',
  'console_browser_contexts',
  'console_sessions',
  'decoy_touches',
  'decoy_expected',
  'decoys',
  'service_carriers',
  'service_checks',
  'service_grants',
  'service_requests',
  'space_grants_refused',
  'space_grants',
  'space_rights',
  'space_orders',
  'spaces',
  'space_providers',
  'services',
  'storage_servers',
  'provider_storage',
  'probe_requests',
  'drop_transfers',
  'nodes',
  'preauth_keys',
  'user_connection_orders',
  'invitations',
  'acl_policy_tests',
  'acl_rules',
  'connect_keys',
  'access_group_members',
  'access_groups',
  'compartment_peerings',
  'compartments',
  'name_filters',
  'name_lists',
  'door_certificates',
  'audit_siem_destinations',
  'organization_device_lists',
  'organization_keys',
  'organization_legal_holds',
  'organization_modules',
  'organization_oidc_configs',
  'nuke_authorizations',
  'provider_sign_ins',
  'transport_relays',
  'transport_policy_state',
  'revoked_keys',
  'privacy_settings',
  'recovery_proofs',
  'deployment_secrets',
  'internal_ca',
  'warrant_canaries',
  'system_metrics',
  'server_watch',
  'server_stops'
];

/** Together and only when all of the above are gone: the people, with them the switch, and what is
 * written on the way. */
const ERASED_LAST = [
  'users',
  'dead_man_switch',
  'memberships',
  'organizations',
  'app_key_bans',
  'removed_node_keys',
  'removed_sign_ins',
  'resting_service_addresses',
  'resting_service_names',
  'telegram_links',
  'telegram_bot',
  'alert_browsers',
  'alerts_told',
  'push_identity',
  // What vouches for the entries goes with them, or the next ledger would be measured against the old one.
  'audit_checkpoints',
  'audit_chain_starts',
  'audit_events'
];

module.exports = { KEPT, ERASED, ERASED_LAST };

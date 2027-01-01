/**
 * What the two erasures do with each table. The one of the platform (ADR 0081) empties ERASED and ERASED_LAST. The one of the
 * network, which two administrators approve (ADR 0107), empties the same tables but for what STAYS says. A table that is in
 * no list is not ours and is left alone; tests/platform_erasure.test.js fails when a migration adds one without saying here
 * which it is. A table with rows that refuse something (a key that was revoked, an address that was banned) belongs in STAYS too.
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
  'passkeys',
  'passkey_questions_used',
  'decoy_touches',
  'decoy_expected',
  'decoys',
  'service_carriers',
  'service_checks',
  'bot_orders',
  'bot_wakes',
  'bot_commands',
  'service_grants',
  'service_requests',
  'open_requests',
  'service_links',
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
  'knew_before',
  'nodes',
  'preauth_keys',
  'user_connection_orders',
  'invitations',
  'acl_policy_tests',
  'acl_rules',
  'connect_keys',
  'manage_plans',
  'manage_renames',
  'manage_asks',
  'manage_nonces',
  'manage_keys',
  'manage_server',
  'bot_senders_waiting',
  'bot_heard',
  'bot_queue',
  'bot_chats',
  'bot_links',
  'bot_making',
  'bots',
  'access_group_members',
  'access_groups',
  'compartment_peerings',
  'compartments',
  'name_filters',
  'split_dns',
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
  'server_stops',
  'stand_in_codes',
  'stand_in_erasures',
  'stand_in_held',
  'stand_in_entries',
  'stand_in'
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
  'telegram_making',
  'telegram_bot',
  'watch_bot',
  'watch_chats',
  'own_devices',
  'provider_group_people',
  'alert_browsers',
  'alerts_told',
  'alert_log',
  'hidden_gone',
  'hidden_openings',
  'push_identity',
  // What vouches for the entries goes with them, or the next ledger would be measured against the old one.
  'audit_checkpoints',
  'audit_chain_starts',
  'audit_events'
];

const WHOEVER_RUNS_IT = 'the platform administrators keep their accounts and the ways they sign in here';
const REFUSES = 'its rows refuse what somebody could still show to this server';
const THE_LOG = 'the audit log stays, with what vouches for it and where it is sent';
const STILL_HIDDEN = 'without it the log would tell of hidden sub-networks that are gone';

/**
 * What the erasure of the network leaves in the tables above, and why. `gone` picks the rows that go all the same: none where it
 * is left out. Rows of an account that goes are deleted with it.
 */
const STAYS = {
  users: { why: WHOEVER_RUNS_IT, gone: "role <> 'super-admin'" },
  passkeys: { why: WHOEVER_RUNS_IT },
  dead_man_switch: { why: 'a switch belongs to the account that set it, and must not go off unnoticed' },

  revoked_keys: { why: REFUSES },
  removed_node_keys: { why: REFUSES },
  node_key_history: { why: REFUSES },
  access_token_revocations: { why: REFUSES },
  // A ban of this very moment is only the trace of a device that went with the erasure: its owner may come back.
  app_key_bans: { why: REFUSES, gone: 'banned_at >= NOW()' },
  // The key of the server's configuration is written again at every start: what stays is that it is revoked.
  preauth_keys: { why: REFUSES, gone: "id <> 'pak_bootstrap_admin'" },

  audit_events: { why: THE_LOG },
  audit_checkpoints: { why: THE_LOG },
  audit_chain_starts: { why: THE_LOG },
  audit_siem_destinations: { why: THE_LOG },
  privacy_settings: { why: 'it says how long the log is kept' },
  nuke_authorizations: { why: 'it says who asked for an erasure and who approved it', gone: "status <> 'executed'" },
  hidden_gone: { why: STILL_HIDDEN },
  hidden_openings: {
    why: STILL_HIDDEN,
    gone: 'place NOT IN (SELECT hidden_place FROM users WHERE hidden_place IS NOT NULL)'
  },

  warrant_canaries: { why: 'a statement of whoever runs the server, and its end would say something too' }
};

module.exports = { KEPT, ERASED, ERASED_LAST, STAYS };

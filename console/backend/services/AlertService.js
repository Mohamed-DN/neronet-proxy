/**
 * Alerts outside the console (ADR 0056): what waits for an administrator, told to the browsers they chose.
 *
 * What there is to tell is read from the tables that hold it, not announced by the code that writes them: nothing can
 * be forgotten, and an alert ends when its reason does.
 */
const crypto = require('crypto');
const { getPgPool, isPostgres } = require('../db/index');
const { CryptoShreddingService, AUTHORITY_HOURS } = require('./CryptoShreddingService');
const FileSpaces = require('./FileSpaces');
const ManageKeys = require('./ManageKeys');
const { EXIT_ROLES } = require('./ExitService');
const StorageAlerts = require('./StorageAlerts');
const TelegramBot = require('./TelegramBot');
const WebPush = require('./WebPush');
const logger = require('../utils/logger');
const { steadyMs } = require('../utils/steadyClock');

const DEFAULT_ORG = 'org-default';
const LANGUAGES = ['en', 'it'];
const MAX_BROWSERS = 20;
/** A device others go through is down after this long without a word. */
const SILENT_MINUTES = 10;
/** A certificate that could not be got for this long. One refusal or two are ordinary. */
const CERTIFICATE_DAYS = 3;
/** The device has had the door for as long: one that got it today is not late. */
const LONG_CHOSEN = `COALESCE(o.door_since, '-infinity') < NOW() - INTERVAL '${CERTIFICATE_DAYS} days'`;
/** After this long it is not news any more: it was put away. */
const FORGOTTEN_DAYS = 7;
/** The least time between two alerts about one subject, so that a device that comes and goes does not ring each time. */
const QUIET_MINUTES = 60;
/** The least time between two alerts from one cause: whoever controls it can always make more. */
const CAUSE_MINUTES = 10;
/** How long before the switch of the platform erases everything it is told, each day again. */
const ERASE_SOON = "LEAST(d.heartbeat_interval_seconds / 4 * INTERVAL '1 second', INTERVAL '7 days')";
/** The switch that erases soon. While nothing has looked at it for minutes its date may still move: the time off is given back. */
const ERASING_SOON = `d.switch_tier = 'owner_global' AND d.status = 'active' AND d.next_deadline_at < NOW() + ${ERASE_SOON}
     AND d.updated_at BETWEEN NOW() - INTERVAL '5 minutes' AND NOW() + INTERVAL '5 minutes'`;
/** How long before a person's own switch runs out they are asked to confirm: a quarter of its time, a day to a week. */
const CONFIRM_SOON =
  "GREATEST(LEAST(d.heartbeat_interval_seconds / 4 * INTERVAL '1 second', INTERVAL '7 days'), INTERVAL '1 day')";
/** What the private half of the identity is sealed for. No organisation has this id. */
const SEALED_FOR = 'server:push';
/** An alert still on its way after this long was cut off: the retries of one take less than a minute. */
const CUT_OFF_MINUTES = 2;
// How often one that the push service does not take is tried: about an hour.
const MOST_REFUSED = 30;
const RETRY_MS = [0, 3_000, 15_000];

/**
 * An alert appears on a locked screen, and who asked for it may since have signed in without the hidden
 * compartments: what concerns a hidden device raises none, for anybody.
 */
const visible = `NOT EXISTS (SELECT 1 FROM compartments c
  WHERE c.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}')) AND c.is_hidden)`;

/** Whether what a device says of its storage server is worth an alert. */
const onStorage = `n.admission_hold IS NULL AND NOT n.is_quarantined AND ${StorageAlerts.REMEMBERED} AND ${visible}`;

/** A device others go through that does not answer. $1 and $2 as in OPEN. */
const SILENT_DEVICE = `$1 AND n.admission_hold IS NULL AND NOT n.is_quarantined AND ${visible}
     AND n.last_heartbeat < NOW() - INTERVAL '${SILENT_MINUTES} minutes'
     AND n.last_heartbeat > NOW() - INTERVAL '${FORGOTTEN_DAYS} days'
     AND (n.role = ANY($2) OR n.profile_gateway_endpoint IS NOT NULL
          OR EXISTS (SELECT 1 FROM network_routes r, jsonb_array_elements(r.routing_peers) p WHERE p->>'node_id' = n.id)
          OR EXISTS (SELECT 1 FROM services h WHERE h.node_id = n.id AND h.lan_network IS NOT NULL)
          -- The one that tells when this server does not answer (ADR 0085).
          OR EXISTS (SELECT 1 FROM server_watch w WHERE w.node_id = n.id AND w.ended_at IS NULL)
          -- The computer with the storage server, which says nothing more itself then. One that said it stops has its time.
          OR EXISTS (SELECT 1 FROM storage_servers s WHERE s.node_id = n.id AND ${StorageAlerts.REMEMBERED}
                       AND (NOT s.stopped OR s.heard_at < NOW() - INTERVAL '${StorageAlerts.STOPPED_MINUTES} minutes')))`;

/** A page closed because its program shows another key than the one that was accepted: made anew, or somebody else's. */
const CLOSED_PAGE = `s.page AND s.page_state = 'other_key' AND s.page_keys <> '{}' AND s.page_seen_key IS NOT NULL
     AND o.door_node_id = s.node_id AND n.admission_hold IS NULL AND NOT n.is_quarantined AND ${visible}`;

/**
 * Everything that waits for an administrator now. $1: whether devices had time to report since this process began.
 *
 * `device` is what may not ring all the time: the device that reports on itself, or the organisation or the account in
 * which one person can bring about as many alerts as they like.
 *
 * Somebody who became an administrator, or whose password another person chose, counts as a second person for an erasure
 * after a day (CryptoShreddingService.requireLongStandingAuthority). Until then the others are told, and not the one it is
 * about. An administrator of the platform concerns every other one, whatever organisation they are in.
 *
 * `password` is the other half: it goes to the one it is about, and to nobody else.
 *
 * `target` is what the page of the alerts leads to and `node_id` the device it stands on (AlertLog). Neither goes into a message.
 */
const OPEN = `
  SELECT 'decoy:' || t.id AS subject, 'decoy' AS kind, d.organization_id, NULL::text AS device,
         NULL::text AS about, FALSE AS platform,
         'device:' || n.id AS target, n.id AS node_id
    FROM decoy_touches t JOIN decoys d ON d.id = t.decoy_id JOIN nodes n ON n.id = d.node_id
   WHERE t.reviewed_at IS NULL AND t.spoke > 0 AND ${visible}
     AND NOT EXISTS (SELECT 1 FROM nodes h WHERE h.id = t.source_node_id AND NOT (${visible.replaceAll('n.', 'h.')}))
  UNION ALL
  SELECT 'device:' || n.id, 'device', COALESCE(n.organization_id, '${DEFAULT_ORG}'), NULL, NULL, FALSE, 'device:' || n.id, n.id
    FROM nodes n WHERE n.admission_hold = 'pending_approval' AND ${visible}
  UNION ALL
  SELECT 'request:' || r.id, 'request', s.organization_id, NULL, NULL, FALSE, 'service:' || s.id, n.id
    FROM service_requests r JOIN services s ON s.id = r.service_id JOIN nodes n ON n.id = s.node_id
   WHERE r.status = 'pending' AND ${visible}
  UNION ALL
  -- The same for something no service was named for.
  SELECT 'open-request:' || r.id, 'request', r.organization_id, NULL, NULL, FALSE, NULL, NULL
    FROM open_requests r WHERE r.status = 'pending'
  UNION ALL
  -- Somebody cannot open a service and says so (ADR 0079).
  SELECT 'trouble:' || c.id, 'trouble', s.organization_id, 'troubles-of:' || md5(c.user_id), NULL, FALSE, 'service:' || s.id, n.id
    FROM service_checks c JOIN services s ON s.id = c.service_id JOIN nodes n ON n.id = s.node_id
   WHERE c.told_at IS NOT NULL AND ${visible}
  UNION ALL
  -- Somebody asks for a file space; or for a new password of theirs, or a space has to be closed by hand (ADR 0071): these two
  -- need a command on the file server.
  SELECT CASE s.status WHEN 'waiting' THEN 'space:' WHEN 'closing' THEN 'space-stuck:' ELSE 'space-password:' END || s.id,
         CASE s.status WHEN 'waiting' THEN 'space' ELSE 'space-command' END, p.organization_id, NULL, NULL, FALSE, NULL, n.id
    FROM spaces s JOIN space_providers p ON p.id = s.provider_id
         LEFT JOIN services v ON v.id = p.service_id LEFT JOIN nodes n ON n.id = v.node_id
   WHERE (s.status = 'waiting' OR (s.status = 'open' AND s.password_asked_at IS NOT NULL) OR ${FileSpaces.STUCK})
     AND (n.id IS NULL OR ${visible})
  UNION ALL
  -- So does a space that is open there and that nobody here knows, after a restore.
  SELECT DISTINCT 'space-unknown:' || md5(concat_ws('/', p.id, u->>'number')), 'space-command', p.organization_id, NULL, NULL, FALSE, NULL, n.id
    FROM space_providers p LEFT JOIN services v ON v.id = p.service_id LEFT JOIN nodes n ON n.id = v.node_id,
         jsonb_array_elements(p.unknown_spaces) u
   WHERE n.id IS NULL OR ${visible}
  UNION ALL
  SELECT 'silent:' || n.id, 'silent', COALESCE(n.organization_id, '${DEFAULT_ORG}'), NULL, NULL, FALSE, 'device:' || n.id, n.id
    FROM nodes n WHERE ${SILENT_DEVICE}
  UNION ALL
  -- Each problem is news once, and again when it becomes urgent. Hashed, because the parts together are longer
  -- than a subject may be.
  SELECT DISTINCT 'storage:' || md5(concat_ws('/', n.id, s.server, p->>'code', p->>'subject', p->>'severity' = 'urgent')), 'storage',
         COALESCE(n.organization_id, '${DEFAULT_ORG}'), n.id, NULL, FALSE, 'device:' || n.id, n.id
    FROM storage_servers s JOIN nodes n ON n.id = s.node_id, jsonb_array_elements(s.open) p
   WHERE p->>'severity' <> 'notice' AND ${onStorage}
  UNION ALL
  SELECT 'silent-storage:' || md5(concat_ws('/', n.id, s.server)), 'silent-storage',
         COALESCE(n.organization_id, '${DEFAULT_ORG}'), n.id, NULL, FALSE, 'device:' || n.id, n.id
    FROM storage_servers s JOIN nodes n ON n.id = s.node_id
   WHERE $1 AND ${StorageAlerts.SILENT} AND ${onStorage}
  UNION ALL
  -- The same from a file server without a node (ADR 0080). Told besides what a device says of that server, unless both say
  -- it: neither may hide what the other knows. "device" is its one program, which may not ring all the time.
  SELECT DISTINCT 'storage:' || md5(concat_ws('/', p.id, s.server, o->>'code', o->>'subject', o->>'severity' = 'urgent')), 'storage',
         p.organization_id, 'files-of:' || md5(p.id), NULL, FALSE, NULL, NULL
    FROM provider_storage s JOIN space_providers p ON p.id = s.provider_id, jsonb_array_elements(s.open) o
   WHERE o->>'severity' <> 'notice' AND ${StorageAlerts.REMEMBERED}
     AND NOT EXISTS (SELECT 1 FROM (SELECT s.server, s.open FROM storage_servers s JOIN nodes n ON n.id = s.node_id
                                     WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = p.organization_id AND ${onStorage}) d,
                                   jsonb_array_elements(d.open) e
                      WHERE d.server = s.server AND e->>'code' = o->>'code' AND e->>'subject' = o->>'subject'
                        AND e->>'since' = o->>'since' -- no other device can know the second it began
                        AND (e->>'severity' = 'urgent') = (o->>'severity' = 'urgent') AND e->>'severity' <> 'notice')
  UNION ALL
  SELECT 'silent-storage:' || md5(concat_ws('/', p.id, s.server)), 'silent-storage', p.organization_id,
         'files-of:' || md5(p.id), NULL, FALSE, NULL, NULL
    FROM provider_storage s JOIN space_providers p ON p.id = s.provider_id
   WHERE $1 AND ${StorageAlerts.LINK_SILENT} AND ${StorageAlerts.REMEMBERED}
  UNION ALL
  SELECT 'silent-files:' || md5(p.id), 'silent-files', p.organization_id, 'files-of:' || md5(p.id), NULL, FALSE, NULL, NULL
    FROM space_providers p WHERE $1 AND ${StorageAlerts.PROGRAM_SILENT}
  UNION ALL
  -- The pages of the door still open for weeks when this rings (ADR 0066).
  SELECT 'certificate:' || md5(c.organization_id) || ':' || EXTRACT(EPOCH FROM c.failing_since)::bigint, 'certificate',
         c.organization_id, NULL, NULL, FALSE, NULL, NULL
    FROM door_certificates c JOIN organizations o ON o.id = c.organization_id
   WHERE o.door_node_id IS NOT NULL AND c.failing_since < NOW() - INTERVAL '${CERTIFICATE_DAYS} days'
  UNION ALL
  -- Nothing failed, and still: nobody asked for the next one, or the door does not use the one there is although it has
  -- the key (DoorCertificates.isLate). With another key, after a move or a loss, an order follows, and that one can fail.
  SELECT 'certificate:' || md5(c.organization_id) || ':' || c.fingerprint, 'certificate', c.organization_id, NULL, NULL, FALSE, NULL, NULL
    FROM door_certificates c JOIN organizations o ON o.id = c.organization_id
   WHERE o.door_node_id IS NOT NULL AND c.failing_since IS NULL AND ${LONG_CHOSEN}
     AND (c.not_before + (c.not_after - c.not_before) * 2 / 3 < NOW() - INTERVAL '${CERTIFICATE_DAYS} days'
          OR (c.in_use IS DISTINCT FROM c.fingerprint AND c.request_key = c.chain_key
              AND c.request_node = o.door_node_id
              AND c.not_before < NOW() - INTERVAL '${CERTIFICATE_DAYS} days'))
  UNION ALL
  -- The device that got the door never asked for a certificate of its own.
  SELECT 'certificate:' || md5(c.organization_id) || ':silent:' || md5(o.door_node_id), 'certificate', c.organization_id,
         NULL, NULL, FALSE, NULL, NULL
    FROM door_certificates c JOIN organizations o ON o.id = c.organization_id
   WHERE o.door_node_id IS NOT NULL AND c.failing_since IS NULL AND c.request_node IS DISTINCT FROM o.door_node_id
     AND ${LONG_CHOSEN} AND c.created_at < NOW() - INTERVAL '${CERTIFICATE_DAYS} days'
     AND NOT COALESCE(c.not_before + (c.not_after - c.not_before) * 2 / 3 < NOW() - INTERVAL '${CERTIFICATE_DAYS} days', FALSE)
  UNION ALL
  SELECT 'page:' || md5(concat_ws('/', s.id, s.page_seen_key)), 'page', s.organization_id, 'pages-of:' || md5(n.id), NULL, FALSE, 'service:' || s.id, n.id
    FROM services s JOIN nodes n ON n.id = s.node_id JOIN organizations o ON o.id = s.organization_id
   WHERE ${CLOSED_PAGE}
  UNION ALL
  -- A key of another program ends in two weeks, or in the last quarter of a shorter life (ADR 0084): nobody should find
  -- out by what stops.
  SELECT 'key-ends:' || k.id, 'key-ends', k.organization_id, NULL, NULL, FALSE, NULL, NULL
    FROM connect_keys k WHERE k.ended_at IS NULL AND k.expires_at > NOW()
     AND k.expires_at - LEAST(INTERVAL '14 days', (k.expires_at - k.created_at) / 4) < NOW()
  UNION ALL
  -- The same for a key that manages the network, and one without an end that nobody used (ADR 0108).
  SELECT 'key-ends:' || k.id, 'key-ends', k.organization_id, NULL, NULL, FALSE, NULL, NULL
    FROM manage_keys k WHERE ${ManageKeys.WORKS}
     AND ${ManageKeys.OVER_AT} - LEAST(INTERVAL '14 days', (${ManageKeys.OVER_AT} - k.created_at) / 4) < NOW()
  UNION ALL
  -- Once a year: is it still needed?
  SELECT 'key-needed:' || k.id || ':' || EXTRACT(EPOCH FROM k.kept_at)::bigint, 'key-needed', k.organization_id, NULL, NULL, FALSE, NULL, NULL
    FROM manage_keys k WHERE ${ManageKeys.WORKS} AND k.kept_at < NOW() - INTERVAL '1 year'
  UNION ALL
  -- A program prepared changes, and nothing happens until somebody says yes. Nothing that it wrote is told here.
  SELECT 'plan-waits:' || p.id, 'plan-waits', p.organization_id, 'plans-of:' || md5(p.key_id), NULL, FALSE, NULL, NULL
    FROM manage_plans p JOIN manage_keys k ON k.id = p.key_id
   WHERE p.state = 'waiting' AND p.ends_at > NOW() AND ${ManageKeys.WORKS}
  UNION ALL
  -- Somebody opened a page with a link for the first time (ADR 0092).
  SELECT 'link-used:' || l.id, 'link-used', l.organization_id, 'links-of:' || md5(l.organization_id), NULL, FALSE, 'service:' || s.id, n.id
    FROM service_links l JOIN services s ON s.id = l.service_id JOIN nodes n ON n.id = s.node_id
   WHERE l.first_used_at > NOW() - INTERVAL '1 day' AND ${visible}
  UNION ALL
  -- NeroID does not say who still has a key: what is open stays so for a day (ADR 0089).
  SELECT 'keys-silent:' || md5(c.id) || ':' || EXTRACT(EPOCH FROM c.groups_answered_at)::bigint, 'keys-silent',
         c.organization_id, NULL, NULL, FALSE, NULL, NULL
    FROM organization_oidc_configs c
   WHERE $1 AND c.strict AND c.enabled AND c.groups_answered_at NOT BETWEEN NOW() - INTERVAL '1 hour' AND NOW() + INTERVAL '2 minutes'
     AND EXISTS (SELECT 1 FROM provider_group_people p WHERE p.config_id = c.id AND p.inside)
  UNION ALL
  -- The lists were not read for days: without this, silence would mean that nobody got a certificate.
  SELECT 'lists-silent:' || md5(c.organization_id) || ':' || EXTRACT(EPOCH FROM c.lists_failing_since)::bigint, 'lists-silent',
         c.organization_id, NULL, NULL, FALSE, NULL, NULL
    FROM door_certificates c
   WHERE c.watch_lists AND c.lists_failing_since < NOW() - INTERVAL '${CERTIFICATE_DAYS} days'
  UNION ALL
  -- A certificate for the names of the network that this server did not order (ADR 0070).
  SELECT 'certificate-found:' || md5(concat_ws('/', c.organization_id, one->>'key')), 'certificate-found', c.organization_id,
         'certificates-of:' || md5(c.organization_id), NULL, FALSE, NULL, NULL
    FROM door_certificates c JOIN organizations o ON o.id = c.organization_id
         CROSS JOIN jsonb_array_elements(c.strange_certificates) one
   WHERE c.watch_lists AND (one->>'until')::timestamptz > NOW()
  UNION ALL
  SELECT 'administrator:' || m.id || ':' || (EXTRACT(EPOCH FROM GREATEST(m.authority_since, u.authority_since)) * 1000000)::bigint,
         'administrator', m.organization_id, 'administrators-of:' || md5(m.organization_id), u.id, FALSE, 'person:' || u.id, NULL
    FROM memberships m JOIN users u ON u.id = m.user_id
   WHERE m.role IN ('owner', 'admin') AND u.role <> 'super-admin' AND u.status = 'active'
     AND GREATEST(m.authority_since, u.authority_since) > NOW() - INTERVAL '${AUTHORITY_HOURS} hours'
  UNION ALL
  -- The disk of this server (ServerDisk.js), for whoever runs the platform.
  SELECT 'server-disk:' || d.level || ':' || EXTRACT(EPOCH FROM d.since)::bigint, 'server-disk', '${DEFAULT_ORG}',
         'the-server', NULL, TRUE, NULL, NULL
    FROM server_disk d WHERE d.level <> 'fine' AND d.measured_at > NOW() - INTERVAL '10 minutes'
  UNION ALL
  -- The switch of the platform erases everything soon (ADR 0081): told with a quarter of its time left, or a week, and then
  -- once a day.
  SELECT 'erase-soon:' || FLOOR(EXTRACT(EPOCH FROM d.next_deadline_at - NOW()) / 86400)::int || ':'
           || EXTRACT(EPOCH FROM d.last_heartbeat_at)::bigint, 'erase-soon', '${DEFAULT_ORG}', NULL, NULL, TRUE, NULL, NULL
    FROM dead_man_switch d WHERE ${ERASING_SOON}
  UNION ALL
  -- A person's own switch runs out soon (ADR 0101): once between two check-ins, to that person alone. The words say nothing
  -- of what it does: an alert shows on a locked screen.
  SELECT 'confirm:' || md5(u.id) || ':' || (EXTRACT(EPOCH FROM d.last_heartbeat_at) * 1000000)::bigint, 'confirm',
         COALESCE(u.organization_id, '${DEFAULT_ORG}'), 'confirm-of:' || md5(u.id), u.id, FALSE, NULL, NULL
    FROM dead_man_switch d JOIN users u ON u.id = d.user_id AND u.status = 'active'
   WHERE d.switch_tier = 'personal_user' AND d.status = 'active' AND d.next_deadline_at < NOW() + ${CONFIRM_SOON}
     AND d.updated_at BETWEEN NOW() - INTERVAL '5 minutes' AND NOW() + INTERVAL '5 minutes'
  UNION ALL
  -- Somebody set it, changed it or turned it off. Also whoever did it is told: it may be another person with their password.
  SELECT 'erase-changed:' || a.id, CASE a.event_type WHEN 'NUKE_SWITCH_OFF' THEN 'erase-off' ELSE 'erase-set' END,
         '${DEFAULT_ORG}', NULL, NULL, TRUE, NULL, NULL
    FROM audit_events a
   WHERE a.event_type IN ('NUKE_SWITCH_SET', 'NUKE_SWITCH_OFF') AND a.created_at > NOW() - INTERVAL '1 day'
  UNION ALL
  -- A change of a role went against a policy test, or was held back by one while nobody was at the page (ADR 0106).
  SELECT 'role-tests:' || a.id, 'role-tests', a.organization_id, 'role-tests-of:' || md5(a.organization_id), NULL, FALSE,
         CASE WHEN a.target_id IS NULL THEN NULL ELSE 'person:' || a.target_id END, NULL
    FROM audit_events a
   WHERE a.event_type IN ('ACCESS_TESTS_FAILED', 'ROLE_NOT_GIVEN') AND a.created_at > NOW() - INTERVAL '1 day'
     -- Not of one that was erased and began again since.
     AND a.created_at > (SELECT o.created_at FROM organizations o WHERE o.id = a.organization_id)
  UNION ALL
  -- This server was off (ServerStops.js). Told once the devices had time to come back, so that it can say whether they did;
  -- at once when the administrators know from the watch that it did not answer (ADR 0085), and wait for this.
  SELECT CASE WHEN o.seen_by IS NULL THEN 'server-off' ELSE 'server-away' END || ':' || EXTRACT(EPOCH FROM o.stopped_at)::bigint,
         CASE WHEN o.seen_by IS NULL THEN 'server-off' ELSE 'server-away' END, '${DEFAULT_ORG}', NULL, NULL, TRUE, NULL, NULL
    FROM server_stops o WHERE ($1 OR o.told_outside) AND o.back_at > NOW() - INTERVAL '1 day'
  UNION ALL
  SELECT 'administrator:' || u.id || ':' || (EXTRACT(EPOCH FROM u.authority_since) * 1000000)::bigint,
         'administrator', '${DEFAULT_ORG}', 'administrators-of-the-platform', u.id, TRUE, 'person:' || u.id, NULL
    FROM users u
   WHERE u.role = 'super-admin' AND u.status = 'active'
     AND u.authority_since > NOW() - INTERVAL '${AUTHORITY_HOURS} hours'
  UNION ALL
  SELECT 'password:' || u.id || ':' || (EXTRACT(EPOCH FROM u.password_set_by_other_at) * 1000000)::bigint,
         'password', COALESCE(u.organization_id, '${DEFAULT_ORG}'), 'password-of:' || md5(u.id), u.id, FALSE, NULL, NULL
    FROM users u
   WHERE u.status = 'active' AND u.password_set_by_other_at > NOW() - INTERVAL '${AUTHORITY_HOURS} hours'
  UNION ALL
  -- A device got the way to the others of its person (ADR 0088). An administrator may have done it too.
  SELECT 'own-device:' || o.node_id || ':' || (EXTRACT(EPOCH FROM o.confirmed_at) * 1000000)::bigint, 'own-device',
         COALESCE(n.organization_id, '${DEFAULT_ORG}'), 'own-devices-of:' || md5(o.user_id), o.user_id, FALSE, 'device:' || n.id, n.id
    FROM own_devices o JOIN nodes n ON n.id = o.node_id
   WHERE o.confirmed_at > NOW() - INTERVAL '${AUTHORITY_HOURS} hours'
  UNION ALL
  -- Their account can be entered from the shared sign-in now. A new password here does not end that.
  SELECT 'connected:' || md5(u.id) || ':' || (EXTRACT(EPOCH FROM u.oidc_linked_at) * 1000000)::bigint, 'connected',
         COALESCE(u.organization_id, '${DEFAULT_ORG}'), 'connected-of:' || md5(u.id), u.id, FALSE, NULL, NULL
    FROM users u
   WHERE u.status = 'active' AND u.oidc_sub IS NOT NULL AND u.oidc_linked_at > NOW() - INTERVAL '${AUTHORITY_HOURS} hours'
  UNION ALL
  -- And with a new passkey (ADR 0099).
  SELECT 'passkey:' || p.id, 'passkey', COALESCE(u.organization_id, '${DEFAULT_ORG}'), 'passkeys-of:' || md5(u.id), u.id, FALSE,
         NULL, NULL
    FROM passkeys p JOIN users u ON u.id = p.user_id
   WHERE u.status = 'active' AND p.created_at > NOW() - INTERVAL '${AUTHORITY_HOURS} hours'
  UNION ALL
  -- And may be asked of the bot in Telegram (ADR 0103).
  SELECT 'commands:' || md5(c.user_id) || ':' || (EXTRACT(EPOCH FROM c.created_at) * 1000000)::bigint, 'commands', c.organization_id,
         'commands-of:' || md5(c.user_id), c.user_id, FALSE, NULL, NULL
    FROM bot_commands c
   WHERE c.created_at > NOW() - INTERVAL '${AUTHORITY_HOURS} hours'`;

/** What waits for $1 in OPEN: after a start it takes a while to be known, and is not over because of that. */
const LATE = "'(silent|keys-silent|server-off|server-away|confirm)%'";

/**
 * Whoever may act on them, now: a browser added by somebody who no longer may hears nothing. The membership says it,
 * as in DevicePersonService: users.organization_id stays when a member is removed.
 */
const MAY_HEAR = `u.status = 'active' AND u.role IN ('super-admin', 'admin')
  AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = b.organization_id)
       OR (b.organization_id = '${DEFAULT_ORG}' AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)
           AND (u.organization_id IS NULL OR (u.role = 'super-admin' AND u.organization_id = '${DEFAULT_ORG}'))))`;

/** Of a new administrator every other one is told, also who runs an organisation and has no role on the platform. */
const RUNS_IT = `(${MAY_HEAR}) OR (u.status = 'active' AND EXISTS (SELECT 1 FROM memberships m
  WHERE m.user_id = u.id AND m.organization_id = b.organization_id AND m.role IN ('owner', 'admin')))`;

/** News for the one it is about, and for nobody else. */
const TO_THEMSELVES = ['password', 'own-device', 'connected', 'passkey', 'commands', 'confirm'];

/** Whether somebody is told of it: `user_id` and the organization they hear of, whether they run the platform, and MAY_HEAR. */
const concerns = (browser, f) => {
  if (TO_THEMSELVES.includes(f.kind)) return f.about === browser.user_id;
  if (f.about === browser.user_id) return false;
  if (f.kind.startsWith('erase-') || f.kind.startsWith('server-')) return browser.on_platform;
  // Who runs the platform hears of every organisation's: in one of a single person nobody else could.
  if (f.kind === 'administrator' && browser.on_platform) return true;
  if (f.platform) return false;
  return f.organization_id === browser.organization_id && (browser.acts || f.kind === 'administrator');
};

/** The server is back: what the watch said before is over. */
const BACK = ['server-off', 'server-away'];

let push = WebPush.send;
let retriesOf = RETRY_MS;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/** This server's identity, made the first time it is needed. A browser subscribes to its public half. */
async function identity() {
  const pool = getPgPool();
  const read = async () => (await pool.query('SELECT public_key, private_key FROM push_identity')).rows[0];
  let row = await read();
  if (!row) {
    const made = WebPush.newIdentity();
    await pool.query(
      'INSERT INTO push_identity (public_key, private_key) VALUES ($1, $2) ON CONFLICT (only_row) DO NOTHING',
      [made.publicKey, CryptoShreddingService.wrapDEK(Buffer.from(made.privateKey), SEALED_FOR)]
    );
    row = await read();
  }
  return { publicKey: row.public_key, privateKey: row.private_key };
}

/** The identity with its private half open. Sealed with a retiring key of the server, it is sealed again with the new. */
async function openIdentity() {
  const { publicKey, privateKey: sealed } = await identity();
  const { dek: opened, current } = CryptoShreddingService.unwrapDEK(sealed, SEALED_FOR);
  if (!current) {
    await getPgPool().query('UPDATE push_identity SET private_key = $1 WHERE private_key = $2', [
      CryptoShreddingService.wrapDEK(opened, SEALED_FOR),
      sealed
    ]);
  }
  return { publicKey, privateKey: opened.toString() };
}

const hashOf = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex');

/** What the page shows somebody: the key to subscribe with, and their own browsers of every organisation, also when they may hear nothing more. */
async function overview(userId) {
  const { rows } = await getPgPool().query(
    `SELECT id, way, label, created_at, sent_at, failed_at, endpoint_hash FROM alert_browsers
      WHERE user_id = $1 ORDER BY created_at`,
    [userId]
  );
  return { public_key: (await identity()).publicKey, browsers: rows };
}

/** Whether an alert of an organisation reaches somebody, and on a phone: one that is turned on and got the last one. */
async function anybodyHears(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT COUNT(*) > 0 AS anybody, COALESCE(bool_or(b.way = 'telegram' OR b.label ~ '(iPhone|iPad|Android)'), FALSE) AS phone
       FROM alert_browsers b JOIN users u ON u.id = b.user_id
      WHERE b.organization_id = $1 AND b.failed_at IS NULL AND (${RUNS_IT})`,
    [organizationId]
  );
  return rows[0];
}

/** When the switch of the platform erases everything, once that is near enough to be told; null before. */
async function erasesSoonAt() {
  const { rows } = await getPgPool().query(`SELECT d.next_deadline_at FROM dead_man_switch d WHERE ${ERASING_SOON}`);
  return rows[0]?.next_deadline_at ?? null;
}

/** Whether what concerns the whole server reaches somebody who runs it, by any way or by this one. */
async function platformHears(way = null) {
  const { rowCount } = await getPgPool().query(
    `SELECT 1 FROM alert_browsers b JOIN users u ON u.id = b.user_id
      WHERE b.failed_at IS NULL AND ($1::text IS NULL OR b.way = $1) AND u.role = 'super-admin' AND (${RUNS_IT}) LIMIT 1`,
    [way]
  );
  return rowCount === 1;
}

/** Whether what concerns this person alone reaches them, by any way. */
async function personHears(userId) {
  const { rowCount } = await getPgPool().query(
    `SELECT 1 FROM alert_browsers b JOIN users u ON u.id = b.user_id
      WHERE b.failed_at IS NULL AND b.user_id = $1 AND (${RUNS_IT}) LIMIT 1`,
    [userId]
  );
  return rowCount === 1;
}

/** Whether an account may be told what waits in an organisation. */
async function mayHear(userId, organizationId) {
  const { rowCount } = await getPgPool().query(
    `SELECT 1 FROM users u, (SELECT $2::text AS organization_id) b WHERE u.id = $1 AND (${RUNS_IT})`,
    [userId, organizationId]
  );
  return rowCount === 1;
}

/**
 * Tells this browser from now on, or this chat (ADR 0086). One that belonged to another account changes hands: it is the same
 * screen.
 */
async function addBrowser(userId, organizationId, subscription, { label, language, way = 'browser' }) {
  const pool = getPgPool();
  const hash = hashOf(subscription.endpoint);
  const { rows } = await pool.query(
    `INSERT INTO alert_browsers (id, organization_id, user_id, endpoint_hash, subscription, label, language, way)
     SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text
      -- A chat takes the place of the one before (keepOneChat).
      WHERE (SELECT COUNT(*) FROM alert_browsers WHERE user_id = $3 AND endpoint_hash <> $4
                AND NOT (way = 'telegram' AND $8 = 'telegram')) < ${MAX_BROWSERS}
     ON CONFLICT (endpoint_hash) DO UPDATE SET organization_id = $2, user_id = $3, subscription = $5, label = $6,
       language = $7, failed_at = NULL
     RETURNING id, sent_at IS NULL AS untold`,
    [
      `alr-${crypto.randomUUID()}`,
      organizationId,
      userId,
      hash,
      await CryptoShreddingService.sealForOrg(organizationId, JSON.stringify(subscription)),
      label,
      language,
      way
    ]
  );
  if (rows.length === 0) return null;
  // From here on every sweep finds this browser. Text, because a Date has no microseconds.
  const { rows: clock } = await pool.query('SELECT clock_timestamp()::text AS since');
  return { ...rows[0], ...clock[0] };
}

/** Somebody has one chat: who links another one means that instead. */
const keepOneChat = (userId, id) =>
  getPgPool().query("DELETE FROM alert_browsers WHERE user_id = $1 AND way = 'telegram' AND id <> $2", [userId, id]);

/** By its id, or by the hash of its address: that is what a browser knows of itself when somebody signs out in it. */
async function removeBrowser(userId, id) {
  const { rowCount } = await getPgPool().query(
    'DELETE FROM alert_browsers WHERE (id = $1 OR endpoint_hash = $1) AND user_id = $2',
    [id, userId]
  );
  return rowCount === 1;
}

/** One message to one browser, and what became of it. */
async function tell(browser, message, server, retries = retriesOf) {
  const pool = getPgPool();
  let outcome = 'failed';
  try {
    const subscription = JSON.parse(
      await CryptoShreddingService.openForOrg(browser.organization_id, browser.subscription)
    );
    const topic = BACK.includes(message.kind) ? WebPush.SERVER_TOPIC : undefined;
    for (const ms of retries) {
      if (ms) await wait(ms);
      outcome =
        browser.way === 'telegram'
          ? await TelegramBot.tell(subscription, message, browser.language)
          : await push(subscription, { ...message, language: browser.language }, server, { topic });
      if (outcome !== 'failed') break;
    }
  } catch (err) {
    logger.warn(`[ALERTS] ${browser.id} cannot be told: ${err.message}`);
  }
  if (outcome === 'gone') await pool.query('DELETE FROM alert_browsers WHERE id = $1', [browser.id]);
  else {
    const column = outcome === 'sent' ? 'sent_at = NOW(), failed_at = NULL' : 'failed_at = NOW()';
    await pool.query(`UPDATE alert_browsers SET ${column} WHERE id = $1`, [browser.id]);
  }
  return outcome;
}

/** A trial on one of their own browsers, to see that it arrives. */
async function trial(userId, id) {
  const { rows } = await getPgPool().query(
    `SELECT b.* FROM alert_browsers b JOIN users u ON u.id = b.user_id WHERE b.id = $1 AND b.user_id = $2 AND (${RUNS_IT})`,
    [id, userId]
  );
  if (rows.length === 0) return null;
  return tell(rows[0], { kind: 'trial' }, await openIdentity(), [0]);
}

/**
 * Tells what is new. Safe from every instance at once: the one that writes the row of a subject is the one that tells
 * it. What a stop of the server cut off is told once more, and what the push service did not take is tried for an hour; the
 * console shows its reason meanwhile.
 */
async function sweep({ settled: known = true } = {}) {
  const pool = getPgPool();
  // Opened before anything is marked as told: without the key nobody could be.
  const anybody = await pool.query('SELECT 1 FROM alert_browsers LIMIT 1');
  const server = anybody.rowCount > 0 ? await openIdentity() : null;
  const { rows: fresh } = await pool.query(
    `WITH open AS (${OPEN}),
          ended AS (UPDATE alerts_told a SET ended_at = NOW()
                     WHERE a.ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM open WHERE open.subject = a.subject)
                       -- What takes a while to be known after a start is not over because of that.
                       AND ($1 OR a.subject NOT SIMILAR TO ${LATE})),
          forgotten AS (DELETE FROM alerts_told a
                         WHERE a.ended_at IS NOT NULL AND a.told_at < NOW() - INTERVAL '${QUIET_MINUTES} minutes'
                           AND NOT EXISTS (SELECT 1 FROM open WHERE open.subject = a.subject)
                           AND ($1 OR a.subject NOT SIMILAR TO ${LATE})),
          -- New, back after an end and not told within the hour, or not finished: cut off once, or refused.
          told AS (INSERT INTO alerts_told AS a (subject, organization_id, device)
                   SELECT subject, organization_id, device FROM open
                    -- What has to wait is told together, if it is still so then.
                    WHERE device IS NULL OR NOT EXISTS (
                      SELECT 1 FROM alerts_told r
                       WHERE r.device = open.device AND r.told_at > NOW() - INTERVAL '${CAUSE_MINUTES} minutes'
                         AND r.told_at <= NOW() -- a later one is from before the clock was set back
                         AND (r.finished_at IS NOT NULL OR r.subject <> open.subject))
                   ON CONFLICT (subject) DO UPDATE SET told_at = NOW(), ended_at = NULL, finished_at = NULL, reached = FALSE,
                       tries = CASE WHEN a.finished_at IS NULL THEN a.tries + 1 ELSE 1 END,
                       refused = CASE WHEN a.finished_at IS NULL THEN a.refused ELSE 0 END
                     -- Back after an end, or it reached nobody: once an hour.
                     WHERE ((a.ended_at IS NOT NULL OR (a.finished_at IS NOT NULL AND NOT a.reached))
                            AND a.told_at < NOW() - INTERVAL '${QUIET_MINUTES} minutes')
                        OR (a.finished_at IS NULL AND a.tries - a.refused < 2
                            AND a.told_at < NOW() - INTERVAL '${CUT_OFF_MINUTES} minutes')
                   RETURNING subject, tries)
     SELECT open.*, told.tries FROM open JOIN told USING (subject)`,
    [known, EXIT_ROLES]
  );
  if (fresh.length === 0) return 0;
  const { told, reached, unheard, hinted } = server
    ? await tellAll(fresh, server, { known })
    : { told: 0, reached: [], unheard: [], hinted: null };
  await pool.query(
    `UPDATE alerts_told SET refused = refused + (subject = ANY($2))::int, reached = reached OR subject = ANY($3),
            finished_at = CASE WHEN subject = ANY($2) AND refused + 1 < ${MOST_REFUSED} THEN NULL ELSE NOW() END
      WHERE subject = ANY($1)`,
    [fresh.map((f) => f.subject), unheard, reached]
  );
  await hinted;
  return told;
}

/**
 * Tells a browser that was just turned on what is open already: until now nobody may have heard of it. What no sweep has
 * told yet is left to the next one, which tells this browser too, and so did those that began `since` it is there.
 */
async function catchUp(id, since) {
  const pool = getPgPool();
  const { rows: open } = await pool.query(
    `SELECT open.* FROM (${OPEN}) open JOIN alerts_told a USING (subject)
      WHERE a.finished_at IS NOT NULL AND (a.told_at < $3 OR NOT a.reached)`,
    [settled(), EXIT_ROLES, since]
  );
  if (open.length === 0) return;
  const { reached, hinted } = await tellAll(open, await openIdentity(), { only: id, known: settled() });
  await pool.query('UPDATE alerts_told SET reached = TRUE WHERE subject = ANY($1)', [reached]);
  await hinted;
}

/**
 * Tells everybody who may hear it, or one browser of theirs: one message for each kind. Answers with how many messages were
 * delivered, which subjects reached somebody, and which were sent and reached no one.
 */
async function tellAll(fresh, server, { only = null, known }) {
  const { rows: browsers } = await getPgPool().query(
    `SELECT b.*, u.role = 'super-admin' AS on_platform, (${MAY_HEAR}) AS acts
       FROM alert_browsers b JOIN users u ON u.id = b.user_id WHERE ($1::text IS NULL OR b.id = $1) AND (${RUNS_IT})`,
    [only]
  );
  const off = fresh.some((f) => BACK.includes(f.kind)) ? await require('./ServerStops').last() : null;
  // Also what was told before the server went off, or this is a second try: only what is silent now says whether all is back.
  const silent = off
    ? (await getPgPool().query(`SELECT * FROM (${OPEN}) open WHERE kind LIKE 'silent%'`, [true, EXIT_ROLES])).rows
    : [];
  // Beside the alert itself, once for all that is new: whatever becomes of it, the first bot is the one that counts (ADR 0100).
  const hints = [];
  const outcomes = await Promise.all(
    browsers.flatMap(({ on_platform, acts, ...browser }) => {
      const mine = fresh.filter((f) => concerns({ ...browser, on_platform, acts }, f));
      if (browser.way === 'telegram' && mine.some((f) => !(f.tries > 1))) {
        hints.push(
          TelegramBot.hint(browser.user_id).catch((err) =>
            logger.warn(`[ALERTS] ${browser.id} was not told a second time: ${err.message}`)
          )
        );
      }
      // One message after the server was off, not one more for each thing that did not come back.
      const wasOff = off && mine.find((f) => BACK.includes(f.kind))?.kind;
      const kinds = Map.groupBy(mine, (f) =>
        wasOff && (f.kind.startsWith('silent') || BACK.includes(f.kind)) ? wasOff : f.kind
      );
      return [...kinds].map(async ([kind, of]) => {
        const away = silent.filter((f) => concerns({ ...browser, on_platform, acts }, f)).length;
        const message =
          kind === wasOff
            ? {
                kind: off.seen_by ? 'server-away' : 'server-off',
                count: 1,
                from: off.stopped_at,
                to: off.back_at,
                // Before the devices had their time nobody knows.
                ...(known && { away })
              }
            : { kind, count: of.length };
        return { subjects: of.map((f) => f.subject), outcome: await tell(browser, message, server) };
      });
    })
  );
  const ended = (outcome) => outcomes.filter((o) => o.outcome === outcome);
  const about = (list) => [...new Set(list.flatMap((o) => o.subjects))];
  const reached = about(ended('sent'));
  return {
    told: ended('sent').length,
    reached,
    unheard: about(ended('failed')).filter((s) => !reached.includes(s)),
    // For after the caller has written down who was reached: a slow second bot must not have it told again after a stop.
    hinted: Promise.all(hints)
  };
}

let timer = null;
/** When this server found that it had been off, or its database: the time of the process alone does not show that. */
let foundOff = -Infinity;
const settleAgain = () => {
  foundOff = performance.now();
};
/** After a stop of the server every device looks silent until it has reported again. */
const settled = () => Math.min(steadyMs(), performance.now() - foundOff) > SILENT_MINUTES * 60_000;

/**
 * Whether the database was away, or this server, and nobody has looked at how long yet, or another instance found it.
 * Devices could not report meanwhile, and after this they need their time. services/ServerStops.js writes both down.
 */
async function backLately() {
  const { rows } = await getPgPool().query(
    `SELECT EXISTS (SELECT 1 FROM server_alive WHERE seen_at < NOW() - INTERVAL '3 minutes')
         OR EXISTS (SELECT 1 FROM server_stops WHERE back_at > NOW() - INTERVAL '${SILENT_MINUTES} minutes') AS lately`
  );
  return rows[0].lately;
}

/** Whether a silent device is silent, and not only this server lately back. */
const silenceIsKnown = async () => settled() && !(await backLately());

function startSweeper(intervalMs = 10_000) {
  if (timer || !isPostgres()) return;
  let running = false;
  let writtenDown = -Infinity;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const known = await silenceIsKnown();
      await sweep({ settled: known }).catch((err) =>
        logger.warn(`[ALERTS] looking for what to tell failed: ${err.message}`)
      );
      // By itself: an alert is never lost because it could not be written down.
      if (performance.now() - writtenDown < 55_000) return;
      writtenDown = performance.now();
      await require('./AlertLog').keep({ settled: known });
    } catch (err) {
      logger.warn(`[ALERTS] what was told could not be written down: ${err.message}`);
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
}

module.exports = {
  LATE,
  MAY_HEAR,
  RUNS_IT,
  concerns,
  visible,
  LANGUAGES,
  SILENT_MINUTES,
  settleAgain,
  backLately,
  silenceIsKnown,
  OPEN,
  SILENT_DEVICE,
  CLOSED_PAGE,
  EXIT_ROLES,
  openIdentity,
  overview,
  mayHear,
  addBrowser,
  anybodyHears,
  platformHears,
  personHears,
  erasesSoonAt,
  catchUp,
  keepOneChat,
  removeBrowser,
  trial,
  sweep,
  startSweeper,
  /** For tests: what takes the place of the push services. */
  setPush: (send) => {
    push = send || WebPush.send;
  },
  setRetries: (retries) => {
    retriesOf = retries || RETRY_MS;
  }
};

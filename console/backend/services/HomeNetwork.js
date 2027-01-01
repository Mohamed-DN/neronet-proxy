/**
 * Things of the home network (ADR 0058): a printer or a camera that runs no NeroNet is a service of a device beside
 * it, whose port leads there (pkg/meshnode/lanshare.go). Who may use it is the list of the service (ADR 0053).
 *
 * Which networks a device may open is said on the device itself, and it refuses everything else.
 */
const net = require('net');
const { getPgPool, isPostgres } = require('../db/index');

/** What a device that can open its network reports at registration. */
const CAPABILITY = 'lan-share-v1';
/** What a device reports that can also wake a computer there (ADR 0073). */
const WAKE_CAPABILITY = 'lan-wake-v1';
/** And wakes one when it is told to, with no visitor there (ADR 0084). */
const WAKE_NOW_CAPABILITY = 'lan-wake-now-v1';
const MAX_PER_DEVICE = 64; // the node opens no more
const MAX_NETWORKS = 16;
const STATES = ['answers', 'no_answer', 'port_in_use', 'not_offered'];
const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
// Where the search for a free port starts when the usual one is taken. Below the ports Linux uses for its own calls.
const FIRST_SPARE_PORT = 20000;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const contains = (cidr, address) => require('./AclEngine').cidrContains(cidr, address);

/** Whether a network has this address for one thing: the first and the last of a network stand for all of it. */
function hasPlaceFor(network, address) {
  if (!contains(network, address)) return false;
  const size = 2 ** (32 - Number(network.split('/')[1]));
  const place = address.split('.').reduce((n, part) => n * 256 + Number(part), 0) % size;
  return size <= 2 || (place !== 0 && place !== size - 1);
}

/** The networks of a registration that are private ones, in the form the console shows them. */
function networksOf(capability = {}) {
  if (!Array.isArray(capability.capabilities) || !capability.capabilities.includes(CAPABILITY)) return [];
  const given = Array.isArray(capability.lan_networks) ? capability.lan_networks : [];
  const good = given.filter((cidr) => {
    const [address, bits, ...rest] = String(cidr).split('/');
    if (rest.length > 0 || !net.isIPv4(address) || !/^\d{1,2}$/.test(bits || '') || Number(bits) > 32) return false;
    return PRIVATE.some((block) => contains(block, address) && Number(bits) >= Number(block.split('/')[1]));
  });
  return [...new Set(good)].sort().slice(0, MAX_NETWORKS);
}

const portOfDeviceTaken = (client, nodeId, port, exceptService) =>
  client
    .query(
      `SELECT 1 FROM services WHERE node_id = $1 AND port = $2 AND protocol = 'TCP' AND id <> $3
       UNION ALL SELECT 1 FROM decoys WHERE node_id = $1 AND port = $2`,
      [nodeId, port, exceptService]
    )
    .then(({ rows }) => rows.length > 0);

/**
 * Checks that the device may open the thing, and answers with the port of the device that leads there: the one given,
 * else the thing's own, else a free one, never `not_port`. The caller holds the row of the device.
 */
async function place(
  client,
  { id = '', node_id: nodeId, lan_host: host, lan_port: lanPort, port, not_port: notPort = 0 }
) {
  const { rows } = await client.query('SELECT lan_networks FROM nodes WHERE id = $1', [nodeId]);
  const networks = rows[0]?.lan_networks || [];
  if (networks.length === 0) throw refuse(409, 'no_home_network', 'this device does not open its home network');
  if (!networks.some((network) => hasPlaceFor(network, host))) {
    // Whoever chooses the address has to know what the computer itself was told to allow.
    throw Object.assign(refuse(400, 'outside_home_network', `this address is not in ${networks.join(', ')}`), {
      networks
    });
  }
  const count = await client.query(
    'SELECT COUNT(*)::int AS n FROM services WHERE node_id = $1 AND lan_host IS NOT NULL AND id <> $2',
    [nodeId, id]
  );
  if (count.rows[0].n >= MAX_PER_DEVICE) {
    throw refuse(409, 'too_many_services', `at most ${MAX_PER_DEVICE} things behind one device`);
  }
  if (port) return port;
  if (lanPort !== notPort && !(await portOfDeviceTaken(client, nodeId, lanPort, id))) return lanPort;
  let spare = Math.max(FIRST_SPARE_PORT, notPort + 1);
  while (await portOfDeviceTaken(client, nodeId, spare, id)) spare++;
  return spare;
}

/** What a device has to open, for its network map. */
async function sharesOf(node) {
  if (!isPostgres() || !Array.isArray(node.node_capabilities) || !node.node_capabilities.includes(CAPABILITY)) {
    return [];
  }
  const { rows } = await getPgPool().query(
    `SELECT port, lan_host AS host, lan_port AS host_port, wake FROM services
      WHERE node_id = $1 AND lan_host IS NOT NULL ORDER BY port LIMIT ${MAX_PER_DEVICE}`,
    [node.id]
  );
  const wakes = node.node_capabilities.includes(WAKE_CAPABILITY);
  return rows.map(({ wake, ...share }) => ({ ...share, ...(wake && wakes ? { wake } : {}) }));
}

/** Keeps what a device says about the things it opens. Believed only about its own. */
async function record(nodeId, states) {
  const known = states.filter((s) => STATES.includes(s.state));
  if (known.length === 0) return;
  await getPgPool().query(
    `UPDATE services s SET lan_state = said.state, lan_wakes = said.wakes
       FROM unnest($2::int[], $3::text[], $4::boolean[]) AS said(port, state, wakes)
      WHERE s.node_id = $1 AND s.lan_host IS NOT NULL AND s.port = said.port
        AND (s.lan_state, s.lan_wakes) IS DISTINCT FROM (said.state, said.wakes)`,
    [nodeId, known.map((s) => s.port), known.map((s) => s.state), known.map((s) => s.wakes === true)]
  );
}

module.exports = {
  CAPABILITY,
  WAKE_CAPABILITY,
  WAKE_NOW_CAPABILITY,
  hasPlaceFor,
  networksOf,
  place,
  sharesOf,
  record
};

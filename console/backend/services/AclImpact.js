/**
 * What a change to the access rules would do, before it is saved.
 *
 * A rule names addresses and ports; what an administrator needs to know is which device
 * stops reaching which. The first ACCEPT rule on an open network blocks everything no rule
 * names (AclEngine.opensByDefault), and nothing on the page said whom that would cut off.
 *
 * For every ordered pair of devices this compares what may be opened now with what could be
 * opened after the change, per protocol and port, by the order pkg/acl applies: the first
 * rule that matches decides. Nothing is written.
 */
const { getPgPool } = require('../db/index');
const AclEngine = require('./AclEngine');

const PROTOCOLS = ['TCP', 'UDP', 'ICMP'];
const LAST_PORT = 65535;
/** Above this the answer is a refusal to guess, not a page of forty thousand pairs. */
const MAX_DEVICES = 200;
const MAX_PAIRS = 300;
/** This process also answers every node's heartbeat: how long to work before letting the others in, and in all. */
const SLICE_MS = 15;
const BUDGET_MS = 4000;

/** Rules with everything about them worked out once, for the addresses given. */
const prepare = (rules, matching) => rules.map((rule) => prepareRule(rule, matching));

function prepareRule(rule, matching) {
  return {
    protocol: String(rule.protocol || 'ALL').toUpperCase(),
    ...AclEngine.portRangeOf(rule),
    accepts: String(rule.action).toUpperCase() === 'ACCEPT',
    sources: matching(rule.source_cidr),
    destinations: matching(rule.destination_cidr)
  };
}

/** Which of the addresses a CIDR holds, each CIDR worked out once. */
function matcher(addresses) {
  const known = new Map();
  return (cidr) => {
    if (!known.has(cidr)) {
      known.set(cidr, new Set(addresses.filter((address) => AclEngine.cidrContains(cidr, address))));
    }
    return known.get(cidr);
  };
}

/**
 * Work in slices: `rest()` lets the rest of the server in when a slice is over, and answers why
 * to stop ('cancelled' or 'too_complex'), or null to go on.
 */
function pacer(budgetMs, cancelled) {
  let worked = 0;
  let since = performance.now();
  return {
    due: () => performance.now() - since >= SLICE_MS,
    async rest() {
      worked += performance.now() - since;
      if (worked >= budgetMs) return 'too_complex';
      await new Promise((resolve) => setImmediate(resolve));
      since = performance.now();
      return cancelled() ? 'cancelled' : null;
    }
  };
}

/**
 * How prepared `rules` (in evaluation order) judge what `src` sends to `dst` for one protocol: the
 * port ranges a rule accepts, or the default does, and those a DROP rule blocks by name.
 * ICMP has no ports; the filter judges it as port 0, so it is the single range 0 to 0.
 */
function judge(rules, openByDefault, src, dst, protocol) {
  let undecided = [{ start: 0, end: protocol === 'ICMP' ? 0 : LAST_PORT }];
  const open = [];
  const dropped = [];
  for (const rule of rules) {
    if (undecided.length === 0) break;
    if (rule.protocol !== 'ALL' && rule.protocol !== protocol) continue;
    if (!rule.sources.has(src) || !rule.destinations.has(dst)) continue;
    const { start, end, accepts } = rule;
    const left = [];
    for (const range of undecided) {
      const from = Math.max(range.start, start);
      const to = Math.min(range.end, end);
      if (from > to) {
        left.push(range);
        continue;
      }
      (accepts ? open : dropped).push({ start: from, end: to });
      if (range.start < from) left.push({ start: range.start, end: from - 1 });
      if (to < range.end) left.push({ start: to + 1, end: range.end });
    }
    undecided = left;
  }
  if (openByDefault) open.push(...undecided);
  return { open: merge(open), dropped: merge(dropped) };
}

/** Client ports every system picks from: Linux 32768 to 60999, Windows and macOS from 49152. */
const CLIENT_PORTS = { start: 49152, end: 60999 };

/**
 * The port ranges on which `src` can open a connection to `dst` and be answered.
 *
 * An answer is let out past the default block, but not past a DROP that names it
 * (pkg/dataplane/aclfilter.go, Outbound). It goes to the caller's own port, so a rule that
 * blocks every port from `dst` to `src` also ends what `src` opens, and one that blocks a
 * single service does not.
 */
function reachable(rules, openByDefault, src, dst, protocol) {
  const answers = judge(rules, openByDefault, dst, src, protocol).dropped;
  const port = protocol === 'ICMP' ? { start: 0, end: 0 } : CLIENT_PORTS;
  if (answers.some((range) => range.start <= port.start && range.end >= port.end)) return [];
  return judge(rules, openByDefault, src, dst, protocol).open;
}

/** The same for rules as they are stored. */
const openRanges = (rules, openByDefault, src, dst, protocol) =>
  reachable(prepare(rules, matcher([src, dst])), openByDefault, src, dst, protocol);

function merge(ranges) {
  const out = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else out.push({ ...range });
  }
  return out;
}

/** The parts of `a` that `b` does not cover. Both sorted and merged. */
function subtract(a, b) {
  let rest = a;
  for (const cut of b) {
    rest = rest.flatMap((range) => {
      if (cut.end < range.start || cut.start > range.end) return [range];
      const parts = [];
      if (range.start < cut.start) parts.push({ start: range.start, end: cut.start - 1 });
      if (cut.end < range.end) parts.push({ start: cut.end + 1, end: range.end });
      return parts;
    });
  }
  return rest;
}

const isWhole = (protocol, ranges) =>
  ranges.length === 1 && ranges[0].start === 0 && ranges[0].end === (protocol === 'ICMP' ? 0 : LAST_PORT);

function levelOf(reach) {
  if (PROTOCOLS.every((p) => isWhole(p, reach[p]))) return 'all';
  return PROTOCOLS.some((p) => reach[p].length > 0) ? 'some' : 'none';
}

const flatten = (reach) => PROTOCOLS.flatMap((protocol) => reach[protocol].map((r) => ({ protocol, ...r })));

/** The devices rules can reach, with the sub-network each counts as being in. */
async function devicesOf(organizationId, accessTier) {
  const res = await getPgPool().query(
    `SELECT n.id, n.name, n.overlay_ipv4, COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default')) AS compartment
       FROM nodes n
       LEFT JOIN compartments c ON c.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default'))
      WHERE COALESCE(n.organization_id, 'org-default') = $1 AND n.is_quarantined = FALSE AND n.overlay_ipv4 IS NOT NULL
        AND ($2 OR COALESCE(c.is_hidden, FALSE) = FALSE)
      ORDER BY n.name ASC, n.id ASC`,
    [organizationId, accessTier === 'root']
  );
  return res.rows.map((r) => ({ ...r, overlay_ipv4: String(r.overlay_ipv4).split('/')[0] }));
}

async function connectedCompartments() {
  const res = await getPgPool().query(
    `SELECT src_compartment_id AS a, dst_compartment_id AS b FROM compartment_peerings WHERE policy = 'allow'`
  );
  const joined = new Set(res.rows.flatMap((r) => [`${r.a}|${r.b}`, `${r.b}|${r.a}`]));
  return (a, b) => a === b || joined.has(`${a}|${b}`);
}

/** What changes from `src` to `dst` between the two sides. */
function outcome(sides, src, dst) {
  const names = (rule, from, to) => rule.sources.has(from) && rule.destinations.has(to);
  const [was, will] = sides.map((side) => {
    const rules = side.rules.filter((rule) => names(rule, src, dst) || names(rule, dst, src));
    return Object.fromEntries(PROTOCOLS.map((p) => [p, reachable(rules, side.open, src, dst, p)]));
  });
  const lost = Object.fromEntries(PROTOCOLS.map((p) => [p, subtract(was[p], will[p])]));
  const gained = Object.fromEntries(PROTOCOLS.map((p) => [p, subtract(will[p], was[p])]));
  return {
    will,
    lost,
    gained,
    levelBefore: levelOf(was),
    levelAfter: levelOf(will),
    loses: levelOf(lost) !== 'none',
    gains: levelOf(gained) !== 'none'
  };
}

/**
 * before and after: { rules, defaultPolicy }, rules enabled only and in evaluation order.
 *
 * Answers { computed: false, reason: 'too_many_devices' or 'too_complex' } rather than a
 * partial figure, and null when `cancelled` says that nobody is waiting for the answer any more.
 */
async function compare({
  organizationId,
  accessTier = 'standard',
  before,
  after,
  cancelled = () => false,
  budgetMs = BUDGET_MS
}) {
  const devices = await devicesOf(organizationId, accessTier);
  if (devices.length > MAX_DEVICES) return { computed: false, reason: 'too_many_devices', devices: devices.length };
  const connected = await connectedCompartments();

  const addresses = devices.map((d) => d.overlay_ipv4);
  const pace = pacer(budgetMs, cancelled);
  const stopped = (why) => (why === 'cancelled' ? null : { computed: false, reason: why, devices: devices.length });
  const matching = matcher(addresses);
  const sides = [];
  for (const { rules, defaultPolicy } of [before, after]) {
    const prepared = [];
    for (const rule of rules) {
      const stop = pace.due() && (await pace.rest());
      if (stop) return stopped(stop);
      prepared.push(prepareRule(rule, matching));
    }
    sides.push({ rules: prepared, open: AclEngine.opensByDefault(rules, defaultPolicy) });
  }
  const everyRule = sides.flatMap((side) => side.rules);
  // The answer for a pair depends only on which rules name it, each way, and most pairs are
  // named by the same few: each such set is worked out once. One bit for each rule.
  const bitsOf = (end, address) => BigInt(`0b0${everyRule.map((rule) => (rule[end].has(address) ? 1 : 0)).join('')}`);
  const sends = new Map();
  const receives = new Map();
  for (const address of addresses) {
    const stop = pace.due() && (await pace.rest());
    if (stop) return stopped(stop);
    sends.set(address, bitsOf('sources', address));
    receives.set(address, bitsOf('destinations', address));
  }
  const naming = (src, dst) => (sends.get(src) & receives.get(dst)).toString(36);
  const known = new Map();
  const outcomeOf = (src, dst) => {
    const key = `${naming(src, dst)}|${naming(dst, src)}`;
    if (!known.has(key)) known.set(key, outcome(sides, src, dst));
    return known.get(key);
  };
  const view = (d) => ({ id: d.id, name: d.name, overlay_ipv4: d.overlay_ipv4 });

  const summary = { pairs: 0, losing: 0, gaining: 0, unchanged: 0, reachable_before: 0, reachable_after: 0 };
  const changes = [];
  for (const src of devices) {
    for (const dst of devices) {
      const stop = pace.due() && (await pace.rest());
      if (stop) return stopped(stop);
      if (src.id === dst.id || !connected(src.compartment, dst.compartment)) continue;
      const { will, lost, gained, levelBefore, levelAfter, loses, gains } = outcomeOf(
        src.overlay_ipv4,
        dst.overlay_ipv4
      );
      summary.pairs += 1;
      if (levelBefore !== 'none') summary.reachable_before += 1;
      if (levelAfter !== 'none') summary.reachable_after += 1;
      if (loses) summary.losing += 1;
      if (gains) summary.gaining += 1;
      if (!loses && !gains) {
        summary.unchanged += 1;
        continue;
      }
      changes.push({
        source: view(src),
        destination: view(dst),
        before: levelBefore,
        after: levelAfter,
        still_open: levelAfter === 'some' ? flatten(will) : [],
        lost: flatten(lost),
        gained: flatten(gained)
      });
    }
  }
  // What is cut matters most, and a complete cut more than a narrower opening.
  const weight = (c) => (c.lost.length > 0 ? (c.after === 'none' ? 0 : 1) : 2);
  changes.sort((a, b) => weight(a) - weight(b));
  return {
    computed: true,
    devices: devices.length,
    summary,
    changes: changes.slice(0, MAX_PAIRS),
    truncated: changes.length > MAX_PAIRS
  };
}

module.exports = { connectedCompartments, compare, openRanges, subtract };

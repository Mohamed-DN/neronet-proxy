const { PRODUCTS } = require('./products');

/**
 * Mesh names for profile devices (ADR 0034): the one place that knows the resolver's address,
 * which names a device may get, and whether the switch is on.
 */

/** The mesh resolver inside the profile gateway's userspace stack. */
const MESH_DNS = '100.100.100.100';

const OFF = new Set(['off', 'false', '0', 'no']);

/**
 * SOVEREIGN_MESH_DNS, read the way the gateway reads it: on unless it says off. When it is
 * off the gateway does not answer 100.100.100.100 for a device without an exit, so a profile
 * must not point at it.
 */
function meshDnsEnabled(env = process.env) {
  return !OFF.has(
    String(env.SOVEREIGN_MESH_DNS || '')
      .trim()
      .toLowerCase()
  );
}

/**
 * The suffix of an organisation's mesh names: its search domain, else its slug under
 * ".neronet", else "mesh". NetmapService and the profile answer must agree on it.
 */
function effectiveSearchDomain(searchDomain, orgSlug) {
  return searchDomain || (orgSlug ? `${orgSlug}.neronet` : 'mesh');
}

/** Endings that no public site has. .local is not one of them: devices ask each other for it and never this resolver. */
const PRIVATE_ENDING = /(^|\.)(internal|home\.arpa|neronet|mesh)$/;

/** Whether an ending is part of a public domain, whose names a public authority can vouch for. */
const isPublicEnding = (ending) => !PRIVATE_ENDING.test(ending);

/**
 * What an administrator wrote as the ending of the names, checked. The resolver answers for everything under it, so the
 * whole of darknero.com would hide the site and the mail of that name from every phone: of a public domain it takes a
 * part, such as casa.darknero.com. A public one could be anybody's, and their site would lead into the mesh: until the
 * owner of the name has proved it by a DNS record, only who runs the installation chooses one. `hosts` are the names the network needs from outside, which must stay out of it.
 */
function parseEnding(value, { hosts = [], mayUsePublic = false } = {}) {
  if (value === null || value === '') return null;
  const refuse = (code, message) => Object.assign(new Error(message), { status: 400, code });
  const ending =
    typeof value === 'string'
      ? value
          .trim()
          .toLowerCase()
          .replace(/^\.|\.$/g, '')
      : '';
  const labels = ending.split('.');
  if (
    ending.length > 180 ||
    !labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) ||
    /^\d+$/.test(labels.at(-1)) ||
    ['local', 'localhost'].includes(labels.at(-1))
  ) {
    throw refuse('invalid_ending', 'the ending is a domain such as casa.internal or casa.example.com');
  }
  if (labels.length < 3 && !PRIVATE_ENDING.test(ending)) {
    throw refuse('whole_domain', `use a part of the domain, such as casa.${ending}`);
  }
  if (!mayUsePublic && !PRIVATE_ENDING.test(ending)) {
    throw Object.assign(refuse('public_ending', 'only who runs the installation chooses a public domain'), {
      status: 403
    });
  }
  if (hosts.some((h) => covers(ending, h))) {
    throw refuse('ending_covers_server', `${ending} is needed to reach ${PRODUCTS.NeroNet} itself`);
  }
  return ending;
}

/** Whether the mesh would answer for a host of the outside, so that nobody in it could reach that host. */
const covers = (ending, host) => host === ending || host.endsWith(`.${ending}`);

const LABEL_MAX = 63;

/**
 * The DNS label of a device name: accents dropped, lowercase, every run of characters outside
 * a-z0-9 a hyphen, no hyphen at either end, at most 63 characters. Empty when nothing is left.
 * migrations/053_device_dns_names.sql computes the same string for existing rows; change both
 * together.
 */
function slugLabel(name) {
  if (!name) return '';
  return String(name)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, LABEL_MAX)
    .replace(/-$/, '');
}

/**
 * Names that computers ask for by themselves, with the ending of the network behind them: whoever had `wpad` would be
 * the proxy of every PC. One of only digits reads as part of an address.
 */
const isReservedLabel = (label) => ['wpad', 'isatap', 'localhost', 'local'].includes(label) || /^\d+$/.test(label);

/** The label with a collision suffix: n 1 is the bare label, n 2 gives "<label>-2". */
function labelWithSuffix(label, n) {
  if (n <= 1) return label;
  const suffix = `-${n}`;
  return `${label.slice(0, LABEL_MAX - suffix.length).replace(/-$/, '')}${suffix}`;
}

module.exports = {
  MESH_DNS,
  meshDnsEnabled,
  effectiveSearchDomain,
  isPublicEnding,
  parseEnding,
  covers,
  slugLabel,
  isReservedLabel,
  labelWithSuffix
};

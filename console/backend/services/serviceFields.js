/**
 * What a service and an access to it may say, for whoever asks: a page of the console or a program with a key (ADR 0108).
 */
const net = require('net');
const ServiceAccess = require('./ServiceAccess');
const ServiceNames = require('./ServiceNames');
const Telegram = require('./Telegram');
const { parseDeviceName } = require('../utils/deviceName');

const bad = (message, code = 'invalid_request') => Object.assign(new Error(message), { status: 400, code });

function textOf(value, field) {
  if (value === undefined || value === null) return '';
  // Control characters have no use in a sentence, and PostgreSQL refuses one of them.
  if (typeof value !== 'string' || value.length > 300 || /\p{Cc}/u.test(value)) {
    throw bad(`${field} must be at most 300 characters on one line`);
  }
  return value.trim();
}

/** What turns the direction of text, or is not seen, could make the line it stands in read otherwise. */
const ownWords = (value, field) =>
  textOf(value, field)
    .replace(/[\p{Bidi_Control}\u200b\u2060-\u2064\ufeff]/gu, '')
    .trim();

/** Whole minutes from the shortest access to `max`; null is no end, where that is allowed. */
function minutesOf(value, max, { endless = false } = {}) {
  if (endless && value === null) return null;
  if (Number.isInteger(value) && value >= ServiceAccess.MIN_MINUTES && value <= max) return value;
  throw bad(`minutes must be a whole number from ${ServiceAccess.MIN_MINUTES} to ${max}`, 'invalid_minutes');
}

const CHECKS = {
  name(value) {
    const name = parseDeviceName(value);
    if (!name) throw bad('name must be 1 to 64 visible characters, with a letter or a digit', 'invalid_name');
    return name;
  },
  description: (value) => textOf(value, 'description'),
  kind(value) {
    if (!ServiceAccess.KINDS.includes(value)) throw bad(`kind must be one of ${ServiceAccess.KINDS.join(', ')}`);
    return value;
  },
  protocol(value) {
    if (value !== 'TCP' && value !== 'UDP') throw bad('protocol must be TCP or UDP');
    return value;
  },
  port(value) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw bad('port must be a whole number from 1 to 65535', 'invalid_port');
    }
    return value;
  },
  dns_label: (value) => ServiceNames.parseLabel(value),
  lan_host(value) {
    if (typeof value !== 'string' || !net.isIPv4(value))
      throw bad('lan_host must be an IPv4 address', 'invalid_address');
    return value;
  },
  lan_port: (value) => CHECKS.port(value),
  lan_network(value) {
    if (typeof value !== 'string' || value.length > 18) throw bad('lan_network must be a network', 'invalid_network');
    return value;
  },
  // Judged with the network (WholeNetwork.parseNames).
  lan_names: (value) => value,
  requestable: (value) => yesOrNo(value, 'requestable'),
  // Phones may open it at the address it has at home (ADR 0067).
  home_address: (value) => yesOrNo(value, 'home_address'),
  // Woken when somebody opens it and it sleeps (ADR 0073).
  wake: (value) => yesOrNo(value, 'wake'),
  // The shared folder of a file service; empty takes it away. People paste what their computer shows.
  folder(value) {
    const parts = (typeof value === 'string' ? value : '?').trim().split(/[\\/]+/);
    const folder = parts.filter(Boolean).join('/');
    if (folder.length > 200 || /[:*?"<>|\p{Cc}]/u.test(folder) || parts.some((part) => /^\.{1,2}$/.test(part))) {
      throw bad('folder must be the name of a shared folder', 'invalid_folder');
    }
    return folder || null;
  },
  // Opened over https by the door of the device (ADR 0064).
  page: (value) => yesOrNo(value, 'page'),
  other_origins: (value) => yesOrNo(value, 'other_origins')
};

function yesOrNo(value, field) {
  if (typeof value !== 'boolean') throw bad(`${field} must be true or false`);
  return value;
}

const checked = (body, fields) => Object.fromEntries(fields.map((field) => [field, CHECKS[field](body[field])]));

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** On which days and from when to when an access holds, or null for always (ADR 0091). */
function hoursOf({ hours, time_zone: timeZone }) {
  if (hours === undefined || hours === null) return null;
  const { days, from, to } = hours;
  const some = Array.isArray(days) && days.length > 0 && new Set(days).size === days.length;
  if (
    !some ||
    !days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7) ||
    ![from, to].every((time) => typeof time === 'string' && CLOCK.test(time)) ||
    !Telegram.isTimeZone(timeZone)
  ) {
    throw bad('hours need days from 1 to 7, from and to as HH:MM, and a time_zone', 'invalid_hours');
  }
  return { days: [...days].sort(), from, to, time_zone: timeZone };
}

/** The pages have to know a time zone, and so has the database, whose clock decides. */
async function requireZones(all) {
  const zones = [...new Set(all.flatMap((hours) => (hours ? [hours.time_zone] : [])))];
  if (!(await ServiceAccess.knowsZones(zones))) throw bad('no such time_zone', 'invalid_hours');
}

/** Who is let in and until when. The end is always stated, so that an access without one is on purpose. */
function grantOf(value) {
  const { subject, id, minutes, answers } = value && typeof value === 'object' ? value : {};
  if (!['user', 'device', 'group', 'everyone'].includes(subject)) {
    throw bad('subject must be user, device, group or everyone');
  }
  if (subject !== 'everyone' && (typeof id !== 'string' || !id || id.length > 64)) throw bad('id is required');
  if (answers !== undefined && (typeof answers !== 'string' || !answers || answers.length > 64 || subject !== 'user')) {
    throw bad('answers must be the id of a request of the person who is let in');
  }
  return {
    subject,
    id,
    ...(answers && { answers }),
    minutes: minutesOf(minutes, ServiceAccess.MAX_MINUTES, { endless: true }),
    hours: hoursOf(value)
  };
}

/** Several at once. Nobody stands in it twice, which would leave open what counts, and a request has one answer. */
function grantsOf(list) {
  const seen = new Set();
  return list.map((value, at) => {
    try {
      const wanted = grantOf(value);
      const answers = wanted.answers && `answers ${wanted.answers}`;
      for (const key of [wanted.subject === 'everyone' ? 'everyone' : `${wanted.subject} ${wanted.id}`, answers].filter(
        Boolean
      )) {
        if (seen.has(key)) throw bad('the same one is in the list twice', 'twice_in_the_list');
        seen.add(key);
      }
      return wanted;
    } catch (err) {
      throw Object.assign(err, { at });
    }
  });
}

/** A new service and who may use it, from what was asked. */
function newServiceOf(asked) {
  const body = {
    description: '',
    kind: 'other',
    protocol: 'TCP',
    requestable: false,
    page: false,
    access: [],
    ...asked
  };
  if (typeof body.node_id !== 'string' || !body.node_id) throw bad('node_id is required');
  if (!Array.isArray(body.access) || body.access.length > ServiceAccess.MAX_GRANTS) {
    throw bad(`access must be a list of at most ${ServiceAccess.MAX_GRANTS}`);
  }
  const fields = {
    node_id: body.node_id,
    ...checked(body, ['name', 'description', 'kind', 'protocol', 'requestable']),
    // A whole home network has no port. A thing of the home network says where it is, and gets a port of the device that leads there.
    ...(body.kind === ServiceAccess.NETWORK
      ? checked({ lan_names: [], ...body }, ['lan_network', 'lan_names'])
      : body.lan_host === undefined
        ? checked({ home_address: false, wake: false, ...body }, ['port', 'home_address', 'wake'])
        : checked({ home_address: false, wake: false, ...body }, [
            'lan_host',
            'lan_port',
            'home_address',
            'wake',
            ...(body.port === undefined ? [] : ['port'])
          ])),
    // Made from the name when it is left out.
    ...(body.page
      ? { page: CHECKS.page(body.page), other_origins: CHECKS.other_origins(body.other_origins ?? false) }
      : {}),
    ...(body.folder === undefined ? {} : checked(body, ['folder'])),
    ...(body.dns_label === undefined || body.kind === ServiceAccess.NETWORK ? {} : checked(body, ['dns_label']))
  };
  return { fields, access: grantsOf(body.access) };
}

const grantState = ({ id, subject, user_id, node_id, group_id, expires_at, outside_hours, ...grant }) => ({
  id,
  subject,
  user_id,
  node_id,
  ...(group_id && { group_id }),
  expires_at,
  hours: ServiceAccess.withHours(grant).hours,
  outside_hours
});
const serviceState = ({
  id,
  node_id,
  name,
  description,
  kind,
  protocol,
  port,
  requestable,
  lan_host,
  lan_port,
  lan_network,
  mapped_network,
  lan_names,
  dns_label,
  page,
  other_origins,
  page_keys,
  home_address,
  wake,
  folder
}) => ({
  id,
  node_id,
  name,
  description,
  kind,
  protocol,
  port,
  requestable,
  ...(dns_label ? { dns_label } : {}),
  ...(folder ? { folder } : {}),
  ...(page ? { page, other_origins, page_keys } : {}),
  ...(lan_host ? { lan_host, lan_port, home_address, wake } : {}),
  ...(lan_network ? { lan_network, mapped_network, lan_names } : {})
});

module.exports = {
  CHECKS,
  bad,
  checked,
  grantOf,
  grantsOf,
  grantState,
  hoursOf,
  minutesOf,
  newServiceOf,
  ownWords,
  requireZones,
  serviceState,
  textOf
};

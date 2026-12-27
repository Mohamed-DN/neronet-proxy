const dgram = require('node:dgram');
const net = require('node:net');
const os = require('node:os');
const tls = require('node:tls');
const logger = require('../utils/logger');
const { getPgPool } = require('../db/index');

const SEVERITY_MAP = {
  critical: 2,
  error: 3,
  warn: 4,
  info: 6
};

// What a destination can be set to, with FORMATS below. The database holds the same lists (migration 125).
const PROTOCOLS = ['udp', 'tcp', 'tls', 'webhook'];
const TLS_PORT = 6514; // RFC 5425
const TLS_LIMIT_MS = 5000;

const oneLine = (value) => String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ');
const sdValue = (value) => oneLine(value).replace(/[\\"\]]/g, '\\$&');

/**
 * Format an audit event into an RFC 5424 compliant Syslog message.
 * Reference: RFC 5424 - The Syslog Protocol
 */
/** RFC 5424 allows 32 printable characters without a space in this field. */
const msgId = (event) =>
  eventName(event)
    .replace(/[^\x21-\x7e]/g, '_')
    .slice(0, 32);

function syslogHeader(event, { hostname = os.hostname(), appName = 'neronet', procId = process.pid } = {}) {
  const facility = 1; // User-level messages
  const severity = SEVERITY_MAP[event.severity] || 6;
  const pri = facility * 8 + severity;
  return `<${pri}>1 ${timeOf(event).toISOString()} ${hostname} ${appName} ${procId} ${msgId(event)}`;
}

function formatSyslogRFC5424(event, sender) {
  // Structured Data (SD-ELEMENT). Names and messages come from people: escaped as RFC 5424 section 6.3.3 asks, and on
  // one line, or a chosen name could write a record of its own.
  const sdParams = [
    `seq="${sdValue(event.sequence_num || 0)}"`,
    `event_type="${sdValue(event.event_type)}"`,
    `severity="${sdValue(event.severity)}"`,
    `actor="${sdValue(event.actor_username || 'system')}"`,
    `hash="${sdValue(event.entry_hash || '')}"`
  ];
  if (event.target_id) sdParams.push(`target_id="${sdValue(event.target_id)}"`);
  if (event.ip_address) sdParams.push(`ip="${sdValue(event.ip_address)}"`);

  const structuredData = `[neronet@55555 ${sdParams.join(' ')}]`;
  const message = oneLine(event.message || '');

  return `${syslogHeader(event, sender)} ${structuredData} ${message}`;
}

const CEF_SEVERITY = { critical: 10, error: 8, warn: 6, info: 3 };
const timeOf = (event) => (event.created_at instanceof Date ? event.created_at : new Date());
const eventName = (event) => event.event_type || 'AUDIT';

/** ArcSight Common Event Format, version 0, behind a syslog header. A pipe ends a header field and = a key. */
function formatCef(event) {
  const header = (value) => oneLine(value).replace(/[\\|]/g, '\\$&');
  const extension = {
    rt: timeOf(event).getTime(),
    externalId: event.sequence_num || 0,
    suser: event.actor_username || 'system',
    src: event.ip_address,
    cs1Label: event.target_id && 'target',
    cs1: event.target_id,
    cs2Label: event.entry_hash && 'hash',
    cs2: event.entry_hash,
    msg: event.message
  };
  const pairs = Object.entries(extension)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${oneLine(value).replace(/[\\=]/g, '\\$&')}`);
  const type = header(eventName(event));
  return `${syslogHeader(event)} - CEF:0|NeroNet|Console|4|${type}|${type}|${CEF_SEVERITY[event.severity] || 3}|${pairs.join(' ')}`;
}

/** IBM QRadar Log Event Extended Format 2.0, behind a syslog header. Its pairs are parted by ^, which has no escape. */
function formatLeef(event) {
  const part = (value) => oneLine(value).replace(/[|^]/g, ' ');
  const attributes = {
    devTime: timeOf(event).getTime(),
    devTimeFormat: 'epoch',
    sev: CEF_SEVERITY[event.severity] || 3,
    usrName: event.actor_username || 'system',
    src: event.ip_address,
    sequence: event.sequence_num || 0,
    target: event.target_id,
    hash: event.entry_hash,
    msg: event.message
  };
  const pairs = Object.entries(attributes)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${part(value)}`);
  return `${syslogHeader(event)} - LEEF:2.0|NeroNet|Console|4|${part(eventName(event))}|^|${pairs.join('^')}`;
}

const FORMATS = {
  rfc5424: (event) => formatSyslogRFC5424(event),
  cef: formatCef,
  leef: formatLeef,
  json_nd: (event) => JSON.stringify(event)
};

/** host:port, or [address]:port. */
function addressOf(endpoint) {
  const [, bracketed, plain, port] = /^(?:\[([^\]]+)\]|([^:]*))(?::(\d+))?$/.exec(endpoint.trim()) || [];
  const host = bracketed || plain;
  if (!host || /[\s/]/.test(host) || (bracketed && !net.isIPv6(bracketed)) || port < 1 || port > 65535) {
    throw new Error('not an address of the form host:port');
  }
  return { host, port: Number(port) || undefined };
}

/** Whether a destination of this kind can be sent to at the address. One that cannot be read loses every record. */
function canReach(protocol, endpoint) {
  try {
    if (protocol === 'webhook') return /^https?:$/.test(new URL(endpoint).protocol);
    return Boolean(addressOf(endpoint));
  } catch {
    return false;
  }
}

/**
 * RFC 5425 puts the length before each syslog message, and syslog-ng's syslog() drops one that comes without it.
 * JSON lines are no syslog: whoever collects them reads up to the end of the line.
 */
const framed = (line, format) => (format === 'json_nd' ? `${line}\n` : `${Buffer.byteLength(line)} ${line}`);

/** One record over TLS to a collector whose certificate checks out, the whole of it within the limit. */
function sendTls(endpoint, record) {
  const { host, port = TLS_PORT } = addressOf(endpoint);

  return new Promise((resolve, reject) => {
    // A name is sent for the collector to pick its certificate by; an address has none to send.
    const options = { host, port, servername: net.isIP(host) ? undefined : host };
    const client = tls.connect(options, () => client.end(record));
    const limit = setTimeout(() => client.destroy(new Error('TLS connection to SIEM timed out')), TLS_LIMIT_MS);
    client.on('finish', resolve);
    client.on('error', reject);
    client.on('close', () => clearTimeout(limit));
    client.resume(); // nothing is expected back, but the end of the connection has to be read
  });
}

class SiemExporter {
  /**
   * Forward an event to all configured and enabled SIEM destinations.
   */
  static async forwardEvent(event) {
    try {
      const pool = getPgPool();
      const destRes = await pool.query('SELECT * FROM audit_siem_destinations WHERE enabled = TRUE');
      if (destRes.rows.length === 0) return;
      // It requires this module's caller.
      if (!(await require('./AuditReader').maySend(event))) return;

      for (const dest of destRes.rows) {
        try {
          await SiemExporter.sendToDestination(dest, (FORMATS[dest.format] || FORMATS.rfc5424)(event), event);
        } catch (err) {
          logger.warn(`Failed forwarding audit event to SIEM '${dest.name}': ${err.message}`);
        }
      }
    } catch (err) {
      // SIEM export failures must not crash the caller
      logger.error('SIEM export dispatcher error:', err.message);
    }
  }

  /**
   * Send one formatted line to a specific destination endpoint.
   */
  static async sendToDestination(dest, line, event) {
    const { protocol, endpoint, format = 'rfc5424' } = dest;
    if (!PROTOCOLS.includes(protocol)) throw new Error(`Unknown SIEM protocol '${protocol}'`);
    if (!Object.hasOwn(FORMATS, format)) throw new Error(`Unknown SIEM format '${format}'`);

    if (protocol === 'tls') return sendTls(endpoint, framed(line, format));

    if (protocol === 'udp') {
      const { host, port = 514 } = addressOf(endpoint);
      const client = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
      const buf = Buffer.from(line, 'utf8');

      return new Promise((resolve, reject) => {
        // Such as a server without IPv6: without this it would end the whole program.
        client.on('error', reject);
        client.send(buf, 0, buf.length, port, host, (err) => {
          client.close();
          if (err) reject(err);
          else resolve();
        });
      });
    }

    if (protocol === 'tcp') {
      const { host, port = 514 } = addressOf(endpoint);
      return new Promise((resolve, reject) => {
        const client = net.createConnection({ host, port, timeout: 3000 }, () => client.end(line + '\n'));
        client.on('finish', () => resolve());
        client.on('error', (err) => reject(err));
        client.on('timeout', () => {
          client.destroy();
          reject(new Error('Connection to the SIEM timed out'));
        });
      });
    }

    // Webhook destination
    if (protocol === 'webhook') {
      const plain = dest.format !== 'json_nd';
      const body = plain ? line : JSON.stringify({ syslog: formatSyslogRFC5424(event), event });

      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': plain ? 'application/octet-stream' : 'application/json' },
        body
      });
      if (!res.ok) {
        throw new Error(`SIEM webhook HTTP status ${res.status}`);
      }
    }
  }
}

module.exports = {
  FORMATS,
  PROTOCOLS,
  SiemExporter,
  canReach,
  formatSyslogRFC5424
};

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

// What a destination can be set to. The database holds the same lists (migration 023).
const PROTOCOLS = ['udp', 'tcp', 'tls', 'webhook'];
const FORMATS = ['rfc5424', 'json_nd', 'cef'];
const TLS_PORT = 6514; // RFC 5425
const TLS_LIMIT_MS = 5000;

const oneLine = (value) => String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ');
const sdValue = (value) => oneLine(value).replace(/[\\"\]]/g, '\\$&');

/**
 * Format an audit event into an RFC 5424 compliant Syslog message.
 * Reference: RFC 5424 - The Syslog Protocol
 */
function formatSyslogRFC5424(event, { hostname = os.hostname(), appName = 'neronet', procId = process.pid } = {}) {
  const facility = 1; // User-level messages
  const severity = SEVERITY_MAP[event.severity] || 6;
  const pri = facility * 8 + severity;

  const timestamp = event.created_at instanceof Date ? event.created_at.toISOString() : new Date().toISOString();
  const msgId = event.event_type || 'AUDIT';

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

  return `<${pri}>1 ${timestamp} ${hostname} ${appName} ${procId} ${msgId} ${structuredData} ${message}`;
}

/** One line over TLS to a collector whose certificate checks out, the whole of it within the limit. */
function sendTls(endpoint, syslogMsg) {
  const [host, portStr] = endpoint.split(':');
  const port = parseInt(portStr, 10) || TLS_PORT;

  return new Promise((resolve, reject) => {
    // A name is sent for the collector to pick its certificate by; an address has none to send.
    const options = { host, port, servername: net.isIP(host) ? undefined : host };
    const client = tls.connect(options, () => client.end(syslogMsg + '\n'));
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

      const syslogMsg = formatSyslogRFC5424(event);

      for (const dest of destRes.rows) {
        try {
          await SiemExporter.sendToDestination(dest, syslogMsg, event);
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
   * Send a syslog message to a specific destination endpoint.
   */
  static async sendToDestination(dest, syslogMsg, event) {
    const { protocol, endpoint, format = 'rfc5424' } = dest;
    if (!PROTOCOLS.includes(protocol)) throw new Error(`Unknown SIEM protocol '${protocol}'`);
    if (!FORMATS.includes(format)) throw new Error(`Unknown SIEM format '${format}'`);

    if (protocol === 'tls') return sendTls(endpoint, syslogMsg);

    if (protocol === 'udp') {
      const [host, portStr] = endpoint.split(':');
      const port = parseInt(portStr, 10) || 514;
      const client = dgram.createSocket('udp4');
      const buf = Buffer.from(syslogMsg, 'utf8');

      return new Promise((resolve, reject) => {
        client.send(buf, 0, buf.length, port, host, (err) => {
          client.close();
          if (err) reject(err);
          else resolve();
        });
      });
    }

    if (protocol === 'tcp') {
      const [host, portStr] = endpoint.split(':');
      const port = parseInt(portStr, 10) || 514;

      return new Promise((resolve, reject) => {
        const client = net.createConnection({ host, port, timeout: 3000 }, () => {
          client.end(syslogMsg + '\n');
        });
        client.on('finish', () => resolve());
        client.on('error', (err) => reject(err));
        client.on('timeout', () => {
          client.destroy();
          reject(new Error('TCP connection to SIEM timed out'));
        });
      });
    }

    // Webhook destination
    if (protocol === 'webhook') {
      const body = dest.format === 'rfc5424' ? syslogMsg : JSON.stringify({ syslog: syslogMsg, event });

      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': dest.format === 'rfc5424' ? 'application/octet-stream' : 'application/json' },
        body
      });
      if (!res.ok) {
        throw new Error(`SIEM webhook HTTP status ${res.status}`);
      }
    }
  }
}

module.exports = {
  SiemExporter,
  formatSyslogRFC5424,
  PROTOCOLS,
  FORMATS
};

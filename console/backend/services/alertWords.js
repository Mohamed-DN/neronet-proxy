const { shown } = require('../utils/products');

/**
 * What an alert says where no browser puts the words to it (ADR 0086): the same as console/frontend/public/sw.js, which has to
 * hold them itself. tests/telegram.test.js compares the two.
 */
const ALERTS = {
  en: {
    trial: ['Test notification', 'Notifications are working.'],
    decoy: ['Honeypot accessed', 'Open NeroNet to see which device.'],
    device: ['Device awaiting approval', 'Approve or reject it in NeroNet.'],
    request: ['New access request', 'Approve or reject it in NeroNet.'],
    trouble: ['Access problem reported', "A user can't open a service. Details in NeroNet."],
    space: ['Personal space requested', 'Approve or reject it in NeroNet.'],
    'space-command': ['Personal space needs a command', 'NeroNet shows the command to run on the file server.'],
    silent: ['Important device unreachable', 'No response for 10 minutes. Check that it is on and connected.'],
    'server-disk': ['NeroNet server disk almost full', 'Open NeroNet to free up space before the server stops.'],
    'server-silent': ['Server unreachable', 'No response for about 5 minutes.'],
    'server-trial': ['External bot test successful', 'If the server stops responding, you get an alert here.'],
    'server-away': ['Server reachable again', ''],
    'server-off': ['Server back on', ''],
    'erase-soon': [
      'Permanent erasure is about to start',
      'All data on the server will be deleted. To stop it, check in on NeroNet.'
    ],
    'erase-set': [
      "Dead man's switch turned on",
      "If this wasn't you or another administrator, check NeroNet right away."
    ],
    'erase-off': [
      "Dead man's switch turned off",
      "If this wasn't you or another administrator, check NeroNet right away."
    ],
    storage: ['Storage problem', 'Details and solution in NeroNet.'],
    'silent-storage': ['NeroFS not responding', 'Its computer is on. Check that NeroFS is running.'],
    'silent-files': ['File server unreachable', 'No response for 15 minutes. Check that it is on and connected.'],
    certificate: ['Certificate renewal failed', 'Open NeroNet to fix it before the certificate expires.'],
    page: [
      'Web application blocked',
      "The application's certificate has changed. Verify it in NeroNet before accepting it."
    ],
    'certificate-found': [
      'Certificate not requested by NeroNet',
      'A certificate was issued for your domain. Verify it in NeroNet.'
    ],
    'key-ends': ['API key expiring soon', 'The application loses access when it expires. Create a new key in NeroNet.'],
    'key-needed': ['Is this API key still needed?', 'It has been working for a year. Keep it or revoke it in NeroNet.'],
    'plan-waits': [
      'Changes to approve',
      'An application has prepared changes to your network. Review them in NeroNet.'
    ],
    'link-used': ['Shared link used for the first time', "If you don't recognize this, revoke the link in NeroNet."],
    'lists-silent': [
      'Certificate monitoring interrupted',
      "For several days NeroNet hasn't been able to detect certificates others obtained for your domain."
    ],
    'role-tests': ['Role change needs a review', 'Open NeroNet to see who it concerns and why.'],
    administrator: ['New administrator or changed password', "If you didn't expect this, check NeroNet right away."],
    password: [
      'Password changed by an administrator',
      "If you didn't request this, contact the administrator and change your password."
    ],
    'own-device': [
      'New access to your devices',
      "A device can now reach your other devices. If you didn't allow this, revoke the access in NeroNet."
    ],
    connected: ['Sign-in with NeroID turned on', "If this wasn't you, disconnect NeroID from your account in NeroNet."],
    passkey: ['New passkey added to your account', "If this wasn't you, remove it in NeroNet."],
    commands: ['Telegram commands turned on', "If this wasn't you, turn them off in NeroNet."],
    confirm: ['Account confirmation required', 'Open NeroNet to confirm.'],
    'keys-silent': [
      'NeroID unreachable',
      'Services stay accessible for a day after its last response, then they are blocked until NeroID responds.'
    ],
    other: ['New alert', 'Open NeroNet for details.']
  },
  it: {
    trial: ['Notifica di prova', 'Le notifiche funzionano.'],
    decoy: ['Accesso a un honeypot', 'Apri NeroNet per vedere quale dispositivo.'],
    device: ['Dispositivo in attesa di approvazione', 'Approvalo o rifiutalo in NeroNet.'],
    request: ['Nuova richiesta di accesso', 'Approvala o rifiutala in NeroNet.'],
    trouble: ['Problema di accesso segnalato', 'Un utente non riesce ad aprire un servizio. Dettagli in NeroNet.'],
    space: ['Richiesta di spazio personale', 'Approvala o rifiutala in NeroNet.'],
    'space-command': ['Spazio personale da completare', 'NeroNet mostra il comando da eseguire sul file server.'],
    silent: [
      'Dispositivo importante non raggiungibile',
      'Non risponde da 10 minuti. Controlla che sia acceso e connesso.'
    ],
    'server-disk': [
      'Disco del server NeroNet quasi pieno',
      'Apri NeroNet per liberare spazio prima che il server si fermi.'
    ],
    'server-silent': ['Server non raggiungibile', 'Non risponde da circa 5 minuti.'],
    'server-trial': ['Prova del bot esterno riuscita', 'Se il server non risponde, ricevi un avviso qui.'],
    'server-away': ['Server di nuovo raggiungibile', ''],
    'server-off': ['Server riavviato', ''],
    'erase-soon': [
      'Cancellazione definitiva imminente',
      'Tutti i dati del server verranno eliminati. Per annullare, conferma la tua presenza in NeroNet.'
    ],
    'erase-set': [
      'Dead man switch attivato',
      "Se non l'hai attivato tu o un altro amministratore, controlla subito in NeroNet."
    ],
    'erase-off': [
      'Dead man switch disattivato',
      "Se non l'hai disattivato tu o un altro amministratore, controlla subito in NeroNet."
    ],
    storage: ['Problema di archiviazione', 'Dettagli e soluzione in NeroNet.'],
    'silent-storage': ['NeroFS non risponde', 'Il computer è acceso. Controlla che NeroFS sia in esecuzione.'],
    'silent-files': [
      'File server non raggiungibile',
      'Non risponde da 15 minuti. Controlla che sia acceso e connesso.'
    ],
    certificate: ['Rinnovo del certificato non riuscito', 'Apri NeroNet per risolvere prima della scadenza.'],
    page: [
      'Applicazione web bloccata',
      "Il certificato dell'applicazione è cambiato. Verificalo in NeroNet prima di accettarlo."
    ],
    'certificate-found': [
      'Certificato non richiesto da NeroNet',
      'È stato emesso un certificato per il tuo dominio. Verificalo in NeroNet.'
    ],
    'key-ends': [
      'Chiave API in scadenza',
      "Alla scadenza l'applicazione perde l'accesso. Crea una nuova chiave in NeroNet."
    ],
    'key-needed': ['Questa chiave API serve ancora?', 'È attiva da un anno. Mantienila o revocala in NeroNet.'],
    'plan-waits': [
      'Modifiche da approvare',
      "Un'applicazione ha preparato modifiche alla tua rete. Controllale in NeroNet."
    ],
    'link-used': [
      'Primo utilizzo di un link di condivisione',
      "Se non riconosci l'accesso, revoca il link in NeroNet."
    ],
    'lists-silent': [
      'Monitoraggio dei certificati interrotto',
      'Da alcuni giorni NeroNet non può rilevare certificati emessi da altri per il tuo dominio.'
    ],
    'role-tests': ['Cambio di ruolo da controllare', 'Apri NeroNet per vedere chi riguarda e perché.'],
    administrator: [
      'Nuovo amministratore o password modificata',
      'Se non te lo aspettavi, controlla subito in NeroNet.'
    ],
    password: [
      'Password modificata da un amministratore',
      "Se non l'hai richiesto, contatta l'amministratore e cambia la password."
    ],
    'own-device': [
      'Nuovo accesso ai tuoi dispositivi',
      "Un dispositivo può raggiungere gli altri tuoi dispositivi. Se non l'hai autorizzato tu, revoca l'accesso in NeroNet."
    ],
    connected: [
      'Accesso con NeroID attivato',
      "Se non l'hai attivato tu, disconnetti NeroID dal tuo account in NeroNet."
    ],
    passkey: ['Nuova passkey aggiunta al tuo account', "Se non l'hai aggiunta tu, rimuovila in NeroNet."],
    commands: ['Comandi di Telegram attivati', 'Se non sei stato tu, disattivali in NeroNet.'],
    confirm: ["Conferma dell'account richiesta", 'Apri NeroNet per confermare.'],
    'keys-silent': [
      'NeroID non raggiungibile',
      "I servizi restano accessibili per un giorno dall'ultima risposta, poi vengono bloccati finché NeroID non risponde."
    ],
    other: ['Nuovo avviso', 'Apri NeroNet per i dettagli.']
  }
};

/** From when to when the server was off, in the time of whoever reads it. */
function wasOff({ kind, from, to, away }, language, timeZone) {
  const [start, end] = [new Date(from), new Date(to)];
  const dayOf = (time) => time.toLocaleDateString('en', { timeZone });
  const day = dayOf(start) === dayOf(end) ? {} : { day: 'numeric', month: 'short' };
  const at = (time) => time.toLocaleString(language, { ...day, hour: 'numeric', minute: '2-digit', timeZone });
  const when = `${at(start)} – ${at(end)}.`;
  if (kind === 'server-away') {
    return language === 'it'
      ? `Il server era acceso ma non raggiungibile: ${when}`
      : `The server was on but unreachable: ${when}`;
  }
  if (away === undefined) return when;
  const all = language === 'it' ? 'Tutti i dispositivi sono di nuovo connessi.' : 'All devices are connected again.';
  const some = language === 'it' ? 'Dispositivi non ancora connessi' : 'Devices not connected yet';
  return `${when} ${away > 0 ? `${some}: ${away}.` : all}`;
}

/** The title and the text of one alert. */
function wordsOf(alert, language, timeZone) {
  const words = language === 'it' ? ALERTS.it : ALERTS.en;
  const kind = Object.hasOwn(words, alert.kind) ? alert.kind : 'other';
  const [title, text] = words[kind].map(shown);
  return {
    title: alert.count > 1 ? `${title} (${alert.count})` : title,
    body: kind === 'server-off' || kind === 'server-away' ? wasOff(alert, language, timeZone) : text
  };
}

module.exports = { KINDS: Object.keys(ALERTS.en), wordsOf };

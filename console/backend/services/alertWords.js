const { shown } = require('../utils/products');

/**
 * What an alert says where no browser puts the words to it (ADR 0086): the same as console/frontend/public/sw.js, which has to
 * hold them itself. tests/telegram.test.js compares the two.
 */
const ALERTS = {
  en: {
    trial: ['Alerts work', 'This is what one looks like.'],
    decoy: ['Somebody touched a decoy', 'Open NeroNet to see which device it was.'],
    device: ['A device is waiting for you', 'Approve it or refuse it in NeroNet.'],
    request: ['Somebody asks for access', 'Answer in NeroNet.'],
    trouble: ['Somebody cannot open a service', 'Open NeroNet to see what is wrong.'],
    space: ['A request for a space for files', 'Answer in NeroNet.'],
    'space-command': ['A space for files needs you', 'NeroNet shows the command for the file server.'],
    silent: ['An important device is silent', 'It has not answered for 10 minutes. Is it on, and connected?'],
    'server-disk': ['The disk of your NeroNet server is filling up', 'Open NeroNet to see what to do before it stops.'],
    'server-silent': ['Your server does not answer', 'For about 5 minutes, seen from outside.'],
    'server-trial': ['The trial from outside arrived', 'This is how you hear of it when the server does not answer.'],
    'server-away': ['The server could not be reached', ''],
    'server-off': ['The server was off', ''],
    'erase-soon': ['Everything on the server will soon be erased', 'Confirm in NeroNet that you are still there.'],
    'erase-set': ['Somebody set when everything is erased', 'Was it not you or a colleague? Look at once in NeroNet.'],
    'erase-off': ['The automatic erasure was turned off', 'Was it not you or a colleague? Look at once in NeroNet.'],
    storage: ['Something is wrong with the storage', 'Open NeroNet to see what to do.'],
    'silent-storage': ['The storage server does not answer', 'Its computer is on. Check that NeroFS is running.'],
    'silent-files': ['Nothing is heard from the file server', 'For 15 minutes. Is it on, and connected?'],
    certificate: ['The certificate of your pages is not renewed', 'Open NeroNet to see why, before the browser warns.'],
    page: [
      'A web page of yours is closed',
      'Its program shows another key. Look at it in NeroNet before you accept it.'
    ],
    'certificate-found': [
      'Somebody got a certificate for your names',
      'NeroNet did not ask for it. Open NeroNet to see which one it is.'
    ],
    'key-ends': [
      'An API key is about to expire',
      'The application that uses it stops then. Create a new one in NeroNet in time.'
    ],
    'link-used': [
      'A link to a page of yours was opened',
      'For the first time. Was it who you gave it to? See NeroNet.'
    ],
    'lists-silent': [
      'The lists of certificates cannot be read',
      'For days NeroNet has not seen whether others got one.'
    ],
    administrator: [
      'An administrator is new or has a new password',
      'If you did not expect it, look into it in NeroNet now.'
    ],
    password: [
      'Somebody else changed your password',
      'If you did not ask for it, find out who did. Then choose a new one.'
    ],
    'own-device': ['A device can reach your other devices now', 'Was it not you? Open NeroNet and take it back.'],
    connected: ['Your account now opens with NeroID', 'Was it not you? Open NeroNet and disconnect it.'],
    'keys-silent': [
      'NeroID does not say who still has a key',
      'Services stay open for a day after its last answer, then they close until it answers.'
    ],
    other: ['Something is waiting for you', 'Open NeroNet.']
  },
  it: {
    trial: ['Gli avvisi funzionano', 'Ecco come si presentano.'],
    decoy: ['Qualcuno ha toccato una trappola', 'Apri NeroNet per vedere quale dispositivo è stato.'],
    device: ['Un dispositivo ti aspetta', 'Approvalo o rifiutalo in NeroNet.'],
    request: ['Qualcuno chiede un accesso', 'Rispondi in NeroNet.'],
    trouble: ['Qualcuno non riesce ad aprire un servizio', 'Apri NeroNet per vedere che cosa non va.'],
    space: ['Una richiesta per uno spazio dei file', 'Rispondi in NeroNet.'],
    'space-command': ['Uno spazio dei file ha bisogno di te', 'NeroNet mostra il comando per il server di file.'],
    silent: ['Un dispositivo importante non risponde', 'Non dà notizie da 10 minuti. È acceso e collegato?'],
    'server-disk': [
      'Il disco del tuo server NeroNet si sta riempiendo',
      'Apri NeroNet per vedere che cosa fare prima che si fermi.'
    ],
    'server-silent': ['Il tuo server non risponde', 'Da circa 5 minuti, visto da fuori.'],
    'server-trial': ['La prova da fuori è arrivata', 'Così lo vieni a sapere se il server non risponde.'],
    'server-away': ['Il server non era raggiungibile', ''],
    'server-off': ['Il server si era spento', ''],
    'erase-soon': ['Tra poco si cancella tutto sul server', 'Conferma in NeroNet che ci sei.'],
    'erase-set': ['Qualcuno ha impostato la cancellazione di tutto', 'Non siete stati voi? Guarda subito in NeroNet.'],
    'erase-off': ['La cancellazione automatica è stata spenta', 'Non siete stati voi? Guarda subito in NeroNet.'],
    storage: ["Qualcosa non va nell'archivio", 'Apri NeroNet per vedere che cosa fare.'],
    'silent-storage': ["L'archivio non risponde", 'Il suo computer è acceso. Controlla che NeroFS sia in funzione.'],
    'silent-files': ['Il server dei file non dà notizie', 'Da 15 minuti. È acceso e collegato?'],
    certificate: [
      'Il certificato delle tue pagine non si rinnova',
      'Apri NeroNet per vedere perché, prima che il browser avvisi.'
    ],
    page: [
      'Una tua pagina web si è chiusa',
      'Il suo programma mostra una chiave diversa. Guardala in NeroNet prima di accettarla.'
    ],
    'certificate-found': [
      'Qualcuno ha preso un certificato per i tuoi nomi',
      'Non lo ha chiesto NeroNet. Apri NeroNet per vedere quale.'
    ],
    'key-ends': [
      'Una chiave API sta per scadere',
      "Poi l'applicazione che la usa si ferma. Creane una nuova in NeroNet prima di allora."
    ],
    'link-used': [
      'Qualcuno ha aperto un link a una tua pagina',
      'È la prima volta. Era chi lo ha avuto da te? Guarda in NeroNet.'
    ],
    'lists-silent': [
      'Gli elenchi dei certificati non si leggono',
      'Da giorni NeroNet non può vedere se altri ne hanno preso uno.'
    ],
    administrator: [
      'Un amministratore è nuovo o ha una password nuova',
      'Se non te lo aspettavi, controlla subito in NeroNet.'
    ],
    password: [
      'Qualcun altro ha cambiato la tua password',
      'Se non lo hai chiesto, scopri chi è stato. Poi scegline una nuova.'
    ],
    'own-device': ['Un dispositivo ora raggiunge gli altri tuoi', 'Non lo hai fatto tu? Apri NeroNet e toglilo.'],
    connected: ['Il tuo account ora si apre con NeroID', 'Non lo hai fatto tu? Apri NeroNet e scollegalo.'],
    'keys-silent': [
      'NeroID non dice chi ha ancora una chiave',
      "I servizi restano aperti per un giorno dall'ultima risposta, poi si chiudono finché non risponde."
    ],
    other: ['Qualcosa ti aspetta', 'Apri NeroNet.']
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
      ? `Era acceso, ma da fuori non rispondeva: ${when}`
      : `It was on, but did not answer from outside: ${when}`;
  }
  if (away === undefined) return when;
  const all = language === 'it' ? 'È tornato tutto.' : 'Everything is back.';
  const some = language === 'it' ? 'Non sono ancora tornati' : 'Not back yet';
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

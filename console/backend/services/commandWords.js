/** What the bot of the server answers to commands (ADR 0103), in the language of the chat. */
const { shown } = require('../utils/products');

const WORDS = {
  en: {
    menu: {
      status: 'Network status',
      devices: 'Devices',
      alerts: 'Active alerts',
      wake: 'Wake a computer',
      disable: 'Turn off all commands',
      help: 'Available commands'
    },
    until: (day) => `Available commands, until ${day}:`,
    connected: (on, all) => `Devices connected: ${on} of ${all}`,
    open: (count) => `Active alerts: ${count}`,
    answers: { true: 'responding', false: 'not responding', null: 'status unknown' },
    on: 'Connected:',
    off: 'Not connected:',
    more: (count) => `and ${count} more`,
    noDevices: 'No devices.',
    noAlerts: 'No active alerts.',
    kinds: {
      devices: 'unreachable',
      services: 'page not opening',
      disks: 'storage problem',
      backups: 'backup problem'
    },
    since: (time) => `since ${time}`,
    which: 'Which computer do you want to wake?',
    wake: (name) => `Wake ${name}? You have 2 minutes to confirm.`,
    yes: (name) => `Wake ${name}`,
    cancel: 'Cancel',
    cancelled: 'Cancelled.',
    asked: (name) => `Wake request sent to ${name}. It may take a few minutes to start.`,
    expired: 'This request has expired. Send /wake again.',
    cannotWake: (name) => `Can't wake ${name} right now: the device next to it is not connected.`,
    noComputer: 'No computer to wake. Check your commands in NeroNet.',
    notAllowed: 'Command not allowed. Turn it on in NeroNet, under Notification channels.',
    nothingOn: 'Commands are off. Turn them on in NeroNet, under Notification channels.',
    disabled: 'All commands are off. To turn them on again, open NeroNet.',
    endedBy: (who) => `Commands in this chat were turned off by ${who}. To turn them on again, open NeroNet.`,
    endedByConflict:
      'Commands in this chat were turned off: another program is reading this bot. Replace the bot token in NeroNet.',
    late: 'NeroNet was unavailable. Send the command again.',
    tooMany: 'Too many requests. Try again in 10 minutes.'
  },
  it: {
    menu: {
      status: 'Stato della rete',
      devices: 'Dispositivi',
      alerts: 'Avvisi attivi',
      wake: 'Accendi un computer',
      disable: 'Disattiva tutti i comandi',
      help: 'Comandi disponibili'
    },
    until: (day) => `Comandi disponibili fino al ${day}:`,
    connected: (on, all) => `Dispositivi connessi: ${on} di ${all}`,
    open: (count) => `Avvisi attivi: ${count}`,
    answers: { true: 'risponde', false: 'non risponde', null: 'stato sconosciuto' },
    on: 'Connessi:',
    off: 'Non connessi:',
    more: (count) => `e altri ${count}`,
    noDevices: 'Nessun dispositivo.',
    noAlerts: 'Nessun avviso attivo.',
    kinds: {
      devices: 'non raggiungibile',
      services: 'la pagina non si apre',
      disks: 'problema di archiviazione',
      backups: 'problema di backup'
    },
    since: (time) => `dal ${time}`,
    which: 'Quale computer vuoi accendere?',
    wake: (name) => `Accendere ${name}? Hai 2 minuti per confermare.`,
    yes: (name) => `Accendi ${name}`,
    cancel: 'Annulla',
    cancelled: 'Annullato.',
    asked: (name) => `Richiesta di accensione inviata a ${name}. L’avvio può richiedere qualche minuto.`,
    expired: 'Richiesta scaduta. Invia di nuovo /wake.',
    cannotWake: (name) => `Impossibile accendere ${name} ora: il dispositivo accanto non è connesso.`,
    noComputer: 'Nessun computer da accendere. Controlla i comandi in NeroNet.',
    notAllowed: 'Comando non consentito. Attivalo in NeroNet, in Canali di notifica.',
    nothingOn: 'I comandi sono disattivati. Attivali in NeroNet, in Canali di notifica.',
    disabled: 'Tutti i comandi sono disattivati. Per riattivarli apri NeroNet.',
    endedBy: (who) => `I comandi in questa chat sono stati disattivati da ${who}. Per riattivarli apri NeroNet.`,
    endedByConflict:
      'I comandi in questa chat sono stati disattivati: un altro programma legge questo bot. Sostituisci il token in NeroNet.',
    late: 'NeroNet non era disponibile. Invia di nuovo il comando.',
    tooMany: 'Troppe richieste. Riprova tra 10 minuti.'
  }
};

/** The products by the names that are shown, in every text. */
const named = (value) =>
  typeof value === 'string'
    ? shown(value)
    : typeof value === 'function'
      ? (...args) => shown(value(...args))
      : Object.fromEntries(Object.entries(value).map(([key, one]) => [key, named(one)]));

module.exports = { WORDS: named(WORDS) };

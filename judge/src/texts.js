/** What the bot writes. No links, no names of devices: the chat is on a phone that may lie on a table. */
const minutes = (seconds) => Math.max(1, Math.round(seconds / 60));

const ago = {
  it: (seconds) => {
    if (seconds < 90) return '1 minuto fa';
    if (seconds < 5400) return `${minutes(seconds)} minuti fa`;
    if (seconds < 129600) return `${Math.max(2, Math.round(seconds / 3600))} ore fa`;
    return `${Math.max(2, Math.round(seconds / 86400))} giorni fa`;
  },
  en: (seconds) => {
    if (seconds < 90) return '1 minute ago';
    if (seconds < 5400) return `${minutes(seconds)} minutes ago`;
    if (seconds < 129600) return `${Math.max(2, Math.round(seconds / 3600))} hours ago`;
    return `${Math.max(2, Math.round(seconds / 86400))} days ago`;
  }
};
const inMinutes = {
  it: (left) => (minutes(left) === 1 ? 'tra 1 minuto' : `tra ${minutes(left)} minuti`),
  en: (left) => (minutes(left) === 1 ? 'in 1 minute' : `in ${minutes(left)} minutes`)
};

const it = {
  since: (at, now) => (at ? ago.it(now - at) : 'mai'),
  question: ({ copy, left }) =>
    `Il server principale non risponde da almeno 5 minuti. Controlla alimentazione e connessione Internet.\n` +
    `Ultimo backup sul server di riserva: ${copy}.\n` +
    `Senza risposta, la modalità sopravvivenza si attiva ${inMinutes.it(left)}.`,
  survival: ({ copy, kind, why, quiet }) =>
    [
      why === 'home_lost' && 'Il server principale non risponde di nuovo.',
      why === 'stay' && 'Il server di riserva resta attivo. Prossima richiesta tra 24 ore.',
      'Modalità sopravvivenza attiva. Il server di riserva mantiene la rete. Non si può aggiungere nulla finché non torna il server principale.',
      kind === 'people' && 'Puoi bloccare dispositivi e utenti dalla pagina del server di riserva.',
      `Ultimo backup sul server di riserva: ${copy}.`,
      quiet && 'Per nuovi pulsanti: /stato'
    ]
      .filter(Boolean)
      .join('\n'),
  unread: ({ quiet }) =>
    [
      "Il server principale risponde da 30 minuti, ma non riesce a leggere l'elenco dei blocchi.",
      "Il server di riserva resta attivo. Se disattivi la modalità sopravvivenza, il server principale riprende il controllo entro circa un'ora.",
      quiet && 'Per nuovi pulsanti: /stato'
    ]
      .filter(Boolean)
      .join('\n'),
  return: ({ left }) => `Il server principale risponde di nuovo. Riprende il controllo ${inMinutes.it(left)}.`,

  started: () => 'Modalità sopravvivenza attivata.',
  home_again: () => 'Il server principale risponde di nuovo. Modalità sopravvivenza non attivata.',
  withdrawn: () => 'Richiesta annullata: lo stato del server di riserva è cambiato.',
  declined: () =>
    'Modalità sopravvivenza non attivata. Nessuna nuova richiesta finché non torna il server principale. Per riceverla: /sopravvivenza',
  home_seen: () => 'Il server principale risponde di nuovo.',
  returning: () => 'Il server principale sta riprendendo il controllo.',
  stopping: () => 'Disattivazione della modalità sopravvivenza in corso.',
  ended: () => 'Modalità sopravvivenza terminata.',
  superseded: () => 'Messaggio non più valido.',

  home: () => 'Il server principale ha ripreso il controllo. Modalità sopravvivenza terminata.',
  home_unread: () =>
    'Il server principale ha ripreso il controllo, ma non ha ancora letto tutti i blocchi. Verranno applicati appena il server di riserva risponde.',
  nobody: ({ codes }) =>
    [
      'Modalità sopravvivenza disattivata. Il server principale non risponde e il server di riserva non lo sostituisce. Per riattivarla: /sopravvivenza',
      codes &&
        'I codici di blocco non usati restano validi finché non torna il server principale. Se qualcuno può averli presi, riattiva la modalità e blocca per primo il loro proprietario.'
    ]
      .filter(Boolean)
      .join('\n'),
  home_back: () => 'Il server principale risponde di nuovo.',
  away: () =>
    'Il server principale non risponde da almeno 5 minuti, e nemmeno il server di riserva. Impossibile attivare la modalità sopravvivenza. Controlla alimentazione e connessione Internet.',
  unready: () =>
    'Il server principale non risponde da almeno 5 minuti. Il server di riserva non ha un backup utilizzabile: impossibile attivare la modalità sopravvivenza. Controlla alimentazione e connessione Internet.',
  hears: () =>
    'Il server principale non risponde al server di controllo da almeno 5 minuti, ma risponde al server di riserva. Modalità sopravvivenza non attivata.',
  standin_lost: () => 'Il server di riserva non risponde da 5 minuti. Modalità sopravvivenza sospesa finché non torna.',
  status: ({ phase, home, standin, copy, declined, unread }) =>
    [
      phase === 'closing' ? 'Il server principale sta riprendendo il controllo.' : 'Modalità sopravvivenza non attiva.',
      `Server principale: ultimo contatto ${home}.`,
      `Server di riserva: ultimo contatto ${standin}.`,
      `Ultimo backup sul server di riserva: ${copy}.`,
      declined && 'Richieste sospese finché non torna il server principale. Per riceverle: /sopravvivenza',
      unread && 'Il server principale non ha ancora letto tutti i blocchi.'
    ]
      .filter(Boolean)
      .join('\n'),

  done: () => 'Fatto.',
  old_button: () => 'Pulsante non più valido.',
  buttons: {
    now: 'Attiva ora',
    no: 'Non attivare',
    people: 'Blocca dispositivi o utenti',
    stop: 'Disattiva',
    back: 'Ripristina server principale',
    stay: 'Mantieni server di riserva'
  }
};

const en = {
  since: (at, now) => (at ? ago.en(now - at) : 'never'),
  question: ({ copy, left }) =>
    `The primary server hasn't responded for at least 5 minutes. Check its power and internet connection.\n` +
    `Last backup on the standby server: ${copy}.\n` +
    `With no reply, survival mode turns on ${inMinutes.en(left)}.`,
  survival: ({ copy, kind, why, quiet }) =>
    [
      why === 'home_lost' && 'The primary server has stopped responding again.',
      why === 'stay' && "The standby server stays active. You'll be asked again in 24 hours.",
      'Survival mode is on. The standby server keeps the network running. Nothing can be added until the primary server is back.',
      kind === 'people' && "You can block devices and users on the standby server's page.",
      `Last backup on the standby server: ${copy}.`,
      quiet && 'For new buttons: /status'
    ]
      .filter(Boolean)
      .join('\n'),
  unread: ({ quiet }) =>
    [
      "The primary server has been responding for 30 minutes but can't read the list of blocks.",
      'The standby server stays active. If you turn off survival mode, the primary server takes back control within about an hour.',
      quiet && 'For new buttons: /status'
    ]
      .filter(Boolean)
      .join('\n'),
  return: ({ left }) => `The primary server is responding again. It takes back control ${inMinutes.en(left)}.`,

  started: () => 'Survival mode turned on.',
  home_again: () => 'The primary server is responding again. Survival mode was not turned on.',
  withdrawn: () => 'Request canceled: the state of the standby server has changed.',
  declined: () =>
    "Survival mode was not turned on. You won't be asked again until the primary server is back. To be asked: /survival",
  home_seen: () => 'The primary server is responding again.',
  returning: () => 'The primary server is taking back control.',
  stopping: () => 'Turning off survival mode.',
  ended: () => 'Survival mode has ended.',
  superseded: () => 'This message is no longer valid.',

  home: () => 'The primary server has taken back control. Survival mode has ended.',
  home_unread: () =>
    "The primary server has taken back control but hasn't read all blocks yet. They will be applied as soon as the standby server responds.",
  nobody: ({ codes }) =>
    [
      "Survival mode is off. The primary server isn't responding and the standby server isn't replacing it. To turn it on again: /survival",
      codes &&
        'Unused blocking codes stay valid until the primary server is back. If someone may have taken them, turn survival mode on again and block their owner first.'
    ]
      .filter(Boolean)
      .join('\n'),
  home_back: () => 'The primary server is responding again.',
  away: () =>
    "The primary server hasn't responded for at least 5 minutes, and neither has the standby server. Survival mode can't be turned on. Check power and internet connection.",
  unready: () =>
    "The primary server hasn't responded for at least 5 minutes. The standby server has no usable backup, so survival mode can't be turned on. Check power and internet connection.",
  hears: () =>
    "The primary server hasn't responded to the witness server for at least 5 minutes, but it responds to the standby server. Survival mode was not turned on.",
  standin_lost: () => "The standby server hasn't responded for 5 minutes. Survival mode is paused until it's back.",
  status: ({ phase, home, standin, copy, declined, unread }) =>
    [
      phase === 'closing' ? 'The primary server is taking back control.' : 'Survival mode is off.',
      `Primary server: last contact ${home}.`,
      `Standby server: last contact ${standin}.`,
      `Last backup on the standby server: ${copy}.`,
      declined && 'Requests are paused until the primary server is back. To be asked: /survival',
      unread && "The primary server hasn't read all blocks yet."
    ]
      .filter(Boolean)
      .join('\n'),

  done: () => 'Done.',
  old_button: () => 'This button is no longer valid.',
  buttons: {
    now: 'Turn on now',
    no: "Don't turn on",
    people: 'Block devices or users',
    stop: 'Turn off',
    back: 'Switch back to primary',
    stay: 'Stay on standby'
  }
};

export const languages = { it, en };

/** Ages are counted when the message goes out: one that Telegram took late would tell a wrong one. */
export function textOf(language, key, params, now) {
  const words = languages[language];
  return words[key]({
    ...params,
    copy: words.since(params?.box_at, now),
    home: words.since(params?.home_at, now),
    standin: words.since(params?.standin_at, now)
  });
}

export const buttonText = (language, act) => languages[language].buttons[act];

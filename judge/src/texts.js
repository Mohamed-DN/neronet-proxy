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
    `Casa non raggiungibile da almeno 5 minuti, né da Oracle né da qui. C'è corrente a casa?\n` +
    `Ultimo backup su Oracle: ${copy}.\n` +
    `Senza risposta, la modalità sopravvivenza si attiva ${inMinutes.it(left)}.`,
  survival: ({ copy, kind, why, quiet }) =>
    [
      why === 'home_lost' && 'Casa è di nuovo non raggiungibile.',
      why === 'stay' && 'Oracle resta attivo. Nuova domanda tra 24 ore.',
      'Modalità sopravvivenza attiva. Oracle mantiene la rete. Nessuna aggiunta possibile fino al ritorno di casa.',
      kind === 'people' && 'Il blocco di dispositivi e utenti da Oracle è attivo.',
      `Ultimo backup su Oracle: ${copy}.`,
      quiet && 'Per nuovi pulsanti: /stato'
    ]
      .filter(Boolean)
      .join('\n'),
  unread: ({ quiet }) =>
    [
      'Casa è raggiungibile da 30 minuti, ma non riesce a leggere la lista dei blocchi fatti su Oracle.',
      "Oracle resta attivo. Disattivando la modalità sopravvivenza, casa riprende il controllo entro circa un'ora.",
      quiet && 'Per nuovi pulsanti: /stato'
    ]
      .filter(Boolean)
      .join('\n'),
  return: ({ left }) => `Casa è di nuovo raggiungibile. Riprende il controllo ${inMinutes.it(left)}.`,

  started: () => 'Modalità sopravvivenza attivata.',
  home_again: () => 'Casa è di nuovo raggiungibile. Modalità sopravvivenza non attivata.',
  withdrawn: () => 'Domanda annullata: la situazione di Oracle è cambiata.',
  declined: () =>
    'Modalità sopravvivenza non attivata. Nessuna nuova domanda fino al ritorno di casa. Per riceverla: /sopravvivenza',
  home_seen: () => 'Casa è di nuovo raggiungibile.',
  returning: () => 'Il controllo torna a casa.',
  stopping: () => 'Disattivazione della modalità sopravvivenza in corso.',
  ended: () => 'Modalità sopravvivenza terminata.',
  superseded: () => 'Messaggio non più valido.',

  home: () => 'Casa ha ripreso il controllo. Modalità sopravvivenza terminata.',
  home_unread: () =>
    'Casa ha ripreso il controllo, ma non ha ancora letto tutti i blocchi fatti su Oracle. Verranno applicati appena Oracle risponde.',
  nobody: () =>
    'Modalità sopravvivenza disattivata. Casa non è raggiungibile e Oracle non la sostituisce. Per riattivarla: /sopravvivenza',
  home_back: () => 'Casa è di nuovo raggiungibile.',
  away: () =>
    "Casa non raggiungibile da almeno 5 minuti. Anche Oracle non risponde: impossibile attivare la modalità sopravvivenza. C'è corrente a casa?",
  unready: () =>
    "Casa non raggiungibile da almeno 5 minuti. Oracle non ha un backup utilizzabile: impossibile attivare la modalità sopravvivenza. C'è corrente a casa?",
  hears: () =>
    'Casa non raggiungibile da qui da almeno 5 minuti, ma Oracle segnala di raggiungerla. Modalità sopravvivenza non attivata.',
  standin_lost: () => 'Oracle non risponde da 5 minuti. Modalità sopravvivenza sospesa finché non torna.',
  status: ({ phase, home, standin, copy, declined, unread }) =>
    [
      phase === 'closing' ? 'Ritorno del controllo a casa in corso.' : 'Modalità sopravvivenza non attiva.',
      `Casa: ultimo contatto ${home}.`,
      `Oracle: ultimo contatto ${standin}.`,
      `Ultimo backup su Oracle: ${copy}.`,
      declined && 'Domanda disattivata fino al ritorno di casa. Per riceverla: /sopravvivenza',
      unread && 'Casa non ha ancora letto tutti i blocchi fatti su Oracle.'
    ]
      .filter(Boolean)
      .join('\n'),

  done: () => 'Fatto.',
  old_button: () => 'Pulsante non più valido.',
  buttons: {
    now: 'Attiva ora',
    no: 'Non attivare',
    people: 'Devo bloccare qualcosa',
    stop: 'Disattiva',
    back: 'Torna a casa ora',
    stay: 'Resta su Oracle'
  }
};

const en = {
  since: (at, now) => (at ? ago.en(now - at) : 'never'),
  question: ({ copy, left }) =>
    `Home can't be reached for at least 5 minutes, neither from Oracle nor from here. Is there power at home?\n` +
    `Last backup on Oracle: ${copy}.\n` +
    `Without an answer, survival mode turns on ${inMinutes.en(left)}.`,
  survival: ({ copy, kind, why, quiet }) =>
    [
      why === 'home_lost' && "Home can't be reached again.",
      why === 'stay' && 'Oracle stays active. You will be asked again in 24 hours.',
      'Survival mode is on. Oracle keeps the network running. Nothing can be added until home is back.',
      kind === 'people' && 'Blocking devices and users from Oracle is on.',
      `Last backup on Oracle: ${copy}.`,
      quiet && 'For new buttons: /status'
    ]
      .filter(Boolean)
      .join('\n'),
  unread: ({ quiet }) =>
    [
      "Home has been reachable for 30 minutes, but can't read the list of blocks made on Oracle.",
      'Oracle stays active. If you turn off survival mode, home takes back control within about an hour.',
      quiet && 'For new buttons: /status'
    ]
      .filter(Boolean)
      .join('\n'),
  return: ({ left }) => `Home can be reached again. It takes back control ${inMinutes.en(left)}.`,

  started: () => 'Survival mode turned on.',
  home_again: () => 'Home can be reached again. Survival mode was not turned on.',
  withdrawn: () => 'Question withdrawn: the situation of Oracle has changed.',
  declined: () =>
    'Survival mode was not turned on. You will not be asked again until home is back. To be asked: /survival',
  home_seen: () => 'Home can be reached again.',
  returning: () => 'Control is going back to home.',
  stopping: () => 'Turning off survival mode.',
  ended: () => 'Survival mode has ended.',
  superseded: () => 'This message is no longer valid.',

  home: () => 'Home has taken back control. Survival mode has ended.',
  home_unread: () =>
    "Home has taken back control, but hasn't read all blocks made on Oracle yet. They will be applied as soon as Oracle answers.",
  nobody: () =>
    "Survival mode is off. Home can't be reached and Oracle does not stand in. To turn it on again: /survival",
  home_back: () => 'Home can be reached again.',
  away: () =>
    "Home can't be reached for at least 5 minutes. Oracle doesn't answer either, so survival mode can't be turned on. Is there power at home?",
  unready: () =>
    "Home can't be reached for at least 5 minutes. Oracle has no usable backup, so survival mode can't be turned on. Is there power at home?",
  hears: () =>
    "Home can't be reached from here for at least 5 minutes, but Oracle reports that it can reach it. Survival mode was not turned on.",
  standin_lost: () => "Oracle hasn't answered for 5 minutes. Survival mode is paused until it is back.",
  status: ({ phase, home, standin, copy, declined, unread }) =>
    [
      phase === 'closing' ? 'Control is going back to home.' : 'Survival mode is off.',
      `Home: last contact ${home}.`,
      `Oracle: last contact ${standin}.`,
      `Last backup on Oracle: ${copy}.`,
      declined && 'You will not be asked again until home is back. To be asked: /survival',
      unread && "Home hasn't read all blocks made on Oracle yet."
    ]
      .filter(Boolean)
      .join('\n'),

  done: () => 'Done.',
  old_button: () => 'This button is no longer valid.',
  buttons: {
    now: 'Turn on now',
    no: "Don't turn on",
    people: 'I have to block something',
    stop: 'Turn off',
    back: 'Back to home now',
    stay: 'Stay on Oracle'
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

# Usare un computer dal browser

Condivide lo schermo di un computer Linux con le persone che scegli, attraverso NeroNet. A loro servono solo un browser e
un dispositivo della rete. Perché è fatto così: [ADR 0057](../adr/0057-remote-desktop.md) (in inglese).

Funziona su Linux, con X11 e con Wayland. Windows e macOS non ci sono ancora.

## Condividere uno schermo

1. Nella console apri Servizi e aggiungine uno: "Desktop remoto", su quel computer. Scegli chi può usarlo.
2. Su quel computer apri "Condividi questo schermo" dal menu. Una finestra dice chi può chiedere. Lasciala aperta.
3. Chi hai scelto preme "Apri" tra i suoi servizi, da un suo dispositivo, e qualcuno davanti al computer dice di sì.

Chiudere la finestra ferma la condivisione. Togliere una persona dal servizio chiude la sua visita in pochi secondi. Il
servizio chiude anche la porta 7610 di quel computer a chi non è in elenco, quindi non servono regole di accesso. Darlo a
un dispositivo invece che a una persona non funziona: la domanda deve dire chi sta chiedendo.

## Installazione

"Condividi questo schermo" è il pacchetto `neronet-desk`. Nessuna versione pubblicata lo contiene ancora: si crea con
`scripts/dev/build-neronet-desk-deb.sh 0.0.1` e si installa con `sudo apt install ./dist/desk-deb/neronet-desk_0.0.1_amd64.deb`,
che porta con sé anche i server dello schermo per X11 e Sway. Il computer deve essere già nella rete:

- **Con l'app NeroNet per Linux** (`neronet-app`, per tutto il computer) non serve altro.
- **Con un nodo a parte** (`sovereign-node`), il nodo deve dire al tuo utente chi sta chiamando. Crea un gruppo
  (`sudo groupadd neronet-desk`), aggiungi il tuo utente (`sudo usermod -aG neronet-desk "$USER"`, poi rientra nella
  sessione) e avvia il nodo con `-whois-socket /run/neronet/whois.sock -whois-group neronet-desk`. Chi è in quel gruppo
  può vedere quali dispositivi e account ha la rete.

**GNOME e KDE con Wayland** hanno bisogno di TigerVNC 1.16 o più recente, che alcune distribuzioni chiamano
`tigervnc-wayland-server` e che Ubuntu 26.04 non ha ancora. La prima volta che entra qualcuno, il desktop chiede quale
schermo condividere. L'abbiamo provato solo su Sway, non su GNOME o KDE: facci sapere com'è andata. Con X11 vanno bene
tutti i desktop.

## Senza la console

`neronet-desk` accetta le persone anche come opzioni, in aggiunta a quelle della console. `-ask 'usr-1234=Anna'` indica
chi entra dopo un sì davanti allo schermo; `-owner 'usr-1=Io'` chi entra senza domanda, per il tuo computer quando non c'è
nessuno. La prima visita da ogni dispositivo di un proprietario ha comunque bisogno di un sì davanti allo schermo: falla
mentre sei lì. "Solo visualizzazione" non vale per la volta dopo. I codici sono quelli degli account nella console. La console
non può nominare un proprietario così, e un dispositivo che assegna all'account del proprietario va consentito una volta
come tutti gli altri: altrimenti chi la controllasse potrebbe guardare il tuo schermo senza chiedere. I dispositivi sono
ricordati in `~/.local/state/neronet-desk/owner-devices.json`; cancella il file per tornare subito alla domanda. Un
dispositivo a cui è stata cambiata la chiave conta come nuovo. Quindi, con la rotazione automatica delle chiavi, la domanda
torna dopo ogni rotazione, e se non c'è nessuno davanti allo schermo il proprietario non entra: da lontano non contare su
`-owner` per un dispositivo la cui chiave ruota. Se la tua rete ha regole di accesso e nessun servizio per
questo schermo, consenti la porta 7610 di questo computer ai dispositivi che devono raggiungerla.

Con `-screen` usa un server dello schermo che c'è già, e non mostra una finestra sua:
`-screen "$XDG_RUNTIME_DIR/screen.sock"` per un socket, oppure `-screen 127.0.0.1:5900` con `-password-file`. Deve essere
sullo stesso computer; il resto viene rifiutato. Meglio il socket: una porta la raggiungono tutti gli account del
computer. Con un file della password, un server che non la chiede viene rifiutato.

## Da sapere

- Il dispositivo deve appartenere a una persona: accesso fatto con l'app NeroNet, o assegnato nella console. Gli altri non
  vedono nulla.
- Entra una persona alla volta. Senza risposta entro un minuto, e con Invio o Esc, la risposta è no. Dopo una domanda
  senza un sì, quella persona aspetta un minuto prima della prossima, poi due, quattro, fino a un'ora. Per non ricevere
  più domande, togli quella persona dal servizio o chiudi la finestra.
- La visita si chiude quando il nodo non può dire con certezza che il visitatore ha ancora accesso, per esempio se la
  console manca da circa 45 secondi.
- "Solo visualizzazione" è imposto dal computer condiviso, e `-watch-only` lo impone a tutti.
- Gli appunti non si condividono, in nessuna direzione, e nemmeno file e audio.
- `-owner` rinuncia alla domanda e alla finestra che chiude la visita: l'ingresso è solo annunciato di passaggio. Chi ha in mano il telefono sbloccato di quella persona ha in mano il computer.
- Il browser scrive "non sicuro" perché la pagina è http. Il traffico è cifrato da NeroNet. Un telefono entrato con un'app
  WireGuard passa dal tuo gateway, che potrebbe vedere l'immagine; con l'app NeroNet no.
- Ogni visita lascia una riga in uscita: chi, da quale dispositivo, quando, com'è finita.
- La pagina non si apre proprio? Sul computer condiviso la finestra deve essere aperta, la console deve dire di chi è il
  dispositivo e la persona deve essere nel servizio.

# Usare un computer dal browser

Condivide lo schermo di un computer Linux con le persone che scegli, attraverso NeroNet. A loro servono solo un browser e
un dispositivo della rete. Perché è fatto così: [ADR 0057](../adr/0057-remote-desktop.md) (in inglese).

È il primo passo, per chi usa il terminale: la configurazione guidata arriverà dopo. Funziona con X11 e con Wayland.
Windows e macOS non ci sono ancora.

## Preparazione

Sul computer da condividere, dove gira già un nodo NeroNet:

1. Installa il server dello schermo e il programma che fa la domanda: `sudo apt install x11vnc zenity`.
2. Permetti al nodo di dire al tuo utente chi sta chiamando. Crea un gruppo (`sudo groupadd neronet-desk`), aggiungi il
   tuo utente (`sudo usermod -aG neronet-desk "$USER"`, poi rientra nella sessione) e avvia il nodo con
   `-whois-socket /run/neronet/whois.sock -whois-group neronet-desk`. Chi è in quel gruppo può vedere quali dispositivi e
   account ha la rete.
3. Compila il programma: `go build ./cmd/neronet-desk`.
4. Nella tua sessione grafica, non come root, avvia tutti e due:

   ```sh
   x11vnc -unixsock "$XDG_RUNTIME_DIR/screen.sock" -rfbport 0 -nopw -forever -shared &
   ./neronet-desk -screen "$XDG_RUNTIME_DIR/screen.sock" -ask 'usr-1234=Anna' -owner 'usr-1=Io'
   ```

   Il primo comando offre lo schermo su un socket in una cartella dove entra solo il tuo utente, e non apre porte.
   I codici sono quelli degli account nella console. `-ask` indica chi entra dopo un sì davanti allo schermo; `-owner`
   chi entra senza domanda, per il tuo computer quando non c'è nessuno.

Con Wayland, al posto di `x11vnc` serve un altro programma. `echo $XDG_SESSION_TYPE` dice quale dei due hai.

- **Sway e gli altri desktop basati su wlroots:** `sudo apt install wayvnc zenity`, poi
  `rm -f "$XDG_RUNTIME_DIR/screen.sock"; wayvnc -u "$XDG_RUNTIME_DIR/screen.sock" &`.
  Senza la prima parte, un socket rimasto dalla volta prima gli impedisce di partire.
- **GNOME e KDE:** TigerVNC 1.16 o più recente, che alcune distribuzioni chiamano `tigervnc-wayland-server` e che Ubuntu
  26.04 non ha ancora. Poi `w0vncserver -rfbport -1 -rfbunixpath "$XDG_RUNTIME_DIR/screen.sock" -SecurityTypes None &`.
  La prima volta che entra qualcuno, il desktop chiede quale schermo condividere. Abbiamo provato `w0vncserver` solo su
  Sway, non su GNOME o KDE: facci sapere com'è andata.

Il programma scrive l'indirizzo. Aprilo sull'altro dispositivo. Se la tua rete ha regole di accesso, consenti la porta
7610 di questo computer ai dispositivi che devono raggiungerla.

## Da sapere

- Il dispositivo deve appartenere a una persona: accesso fatto con l'app NeroNet, o assegnato nella console. Gli altri non
  vedono nulla.
- Entra una persona alla volta. Senza risposta entro un minuto, e con Invio o Esc, la risposta è no. Dopo una domanda
  senza un sì, quella persona aspetta un minuto prima della prossima, poi due, quattro, fino a un'ora. Per non ricevere
  più domande, ferma `neronet-desk` o avvialo senza quella persona.
- La visita si chiude quando il nodo non può dire con certezza che il visitatore ha ancora accesso, per esempio se la
  console manca da circa 45 secondi.
- "Solo guardare" è imposto dal computer condiviso, e `-watch-only` lo impone a tutti.
- Gli appunti non si condividono, in nessuna direzione, e nemmeno file e audio.
- `-owner` rinuncia alla domanda e alla finestra che chiude la visita: l'ingresso è solo annunciato di passaggio. Chi ha in mano il telefono sbloccato di quella persona ha in mano il computer.
- Il browser scrive "non sicuro" perché la pagina è http. Il traffico è cifrato da NeroNet. Un telefono entrato con un'app
  WireGuard passa dal tuo gateway, che potrebbe vedere l'immagine; con l'app NeroNet no.
- Ogni visita lascia una riga in uscita: chi, da quale dispositivo, quando, com'è finita.
- La pagina non si apre proprio? O la console non dice di chi è il dispositivo, o le regole di accesso chiudono la porta
  7610.
- Va bene anche un altro server dello schermo: `-screen 127.0.0.1:5900` con `-password-file`. Deve essere sullo stesso
  computer; il resto viene rifiutato. Meglio il socket: una porta la raggiungono tutti gli account del computer. Con un
  file della password, un server che non la chiede viene rifiutato.

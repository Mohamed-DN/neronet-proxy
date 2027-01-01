# NeroNet v4: guida amministratore

Le operazioni di tutti i giorni, con gli endpoint come esistono. Il manuale
([`docs/HANDBOOK.md`](../HANDBOOK.md), in inglese) spiega come funziona ogni parte;
questa pagina è la versione breve.

Per CA interna, emissione ACME e rinnovo, vedi
[Certificati della console e dei nodi](tls-certificates.md).

## Accesso

| Cosa | Dove |
|---|---|
| Console | `https://127.0.0.1:8443` nello stack compose, solo TLS. Lo stack di sviluppo usa una CA generata da `scripts/dev/gen-certs.sh`; un'installazione monta il proprio certificato, chiave e CA con gli stessi nomi di secret compose (`console_tls_cert`, `console_tls_key`, `control_plane_ca`) |
| API | `http://127.0.0.1:8081`, anche sotto `/api` attraverso la console. Il contratto è [`api/openapi.yaml`](../../api/openapi.yaml); il server non pubblica documentazione interattiva |
| Primo account | `admin`, password da `SOVEREIGN_ADMIN_PASS` nel `.env` |
| Accesso | `POST /api/auth/login`. Il token di accesso dura 15 minuti; il refresh token è un cookie HttpOnly |

Con `SOVEREIGN_MFA_MANDATORY=admins` (il default in produzione) il super-admin di
piattaforma e ogni owner e admin di organizzazione accedono con un codice TOTP. Un
account senza app di autenticazione viene guidato all'attivazione al primo accesso, e
vede i codici di recupero una volta sola.

**Impostazioni** ha cinque cartelle: *Dispositivi*, *Connettività*, *DNS*, *Identità e accesso*, *Sistema*.
Accanto a ogni voce c'è com'è impostata adesso, e ognuna ha una pagina sua, per esempio `/settings/gateway`. **Cerca**
(Ctrl+K) le trova tutte, anche con un'altra parola. Che cosa fa la regola predefinita si decide in **Regole di
accesso**, e i canali di notifica in **Avvisi**. Una pagina con una modifica non salvata lo dice e chiede prima di lasciarla.

## Un server senza terminale

`neronet-server` installa un server e se ne prende cura ([ADR 0054](../adr/0054-a-server-without-a-terminal.md), in
inglese). Esce con ogni versione, per Windows, macOS e Linux. Fino alla prima versione si compila con
`go build ./cmd/neronet-server`; anche le immagini che gli servono escono con la versione.

1. Installa [Docker](https://docs.docker.com/get-started/get-docker/) e aprilo una volta.
2. Apri `neronet-server`. Nel browser si apre una guida.
3. Di' da dove si usa la rete. **Da ovunque** richiede un nome che porti alla tua linea, e le porte TCP 80, TCP 443 e
   UDP 51820 inoltrate al computer. **Solo in casa** non apre nulla verso Internet.
4. Scegli nome utente e password. Quando la guida dice che il server è pronto, salva il foglio di recupero.

Riapri il programma per:

- **salvare un backup** su un altro disco. Il server fa backup anche da solo, ma soltanto sul proprio disco;
- **aggiornare**: fa un backup, poi porta il server alla versione del programma, su una copia dei dati. Che cosa succede
  intanto è scritto [più sotto](#che-cosa-succede-durante-un-aggiornamento). "Verifica aggiornamenti" scarica e controlla
  un programma più recente quando lo chiedi, mai da solo;
- **spostare il server**: sul nuovo computer spunta "Ripristina da un backup" e dagli il backup e il foglio di
  recupero. Prima spegni il vecchio server. Con lo stesso nome i telefoni tengono il loro profilo. Usa un programma
  almeno recente quanto quello del vecchio server: uno più vecchio non se ne accorge e userebbe dati che non conosce.

Ci sono altri due pulsanti, spenti finché non li premi ([ADR 0077](../adr/0077-ways-in-and-out-as-buttons.md), in inglese):

- **Nodo di uscita** fa uscire i dispositivi su Internet da questo computer. Poi, quando aggiungi un dispositivo, spunta «Tutto il traffico dalla rete».
  Chi lo fa compare su Internet con l'indirizzo della tua linea. Se lo spegni, quei dispositivi restano
  senza Internet finché non li aggiungi di nuovo.
- **Protocolli di connessione** apre altri due ingressi, per uffici, alberghi e Paesi che fermano le VPN. Uno passa dalla
  porta TCP 443 del sito e non chiede niente al router. L'altro vuole la porta UDP 51821 inoltrata al computer. La guida
  dice quando qualcuno è entrato l'ultima volta da ognuno: è l'unica prova che funziona, quindi provalo da una rete così
  o da un telefono con i dati mobili. Un server solo per la casa non ha questo pulsante.

**Un server che hai avviato a mano** dal repository compare quando si apre la guida: con "Gestisci con questo programma"
aggiornamenti, backup, rete di casa e pagine https diventano pulsanti
([ADR 0076](../adr/0076-taking-over-a-server-started-by-hand.md), in inglese). Apri il programma con l'utente che ha
avviato il server. La guida lavora su una copia: se qualcosa va storto, o se va via la corrente a metà, riparte il
vecchio server com'era. Dopo, il vecchio resta sul computer, spento. Non riavviarlo dalla sua cartella, e lascia la
cartella dov'è: lì ci sono i certificati. Per tornare indietro usa `docker compose -p neronet-server down`
(`neronet-server-2` dopo un numero dispari di aggiornamenti; i dati restano, e `stop` non basta, perché i contenitori ripartono con il computer) e avvia i vecchi contenitori, senza quello che è cambiato nel frattempo. Con Podman, prima
`systemctl --user disable neronet-server.service`, senza `--user` come root.

Su una macchina senza schermo avvialo con `-from-another-computer` e apri altrove l'indirizzo che stampa. I file sono
in `/var/lib/neronet-server` su Linux come root, altrimenti nella cartella `NeroNet/server` delle impostazioni
dell'utente. Un'impostazione che aggiungi a quel `.env` resta. Un computer ha un solo server di questo tipo: da
un'altra cartella o da un altro utente il programma si rifiuta e dice quale cartella ha trovato. Se trova
dati ma nessuna cartella, cerca prima l'utente che ha installato il server. I dati di una cartella che non c'è davvero
più si possono solo cancellare, con `docker compose -p neronet-server down --volumes` e lo stesso per
`neronet-server-2`.

### Che cosa succede durante un aggiornamento

La nuova versione parte accanto alla vecchia, su una copia dei dati, e non risponde a nessuno. Il programma controlla che
persone, dispositivi e regole siano gli stessi, che i dati si leggano e che le pagine si aprano. Solo allora la nuova
versione prende il posto della vecchia. Se qualcosa non va, o se manca la corrente, riparte la vecchia versione com'era, e
la guida dice perché ([ADR 0078](../adr/0078-an-update-that-goes-back.md), in inglese). Il sito manca per qualche minuto,
al massimo 45.

- I dispositivi collegati restano collegati. Quelli che passano da un ripetitore perdono il collegamento circa un minuto
  dopo il sito, e lo riprendono con lui.
- Non si può togliere l'accesso a nessuno, e un accesso che scade in quel momento dura finché il sito non torna. Se ti
  hanno appena rubato un dispositivo, premi **Blocca tutti gli accessi** nella guida: da questo server non
  entra più nessuno, nemmeno tu, finché non premi «Riattiva accessi». Prima di farlo togli nel sito il
  dispositivo rubato. I dispositivi che si raggiungono già direttamente non vengono staccati.
- Se apri il programma una seconda volta, ti riporta alla pagina già aperta.
- Se la nuova versione si ferma dopo essersi aperta, la vecchia non torna da sola: qualcuno può aver già usato la nuova.
  La guida mostra allora il pulsante **Ripristina versione precedente**. Dopo mancherà quello che è stato fatto nel
  frattempo. Resta sul computer per sette giorni. Le persone e i dispositivi tolti nel frattempo, e le password cambiate,
  tornano come prima: se ce ne sono, premi prima **Blocca tutti gli accessi**, toglili di nuovo nel sito e solo
  allora fai rientrare i dispositivi. La cancellazione di un account, o un interruttore di sicurezza a tempo, annullati nel
  frattempo tornano attivi e aspettano una settimana: annullali di nuovo. Qualche
  app può chiedere di accedere di nuovo.
- I dati della vecchia versione vengono cancellati quando la nuova ha fatto il suo primo backup. Senza backup vengono
  svuotati dopo sette giorni. Chi smonta il disco può ancora trovarci dati cancellati: se per te conta, cifra il disco.
- I contenitori si chiamano a turno `neronet-server` e `neronet-server-2`. Alcuni volumi, come i backup e l'identità del
  gateway, tengono per sempre il primo nome: non cancellare a mano quello che sembra il più vecchio.

### Spazio per i trasferimenti veloci

Linux dà a un socket UDP circa 208 KiB, se non gli si dice altro. Un telefono che legge un file grande riceve di più in
un colpo solo, e quello che non ci sta va perso. Alzano il limite l'installatore, la guida (da root) e il pacchetto del
gateway; dove non possono, la guida mostra il comando e il nodo lo scrive nel suo log. Per un server dal repository:

```
sudo sh scripts/ops/udp-queues.sh apply
```

Alza ciò che è troppo piccolo, subito e dopo un riavvio, e non abbassa nulla. Serve soprattutto con Podman senza root: il
programma che inoltra le sue porte prende il valore predefinito del sistema. In laboratorio, raffiche da 128 a 256
pacchetti a 200 Mbit/s ne perdevano dal 16 al 41 % prima e nessuno dopo
([ADR 0051](../adr/0051-direct-paths-and-relay-limits.md), in inglese).

## Nodi

### Iscrivere un nodo

Il nodo dimostra di possedere la propria chiave privata a ogni registrazione (ADR 0017).
Una chiave nuova è autorizzata da:

- una pre-auth key creata dalla console (`POST /api/preauth-keys`), data al nodo come
  `SOVEREIGN_ENROLMENT_KEY` (`nnk1:<chiave>:<impronta>`, che fissa anche la chiave del
  control plane); quelle monouso si consumano alla prima iscrizione;
- il token di flotta `SOVEREIGN_REGISTRATION_TOKEN`, per le flotte automatiche.

Un nodo già iscritto si registra di nuovo con la sola chiave. Ogni nodo riceve un
indirizzo overlay da `100.64.0.0/10` e una propria credenziale per tutto il resto.

### Aggiungere un server Linux dalla console

Dispositivi, **Aggiungi dispositivo**, **Server Linux sempre acceso**. Scrivi il
nome e incolla i due comandi sul server: il primo prepara l'immagine del nodo, il secondo la
avvia con una chiave fatta per quel server. La chiave vale una volta, entro 24 ore, e la
finestra avvisa quando il server è entrato. Il server deve avere Docker e poter aprire
l'indirizzo della console. Se il certificato della console viene da un'autorità tua, la
finestra mostra l'opzione che lo passa al contenitore.

Il contenitore tiene la propria identità nel volume `neronet-node`: ricreandolo con lo
stesso volume torna lo stesso dispositivo, anche se la chiave è già stata usata o ritirata.

### Nomi

Un dispositivo prende il nome scritto nella sua chiave, e si rinomina dalla sua pagina. Due
dispositivi della stessa organizzazione non hanno mai lo stesso nome: un secondo
`NAS ufficio` diventa `NAS ufficio 2`. Chi entra con una chiave senza nome, o con il token
di flotta, si chiama `Go-Node-` più otto caratteri della chiave finché non lo rinomini.

### Di chi è un dispositivo

Un proprietario o un amministratore può dire, nella pagina del dispositivo, a quale persona
appartiene. I servizi della rete che lo chiedono al proprio nodo, come NeroFS, danno al
dispositivo i file di quella persona ([Whose device is calling](../WHOIS.md), in inglese).
Un dispositivo da cui qualcuno ha fatto l'accesso con l'app è già suo. Per un server o un
dispositivo condiviso scegli **Nessuno**: così non è di nessuno chiunque entri dall'app, e non apre nulla di
quanto è dato a una persona.

### Approvare i dispositivi, e chiavi che scadono

Un dispositivo che entra con una pre-auth key aspetta che un amministratore lo approvi
([ADR 0045](../adr/0045-device-admission.md)). Fino ad allora non raggiunge nessuno e nessuno lo
raggiunge. Prima di approvare, confronta l'impronta che il dispositivo stampa all'avvio con quella
restituita dalla console (`key_fingerprint`).

| Azione | Richiesta |
|---|---|
| Approvare, anche dopo una scadenza o un rifiuto | `POST /api/nodes/{id}/approve` |
| Rifiutare | `POST /api/nodes/{id}/reject` |
| Chiave valida finché il dispositivo è usato, e per `n` giorni dopo | `PUT /api/nodes/{id}/key-expiry` `{"lifetime_days":n}` |
| Chiave valida fino a una data fissa | `PUT /api/nodes/{id}/key-expiry` `{"expires_at":"2027-01-31T18:00:00Z"}` |
| Chiave senza scadenza | `PUT /api/nodes/{id}/key-expiry` `{"expires_at":null}` |
| Permettere a un dispositivo di chiedere al router di casa di aprire la sua porta WireGuard ([ADR 0083](../adr/0083-a-port-at-the-home-router.md)) | `PUT /api/nodes/{id}/router-port` `{"on":true}` |
| Pre-auth key i cui dispositivi non vanno approvati | `POST /api/preauth-keys` `{"pre_approved":true}` |
| Cambiare la chiave di un dispositivo; identificativo e indirizzo restano ([ADR 0046](../adr/0046-node-key-rotation.md)) | `POST /api/nodes/{id}/rotate-key` |
| Cambiare le chiavi più vecchie di `n` giorni (spento in partenza) | `PUT /api/organizations/{id}` `{"device_key_rotation_days":n}` |
| La scelta dell'organizzazione | `PUT /api/organizations/{id}` `{"require_device_approval":true,"device_key_lifetime_days":180}` |

Non restano in attesa: i dispositivi già iscritti prima di questa versione, un'app a cui il
proprietario ha fatto l'accesso approvandola, il fleet token e `SOVEREIGN_BOOTSTRAP_PREAUTH_KEY` (un valore nuovo
sostituisce la chiave vecchia al riavvio; togliere l'impostazione la fa finire). Le pre-auth key
emesse prima dell'aggiornamento e non ancora usate richiedono l'approvazione.

Un telefono con l'app WireGuard conta come usato quando il suo gateway lo vede collegarsi. Alla scadenza il gateway lo
esclude.

Un dispositivo scaduto conserva la sua riga e il suo indirizzo: approvandolo, torna. Se la console non è
raggiungibile, si approva dal server:

```
docker compose exec backend node scripts/device-admission.js list
docker compose exec backend node scripts/device-admission.js approve <id del nodo>
```

`SOVEREIGN_DEVICE_KEY_EXPIRY=off` sul backend sospende le scadenze per tutto il server.

### Un elenco dei dispositivi che il server non può cambiare

Un nodo può controllare gli altri dispositivi su un elenco firmato da te: così nemmeno chi prendesse il controllo del
server potrebbe aggiungerne uno ([ADR 0047](../adr/0047-signed-device-list.md)). È facoltativo, nodo per nodo, e per
ora vale solo per `sovereign-node`.

1. Sul tuo computer apri `neronet-sign`. Nel browser si apre una pagina che crea la chiave
   ([dove trovare il programma](rilasci.md)). Salva una seconda copia su una chiavetta. La chiave e la sua frase segreta
   non vanno mai sul server.
2. Nella console apri **Impostazioni > Firma dei dispositivi** e premi **Firma su questo computer**, poi **Continua**. Il programma
   mostra ogni cambiamento dall'ultimo elenco che hai firmato. Confronta il codice di un dispositivo nuovo con quello che
   mostra lui, lascia fuori quello che non conosci, e firma. L'elenco firmato torna da solo nella console.
3. Fallo rispettare al gateway. Su un server gestito da `neronet-server` apri la sua guida e dai `owner-public.json` a «Solo
   dispositivi firmati da te». Lo accetta solo quando l'elenco c'è, è firmato con quella chiave e ha tutti i dispositivi come
   sono adesso. Su un server che avvii tu con i container aggiungi
   [docker-compose.gateway-signed.yml](../../docker-compose.gateway-signed.yml). Su ogni altro nodo copia il file e imposta
   `SOVEREIGN_MEMBERSHIP_KEYS=/percorso/owner-public.json`, prima insieme a `SOVEREIGN_MEMBERSHIP_MODE=warn`. Quando il
   registro non segnala rifiuti, togli la seconda impostazione.

Firma di nuovo dopo aver aggiunto o tolto un dispositivo, cambiato una rotta o un'uscita, o sostituito una chiave: la
console dice chi aspetta. Fino ad allora un dispositivo nuovo viene rifiutato. Se qualcosa va storto spegnilo dalla guida,
oppure togli l'impostazione sul nodo e riavvialo. Dopo il passaggio a un altro computer la guida lo trova spento.

**La console ti dà i dispositivi che ti mostra.** Un elenco firmato da lì lascia fuori i dispositivi nei
[segmenti nascosti](#segmenti-nascosti) che non sono aperti per te, e un nodo che controlla l'elenco li rifiuta. Chi usa
segmenti nascosti firma l'elenco completo, che scrive solo il server, e consegna il risultato come sempre:

```
docker compose exec -T backend node scripts/device-list.js > devices.json
neronet-sign devices.json
```

`--organization <id>` indica un'altra organizzazione, e `--out <file>` scrive un file per il solo utente che lo crea. Il file
contiene anche i nomi dei dispositivi nascosti: custodiscilo come la chiave.

- Con un file: scarica l'elenco nella console e trascinalo su `neronet-sign`. Oppure, in un terminale, lancia `neronet-sign devices.json` e consegna `devices-signed.json`. Il
  programma conserva una copia di ogni elenco vicino alla chiave; su un altro computer indica l'ultimo con
  `neronet-sign members -devices devices.json -previous FILE`. Lo stesso è a `GET`, `PUT` `{"bundle":"..."}` e `DELETE`
  `/api/organizations/{id}/device-list`.
- Una sola chiave per più organizzazioni, o un nodo che passa a un'altra: imposta `SOVEREIGN_MEMBERSHIP_ORG` con il suo id.
- Un gateway con dispositivi VLESS richiede anche `SOVEREIGN_VLESS_DEST`, il server di ripiego dell'organizzazione come
  `host:porta`. L'identificativo VLESS è conservato sul server: con un database rubato si entra come quei
  dispositivi. Lo stesso vale per una chiave WireGuard generata dalla console: meglio le chiavi create sul dispositivo.

### Quarantena e revoca

| Azione | Richiesta | Effetto |
|---|---|---|
| Quarantena | `POST /api/nodes/{id}/action` `{"action":"quarantine","reason":"..."}` | Il nodo esce dai peer di tutti entro un heartbeat, e la sua credenziale smette di funzionare |
| Fine quarantena | `POST /api/nodes/{id}/action` `{"action":"lift_quarantine"}` | Rientra |
| Revoca | `DELETE /api/nodes/{id}` | La chiave è revocata e comunicata a tutti i nodi; il nodo non può registrarsi di nuovo con essa |

Chi ha un dispositivo messo in quarantena da una persona non può aggiungerne altri, in nessun modo, finché un
amministratore non la toglie. Vale anche per una chiave di iscrizione usata su più computer: il rifiuto si vede solo sul
computer nuovo. Non vale per gli amministratori, né per la quarantena decisa da NeroNet da solo.

`scripts/dev/scenarios/overlay.sh quarantine` e `revoke` le mostrano su uno stack
avviato, con traffico vero.

### Dopo aver tolto una persona o un dispositivo

Anche i dispositivi di una persona che stanno in [segmenti nascosti](#segmenti-nascosti) si fermano o cambiano proprietario.
La console li nomina solo a chi ha aperto il loro segmento, e il registro attività non li nomina. Chi viene rimosso non apre
più nessun segmento nascosto dell'organizzazione: prima dai i suoi a qualcun altro.

La rimozione chiude per sempre l'account, le sue sessioni e app e le chiavi dei suoi dispositivi. Non può chiudere un
segreto che la persona ha copiato: con uno di questi un dispositivo **nuovo** può ancora chiedere di entrare. Cambia
quelli che poteva conoscere.

| Segreto | Che cosa fare |
|---|---|
| Pre-auth key riutilizzabili di altre persone | Revocale e creane di nuove |
| `SOVEREIGN_BOOTSTRAP_PREAUTH_KEY` | Metti un valore nuovo e riavvia il backend; quello vecchio finisce |
| `SOVEREIGN_REGISTRATION_TOKEN` (fleet token) | Metti un valore nuovo sul server e sulle macchine che lo usano per iscriversi |

Chi ha avuto l'account eliminato non può rientrare dal provider di identità dell'organizzazione. Un owner toglie il
blocco, per tutte le persone eliminate fino a quel momento, con `DELETE /api/organizations/{id}/removed-sign-ins`.

### Bloccare un utente

**Accesso > Utenti > Membri della rete > Blocca** tiene fuori una persona senza toglierla dalla rete. Le sue sessioni e
le sue app finiscono subito, i suoi dispositivi si fermano, le chiavi e gli inviti che ha creato smettono di valere, i
suoi spazi per i file si chiudono. Uscite, relay e gateway che servono ad altri restano accesi e passano a un proprietario.

**Sblocca** le permette solo di entrare di nuovo. Se l'ha bloccata un proprietario, la sblocca un proprietario. I dispositivi aspettano la tua approvazione e uno spazio chiuso si riapre
sul server di file: la pagina dice che cosa resta da fare.

Chi togli resta in **Utenti rimossi**, in fondo alla stessa pagina, finché non premi **Ripristina** o l'account viene
eliminato. Lì si ritrova anche chi non puoi più invitare perché ha già un account.

### Quando qualcuno perde il telefono con i codici

| Chi | Che cosa fa |
|---|---|
| Ha ancora un codice di recupero | Entra con quello, poi **Il mio account > Accesso locale > Cambia dispositivo > Non ho più il telefono** |
| Non ne ha più | Un proprietario apre **Membri della rete > Dispositivo smarrito** e conferma con la propria password e un codice della propria app. Prima si assicura, a voce o di persona, che sia davvero quella persona a chiederlo |
| È un proprietario, lo era fino a ieri, o è un amministratore di piattaforma | Lo fa chi gestisce il server, con il comando qui sotto |

```
docker compose exec backend node scripts/reset-authenticator.js <nome utente>
```

Tutte le sessioni della persona finiscono. La password da sola apre soltanto il collegamento di una nuova app, anche se
l'app non è obbligatoria. La persona legge chi l'ha fatto e quando, e per un giorno non conta come seconda persona per
cancellare un'organizzazione ([ADR 0074](../adr/0074-a-lost-phone-and-a-block.md), in inglese).

### Passkey

In **Il mio account > Passkey** ogni utente aggiunge una passkey: conferma con la password (e con un codice di verifica, se
l'account ne ha bisogno), poi con l'impronta, il volto o il PIN del dispositivo. Da quel momento nella pagina di accesso c'è **Accedi con passkey**,
che apre la sessione ordinaria senza nome, password né codice ([ADR 0099](../adr/0099-sign-in-with-a-passkey.md), in inglese).

- **Che cosa serve.** La console aperta con il suo nome, in https, e quell'indirizzo in `CORS_ORIGIN`. A un indirizzo fatto di numeri le
  passkey non ci sono, e quella creata con un nome non vale con un altro: se cambi il nome della console vanno aggiunte di nuovo.
- **Che cosa le fa finire.** Rimuoverle; una password nuova impostata da un amministratore o sul server; rimuovere l'app di
  autenticazione. Cambiare la propria password no: la pagina mostra quelle che restano.
- **«La passkey potrebbe essere stata copiata»** nel registro: quell'accesso è stato rifiutato. Fai rimuovere la passkey e aggiungerne una nuova.

### Un solo accesso per tutti i prodotti Nero

NeroNet può far entrare le persone con NeroID, l'accesso comune ([ADR 0069](../adr/0069-shared-sign-in.md), in inglese). È
spento finché un amministratore di piattaforma non lo accende, e anche da spento NeroNet funziona come sempre.

1. Sul server di NeroID lancia `neroid-product add neronet https://IL-TUO-NERONET/oidc/callback`.
2. Nella console, entrato con la tua password, apri **Impostazioni > Single Sign-On (NeroID) > Connetti NeroID** e scrivi
   l'indirizzo che il comando ha stampato accanto a `issuer`.
3. Confronta l'impronta della chiave con quella di `neroid-product show neronet`. Se è diversa, fermati.
4. Copia il segreto da `/etc/neroid/neronet.secret`, poi cancella quel file.
5. Chi ha già un account lo collega da **I miei dispositivi**, o da **Il mio account > Accesso locale** sotto il suo nome in alto, con la sua password.
   A chi passa prima dall'accesso comune viene chiesto se ha già un account qui, così nessuno se ne ritrova due per sbaglio.

- **Chi entra.** Chi ha lì uno dei due ruoli di NeroNet: amministratore dell'organizzazione, o membro. Un cambio di ruolo o
  un blocco arriva alla console entro 15 minuti.
- **Un blocco lì non toglie i dispositivi.** Per escludere i dispositivi di una persona, sospendila o toglila anche qui.
- **La tua porta resta.** Owner e amministratori di piattaforma possono sempre usare la password che hanno qui, anche
  quando l'accesso comune non risponde. Le altre persone collegate no, a meno che tu lo permetta. Perciò un blocco lì non
  ferma owner e amministratori: bloccali anche qui.
- **Una sola persona.** A chi non riesce più a entrare da lì ridai l'accesso con la password in **Accesso > Utenti >
  Membri della rete**: **Disconnetti NeroID**. Chi non ha una password qui la riceve nella stessa finestra.
- **Togliere NeroID fa dimenticare chi aveva fermato.** Chi deve restare fuori va prima bloccato in NeroNet stesso.
- **Una chiave nuova.** Quando l'accesso comune cambia la chiave con cui firma, non entra nessuno di nuovo finché non l'hai
  confrontata e accettata.
- **Un indirizzo da dare alle persone.** `https://IL-TUO-NERONET/entra?a=me` apre i loro dispositivi, `/entra?a=dispositivo` la pagina per
  aggiungerne uno. Chi è già entrato in NeroID ci arriva senza premere altro. Va bene in una mail o in una pagina di NeroID.
- **Se lo spegni** finiscono le sessioni entrate da lì. A chi non ha una password qui devi darne una.

### Quando l'ultimo amministratore non riesce ad accedere

La password è stata dimenticata, qualcun altro l'ha cambiata, oppure l'account è bloccato: la password di coercizione
dell'unico amministratore di piattaforma attivo lo blocca e ne rimuove i dispositivi
([ADR 0060](../adr/0060-the-last-administrator.md), in inglese). Chi gestisce il server lo fa rientrare da lì:

```
docker compose exec backend node scripts/unlock-administrator.js <nome utente>
```

Eseguitelo da casa, o da una via che non dipende da NeroNet: le app collegate con questo account restano fuori dalla rete
finché non accedono di nuovo.

Il comando stampa una password nuova. Tutto il resto che apriva l'account termina: password aggiuntive, passkey, chiavi
API, link ai servizi, comandi in Telegram, il collegamento all'accesso condiviso e tutte le sessioni. Dopo l'accesso:

1. Scegliete una password vostra, poi configurate di nuovo ciò che vi serve.
2. Se l'account è stato in mano ad altri, cercate che cosa hanno lasciato: altri utenti, dispositivi, chat Telegram e
   browser che ricevono gli avvisi. Controllate anche nel vostro account la data di eliminazione e il Dead man switch.
   Per l'eliminazione restano almeno 7 giorni, per il Dead man switch tutto il suo tempo.
3. I gruppi nascosti si riaprono per una nuova password di apertura con `scripts/hidden-groups.js`.

L'app di autenticazione resta la stessa. Se è andata persa o è stata cambiata anche quella, si toglie con
[`scripts/reset-authenticator.js`](#quando-qualcuno-perde-il-telefono-con-i-codici).

Finché è attivo un altro amministratore il comando ne dice il nome e non fa nulla: può impostare lui la password nella
console. Se quell'account non è in buone mani, aggiungete `--anyway`.

Se è attivo il Dead man switch di tutta la piattaforma, nel frattempo ha continuato a correre e alla scadenza cancella
tutto. Il comando dice fino a quando c'è tempo: accedete e confermate subito la presenza, o impostatelo di nuovo.

### Il Dead man switch di tutta la piattaforma

Cancella tutto quello che c'è sul server se nessuno conferma in tempo di essere presente. È spento finché un
amministratore di piattaforma non lo attiva, in **Nero Nuke > Dead man switch**. Servono la sua password e una frase, che
serve poi a ogni conferma; il tempo va da 7 a 366 giorni. **Modifica** e **Disattiva** sono nello stesso posto. Ogni
amministratore di piattaforma vede chi l'ha impostato e fino a quando, riceve un avviso quando qualcuno lo imposta o lo
spegne, e uno al giorno quando sta per scadere, al massimo da una settimana prima. Lo dice in rosso anche la panoramica. Se ne va con l'account di chi l'ha impostato. Una volta
scaduto non si ferma più: un server spento a metà riprende quando si riaccende. Prima della scadenza, il tempo in cui il server è rimasto spento per più di cinque minuti
viene restituito, perché nessuno poteva confermare: chi può tenere spento il server può quindi anche tenere fermo l'interruttore. Ogni sessione ha cinque
tentativi in 15 minuti per confermare la presenza, e cinque con la password dell'amministratore. Quella password viene
chiesta anche prima di creare o eliminare un altro amministratore di piattaforma, di cambiare la password a qualcuno e di
impostare le password nascoste.

Che cosa cancella, come anche **Cancella tutti i dati**: tutte le organizzazioni con persone, dispositivi, regole e
registro, anche sotto blocco legale. Restano le copie di sicurezza, il file delle impostazioni, i log del server e quello che
sta sui dispositivi e sui server dei file. Il server è poi come nuovo, e al riavvio **torna valida la prima password scritta
nel suo file delle impostazioni**: mettetene prima una nuova.

### Il Dead man switch personale

Elimina il tuo account e i tuoi dispositivi se non confermi in tempo di esserci. È spento finché non lo attivi in **Il mio
account**, **Dead man switch**, con la tua password e un tempo da 7 giorni a un anno; lo disattivi nello stesso posto. Entrambe le
cose lasciano una riga nel registro ([ADR 0101](../adr/0101-emergency-passwords-and-a-person-s-own-switch-on-a-page.md), in
inglese).

- **Accedere vale come conferma**, con la tua password, con quella di sblocco o con una passkey, oppure con l'accesso condiviso. Vale anche
  **Conferma presenza** nella scheda. Una console lasciata aperta e una chiave API no.
- **La password di coercizione non vale**, anche se la pagina mostra poi una nuova data a chi ti sta accanto. Il tempo continua
  finché non accedi con la tua password abituale. **Non vale nemmeno ciò che crei con quella**: una password, una passkey o un
  collegamento all'accesso condiviso. Quando sei al sicuro chiedi una nuova password a un amministratore, poi scegli la tua e
  aggiungi di nuovo le passkey.
- **La password di coercizione disattiva davvero lo switch.**
- **Una passkey vale**: chi ti obbliga a usare il dito o il viso rinvia la scadenza.
- **Chi ha la tua console aperta vede che è attivo e può rinviarlo.**
- **Un promemoria** arriva ai tuoi [avvisi](#avvisi-sul-telefono-o-sul-computer) quando resta un quarto del tempo, al massimo
  7 giorni e almeno 1 giorno prima: «Conferma dell'account richiesta». Solo owner e amministratori possono attivare gli
  avvisi. La scheda lo dice quando nessun promemoria ti raggiunge: accedi in tempo.
- Non elimina l'ultimo amministratore di piattaforma, né l'owner di un'organizzazione che altri usano. Il tempo in cui il server
  è rimasto spento viene restituito.

### Eliminare il proprio account

In **Il mio account > Eliminazione dell'account**, e nella pagina dei propri dispositivi, ogni utente elimina il proprio account con la
propria password: subito, o all'inizio di un giorno che sceglie. Fino ad allora la pagina mostra la data; per cambiarla o
annullarla serve di nuovo la password. La password di coercizione, e ciò che viene creato con quella, cambia solo ciò che mostra la
pagina: una data precedente resta valida
([ADR 0101](../adr/0101-emergency-passwords-and-a-person-s-own-switch-on-a-page.md), in inglese). Chi programma e chi annulla resta nel registro attività. L'ultimo amministratore della piattaforma e l'unico
proprietario di un'organizzazione usata da altri non vengono eliminati: la pagina lo dice già quando si imposta la data. Se dopo una
mancanza di corrente l'orologio può essere sbagliato, non viene eliminato nessuno.

### Per cancellare un'organizzazione servono due persone

Un owner o un amministratore lo chiede e un altro approva, ognuno con la propria password. Entrambi devono avere
l'account e quel ruolo da almeno 24 ore prima della richiesta, e una password che nessun altro ha scelto in quel tempo:
così una persona con due account non vale per due. Chi entra con l'accesso dell'azienda qui non ha una password: esce,
accede di nuovo e lo fa entro 5 minuti. Anche il modo in cui accede non deve essere cambiato in quelle 24 ore.

La stessa pagina cancella **tutti i dati della rete**: lo chiedono e lo approvano solo gli amministratori della piattaforma. Prima della
richiesta e prima dell'approvazione mostra che cosa viene eliminato e che cosa resta. Restano gli amministratori della piattaforma,
con password, secondo fattore e passkey, e il registro attività, che contiene i nomi delle persone
([ADR 0107](../adr/0107-what-an-erasure-deletes-and-keeps.md), in inglese). Tutti devono accedere di nuovo. La modalità sopravvivenza
deve essere disattivata, e un amministratore che accede solo con NeroID imposta prima una password qui. O tutto o niente: se manca la
corrente a metà, nulla è stato cancellato e la richiesta è ancora lì.

Il giorno riparte per un account riaperto dopo una sospensione. Quando qualcuno diventa owner o amministratore, o riceve
una password da un'altra persona, gli altri owner e amministratori che hanno attivato gli
[avvisi](#avvisi-sul-telefono-o-sul-computer) vengono avvertiti: è il giorno in cui controllare.

La propria password viene chiesta allo stesso modo prima che un owner elimini tutta la sua organizzazione, cosa che un
blocco legale impedisce, e prima che chiunque elimini il proprio account, subito o con un timer o un controllo di
presenza. Serve anche per annullare la cancellazione fissata a una data e per
spegnere il proprio controllo di presenza.

Un server rimasto spento più a lungo di quel tempo cancella tutto un minuto dopo l'avvio: prima di riaccenderlo leggete
[Backup e ripristino](backup-restore.md).

**Quando si aggiorna:** le versioni precedenti potevano fermarsi a metà per sempre. Un interruttore scaduto
in quel modo resta spento, quello della piattaforma come quello di una singola persona. La pagina
dell'interruttore della piattaforma e, per il proprio, `GET /api/nuke/personal-dms/status` dicono che è scaduto senza
effetto. Se lo volete ancora, impostatelo di nuovo.

## Segmenti nascosti

Un segmento nascosto e quello che contiene si vedono solo da chi lo ha aperto con la propria password di sblocco: in **Mappa di
rete** o in **Segmenti di rete**, **Mostra segmenti nascosti**, poi **Nascondi segmenti nascosti** quando hai finito. Appartiene alle password di sblocco
per cui è stato aperto, non all'organizzazione ([ADR 0098](../adr/0098-hidden-groups-belong-to-opening-passwords.md), in
inglese). Un'altra persona che amministra la rete, con la sua password, non lo vede. È nascosto nella console, non nella rete e
non a chi gestisce il server.

**Imposta, cambia o rimuovi la password di sblocco** in **Il mio account**, **Password aggiuntive**. **Cambiala con i segmenti
nascosti aperti, altrimenti non li vedrai più.** La console torna poi alla vista normale: riaprili con la password nuova. Le altre
due password della scheda distruggono. La password di coercizione, per proprietari e amministratori, accede normalmente ed elimina
tutti i segmenti nascosti con i loro dispositivi. La password Nuke elimina il tuo account e i tuoi dispositivi, e la schermata di
accesso risponde come a una password errata. Nessuna delle due elimina i backup o le copie su altri computer, e il primo uso non si
può provare. La pagina non dice mai quali sono impostate. Dove il modulo di queste password è spento, come con il profilo
`regulated`, la scheda non c'è.

**Rendi nascosto un segmento** in **Segmenti di rete** mentre quelli nascosti sono aperti. Da quel momento è aperto a te.

**Condividilo con un'altra persona.** Deve essere membro dell'organizzazione e avere impostato una password di sblocco. Con il
segmento aperto, da proprietario o amministratore, scegli **Condividi**. La risposta è la stessa che abbia funzionato o no; la
persona vede il segmento la prossima volta che apre quelli nascosti. Se poi cambia la password di sblocco da una sessione normale,
lo perde. **Revoca condivisione** lo chiude a tutte le password tranne la tua.

**Quando nessuno riesce più ad aprirne uno**, lo ridà chi gestisce il server:

```
docker compose exec backend node scripts/hidden-groups.js list
docker compose exec backend node scripts/hidden-groups.js give <id del segmento> <nome utente>
```

`list` mostra ogni segmento nascosto, quanti dispositivi ha e chi lo apre. Dopo l'aggiornamento che ha portato questa regola, i
segmenti nascosti appartengono ai proprietari e agli amministratori che allora avevano una password di sblocco: guarda l'elenco
una volta.

- **Eliminando un segmento nascosto i suoi dispositivi passano in quello predefinito**, dove li vedono tutti.
- Nomi di dispositivi e servizi, e indirizzi, restano unici in tutta la rete, compresi quelli nascosti. Un nome che non si può
  usare viene rifiutato con le stesse parole, qualunque sia il motivo.
- Cambiare i modi di connessione, o togliere un gateway, avvisa dei dispositivi che vedi.
- Con un [elenco firmato dei dispositivi](#un-elenco-dei-dispositivi-che-il-server-non-può-cambiare), firma quello completo del
  server.
- Una regola può indicare l'indirizzo di un dispositivo nascosto, e chi legge le regole lo legge.
- La password di coercizione li distrugge **tutti** nell'organizzazione, anche quelli che chi la usa
  non può aprire.

## Policy di accesso

I nodi di un'organizzazione si collegano solo fra loro. Dentro l'organizzazione decidono
le regole ACL (`/api/acl/rules`), vince la prima che corrisponde; senza regole decide la
`default_policy` dell'organizzazione (`open` o `deny`). Una modifica arriva ai nodi entro
un heartbeat, 15 secondi di default.

Cosa sapere prima di scrivere una regola:

- **La prima regola che permette qualcosa chiude tutto il resto.** Su una rete aperta è
  tutto permesso finché non c'è una regola `ACCEPT` attiva; da quel momento passa solo ciò
  che una regola permette. Il modulo elenca i collegamenti che una modifica chiuderebbe,
  prima di salvarla (`POST /api/acl/impact` nell'API). Conta ciò che le regole permettono,
  non ciò che è in uso.
- **Per chiudere un solo dispositivo e lasciare stare gli altri, usa Proteggi un
  dispositivo.** Scrive le regole che fanno entrare i dispositivi scelti, quella che blocca
  tutti gli altri e, dove serve, quella che lascia il resto com'è, in un'unica modifica
  (`POST /api/acl/rules/batch`).
- **Un blocco riguarda chi apre il collegamento.** Bloccare A verso B ferma ciò che A apre;
  B può ancora aprire collegamenti verso A e riceverne le risposte. Per separare due
  dispositivi blocca entrambe le direzioni, come fa la mappa. Un nodo non ancora aggiornato
  scarta anche quelle risposte: blocca di più, mai di meno.
- **Priorità.** Si controlla prima il numero più basso, da 1 a 65535; fra due regole con lo
  stesso numero, la più vecchia. ICMP non ha porte.
- **Di chi è la regola.** Una regola appartiene all'organizzazione di chi la scrive. Solo il
  super-admin della piattaforma può indicarne un'altra in `organization_id`, o `null` per
  una regola di tutte le organizzazioni.

Una prova della policy (`/api/acl/tests`) registra ciò che deve continuare a
funzionare; una modifica che la romperebbe viene rifiutata.

### Dispositivi della stessa persona

**Impostazioni > Dispositivi dello stesso utente** fa raggiungere a ognuno i propri dispositivi senza una regola per ciascuno
([ADR 0088](../adr/0088-devices-of-one-person.md), in inglese). È spento finché non lo scegli. Una regola che blocca vince sempre.

- Prima di salvare, segna i dispositivi che una persona usa da sola. La pagina mostra chi raggiungerà chi. Se ora passa anche ciò che non
  ha una regola, puoi chiuderlo nello stesso passo. Fallo prima che entrino persone da fuori casa.
- Un dispositivo aggiunto dopo resta fuori finché la sua persona non lo conferma in **I miei dispositivi** con un codice del secondo
  passaggio, o finché non indichi tu di chi è nella pagina del dispositivo. Scegli "Consentito, con conferma di un amministratore" se devi farlo solo
  tu. Chi non ha un secondo passaggio deve chiederlo a te.
- La persona riceve un avviso quando un suo dispositivo è stato fatto entrare, e lo toglie con un tocco.
- Un'uscita, un gateway o un dispositivo che apre una rete di casa si può raggiungere, ma non raggiunge gli altri per questa via. Chi
  raggiunge un dispositivo che porta una rete ha anche la strada per quella rete.
- Finisce quando il dispositivo cambia persona, quando qualcun altro ci accede o quando riceve un'altra chiave.

### Gruppi

**Accesso > Gruppi** mette persone e dispositivi sotto un nome solo, per esempio «Famiglia»
([ADR 0082](../adr/0082-groups.md)). Scegli il gruppo in un servizio o a uno dei due capi di una regola: chi aggiungi
dopo è già dentro, e chi togli è subito fuori.

- Una persona vale per tutti i suoi dispositivi, anche quelli che aggiungerà domani.
- Prima di aggiungere o togliere qualcuno, la pagina mostra quali collegamenti si aprono o si chiudono. Togliere una
  persona da un gruppo che una regola blocca apre qualcosa.
- Un gruppo senza dispositivi non fa entrare nessuno. Una regola che lo permette chiude lo stesso il resto di una rete
  aperta, come ogni regola che permette qualcosa.
- Chi viene tolto dall'organizzazione esce dai gruppi. Se una regola ne blocca uno, rimetti la persona nel gruppo quando
  torna: la pagina dice quale, quando la togli.
- Un gruppo in uso non si può eliminare: la pagina dice quali servizi e quali regole lo usano.
- Chi togli da un servizio può entrare ancora attraverso un gruppo. La pagina lo dice, con il nome del gruppo.
- Un server dei file che dà spazi alle persone non accetta gruppi: gli spazi si danno uno per uno.
- Limiti: 100 gruppi, 200 fra persone e dispositivi in ognuno, 500 dispositivi in tutto dietro un gruppo.

#### Amministratori e Tutti gli utenti

Due gruppi ci sono sempre e seguono i ruoli di questa organizzazione ([ADR 0106](../adr/0106-groups-that-follow-a-role.md)).
**Amministratori** contiene proprietari e amministratori, **Tutti gli utenti** ogni membro. Nessuno si aggiunge o si toglie a mano.

- Quando cambi un ruolo, inviti, aggiungi o sblocchi qualcuno, la pagina dice prima che cosa si apre e che cosa si chiude.
- Un test delle regole può rifiutare ciò che si apre, mai ciò che si chiude. Se un test fallisce dopo una chiusura ricevi un avviso.
- Con NeroID, chi accede per la prima volta diventa membro, quindi **Tutti gli utenti** gli si apre subito. Se un test delle regole
  non ammette il ruolo dato da NeroID, entra come membro, e un avviso dice perché.
- Gli amministratori della piattaforma che non sono membri dell'organizzazione non fanno parte di nessuno dei due.
- Non possono stare in una regola che blocca.

#### Un gruppo riempito da NeroID

Un amministratore di piattaforma può lasciar decidere a NeroID chi fa parte di un gruppo
([ADR 0089](../adr/0089-groups-from-neroid.md), in inglese). Prima lancia `neroid-product reach photos on` sul server di NeroID, per il
programma che lì si chiama `photos`. Poi, su un gruppo vuoto, scegli **Sincronizza da NeroID** e scrivi il nome della
chiave: `photos` per il gruppo `nero_neronet_open_photos`. Per questo si accede con la password che hai qui, non con NeroID.

- Chi ha la chiave entra quando accede qui, o entro 15 minuti se ha già la console aperta. Gli servono anche il ruolo di membro di
  NeroNet in NeroID e un dispositivo suo.
- Chi perde la chiave è fuori entro circa cinque minuti, anche con la console chiusa.
- Se NeroID non risponde per un'ora ricevi un avviso. Dopo un giorno il gruppo si chiude finché non risponde di nuovo. **Non far mai dipendere da
  un gruppo così il tuo stesso accesso, né quello al server di NeroID.**
- Nessuno si aggiunge o si toglie a mano, il gruppo non dà ruoli e non può stare in una regola che blocca.
- Se spegni l'accesso con NeroID, o scolleghi una persona, chi c'era esce. Rientra al suo prossimo accesso.

### Chiavi API

**Impostazioni > Chiavi API** permette a un altro programma, per esempio quello della domotica, di leggere un
poco della rete, o di inviare notifiche con un bot ([ADR 0084](../adr/0084-keys-for-other-programs.md)). Spunta che cosa può fare, scegli per quanto tempo e
copia la chiave nel programma: si vede una volta sola.

| Il programma chiede | Riceve |
|---|---|
| `GET /api/connect/v1/devices` | `devices`: `id`, `name`, `kind`, `connected` |
| `GET /api/connect/v1/services` | `services`: `id`, `name`, `answers` (`true`, `false`, o `null` dove nessuno guarda) |
| `GET /api/connect/v1/alerts` | `alerts`: `id`, `kind`, `since`, `about` |
| `POST /api/connect/v1/wake` | `202` quando il computer della chiave verrà acceso, entro circa 15 secondi |
| `POST /api/connect/v1/tell` | `202` quando il messaggio è preso in carico: `title` (facoltativo) e `text`, o `message` o `msg` |

- La chiave va nell'intestazione `Authorization: Bearer nnk_...`, solo con https, al massimo 60 volte al minuto.
- Possono comparire campi e tipi nuovi: il programma deve ignorare quello che non conosce.
- Una chiave con **Invio di notifiche** non fa altro e scrive con un solo bot, al massimo 30 volte in un'ora. Uptime Kuma e
  Apprise possono usare l'indirizzo come webhook JSON, con la stessa intestazione `Authorization`.
- Una chiave non apre nessun dispositivo e non cambia niente. Quello che sta in un segmento nascosto non si dice a
  nessuna chiave.
- Chi ha la chiave dei dispositivi e guarda a lungo può capire chi è in casa. Se perdi una chiave, premi **Revoca**.
- L'accensione vale per le cose di una rete di casa con l'accensione spuntata nel loro servizio.
- Una chiave finisce alla sua data, dopo un anno al massimo, e quando chi l'ha creata viene bloccato, tolto o non gestisce più
  la rete. Un avviso lo dice due settimane prima della data.
- Il ripristino di una copia chiude tutte le chiavi. Se rimetti un'istantanea di tutta la macchina, guarda l'elenco: una
  chiave che avevi chiuso dopo funziona di nuovo.

#### Chiavi API di gestione

Con il tipo **Gestione** un tuo programma, per esempio uno script, uno strumento o un assistente, prepara le modifiche al posto tuo. Tu le leggi e le approvi con un solo
clic ([ADR 0108](../adr/0108-keys-that-prepare-changes.md)).

1. Sul PC avvia `powershell -ExecutionPolicy Bypass -File nero.ps1 connect https://neronet.example.org`. Mostra un codice e quattro parole. Il
   programma è `tools/nero.ps1`, un solo file, niente da installare. Prima controllalo: `Get-FileHash nero.ps1` deve dare la somma scritta in `tools/nero.ps1.sha256`.
2. In **Impostazioni > Chiavi API > Crea chiave API** scegli **Gestione** e scrivi il codice. Confronta le quattro parole: devono essere uguali.
3. Scegli nome, scadenza e, per ogni area, **Nessuno**, **Lettura** o **Modifica**.

Non c'è nessun segreto da copiare. La parte privata della chiave nasce sul PC, nel suo TPM se c'è, e non ne esce mai.

- **Le modifiche attendono in «Modifiche da approvare», nella panoramica**, al massimo un giorno, e ricevi un avviso. Ogni elenco si applica
  tutto o per niente. Se intanto cambia qualcosa su cui si basa, non viene applicato e il programma deve chiedere di nuovo.
- Una sola cosa avviene subito: togliere un accesso a chi non gestisce la rete, al massimo dieci volte al giorno.
- **Ogni amministratore può connettere più programmi**, ognuno con la sua chiave, il suo nome e le sue autorizzazioni, fino a 10 in
  un'organizzazione. Per tenere più chiavi per lo stesso utente del computer, prima di ogni comando imposta `NERONET_PROFILE` con un nome a scelta.
  Questi nomi non sono un limite: ogni programma di quell'utente può usare tutte le sue chiavi. Per limitare davvero un programma alla sua
  chiave, avvialo con un altro utente o su un altro computer.
- **Per un altro programma tuo**, le richieste e il modo di firmarle sono in [api/openapi.yaml](../../api/openapi.yaml), sotto `/manage/v1`.
- **Per un programma che decide da solo**, per esempio un assistente, lascia eseguire `can`, `get`, `try`, `plan` e `state` senza chiederti conferma ogni volta. Falla chiedere prima di `do`, `connect` e
  `forget`.
- Un elenco rifiutato non torna per un giorno, ma uno diverso anche solo di una lettera può tornare. Se non sai perché un programma chiede,
  premi **Rifiuta e revoca la chiave**.
- Nessuna chiave raggiunge account, password, altre chiavi, segmenti nascosti o Nero Nuke. Regole, utenti, avvisi e registro si possono solo
  leggere.
- Il programma riceve ciò che la sua chiave può leggere. Scegli solo le aree che gli servono.
- Anche altri programmi dello stesso utente Windows possono far firmare quella chiave. Se un PC è perso o infetto, premi **Revoca**.
- Funziona dalla rete di casa e attraverso NeroNet, mai da internet.
- Finisce alla sua data, dopo 90 giorni senza utilizzo se non ne ha una, quando premi **Revoca**, quando chi l'ha creata cambia password, viene
  bloccato o non gestisce più la rete, e dopo un ripristino.
- Con la modalità sopravvivenza attiva nessuna chiave può modificare nulla.

### Servizi

**Accesso > Servizi** dà un nome a qualcosa che gira su un dispositivo: le foto, una
cartella condivisa, un desktop remoto. Scegli il dispositivo, che cos'è, chi può usarlo e
fino a quando.

In «Assegna a» scegli gruppi, utenti o dispositivi, quanti ne servono. Un gruppo è la via più rapida: dai le foto a «Casa», e chi
entra in «Casa» più avanti le ha anche lui. «Tutta la rete» lo apre a ogni dispositivo. L'accesso va a tutti quelli che hai scelto,
oppure a nessuno se per uno di loro non è possibile.

- Appena salvi, solo chi hai scelto può usare quella porta del dispositivo. Tutti gli altri
  restano fuori, anche in una rete aperta.
- Un accesso con una scadenza si toglie da solo in pochi secondi.
- Una regola che blocca vince sempre. Se qualcuno dell'elenco non riesce a entrare, la
  pagina dice perché: una regola, un altro segmento, un dispositivo bloccato, o nessun
  dispositivo che risulti suo.
- Spunta «Consenti richieste» per ricevere richieste. Tutti nell'organizzazione vedono allora che esiste.
  Le richieste compaiono in cima alla pagina.

Le persone trovano quello che possono usare in **I miei dispositivi**, con un pulsante per
aprirlo. Per una cartella condivisa il pulsante mostra l'indirizzo e i passi per ogni tipo di dispositivo. Scrivi il nome
della cartella sul server dei file, per esempio `NeroFS`, in «Cartella condivisa» del servizio: l'indirizzo apre subito
quella.

**Per dare una sola cosa a una persona**, apri **Accesso > Utenti > Membri della rete** e premi «Concedi accesso» accanto al nome.
Scegli un servizio, oppure scrivi l'indirizzo che si apre a casa (`https://192.168.7.60:8006`), e fino a quando. La stessa pagina
mostra gli accessi che ha già, con «Revoca», e che cosa impedirebbe di aprirlo: nessun dispositivo, un dispositivo non
assegnato, un computer spento, o un indirizzo che il gateway non è autorizzato ad aprire (`NERONET_LAN_NETWORKS`, si cambia
solo su quel computer). Invita questa persona con il ruolo Utente: chi amministra la rete può cambiare accessi e regole. NeroNet apre
la strada; che cosa si può fare nel programma si imposta nel programma.

Chi non trova qualcosa preme «Richiedi accesso» in **Servizi** e lo scrive con parole sue. La richiesta compare in cima a
**Accesso > Servizi**. Può attenderne una alla volta, e dieci al giorno.

Sotto ogni servizio c'è **Risoluzione problemi**. Dice in quattro righe se un loro dispositivo è collegato, se hanno il permesso, se il
computer è acceso e se il programma risponde ([ADR 0079](../adr/0079-why-a-service-does-not-open.md)). Con un pulsante lo
mandano a te: lo trovi in cima a **Servizi**, finché premi «Risolto».

Per guardare tu, premi **Verifica accesso** sulla mappa e scegli una persona e un servizio. Una linea mostra la strada fermata per
fermata, dove finisce, e un pulsante che la ripara ([ADR 0093](../adr/0093-can-it-be-reached.md), in inglese).

**Ogni servizio ha un nome nella rete**, per esempio `nerofs.casa.neronet`, da aprire al posto di
un indirizzo: `smb://nerofs.casa.neronet` nell'app File di un iPhone, per esempio. Nasce dal nome
che dai al servizio, e puoi scriverne un altro.

- Funziona su ogni dispositivo della rete, anche su un telefono con l'app WireGuard, con il
  profilo che ha già. Il gateway dei telefoni deve avere questa versione: finché non è aggiornato
  la scheda lo dice, e **I miei dispositivi** continua a mostrare il nome del dispositivo.
- Conosce il nome solo chi può usare il servizio. Per tutti gli altri non esiste.
- Il nome porta a un indirizzo tutto del servizio ([ADR 0065](../adr/0065-address-for-services.md)), alla porta
  del suo programma. Due cartelle condivise dietro lo stesso dispositivo si aprono entrambe senza scrivere la porta.
  Serve la nuova versione sul dispositivo con il servizio e su quello che serve i telefoni; fino ad allora il nome
  porta al dispositivo.
- Sparisce quando rimuovi il servizio. Per 30 giorni nient'altro può prenderlo, così chi lo ha
  ancora salvato non finisce nel posto sbagliato; lo stesso programma può riaverlo subito.
- Il finale lo scegli nelle **Impostazioni**: uno privato come `casa.internal` oppure, se gestisci
  tu questo NeroNet, una parte di un tuo dominio come `casa.example.com`. Dopo un cambio i nomi
  vecchi funzionano per 30 giorni. Una pagina web
  aperta con il nome mostra ancora l'avviso del browser se il suo certificato è per un altro nome, a meno che si apra con
  https come spiegato sotto.

#### Orari di un accesso

Un accesso può valere solo in certi giorni e orari, per esempio il computer dell'ufficio dal lunedì al venerdì, dalle 9 alle 17
([ADR 0091](../adr/0091-hours-of-an-access.md), in inglese). Quando dai un accesso, o accetti una richiesta, alla voce
**Quando** scegli «Personalizzato», poi i **Giorni**, **Dalle** e **Alle**. Se non scegli niente vale sempre.

- Conta l'orologio del posto dove sei quando dai l'accesso, anche con il cambio dell'ora.
- Se «Alle» viene prima di «Dalle», si va oltre la mezzanotte e vale il giorno di inizio: domenica 22:00-06:00 finisce lunedì
  mattina. Se sono uguali, è un giorno intero a partire da quell'ora.
- La scadenza resta e continua a valere.
- Fuori orario non entra nessuno attraverso quell'accesso, anche in una rete aperta. Chi ha un altro accesso senza orari entra
  lo stesso. L'elenco mostra «Ora chiuso».
- La persona vede in **I miei dispositivi** quando è aperto, per esempio «Aperto lun-ven 9:00-17:00», e non «nessun accesso».
- All'ora di chiusura si fermano anche i collegamenti già aperti, entro pochi secondi.
- **Se il server è spento**, i dispositivi chiudono lo stesso all'ora giusta, con il loro orologio. Per riaprire serve il server.
  Vale per i dispositivi aggiornati a questa versione, compreso il gateway dei telefoni con l'app WireGuard: uno vecchio tiene
  aperto finché non risente il server, o per un giorno al massimo.

#### Pagine web con https

Un dispositivo può aprire le pagine web dei suoi servizi, e delle cose nella sua rete di casa, con il lucchetto e senza
avvisi del browser ([ADR 0064](../adr/0064-https-door.md)). È spento finché non scegli il dispositivo.

Servono una parte finale dei nomi dentro un dominio pubblico e un certificato per `*.` quella parte. NeroNet può prenderlo
e rinnovarlo da solo, come spiegato sotto, oppure mette i file sul dispositivo chi lo gestisce.

1. Su un server gestito da `neronet-server`, apri la sua guida, attiva la rete di casa e poi «Pagine web di casa con il
   lucchetto». Su un server che avvii tu con i container, aggiungi [docker-compose.gateway-door.yml](../../docker-compose.gateway-door.yml) ai file
   del gateway; le prime righe dicono che cosa impostare. Verso Internet non si apre niente. Con il
   pacchetto `neronet-gateway` segui il suo [README](../../packaging/gateway/README.md). Su un altro server Linux avvia
   `neronet-door` accanto al nodo con un utente tutto suo, e il nodo con `SOVEREIGN_DOOR_SOCKET`,
   `SOVEREIGN_DOOR_SERVICES` e, per i programmi di quel server stesso, `SOVEREIGN_LAN_OWN_PROGRAMS=127.0.0.1:2342`.
   Con `-certificates` dai a `neronet-door` una cartella che solo il suo utente può aprire.
2. In **Accesso > Servizi**, alla voce «Pagine HTTPS», scegli il dispositivo e conferma con la tua password. Chi lo
   amministra può leggere quello che passa: scegline uno a casa tua, non un server in affitto.
3. Lì sotto premi **Ottieni certificato** per il certificato. Ti servono un account gratuito su [deSEC](https://desec.io), solo per questo, dove
   NeroNet scrive la prova che i nomi sono tuoi, e un suo token con «Can create domains» e «Can manage tokens». NeroNet usa
   il token una volta e lo annulla; quello che conserva può scrivere solo la prova. Poi ti mostra due record da aggiungere al
   tuo dominio, una volta sola. Dopo qualche minuto il certificato c'è, e si rinnova quando gli resta un terzo del tempo.
   NeroNet non ne vede mai la chiave e non ha mai bisogno di una chiave del tuo dominio. Se per tre giorni non riesce a
   rinnovarlo, o il dispositivo non fa la sua parte, ti avvisa.
   Se metti dei file tuoi nella cartella della porta vengono usati quelli: allora premi **Interrompi certificati automatici**, altrimenti
   ricevi avvisi per un certificato che nessuno usa.
4. Aggiungi una pagina web su quel dispositivo o nella sua rete di casa, o modificane una, e spunta «Apri con HTTPS». Si apre con
   `https://foto.casa.example.com`, e non più alla porta del suo programma. Chi scrive il nome senza `https` arriva lì lo stesso.

Con il container le pagine sono cose della rete di casa. Quel computer resta chiuso, perché lì ci sono anche la console e
altro: scrivi in `NERONET_LAN_OWN_PROGRAMS` un suo programma che può avere una pagina, per esempio `192.168.7.10:2283`
(nella guida di `neronet-server`: «Programmi di questo computer», solo la porta).
In `NERONET_LAN_OWN` va solo quel computer: l'indirizzo di un'altra macchina chiude i servizi di quella macchina.

Il secondo record dice che solo questo NeroNet può prendere certificati per questi nomi. Alcuni fornitori aggiungono record
che lo permettono anche ad altri: Cloudflare lo fa finché crea certificati per il tuo dominio. La console te lo dice e ti
lascia continuare. Vale per tutto quello che sta sotto la parte finale: un programma che prende da solo certificati
per un nome lì sotto viene rifiutato al prossimo rinnovo. Un dispositivo che prima apriva le pagine tiene il certificato che
ha finché non scade. Se cambi la parte finale dei nomi, aggiungi i due record per quella nuova e togli i vecchi. I nomi dei
tuoi servizi non finiscono mai negli elenchi pubblici dei certificati, la parte finale sì.

Con **Attiva**, sotto il certificato, NeroNet cerca in quegli elenchi un certificato per i tuoi nomi che non ha
chiesto lui, e ti avvisa ([ADR 0070](../adr/0070-look-in-the-certificate-lists.md)). È spento finché non lo vuoi, perché lo chiede a Cert
Spotter, un servizio esterno, che così vede la parte finale dei tuoi nomi e l'indirizzo del tuo server. Se quel certificato lo hai
preso tu, premi **Li riconosco**. Altrimenti qualcuno può scrivere nel tuo dominio: per prima cosa cambia lì la password.

Se il programma parla già https, NeroNet lo riconosce dalla sua chiave. La scheda la mostra una volta e la pagina si apre
dopo che l'hai accettata. Se la chiave cambia, la pagina si chiude finché non l'hai guardata, e se hai attivato gli
avvisi lo sai subito. La scheda dice anche quando
il programma non risponde.

Chi controlla il server controlla anche dove portano i nomi, tra le cose che il dispositivo offre. Se usi la lista firmata
dei dispositivi, le pagine sono in quella lista: firmala di nuovo dopo averne aggiunta, cambiata o tolta una. Fino ad
allora la scheda dice che manca la firma.

Un programma che sul suo computer non chiede la password a nessuno può lasciar entrare tutti quelli che hai scelto,
perché le visite arrivano da lì. Le pagine non possono cambiarsi a vicenda, ma uno script in una può comunque mettere un
cookie per tutto il dominio: tieni sotto un altro dominio una pagina di cui non ti fidi.

#### Un link per chi non installa niente

La zia vuole vedere le foto della festa e non installa niente. Un **link** apre una sola [pagina con https](#pagine-web-con-https)
in un browser qualsiasi, fino all'ora che scegli ([ADR 0092](../adr/0092-a-link-for-somebody-who-installs-nothing.md), in
inglese). **È spento finché non scegli l'ingresso.** Da casa non si apre nessuna porta: i visitatori entrano da un server in
affitto, che passa i dati senza poterli leggere.

**Che cosa serve.**

- Un dispositivo con le pagine con https e il certificato che NeroNet prende da solo, con **Ottieni certificato**. Con un
  certificato tuo non ci sono link.
- Nel tuo dominio, nessun record CAA che lasci prendere un certificato ad altri: potrebbero leggere quello che passa. NeroNet guarda una volta
  al giorno finché c'è un link, e finché ne trova uno nessun link si apre. Lo stesso se
  i server dei nomi del dominio non rispondono per tre giorni.
- Un server in affitto con un indirizzo su Internet, con la porta TCP 443 libera e aperta. È un nodo della rete. Non può essere il
  computer delle pagine, quello della console o quello da cui passano i telefoni.
- Su quel server, `neronet-entrance`: sta nel pacchetto `neronet-gateway`, installato e spento. La guida del pacchetto, alla parte
  [sui link](../../packaging/gateway/README.md#links-for-somebody-who-installs-nothing-optional-off-by-default), dice come
  accenderlo.
- Il dispositivo delle pagine e l'ingresso aggiornati a questa versione.

**Come si fa.** Lo fa un proprietario o un amministratore.

1. In **Accesso > Servizi**, nella scheda **Gateway dei link**, premi **Seleziona dispositivo** e conferma con la tua
   password. Finché è l'ingresso, quel server non raggiunge gli altri dispositivi e nessuno raggiunge lui con NeroNet: per
   amministrarlo usa un'altra strada.
2. Nel servizio della pagina premi **Crea link**, scegli fino a quando (da 15 minuti a 30 giorni) e conferma con la
   password. **Il link si vede una volta sola.** Mandalo o fai inquadrare il codice.
3. La prima volta per quella pagina, aggiungi nel tuo dominio il record che ti viene mostrato. Finché manca, il link non si apre.
   Il nome diventa visibile a tutti su Internet, e il record resta anche dopo, finché non lo togli tu.

**Chi lo riceve** lo apre nel browser e vede quella pagina. Non servono app né account di NeroNet; se il programma chiede un
suo accesso, lo chiede anche a lui. Un link si apre al massimo su **3 browser**.

**Che cosa vede l'ingresso, e che cosa no.** Vede quale nome viene chiesto, da quale indirizzo, quando e quanti dati passano.
Non vede il contenuto né il link: la cifratura finisce a casa. Chi gestisce quel server vede le stesse cose.

**Come finisce.** Alla sua ora. Con **Revoca**, o **Rimuovi** se qualcuno l'ha già usato, si chiude subito, anche per chi sta guardando. Finisce anche se spegni la pagina,
la elimini o la porti a un altro programma, se chi l'ha creato non gestisce più la rete, se cambi ingresso o scegli «Nessuno (link disattivati)», e con il ripristino di una copia. Il dispositivo che era l'ingresso resta allora bloccato, finché non lo
sblocchi in **Dispositivi**.

**Se il server è spento**, i link valgono fino alla loro ora, che il dispositivo delle pagine conosce, ma non puoi ritirarli. Per
chiudere subito, ferma `neronet-gateway-entrance` sul server in affitto.

**I rischi, in chiaro.**

- **Chi ha il link entra.** Lo può passare ad altri, e apre tutto quello che la pagina mostra senza chiedere un accesso. Non dare
  un link a una pagina che tratta chi arriva come uno di casa.
- File, console, accesso unico e pagine che comandano computer, casa, rete o account non hanno link. NeroNet li riconosce dal tipo, dal nome
  e dalla porta: un errore lo ferma, ma non sa che cosa fa ogni pagina. Aprila e guarda prima.
- **Per il programma tutti i visitatori hanno lo stesso indirizzo.** Se uno sbaglia la password più volte e il programma blocca
  quell'indirizzo, restano fuori anche gli altri che entrano con un link.
- Gli orari di un accesso non valgono per i link: un link ha solo la sua scadenza.
- Al massimo 20 link alla volta, 5 per pagina.
- Con la [lista firmata dei dispositivi](#un-elenco-dei-dispositivi-che-il-server-non-può-cambiare) non ci sono link.
- Non è ancora stato provato con un iPhone o un Android veri.

#### Stampanti e telecamere di casa

Non possono avere NeroNet, ma un dispositivo accanto può aprirle, una alla volta.

1. Apri la guida del tuo server NeroNet e premi **Attiva** sotto «Stampanti e telecamere di
   casa». Finché non lo fai è spento. Su un altro nodo imposta `SOVEREIGN_LAN_NETWORKS`, per
   esempio a `192.168.7.0/24`.
2. Nel router dai alla stampante o alla telecamera un indirizzo fisso.
3. In **Accesso > Servizi** aggiungi un servizio, scegli il dispositivo, poi «Altrove nella sua rete locale», e scrivi quell'indirizzo.

Si apre solo quella cosa, solo per le persone che scegli. Prima cambia la password con cui la
telecamera è arrivata: chi fai entrare raggiunge la sua pagina di accesso.

Una stampante che funziona con AirPrint compare da sola nell'elenco di chi può usarla, con il nome
del suo servizio, entro due minuti da quando è aggiunta e accesa. Deve rispondere sulla porta 631,
e il dispositivo che la apre deve essere il gateway del telefono. Altrimenti aggiungila una volta con
l'indirizzo che vedi in **I miei dispositivi**. Non è ancora stato provato con un iPhone e una
stampante veri.

**Lo stesso nome a casa e fuori.** Vale per ogni cosa della rete di casa: file, foto, pagine web, desktop.

1. Nel tuo DNS crea un nome che porta all'indirizzo che ha in casa, per esempio `file.example.org` a `192.168.7.62`. Ogni
   servizio può avere il suo.
2. Modifica il servizio e spunta «Stesso indirizzo in casa e fuori». È spento finché non lo fai.

A casa, con la VPN spenta, il nome porta dritto lì. Fuori, con la VPN accesa, NeroNet porta lo stesso nome al servizio. Sui
dispositivi con l'app WireGuard non cambi nulla, nemmeno quando aggiungi un servizio. Più servizi sulla stessa macchina
possono avere lo stesso nome, ognuno con la sua porta. Entra solo chi è nell'elenco di ciascuno.

- Su iPhone, iPad e Mac la VPN si spegne da sola in casa e si accende fuori: apri il portale dal dispositivo, aggiungilo,
  scrivi il nome del Wi-Fi di casa e installa il profilo. Se il collegamento c'è già, attiva nell'app la connessione su
  richiesta per la rete cellulare e per il Wi-Fi, tranne quello di casa. Il dispositivo lo riconosce però solo dal nome.
  Su un Wi-Fi estraneo con lo stesso nome, o con la VPN spenta fuori casa, può offrire l'accesso a chi ha quell'indirizzo
  lì: usa password lunghe, che non usi altrove.
- Windows a volte chiede il nome al Wi-Fi in cui si trova, e un browser può avere un suo DNS. Se fuori casa il nome non si
  apre, nell'app WireGuard aggiungi una volta l'indirizzo di casa agli IP consentiti (`AllowedIPs`), per esempio
  `192.168.7.62/32`. Così funziona anche l'indirizzo con i numeri.
- Un computer che usa il programma NeroNet al posto di WireGuard apre il servizio con il suo nome NeroNet.
- Di due case con lo stesso indirizzo e la stessa porta può usarlo una sola.
- Metti una password a ogni programma che apri così, anche alle pagine web.
- Nel tuo DNS dai al nome una durata (TTL) breve, per esempio 60 secondi: così un telefono appena uscito di casa non resta
  fermo sull'indirizzo di lì.
- Se usi la lista firmata dei dispositivi, firmala di nuovo dopo aver messo la spunta o cambiato indirizzo o dispositivo.

**Un computer che va a dormire.** Modifica il suo servizio e spunta «Riattiva all'apertura». Da quel momento chi può
aprirlo lo sveglia aprendolo. È spento finché non metti la spunta.

1. Sul computer consenti il Wake-on-LAN: nelle impostazioni del BIOS o UEFI, e in Windows sulla scheda di rete, alla voce
   Risparmio energia. Collegalo con il cavo: via Wi-Fi quasi nessun computer si sveglia.
2. Lascialo acceso qualche minuto, così il dispositivo accanto vede la sua scheda di rete. L'indirizzo della scheda resta su
   quel dispositivo.
3. Lascialo dormire e apri il servizio da fuori. Può volerci un minuto. Se l'app rinuncia prima, riprova.

- Il dispositivo accanto deve restare acceso, avere Linux ed essere nella stessa rete: non dietro un secondo router, e non in un
  contenitore con una rete sua. Ci pensa la guida del tuo server NeroNet quando attivi la rete di casa. Su un server di cui avvii tu i
  container, aggiungi [docker-compose.gateway-wake.yml](../../docker-compose.gateway-wake.yml) ai file.
- Anche ciò che apre il servizio da solo, per esempio una copia automatica delle foto, sveglia il computer.
- Una pagina aperta in https non lo sveglia. Aperta con il suo indirizzo e la porta, sì.

#### Tutta la rete di casa

Per ogni dispositivo scegli: solo lui, oppure anche tutto quello che c'è nella sua rete. Cinque
case con gli stessi indirizzi possono essere aperte insieme.

1. Fai dire di sì al dispositivo. Per il tuo server NeroNet premi **Attiva** sotto «Tutta la
   rete di casa» nella sua guida. Per un altro server Linux spunta la casella quando lo aggiungi
   in **Dispositivi**. Se c'è già, riavvialo con `SOVEREIGN_LAN_NETWORKS=auto` e
   `SOVEREIGN_LAN_WHOLE=true`. Prima aggiorna il server.
2. In **Accesso > Servizi**, sotto «Reti locali», premi **Condividi tutta la rete**,
   dai un nome al posto e scegli chi può usarlo e fino a quando.
3. La scheda mostra gli indirizzi: `192.168.7.60` in casa da fuori è, per esempio,
   `100.112.7.60`. Un telefono con l'app WireGuard non ha bisogno di un codice nuovo. Una cosa
   può anche avere un nome.

Le persone che scegli raggiungono tutto quello che c'è, anche quello senza password. Il
dispositivo che apre la rete invece resta chiuso. Un secondo dispositivo nello stesso posto può
fare da riserva: apri anche la sua rete e rispondi «Nella stessa sede di …». Scegli solo dispositivi
che restano sempre lì: in un'altra casa gli stessi indirizzi sono di qualcun altro. La riserva
subentra solo se esce su Internet dallo stesso indirizzo del primo; se non può, la scheda lo dice.
Se il router ha cambiato indirizzo mentre il primo era spento, nessuno subentra finché non torna. A
un indirizzo scritto a mano (`SOVEREIGN_PUBLIC_ENDPOINT`) NeroNet crede: non dare lo stesso a
dispositivi in due posti.

Per chiudere una casa con una regola indica il suo intervallo, per esempio `100.112.7.0/24`. Una
regola sul dispositivo che la apre chiude anche la casa solo se chiude tutto su quel dispositivo;
quella su una sua porta riguarda soltanto lui.

Se usi la lista firmata dei dispositivi, firmala di nuovo dopo aver aperto una casa. Al ping
risponde il dispositivo di casa, se lo fa anche lì, e una regola che chiude tutto chiude anche
quello. Gli elenchi che si riempiono da soli, come AirPrint, restano vuoti. Per chiudere togli una
persona dall'elenco, rimuovi la scheda o disattiva la funzione sulla macchina: i collegamenti
aperti finiscono subito.

Un nodo in un contenitore vede solo gli indirizzi del contenitore. Scrivi quelli del computer
che lo ospita in `SOVEREIGN_LAN_OWN`, separati da virgole, altrimenti si possono aprire anche i suoi programmi. Quelli che
vuoi poter aprire uno per uno vanno in `SOVEREIGN_LAN_OWN_PROGRAMS`, per esempio `192.168.7.10:2283`; uno che oggi è
aperto e che lì non c'è si chiude. Scrivi solo quel computer: l'indirizzo di un'altra macchina della casa, per esempio un
NAS, chiude i servizi di quella macchina. Poi scrivi la rete per esteso, con la sua misura vera: con `/16` al posto di `/24` il nodo non conosce
l'indirizzo di broadcast della casa e non lo rifiuta. Il gateway del server non accetta `auto`. La guida
del server fa tutto questo per te.

### Accesso temporaneo per un ospite

Un ospite vuole stampare, o guardare le foto della festa per una settimana. Con un **accesso temporaneo** (qui sotto «pass») non gli serve un account
([ADR 0090](../adr/0090-a-pass-for-a-visitor.md), in inglese). Lo crea un proprietario o un amministratore.

1. In **Dispositivi** premi **Nuovo accesso temporaneo**. Scrivi un nome, spunta da 1 a 20 servizi e scegli la **Durata**: da 3 ore a una
   settimana, oppure un'altra data, da 15 minuti a 30 giorni.
2. Premi **Crea**. **Il codice si vede una volta sola.**
3. L'ospite installa l'app gratuita «WireGuard», tocca +, sceglie il codice QR e inquadra il primo codice.
4. Accende il collegamento e apre il servizio: sotto ci sono l'indirizzo e, per le pagine web, un secondo codice.

**Che cosa raggiunge.** Solo i servizi scelti, anche in una rete aperta. Nessuno raggiunge il telefono dell'ospite. Una regola
che blocca vince sempre: se una chiude un servizio scelto, il pass non viene creato. Una rete intera e lo schermo di un computer
non si possono dare.

L'ospite apre i servizi con l'indirizzo, non con il nome: il pass non cambia il DNS del suo telefono. Il lucchetto delle
[pagine con https](#pagine-web-con-https) vale per i nomi, quindi per lui non c'è.

**Come finisce.** Alla sua ora, da solo. Prima, nella pagina del pass in **Dispositivi**, puoi usare **Cambia scadenza**
o **Revoca**, che diventa **Rimuovi** quando l'ospite è già entrato. Finisce anche se chi l'ha creato non gestisce più la rete, e il ripristino di una copia chiude tutti i pass.
Non si cambia in altro: per altri servizi ritiralo e creane uno nuovo.

**Se il server è spento**, il pass finisce lo stesso: il gateway dei telefoni conosce l'ora di fine. Perciò il computer da cui
passano i telefoni deve essere aggiornato a questa versione, altrimenti la console non crea il pass. Per creare, ritirare o
cambiare un pass serve il server.

Da sapere:

- Chi ha il codice, o il profilo, ha il pass. Si può passare ad altri.
- Al massimo 20 pass alla volta.
- Con la [lista firmata dei dispositivi](#un-elenco-dei-dispositivi-che-il-server-non-può-cambiare) non ci sono pass.
- Non è ancora stato provato con un iPhone o un Android veri.

### Honeypot

**Sicurezza > Honeypot** mette una porta finta su un dispositivo: una cartella condivisa, un
desktop remoto, un terminale. Nessuno ha motivo di aprirla. Se un programma entrato in uno
dei tuoi dispositivi comincia a curiosare, vedi quale dispositivo è stato. Scegli un
dispositivo sempre acceso, e qualcosa che non ha davvero.

- **Ha provato a usarla** vuol dire che qualcosa si è collegato e ha cominciato a parlare. Se
  non sai perché, premi prima «Blocca il dispositivo» e controllalo dopo.
- **Ha guardato** vuol dire che qualcosa ha solo aperto la porta. Lo fanno anche i programmi
  che elencano i dispositivi di una rete. Per uno di quelli premi «Ignora questo dispositivo».
- Dietro una trappola non c'è niente: nessun file e nessun programma. Su Internet non si apre
  nulla.
- Se un programma vero usa quella porta, il dispositivo la lascia stare e la pagina lo dice.
- I tentativi si conservano per 90 giorni.

I telefoni e i dispositivi con un NeroNet più vecchio non possono tenere una trappola.

### Pubblicità, tracciatori e siti pericolosi

**Impostazioni > Filtro DNS** permette a un gateway di non aprire gli indirizzi che servono a
mostrare pubblicità, a seguire le persone o a truffarle. Funziona per tutte le app di un telefono o di un computer che usa
l'app WireGuard, mentre è collegato, e per chi esce su Internet da un dispositivo della rete. Sui dispositivi non cambia
niente. È spento finché non scegli, per ogni gateway o uscita:

- **Elenchi di blocco di NeroNet.** Scegli che cosa: pubblicità e tracciatori, il tipo più severo, i siti pericolosi. Il
  server scarica le liste una volta al giorno e i dispositivi le prendono dal server. Se un sito non si apre,
  scrivi il suo nome in "Domini consentiti": se è in una lista, si riapre entro pochi minuti. Se una pagina si apre ma
  funziona male, il nome bloccato è un altro che lei usa: togli "Protezione rigorosa", oppure scegli per un momento "Nessun filtro" per capire se dipende dal filtro.
- **Server DNS personalizzato**, per esempio AdGuard Home o Pi-hole. Scrivi il suo indirizzo, per esempio
  `192.168.7.5`, oppure `192.168.7.5:5353` se non sta sulla porta abituale. Il dispositivo deve essere nella stessa rete di
  casa. Da quel momento decide solo il tuo filtro, e le liste di NeroNet non si usano. Il filtro vede tutti questi
  dispositivi come uno solo, il gateway. Se è spento, passa tutto finché non torna, e la pagina lo dice.
  **Togli il gateway dal suo limite di domande**, perché chiede per molte persone insieme: in AdGuard Home scrivi il suo
  indirizzo in "Lista consensi per limitazione velocità", nelle impostazioni DNS; in Pi-hole metti `dns.rateLimit.count` e
  `dns.rateLimit.interval` a 0. Oltre il limite i nomi passano senza filtro.

I nomi dei tuoi servizi funzionano in tutti e due i casi, anche un nome tuo che apre da fuori qualcosa di casa.

NeroNet non annota che cosa viene chiesto. Il tuo filtro forse sì: guarda nelle sue impostazioni. Chi ha un
dispositivo che lo usa legge in **I miei dispositivi** che chi gestisce il filtro può vedere i nomi dei siti che apre.

Non vale per un dispositivo con la VPN spenta, per le app di NeroNet quando non usano un'uscita, per un browser con un DNS
sicuro scelto a mano e per il Relay privato di iCloud. Se un dispositivo esce da un'altra macchina, conta quello che hai
scelto per quell'uscita.

### Nomi che conosce solo casa tua (split DNS)

Se in casa hai un server DNS con nomi tuoi, per esempio `nas.casa.example.com`, **Impostazioni > Split DNS** li fa funzionare
anche da fuori, su telefoni e computer con l'app WireGuard. Tutti gli altri nomi vanno dove andavano prima, quindi il tuo server
DNS non vede che cosa si cerca su Internet.

1. Apri **Impostazioni > Split DNS** e trova il tuo gateway.
2. In **Domini** scrivi le parti finali dei tuoi nomi, una per riga, per esempio `casa.example.com` o `internal`.
3. In **Indirizzo del server DNS** scrivi il suo indirizzo nella rete di casa, per esempio `192.168.7.5`.
4. Scegli **Salva**. Dopo pochi secondi la pagina dice se il server DNS risponde.

Un dispositivo riceve solo i nomi di ciò che può aprire: prima crea un [servizio](#servizi) per quella cosa e spunta «Stesso
nome anche fuori dalla rete locale». Per chi non può aprirla quel nome non esiste, e gli elenchi di nomi non vengono mai dati.

Se il server DNS è spento, questi nomi non si aprono e non vengono chiesti a nessun altro. Tutti gli altri continuano a funzionare.

Se avevi scelto **Server DNS personalizzato** in **Filtro DNS** solo per questi nomi, ora puoi mettere lì "Nessun filtro" o gli
elenchi di blocco di NeroNet.

### Avvisi sul telefono o sul computer

**Avvisi > Canali di notifica** ti avvisa, anche con la console
chiusa, quando qualcuno usa una trappola, quando un dispositivo o una richiesta di accesso ti
aspetta, o quando un gateway, un'uscita, un dispositivo che apre un'altra rete o il computer con NeroFS non risponde
da 10 minuti. Suonano anche i problemi di NeroFS: un disco pieno o che dà errori, una copia di sicurezza in ritardo.
Chi gestisce la piattaforma viene avvisato quando resta poco spazio sul disco del server stesso: quando è pieno
nessuno può entrare e nessun dispositivo può aggiungersi. La **Panoramica** dice allora che cosa fare. Se il server si era spento per più di
5 minuti, riceve un solo avviso quando torna: da che ora a che ora, e se è tornato tutto. Ti avvisa anche quando un'altra persona diventa owner o amministratore o riceve
una password nuova, e quando qualcun altro cambia la tua. Chi gestisce la piattaforma lo sa per
gli owner e gli amministratori nuovi di ogni organizzazione. Questi avvisi arrivano al massimo ogni
dieci minuti, con il numero delle persone. Un portatile spento non fa partire avvisi. Attivali in ogni browser in cui vuoi
essere avvisato.

La pagina **Avvisi**, dopo la panoramica, elenca che cosa aspetta adesso, da quando, ognuno con un pulsante che porta dove
si risolve, e che cosa è finito negli ultimi 7 giorni.

Finché nessuno ha attivato gli avvisi, la **Panoramica** lo dice. Non si perde niente: quello che non va ancora viene
detto al primo browser che li attiva, e un avviso che non è arrivato a nessuno viene ritentato ogni ora.

- Su iPhone o iPad metti prima la console sulla schermata Home (Condividi, Aggiungi alla
  schermata Home) e aprila da lì. Apple permette gli avvisi solo così.
- La console va aperta in HTTPS, con un certificato di cui il browser si fida, e il server
  deve poter uscire su Internet.
- Un avviso non contiene mai un nome o un indirizzo. Viaggia cifrato attraverso chi fa il
  browser (Apple, Google, Mozilla o Microsoft), che vede l'indirizzo del tuo server e quando
  è partito qualcosa.
- Se esci dall'account, in quel browser si spengono. «Invia notifica di prova» fa vedere se arrivano.
- Un telefono perso continua a riceverli finché non lo disattivi in **Altri browser**.
- Se non sei più amministratore non arriva niente, e trovi i tuoi browser in **Privacy**, per
  disattivarli.

Gli stessi avvisi possono arrivare su **Telegram**, con un bot che è solo tuo ([ADR 0086](../adr/0086-alerts-on-telegram.md)). È spento finché
chi gestisce la piattaforma non crea un bot con @BotFather e ne incolla il token in **Avvisi > Canali di notifica**. Poi ogni
amministratore collega lì la sua chat: apre il bot con il codice, tocca Avvia, e conferma in NeroNet che l'account è il suo.

- Telegram può leggere questi avvisi e vede quando arrivano; quelli del browser per strada non li legge nessuno. Non contengono nomi né indirizzi.
- Chi ha il token può scrivere come il tuo bot. Se è finito in altre mani, scrivi `/token` a @BotFather e collega quello nuovo: le
  chat restano collegate.
- Il bot non chiede mai una password. Risponde ai comandi solo dopo che li hai consentiti (più sotto).
- Un altro programma può usare lo stesso bot per scrivere. Non deve leggere quello che gli arriva nel momento in cui colleghi una chat.

Un server senza corrente non può avvisarti. In **Avvisi > Canali di notifica** lo può fare un tuo
dispositivo acceso in un altro posto, per esempio un gateway su un piccolo server in affitto
([ADR 0085](../adr/0085-told-from-outside.md)). È spento finché chi gestisce la piattaforma non sceglie il dispositivo, con la
sua password. Dopo 5 minuti senza risposta arriva l'avviso, e quando il server torna dice da quando a quando è mancato. Dopo averlo
scelto manda una prova. Un dispositivo nella stessa casa non serve: si spegne insieme al server. Uno che sembra nella rete del server porta un avvertimento. Un aggiornamento si annuncia da solo e non
fa partire avvisi. Prima di fermare a lungo il server a mano, esegui `node scripts/planned-stop.js` nel contenitore del backend:
per 30 minuti non arriva niente.

Questo avviso può arrivare anche su Telegram ([ADR 0087](../adr/0087-telegram-from-outside.md), in inglese). Serve un secondo
bot, non quello del server: quel dispositivo deve tenerne il token. Premi **Configura** accanto a quel bot
([ADR 0100](../adr/0100-the-bots-in-one-place.md), in inglese). Se la tua chat è collegata al primo bot, NeroNet crea il secondo da quello: confermi in
Telegram, poi qui. Il primo bot deve avere **Bot Management Mode** acceso, una volta sola, nelle impostazioni che @BotFather apre per lui. Con
**Inserisci token** lo crei a mano. Poi collega la tua chat e fai una prova. Con **Doppio avviso** anche il secondo bot ti dice che c'è un avviso,
senza dire quale. Se il dispositivo viene rubato, venduto
o non è più tuo, scrivi `/revoke` a @BotFather e scegli quel bot: il vecchio token non vale più niente.

**Altri programmi.** Nella stessa pagina, **Aggiungi bot** dà un nome con cui i tuoi programmi scrivono tramite il bot del server,
in un argomento tutto loro ([ADR 0102](../adr/0102-bots-for-other-programs.md), in inglese). Per gli argomenti attivali per quel bot in @BotFather; senza, i messaggi
stanno nella chat con quel nome davanti. Poi crea una chiave API con **Invio di notifiche** e mettila nel programma. Gli altri owner e
amministratori premono **Connetti chat** per riceverli anche loro. **Crea bot separato** crea invece un bot a parte, con la sua chat.
Gli indirizzi web nei messaggi vengono tolti, se non li consenti in **Modifica**. Telegram può leggere quello che inviano i
programmi. Rimuovendo un bot terminano le sue chiavi; la pagina prima dice quante.

**Un bot che hai già.** Alcuni programmi sanno inviare solo con un token di Telegram. Aggiungi un nome come sopra, scegli **Connetti bot esistente** nel suo menu
e inserisci il nome utente di quel bot. In @BotFather attiva **Bot-to-Bot Communication Mode** per tutti e due i bot, fai inviare dal tuo bot il codice che vedi
al bot del server e conferma. Poi imposta nel programma `@nome_utente_del_bot_del_server` al posto della tua chat. I messaggi arrivano dove arrivano quelli con una chiave API, e il
token resta nel programma ([ADR 0103](../adr/0103-commands-and-other-bots-through-the-first-one.md), in inglese).

**Comandi.** Quando la tua chat è connessa, scegli **Comandi** nel menu del bot del server, spunta quello che vuoi e per quanto tempo, e conferma con la tua
password. In Telegram `/status`, `/devices` e `/alerts` mostrano come sta la rete, `/wake` accende un computer che hai spuntato e prima chiede conferma, `/help` elenca
quello che puoi fare. `/disable` disattiva subito i comandi di tutti; lo può inviare chiunque abbia la chat connessa. Nessuno ha comandi finché non li consente per
sé, e da Telegram non si può cambiare niente in NeroNet.

- Chi usa il tuo account Telegram può inviarli. Attiva la verifica in due passaggi in Telegram.
- Non far gestire questo bot da un altro bot: potrebbe prenderne il token.
- Se un altro programma legge lo stesso bot, dopo due minuti i comandi si disattivano e vieni avvisato. Vale anche per una copia di prova di questo server: non farle raggiungere `api.telegram.org`.
- Dopo il ripristino di un backup i comandi e i bot connessi vanno consentiti di nuovo.

Chi ha una password scelta da un'altra persona, per un account nuovo o in seguito, trova una nota in
ogni pagina dopo l'accesso, e lì sceglie la sua. Fino ad allora quella password la conoscono in due.
Owner e amministratori possono cambiare la propria quando vogliono in **Il mio account > Accesso locale**, sotto il loro nome. Le altre sessioni dell'account finiscono.

### Come sta l'archivio NeroFS

Se su un dispositivo c'è NeroFS e i due sono collegati, la **Panoramica** mostra come sta: tutto
bene, che cosa non va e che cosa fare, oppure che NeroFS non risponde. I problemi veri arrivano
anche come avvisi, le note no. Un avviso non dice mai il nome di un file.

Il collegamento è spento finché chi gestisce quel computer non lo accende. Con il pacchetto `neronet-gateway` basta un
comando, `sudo neronet-nerofs on`. Altrimenti si accende da tutte e due le parti: il nodo con `-storage-socket`, NeroFS con `nerofs alerts neronet on`
([What is wrong with the storage](../STORAGE_ALERTS.md), in inglese). NeroFS lo sa fare dal 23
dicembre 2026.

Funziona con: ogni modifica di NeroNet viene provata insieme al NeroFS del 26 dicembre 2026 (`365f5da`): cartelle
condivise, spazi per i file e questi avvisi.

### Quando un dispositivo non è collegato

La sua pagina dice il motivo a parole e che cosa provare: non ha mai parlato con la console,
ha smesso di farlo, è bloccato, o il suo gateway non risponde. L'app Android dice se la console non ha risposto, ha
rifiutato il telefono o non lo lascia entrare nella rete, oppure se nessun altro dispositivo ha
risposto; su un computer lo dice `neronet-appctl status`, in inglese.

## Privacy

**Sicurezza, Privacy** elenca che cosa conserva il server su persone e dispositivi, e fino a
quando. Può leggerla chiunque abbia un account, anche dal menu dell'account. Il super-admin
decide due cose:

- **Conservazione**: 30 giorni, 90 giorni, 1 anno o sempre. Un server
  nuovo parte da 90 giorni. Un server che al momento dell'aggiornamento aveva già un registro
  lo conserva per sempre finché non scegli. Un termine più breve cancella subito e non si può
  annullare. Il controllo di integrità continua a coprire ciò che resta.
- **Se scrivere gli indirizzi di rete.** Senza, il registro dice chi è entrato ma non da dove.
  Gli indirizzi delle sessioni aperte si cancellano subito; quelli già nel registro spariscono
  quando le loro voci scadono.

Le voci che riguardano un segmento nascosto si mostrano solo a chi lo ha aperto: la pagina lo dice a tutti, sempre. Le voci
sulle password nascoste e sulle cancellazioni che avviano si mostrano solo alla persona che riguardano, con i suoi segmenti
nascosti aperti, e solo da quando ha la password di sblocco di oggi. Nessuna sessione riceve i numeri e le impronte della catena o il conto delle voci, e
un'esportazione dalla console dice di non essere completa. Le voci e il loro controllo non cambiano.

Le copie inviate a un SIEM lasciano fuori quello che riguarda cose nascoste, tutte le voci sulle password nascoste e i numeri e
le impronte della catena. Aggiungere, modificare o rimuovere una destinazione chiede la tua password (`password` nella richiesta)
e lascia una riga nel registro, di un indirizzo web con il solo host.

Il registro completo, con numeri, impronte e segmenti nascosti, si scrive sul server, una voce per riga in JSON. Accanto viene
stampato il controllo della catena:

```
docker compose exec -T backend node scripts/export-log.js > registro-neronet.jsonl
```

`--organization <id>`, `--since <data>` e `--until <data>` (per esempio `2026-12-31`, in UTC) ne prendono una parte. Chi ha il
file può leggere tutto: tienilo dove puoi arrivare solo tu. Se il comando finisce con un errore, il file non è completo.

Non si cancella nulla se un'organizzazione ha un blocco legale sui dati, o se la parte vecchia
del registro è stata alterata: in quel caso controllala prima nella pagina Registro attività. Le copie di
sicurezza, i registri scaricati e le copie inviate a un SIEM non vengono toccati.

**Cronologia**, sulla mappa, mostra a proprietari, amministratori, amministratori di rete e revisori quando ogni dispositivo era
collegato, minuto per minuto, negli ultimi 7 giorni. In una famiglia dice quando qualcuno era sveglio o a casa. Ognuno lo legge
nella propria pagina Privacy. Se non deve vederlo nessuno, spegni **Cronologia connessioni** in quella pagina: sparisce per
tutti, anche per te. Riacceso, mostra solo quello che viene dopo. Le misure dietro ai grafici restano 7 giorni in ogni caso.

Gli **avvisi passati** restano 7 giorni: che cos'era, quando è cominciato e quando è finito, senza nomi. Li può rileggere solo chi riceve
quell'avviso, e di un dispositivo in un segmento nascosto non si dice niente. Con **Cronologia** spenta nessuno può rileggere quando un dispositivo non rispondeva
([ADR 0095](../adr/0095-alerts-that-are-over.md), in inglese).

Il registro del server web non contiene gli indirizzi dei visitatori, e ogni servizio conserva
circa 30 MB di registri. nginx scrive ancora l'indirizzo di un client che provoca un errore.

## Trasporti

L'overlay è WireGuard (wireguard-go, in userspace di default). La chiave pre-condivisa di
ogni coppia ruota ogni due minuti; questa rotazione è crittografia classica. L'handshake tra
due nodi unisce X25519 e ML-KEM-768, che è post-quantum, quando entrambi lo supportano.
**Impostazioni > Crittografia post-quantistica** dice quali dispositivi non possono ancora, e lì un interruttore li
lascia fuori finché non sono aggiornati. Con un gateway lasciato fuori perdono gli altri dispositivi anche i telefoni che
passano da lui. Perché un nodo lo pretenda qualunque cosa dica la console, imposta su di lui
`SOVEREIGN_POST_QUANTUM=required`: rifiuta allora i tunnel senza questa protezione, e una console o un relay il cui TLS non la offre (il
nginx della console la offre). Aggiorna la console prima dei nodi, oppure riavviali
dopo. Con `required` un gateway rifiuta anche i dispositivi con WireGuard standard, il cui
handshake è classico con una chiave pre-condivisa: per servirli imposta
`SOVEREIGN_POST_QUANTUM_PROFILES=true` solo sul gateway, oppure fai controllare al nodo la tua lista
firmata dei dispositivi. Con più di un gateway usa la lista firmata: due gateway che hanno entrambi
l'impostazione farebbero comunque un tunnel classico tra loro se una console disonesta indicasse uno dei due
come dispositivo standard. Nello stack compose entrambe si possono mettere in `.env`. Le app non
hanno questa impostazione: usano l'handshake ibrido con ogni nodo che lo supporta. Se metti un tuo
reverse proxy davanti alla console, serve OpenSSL 3.5 o un'altra libreria TLS con
X25519MLKEM768 perché anche quel collegamento sia ibrido. Due nodi
si collegano direttamente via UDP quando possono, anche dietro router di casa, e altrimenti
passano da un relay DERP; una coppia sul relay passa alla via diretta appena ce n'è una. Per
questo il relay risponde a STUN in UDP sulla stessa porta del suo indirizzo HTTPS: apri quella
porta in UDP oltre che in TCP. Limiti del relay e come cambiarli:
[ADR 0051](../adr/0051-direct-paths-and-relay-limits.md).

Tra loro i nodi parlano WireGuard. Un telefono o un computer che usa un'app degli store può
collegarsi al gateway in quattro modi, scelti quando si aggiunge il dispositivo e permessi nelle
Impostazioni:

| Modo | Quando serve |
|---|---|
| WireGuard | Reti normali. È quello predefinito |
| WireGuard dentro HTTPS, TCP 443 | Uffici, alberghi e scuole che lasciano uscire solo il traffico web |
| AmneziaWG | Reti che riconoscono e bloccano le VPN. L'app AmneziaWG deve essere aggiornata |
| VLESS + REALITY | Reti molto censurate. Spento finché non imposti `NERONET_REALITY_DEST` |

Ognuno ha bisogno di una sua porta sul gateway. OpenVPN, IKEv2 e Hysteria2 sono esclusi di
proposito: [ADR 0063](../adr/0063-which-vpn-protocols.md) (in inglese) spiega perché, e come
scegliere un sito di copertura che mantiene VLESS ibrido post-quantum.

## Disponibilità e backup

Lo stack standard ha un'istanza per servizio. `docker/docker-compose.ha.yml` descrive un
cluster Patroni a tre nodi con HAProxy e due istanze del control plane; non è mai stato
provato come cluster, e Valkey vi è un'istanza singola. I job periodici girano solo sul
leader eletto.

Il servizio restic opzionale esegue backup cifrati ogni sei ore e li copia nel
repository secondario configurato. La guida [backup e ripristino](backup-restore.md)
descrive verifica, segreti di recupero, retention e drill distruttivo di test.

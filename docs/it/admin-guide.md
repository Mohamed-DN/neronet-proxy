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

Dispositivi, **Aggiungi dispositivo**, **Server o computer Linux sempre acceso**. Scrivi il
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

### Quarantena e revoca

| Azione | Richiesta | Effetto |
|---|---|---|
| Quarantena | `POST /api/nodes/{id}/action` `{"action":"quarantine","reason":"..."}` | Il nodo esce dai peer di tutti entro un heartbeat, e la sua credenziale smette di funzionare |
| Fine quarantena | `POST /api/nodes/{id}/action` `{"action":"lift_quarantine"}` | Rientra |
| Revoca | `DELETE /api/nodes/{id}` | La chiave è revocata e comunicata a tutti i nodi; il nodo non può registrarsi di nuovo con essa |

`scripts/dev/scenarios/overlay.sh quarantine` e `revoke` le mostrano su uno stack
avviato, con traffico vero.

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
- **Un blocco vale nei due sensi.** Bloccare tutte le porte da A a B ferma anche ciò che B
  apre verso A, perché le risposte di A sono bloccate.
- **Ordine.** Si controlla prima il numero più basso, da 1 a 65535; fra due regole con lo
  stesso numero, la più vecchia. ICMP non ha porte.
- **Di chi è la regola.** Una regola appartiene all'organizzazione di chi la scrive. Solo il
  super-admin della piattaforma può indicarne un'altra in `organization_id`, o `null` per
  una regola di tutte le organizzazioni.

Una prova della policy (`/api/acl/tests`) registra ciò che deve continuare a
funzionare; una modifica che la romperebbe viene rifiutata.

### Servizi

**Accesso > Servizi** dà un nome a qualcosa che gira su un dispositivo: le foto, una
cartella condivisa, un desktop remoto. Scegli il dispositivo, che cos'è, chi può usarlo e
fino a quando.

- Appena salvi, solo chi hai scelto può usare quella porta del dispositivo. Tutti gli altri
  restano fuori, anche in una rete aperta.
- Un accesso con una scadenza si toglie da solo in pochi secondi.
- Una regola che blocca vince sempre. Se qualcuno dell'elenco non riesce a entrare, la
  pagina dice perché: una regola, un'altra sotto-rete, un dispositivo bloccato, o nessun
  dispositivo che risulti suo.
- Spunta «Tutti vedono che esiste e possono chiedere di usarlo» per ricevere richieste.
  Compaiono in cima alla pagina.

Le persone trovano quello che possono usare in **I miei dispositivi**, con un pulsante per
aprirlo.

### Trappole

**Sicurezza > Trappole** mette una porta finta su un dispositivo: una cartella condivisa, un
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

### Quando un dispositivo non è collegato

La sua pagina dice il motivo a parole e che cosa provare: non ha mai parlato con la console,
ha smesso di farlo, è bloccato, o il suo gateway non risponde. L'app Android dice se la console non ha risposto, ha
rifiutato il telefono o non lo lascia entrare nella rete, oppure se nessun altro dispositivo ha
risposto; su un computer lo dice `neronet-appctl status`, in inglese.

## Privacy

**Sicurezza, Privacy** elenca che cosa conserva il server su persone e dispositivi, e fino a
quando. Può leggerla chiunque abbia un account, anche dal menu dell'account. Il super-admin
decide due cose:

- **Per quanto si conserva il registro**: 30 giorni, 90 giorni, 1 anno o sempre. Un server
  nuovo parte da 90 giorni. Un server che al momento dell'aggiornamento aveva già un registro
  lo conserva per sempre finché non scegli. Un termine più breve cancella subito e non si può
  annullare. Il controllo di integrità continua a coprire ciò che resta.
- **Se scrivere gli indirizzi di rete.** Senza, il registro dice chi è entrato ma non da dove.
  Gli indirizzi delle sessioni aperte si cancellano subito; quelli già nel registro spariscono
  quando le loro voci scadono.

Non si cancella nulla se un'organizzazione ha un blocco legale sui dati, o se la parte vecchia
del registro è stata alterata: in quel caso controllala prima nella pagina Registro. Le copie di
sicurezza, i registri scaricati e le copie inviate a un SIEM non vengono toccati.

Il registro del server web non contiene gli indirizzi dei visitatori, e ogni servizio conserva
circa 30 MB di registri. nginx scrive ancora l'indirizzo di un client che provoca un errore.

## Trasporti

L'overlay è WireGuard (wireguard-go, in userspace di default). La chiave pre-condivisa di
ogni coppia ruota ogni due minuti; questa rotazione è crittografia classica. L'handshake tra
due nodi unisce X25519 e ML-KEM-768, che è post-quantum, quando entrambi lo supportano. Quando
tutti i nodi sono aggiornati, imposta `SOVEREIGN_POST_QUANTUM=required` su ciascuno per
rifiutare i tunnel senza questa protezione. Due nodi
si collegano direttamente via UDP quando possono, anche dietro router di casa, e altrimenti
passano da un relay DERP; una coppia sul relay passa alla via diretta appena ce n'è una. Per
questo il relay risponde a STUN in UDP sulla stessa porta del suo indirizzo HTTPS: apri quella
porta in UDP oltre che in TCP. Limiti del relay e come cambiarli:
[ADR 0048](../adr/0048-direct-paths-and-relay-limits.md). L'offuscamento stile AmneziaWG esiste nel codice e il
nodo non lo attiva. Non esistono trasporti OpenVPN o VLESS.

## Disponibilità e backup

Lo stack standard ha un'istanza per servizio. `docker/docker-compose.ha.yml` descrive un
cluster Patroni a tre nodi con HAProxy e due istanze del control plane; non è mai stato
provato come cluster, e Valkey vi è un'istanza singola. I job periodici girano solo sul
leader eletto.

Il servizio restic opzionale esegue backup cifrati ogni sei ore e li copia nel
repository secondario configurato. La guida [backup e ripristino](backup-restore.md)
descrive verifica, segreti di recupero, retention e drill distruttivo di test.

# Backup e ripristino

Il profilo opzionale `backup` esegue backup restic cifrati ogni sei ore. Un set
completo contiene dump PostgreSQL custom, manifest SHA-256 canonico e file backend
(identità di federazione e chiave di firma checkpoint audit). Ogni dump viene
realmente ripristinato in PostgreSQL privato temporaneo prima dell'accettazione.
Il volume `backup_work` deve avere spazio per dump e database ripristinato.

Da Git Bash su Windows o shell POSIX su Linux, usate la `.env` dell'installazione
e un nome progetto esplicito. Aggiungete la password restic a una `.env` precedente:

```sh
sh scripts/dev/gen-env.sh --append-missing
export COMPOSE_PROJECT_NAME=neronet-produzione
sh scripts/dev/stack.sh backup
podman compose --profile backup exec -T backup neronet-backup status
podman compose --profile backup exec -T backup neronet-backup sets
sh scripts/ops/restore.sh --verify --repo primary --set latest
```

Scrivete poi `NERONET_BACKUP=on` in `.env`. Solo così `stack.sh up` avvia anche il backup, e con lui
[l'unità che riaccende lo stack dopo un riavvio](../../scripts/ops/HEALTH.md#start-the-stack-again-after-a-reboot) (in
inglese): Podman rootless da solo non riaccende nulla. Con Docker il servizio torna anche insieme alla macchina.

Un tentativo fallisce anche quando un file di chiave che il server ha già usato, `control_plane_x25519.key` o
`audit_checkpoint_ed25519.pem`, manca dai suoi dati o è vuoto: il ripristino riporterebbe un altro server. Il log dice quale file.

Un tentativo fallito si ripete ogni 15 minuti. Dei tentativi falliti resta solo l'ultimo set completo, così non
riempiono il disco; le copie fatte prima restano finché una nuova non riesce. `sets` lo mostra come `FAILED`, o come
`UNCHECKED` se la corrente è mancata prima del controllo. `latest` li salta entrambi e il secondo repository non riceve nulla da un ciclo fallito.

`--verify` ripristina in un database temporaneo distinto, confronta tutte le tabelle
public, schema e sequenze con il manifest dello snapshot, e confronta le chiavi
backend salvate con quelle correnti. Non modifica il database live. Una chiave
corrente diversa fa fallire la verifica e richiede un controllo. Per il restore
live fermate gli scrittori e scegliete un set completo. `--replace` sostituisce
database e dati backend del progetto; gli script rifiutano il progetto `neronet`.

```sh
podman compose --profile backup stop backend backup
sh scripts/ops/restore.sh --repo secondary --set IL_VOSTRO_SET --replace
podman compose start backend
podman compose restart frontend
```

Con `NERONET_RESTART=always` un backend fermato riparte insieme al motore dei contenitori, anche a metà di un
ripristino: usa `rm --stop --force backend backup` al posto di `stop`, e `up -d backend` al posto di `start`.

Da quando il ripristino sostituisce qualcosa fino al suo ultimo passo il server resta **chiuso**, anche se la corrente va via a
metà e tutto riparte con la macchina: il backend allora risponde 503, non tocca il database e scrive nel suo log che un
ripristino non è finito, e non si fa nessun backup. Ferma di nuovo `backend` e `backup` e ripeti il ripristino con
`--replace`; il server si apre al prossimo avvio del backend.

Un ripristino reale porta anche avanti i contatori di versione in `mesh_epochs`, così nessun nodo scambia
le regole ripristinate per una versione che ha già.

Ridà anche a ogni interruttore dell'uomo morto attivo tutto il suo tempo, almeno un giorno, e li elenca: intanto nessuno
poteva confermare la presenza, e uno già scaduto cancellerebbe il server ripristinato un minuto dopo l'avvio. Elenca
anche gli account con una data di eliminazione. Questi restano come sono, e quello con la data già passata viene
eliminato all'avvio.

Chiude inoltre tutte le [chiavi API](admin-guide.md#chiavi-api), tutte le [passkey](admin-guide.md#passkey), tutti gli inviti aperti, tutti i pass per i visitatori e
tutte le [pre-auth key](admin-guide.md#iscrivere-un-nodo) ancora valide: ciò che è stato usato o chiuso dopo la copia
funzionerebbe di nuovo. Creane di nuovi nella console. Ognuno accede di nuovo alla console con la password. La chiave scritta nella
configurazione del server (`SOVEREIGN_BOOTSTRAP_PREAUTH_KEY`), i dispositivi e le app vanno avanti. Lo stesso succede quando si
sposta un server su un'altra macchina, perché nessuno può sapere quanto è vecchia la copia. Un'istantanea di tutta la
macchina, rimessa al suo posto, non fa niente di tutto questo: guarda tu le chiavi, i pass e gli inviti, e chiudi quelli che non ci devono essere.

> **Ciò che era stato chiuso dopo il backup torna aperto.** Le persone bloccate o tolte da allora rientrano, e così i
> dispositivi rimossi e i vecchi token dei server di file. Il ripristino scrive l'ora dell'ultima cosa
> che il backup conosce, e i server di file con l'età dei loro token. Prima di far rientrare qualcuno, ripeti i blocchi, le rimozioni e
> le sostituzioni fatti dopo quell'ora. Un server di file con un token sostituito da allora va collegato di nuovo.
> Sul server di file ci sono anche gli spazi creati dopo il backup: in pochi minuti la pagina Servizi elenca quelli aperti lì e sconosciuti
> qui, con il comando che chiude ciascuno. `sudo nerofs space list` sul server di file li mostra tutti.

Il tempo dell'interruttore si può ridare anche a un server **rimasto spento più a lungo di quanto il suo interruttore permetta**. Se non volete che si
cancelli, avviate solo il database e sistematelo prima del backend:

```sh
podman compose up -d --wait postgres
COMPOSE_PROJECT_NAME=IL_VOSTRO_STACK sh scripts/ops/restore.sh --settle
podman compose up -d
```

Se fallisce, il server resta chiuso. Lasciate gli scrittori fermi, controllate errore, repository, set e
segreti dell'installazione; riprovate un set valido. Schema e dati devono coincidere
prima del riavvio. Il dump PostgreSQL online è transazionalmente coerente; i file
backend sono uno snapshot separato. Fermate scrittori e rotazione chiavi per un
punto di recupero coordinato. Ruoli/grant del cluster, schemi diversi da public e
volumi identità dei nodi sono fuori da questo backup. Recuperate le identità sui
rispettivi nodi. Fa eccezione il gateway per i telefoni di
`docker-compose.gateway.yml`: la sua identità è nel backup, e `neronet-backup restore-gateway`
la rimette a posto. Un server installato con `neronet-server` lo fa da solo.

Conservate `.env` in un archivio di recupero separato con accesso controllato: restic
non la copia. Preservate password restic/secondaria, credenziali PostgreSQL, segreti
JWT/refresh, `SOVEREIGN_AUDIT_HMAC_SECRET`, `SOVEREIGN_SHRED_KEK_SECRET` e KEK
precedente, credenziali enrolment, chiavi TLS e CA. Senza KEK i segreti cifrati non
si aprono; senza HMAC e chiave checkpoint il ledger non si verifica interamente.
La perdita della password restic rende il repository illeggibile.

`backup_repo` vive sullo stesso host. Configurate `NERONET_BACKUP_SECONDARY` su una
destinazione realmente separata (URL restic S3, SFTP o REST HTTPS), con credenziali.
Esempio S3: `s3:https://storage.example/bucket/neronet`, `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`. Per SFTP montate chiave privata e
known_hosts verificato in `/home/neronet/.ssh` tramite override compose. Ricreate
`backup` dopo una modifica delle variabili. Una copia fallita fa fallire ciclo e
health check; gli ID repository devono essere diversi. La destinazione vuota è
locale soltanto. `/secondary` o un altro volume locale non protegge da perdita host/disco.

Default: intervallo 6h; ultimi 4 snapshot, 7 giornalieri, 4 settimanali, 6 mensili
per componente; integrity check primario sul 5% dei pack. Configurate
`NERONET_BACKUP_INTERVAL`, `NERONET_BACKUP_KEEP_*`, `NERONET_BACKUP_CHECK_SUBSET`.
La retention esegue prune; usate `NERONET_BACKUP_SECONDARY_PRUNE=false` se la gestisce
un altro operatore. Dopo crypto-shredding, i vecchi backup restano leggibili finché
esistono vecchia KEK e password restic. Scadenza backup e ritiro KEK sono operazioni
distinte.

Eseguite il drill distruttivo soltanto su uno stack nuovo usa e getta con `.env`
generata per il test:

```sh
export COMPOSE_PROJECT_NAME=neronet-backup-drill NERONET_PORT_OFFSET=400
export NERONET_NODE_SERVICES='relay-de client-it'
sh scripts/dev/stack.sh up
sh scripts/dev/stack.sh nodes relay-de client-it
sh scripts/dev/smoke.sh 2 180
sh scripts/ops/backup-drill.sh --destroy-test-data --secondary-test
NERONET_FLEET_FILE=docker/backup/docker-compose.test.yml sh scripts/dev/stack.sh down -v
```

Il drill controlla progetto e volume esatto, verifica le copie locale e REST,
elimina solo il database di test e i suoi dati backend, poi ripristina da REST.
Richiede manifest completo identico prima del riavvio, apre un segreto cifrato,
verifica HMAC/checkpoint audit, misura TCP attraverso due veri nodi netstack e
richiede zero nuovi enrolment. Il server REST è sullo stesso host: è una prova del
backend remoto, non un deployment offsite né una prova di perdita completa host.
Verificate separatamente destinazione offsite e segreti di recupero. L'API
recovery-proof richiede DB target distinto e contenuti fermi identici; il certificato
da solo non prova che sia avvenuto un backup/restore offsite. Il drill non certifica
cancellazione dei backup precedenti dopo shredding.

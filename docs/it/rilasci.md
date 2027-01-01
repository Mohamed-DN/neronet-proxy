# Pubblicare una versione di NeroNet

Questa pagina serve solo al proprietario del progetto. Chi usa NeroNet non ne ha bisogno: non vede mai una chiave né un
comando.

Un tag inviato a GitHub costruisce i file e lascia una bozza. Il computer del proprietario firma l'elenco dei file e
pubblica. La chiave di firma non va mai a GitHub, alla console o a un server: nessuno di loro può fare una versione
che i client accettano.

## Una volta sola: creare la chiave

Serve il programma `neronet-sign`. Ogni versione pubblicata lo contiene, già pronto. Prima della prima versione si
costruisce dalla cartella di questo repository (`go build ./cmd/neronet-sign`); serve [Go](https://go.dev/dl/), che scarica
da solo la versione esatta.

### Windows

1. Doppio clic su `neronet-sign.exe`. Windows può dire che non conosce il programma, perché non ha un certificato
   riconosciuto da Microsoft: scegli **Ulteriori informazioni**, poi **Esegui comunque**. Fallo solo con un file il cui
   codice di controllo è quello scritto in `SHA256SUMS`, o che hai costruito tu.
2. Nel browser si apre una pagina. Scegli una passphrase e premi **Crea chiave**.
3. Premi **Salva backup**, metti il file su una chiavetta USB e controllalo con **Verifica backup**.
4. Alla fine premi **Chiudi neronet-sign**. Basta anche chiudere la scheda: il programma termina mezz'ora dopo.

La chiave è in `%AppData%\NeroNet\signing`. Con un account di lavoro Windows può copiare quella cartella sul server
dell'azienda; la chiave dentro resta cifrata.

### macOS (Terminale)

```sh
go build -o neronet-sign ./cmd/neronet-sign
./neronet-sign setup
```

La chiave è in `~/Library/Application Support/NeroNet/signing`.

### Linux (terminale)

```sh
go build -o neronet-sign ./cmd/neronet-sign
./neronet-sign setup
```

La chiave è in `~/.config/NeroNet/signing`.

### Su tutti e tre

In un terminale il programma chiede una frase segreta e la cartella di una chiavetta USB, vi mette una seconda copia e controlla che si
apra. Tieni la chiavetta lontana dal computer. Una chiave persa non si recupera, e quella nuova va portata a ogni
client senza che la vecchia possa garantirla.

- `owner.key` è la chiave privata, cifrata con la frase segreta. Resta solo sul computer e sulla chiavetta.
- `owner-public.json` è pubblica. Aggiungila alle chiavi con cui si costruiscono i programmi e registra la modifica nel
  repository: `neronet-sign trust -public <percorso di owner-public.json>`

La chiave è doppia, Ed25519 e ML-DSA-87: un client accetta una versione solo se entrambe le firme sono valide.

## A ogni versione

1. Invia il tag, per esempio `v4.1.0`. GitHub si ferma se i programmi non contengono la chiave, o se una versione
   pubblica contiene quella di prova. Altrimenti costruisce tutto e lascia una bozza.
   La prima volta apri ogni nuovo pacchetto nella pagina Packages del repository e rendilo pubblico: GitHub li crea
   privati, e `neronet-server` non potrebbe scaricarli.
2. Firma e pubblica con un comando (su Windows `.\neronet-sign.exe`), oppure lancia `neronet-sign menu` e scegli 3. I pacchetti
   costruiti altrove si indicano in fondo:

   ```sh
   neronet-sign publish -version v4.1.0 NeroNet-Setup.exe NeroNet.dmg
   ```

Serve [`gh`](https://cli.github.com) con l'accesso già fatto. Il programma controlla che ogni file della bozza venga da
quel tag, che il tag sia su `main` e che i programmi conoscano la tua chiave, firma l'elenco, mostra che cosa sta per pubblicare e aspetta
un `yes`. Una versione con un suffisso, come `v4.1.0-rc.1`, esce come versione di prova.

## Una chiave per le prove

`neronet-sign setup -test` crea `test.key` e `test-public.json`. Non può passare per quella vera:

- il nome comincia con `test-`, e il file della chiave non si apre con un nome diverso;
- firma solo versioni con un suffisso, come `v4.1.0-test.1`, e su ogni altra i client la rifiutano anche se la
  conoscono;
- GitHub ferma una versione pubblica i cui programmi si fidano ancora di una chiave di prova.

Prima della prima versione pubblica: togli la chiave di prova da
[`pkg/release/roots.json`](../../pkg/release/roots.json), crea quella vera con `neronet-sign setup` e aggiungila con
`neronet-sign trust`. Un programma costruito con la sola chiave di prova non accetta quella vera: va reinstallato una
volta.

## Il resto

Il controllo di un file scaricato, il cambio della chiave e i limiti sono in [Releasing NeroNet](../en/releasing.md). Per ora
nulla installa un aggiornamento: i comandi lo trovano, lo controllano e lo scaricano. La firma dell'app Android è
separata e questa procedura non ne tocca la chiave.

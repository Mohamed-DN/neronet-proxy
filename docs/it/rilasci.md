# Pubblicare una versione di NeroNet

Un tag inviato a GitHub costruisce i file e lascia una bozza. Il proprietario firma l'elenco dei file sul proprio
computer e pubblica. La chiave di firma non va mai a GitHub, alla console o a un server: nessuno di loro può fare una
versione che i client accettano.

## Una volta sola: creare la chiave

Sul computer del proprietario:

```sh
go build -o neronet-sign ./cmd/neronet-sign
./neronet-sign keygen -name owner-2026 -out release.key > release.pub
```

- `release.key` è la chiave privata, cifrata con la frase segreta che il programma chiede. Tenerne due copie su
  supporti non sempre collegati. Se si perde non si recupera, e quella nuova va portata a ogni client senza che la
  vecchia possa garantirla.
- `release.pub` è pubblica. Va aggiunta all'elenco `signers` di
  [`pkg/release/roots.json`](../../pkg/release/roots.json); la versione si costruisce da quel commit. Un programma
  costruito prima dice di non avere una chiave e non controlla nulla.

La chiave è doppia, Ed25519 e ML-DSA-87: un client accetta una versione solo se entrambe le firme sono valide.

## A ogni versione, controllo di un file scaricato e cambio della chiave

I comandi sono in [Releasing NeroNet](../en/releasing.md). In breve: inviare il tag, scaricare la bozza e controllarne
la provenienza (flusso di lavoro, tag e commit, non solo il repository), firmare l'elenco con `neronet-sign release`,
aggiungere alla bozza l'elenco e i pacchetti costruiti altrove, e pubblicare. Chi controlla un aggiornamento dia sempre
`-installed` con la versione che ha: senza, passa anche una versione autentica ma più vecchia.

## Cosa non fa

- I client non si aggiornano da soli: il controllo avviene solo se qualcuno lancia `neronet-appctl verify`.
- La firma dell'app Android è separata e questa procedura non ne tocca la chiave.

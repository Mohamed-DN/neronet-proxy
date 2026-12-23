# What is wrong with the storage

A storage server on a mesh host can tell its own node what is wrong with it. The node passes it to the control plane, the
console shows it, and the administrators who turned on alerts are told, also with the console closed
([ADR 0059](adr/0059-alerts-of-the-storage-server.md)). It is made for NeroFS. The code is
`pkg/meshnode/storagealerts.go`.

Turn it on with `-storage-socket /run/neronet/storage.sock` (`SOVEREIGN_STORAGE_SOCKET`) and, for a server that runs
under another account, `-whois-group <group>` (`SOVEREIGN_WHOIS_GROUP`), which opens this socket and the one of
[whois](WHOIS.md). The directory must exist and be writable by the node only. It is off by default and not available on
Windows. Update the control plane first: an older one refuses the heartbeats of a node that reports storage.

## Protocol

Connect, send one line of JSON that ends with a newline, read one line, close:

```json
{"version":1,"server":"q3Zk9w","at":1798000000,"open":[{"code":"disk-low","severity":"warning","since":1797990000,"subject":"x7Fa"}]}
{"taken":true}
```

or `{"taken":false,"reason":"older than the last one"}`. The reason is for a log, and its words may change.

| Field | Meaning |
|---|---|
| `version` | 1 |
| `server` | A random id of the server that stays the same: 1 to 64 letters, digits, `-` or `_` |
| `at` | When the list was made, in seconds since 1970. A list older than the last one of this server is not taken, unless that one came more than 2 minutes ago: the clock was set back. The same second is fine |
| `open` | Everything that is wrong now. Empty when all is well; it may not be missing |
| `code` | What it is: 1 to 48 small letters, digits or `-`. A code never changes its meaning |
| `severity` | `urgent`, `warning` or `notice`. The first two are told, a notice is only shown. Any other word counts as `warning` |
| `since` | Seconds since 1970 |
| `subject` | A random id, in the form of `server`, that is the same for problems of the same data. Never a name or a path |
| `ends` | Only when the server goes silent on purpose. `stopped`: an orderly stop, such as for a backup. Its problems stay, and its silence counts after two hours. `off`: its owner turned this off. The server is forgotten, with its problems. The next list without `ends` cancels either. Any other word is ignored |

Send the whole list at each change and every 60 seconds. Fields the node does not know are ignored. A line may have
64 KiB with its newline and a list 256 problems, and the node waits 5 seconds for it. It keeps the lists of four servers,
in memory only, and repeats a last word (`ends`) to the control plane for two hours, in case that is away.

A list that is not taken does not count as a word of the server. One that has not spoken for five minutes, while its device has, is shown and told as one that does not answer. A server that
is removed without a word (`ends`) is told as silent once. After seven days without a word it is forgotten.

## Codes the console has words for

`dataset-closed`, `dataset-read-only`, `dataset-newer-format`, `new-files-refused`, `disk-hangs`, `disk-errors`,
`disk-full`, `disk-low`, `disk-worn`, `damage-found`, `damage-repaired`, `backup-late`, `backup-incomplete`,
`backup-unknown`, `snapshots-stopped`, `store-unreachable`. For any other it says that there is a problem and gives the
code. The words are in `console/frontend/src/i18n/locales/*/overview.json`, under `storage.codes`.

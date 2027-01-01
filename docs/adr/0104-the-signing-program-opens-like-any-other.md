# ADR 0104: The signing program opens like any other

Status: accepted, 1 January 2027

## Context

`neronet-sign` holds the owner's key ([ADR 0047](0047-signed-device-list.md)). A double
click showed its page, but behind a black window that had to stay open, and a second click failed because the port was taken.
The program had no icon. The console led the browser to the page also when the program was not open, and the browser then
showed an error of its own.

## Decision

- **One program for the double click and for the terminal.** It stays a console program, so every command works as before. Its
  manifest asks Windows for no console of its own (`consoleAllocationPolicy`, from Windows 11 24H2). An older Windows makes
  one, and the program lets go of it at once.
- **The page says everything.** Only when there is no page to show does a small window say why, in English or Italian.
- **A second double click opens the page of the one that is running.** The passphrase is typed there, and every user of
  the computer can listen on that port, so the running one has to prove itself: each run puts a new secret into the folder of the
  key, which the program leaves to its owner alone, and answers a random question with it, bound to the port. Without the proof
  the second start says that the port is taken, and opens nothing.
- **A list dropped on the program opens in a page of that program itself.** If another is running, the new one takes a free
  port. No program hands a list to another, so nobody else can hand one in this way either. Only the page that the program opened
  knows the word with which the list is asked for.
- **It ends with its page:** with the button on the page, or after 30 minutes in which no page said that it is open. The
  minutes are counted, so a night of sleep does not end it. The program keeps no key in memory between two signatures.
- **The page answers only itself.** Besides the address and the header it had, it refuses a request that the browser says comes
  from another site. A list can still be brought by any page, in the fragment of the address: nothing is signed before the
  owner has seen what changes, and where it goes back to, and has typed the passphrase.
- **The console says first that the program has to be open.** A web page cannot see that, and asking would need a permission of
  the browser. The program is offered from GitHub and never from the console: the list protects against a server that somebody
  took over, and such a server could hand out another program.

## Consequences

- The icon, the description and the manifest are in two object files, `rsrc_windows_*.syso`, made by `go generate`. CI makes
  them again and compares.
- The program is not signed with a certificate that Microsoft knows, so SmartScreen warns at the first start. The guide says
  what to check before going on.
- Another program of the same person can show a page on the same port and ask for the passphrase. This was so before: whoever
  runs programs as the owner can also read what is typed.
- High availability: nothing of this runs on a server.

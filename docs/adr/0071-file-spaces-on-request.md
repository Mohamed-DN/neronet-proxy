# ADR 0071: File spaces on request

- Status: Accepted; the server side is built and tested, the page and the try with a real file server are not
- Date: 2026-12-24

## Context

Somebody in the network wants a place of their own on a file server. Until now its owner makes an account and a folder by hand,
gives access in NeroNet, and explains to the person what to type. NeroNet already knows who is who, and who may reach what.

There can be several file servers, and other things that are given out in the same way later.

## Decision

1. **NeroNet decides who, the file server decides what is possible.** An administrator adds a file server and gets a token for
   it, shown once. Beside the file server a small program ([NeroFS](https://github.com/Mohamed-DN/NeroFs): `nerofs-spaces`)
   asks NeroNet for what waits, does it and tells the result. NeroNet never connects to a file server and holds no key for one.
2. **Who may ask is the choice of each administrator.** At first only administrators may. They can let everybody ask, or
   single persons. Whoever may not is told that there is no such file server.
3. **Who gets it at once:** administrators, and persons with a right of their own, up to a number of spaces and a total size.
   Everything else waits for a yes. A closed space still counts, because its files stay.
4. **What a space is, here:** a name, a size, a person, and the number that the file server gave it. NeroNet never sees a file.
   An answer changes only the space of its own order. A file server cannot say under which name it is reached, that is what the
   administrator wrote.
5. **One password over the network, the first.** The file server makes it for a new, empty space only. The person asks for it
   right after confirming who they are; the order for it lives 45 seconds; the answer passes through memory to the page that waits,
   and is not stored or logged. An administrator cannot ask for it in place of the person. Later passwords, and opening a closed
   space, need the owner at the file server. Whoever has no password, also because the first one was lost on its way, says so on
   their page; an administrator sees who waits, with the command for the file server, and hands the new one over in person.
6. **Access comes with the space.** If the administrator named a service for the file server, whoever has an open space gets
   that service, and loses it with their last one, or when the file server or its service is changed here. What an administrator
   gives by hand stays as they gave it, with its end. What they take from a person by hand, and what ended at its time while
   the person had a space, no space gives back, until somebody gives it by hand. A service that came with a space is not listed
   among the person's services: there is one place to open the files, the space.
7. **Whoever leaves the organisation, or whose account is suspended, loses the access:** the space is closed, the files stay on
   the file server. If the person comes back, its owner has to open the space there again: NeroNet cannot. Otherwise the
   password would go on working in the home network, where the file server is reached without NeroNet.
8. **Where people are sent is confirmed.** The administrator's own password is asked again to add a file server, make a new token,
   change its address or service, or let everybody ask.
9. **Everything is in the audit log:** each request, answer, order, password shown and change of a right.

## Consequences

- **Whoever controls NeroNet** can order and close spaces within the ceilings of the file server, and sees each first password
  that is given in that time. Those passwords stay good until the owner replaces them at the file server, which has one command for
  it. They cannot read files with this, nor get a password for a space that had one.
- With a stolen token somebody can fetch and answer the orders of that file server, and so spoil them. First passwords come from the file
  server and do not go to it. A new token ends the old one at once.
- **Files of other people need a backup that was tried.** NeroNet does not make one and says so when a file server is added.
- A file server that is away for a day lets its orders end. A request then shows as failed and can be made again; a space that was
  made after all is found when the late answer comes.
- Deleting is not possible from here. The name of a closed space stays taken, until the file server does not list the space any
  more and an administrator removes it here. Nothing is concluded from a missing space alone: the program may have lost its record.
- A closing that the file server will never do (`not_ours`, `no_such_space`) is not ordered again. The space may still be open at
  home, so an administrator is told, with the command for the file server, and then removes it here.
- After a restore of NeroNet the file server tells of open spaces that have no row here. Nobody would close them when their person
  leaves. An administrator is told and sees the command for each. NeroNet does not close them or take them in by itself: whose
  they are is not known, and the file server's word alone gives nobody a space.
- After a restore of the file server a number may come twice. NeroNet refuses it (`number_taken`), the program closes the new space
  again, and the request shows as failed.
- An organisation with open spaces is not deleted: nobody could close them any more. Who had a space is still said after the
  account is gone, until the space is removed from the list. Requests that never became a space keep no name.
- Names that mean something to the machine of a file server (`admin`, `root`) are refused when they are asked for, and the page
  does not propose them. The list is NeroFS's own; a file server may still refuse others, and the page has words for it.
- A size is in GB of 1000 ** 3 bytes, as on the box of a disk, on the pages and at the file server. The fields and columns called `size_gib`, `max_gib`
  and `free_gib` keep their names from before, so that an older file server and a newer NeroNet, or the other way round, understand each other.
- The size counts what the files say they hold; older versions that a file server keeps are not counted.

## With more than one server

Nothing here needs it today. What keeps the way open:

- **Memory:** orders, rights and spaces are in the database. Only a first password on its way is not; it reaches the page through
  the database's notifications, whichever console server the page waits at. If that server stops in this moment, the password is
  lost and a new one is asked for.
- **Once:** an order is answered once, under a lock on its space. Looking after spaces may run twice, or be cut off.
- **Who:** a file server is known by its token and a space by the number it got there, never by a host name.
- **Files:** `nerofs-spaces` keeps the token and what it already did (`orders.json`) on its own machine, not in NeroNet's backup.
  **Each file server gets a token of its own.** A machine that is copied must not run with the token of the first: both would
  fetch the same orders. A second machine is added as another file server.
- **Clock:** the ends of orders are compared with the database's clock only.
- **Two versions:** `missing` and `stuck` are left out when they do not apply, and migration 134 only adds columns that may be
  empty. An older console ignores them. The program on the file server does not change for this.

## Tried

The rules above on PostgreSQL, with a stand-in for the file server. The whole path in a virtual machine with a real NeroFS and
its SMB bridge: ask, yes, password, write, close. A program that lost its record, with a real
NeroFS (`scripts/dev/test-nerofs-spaces.py`): its spaces are missing, a closing is refused for good, and an administrator puts them
away. Not yet tried: a real phone.

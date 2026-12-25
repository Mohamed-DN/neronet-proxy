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
- Deleting is not possible from here. The name of a closed space stays taken.
- The size counts what the files say they hold; older versions that a file server keeps are not counted.

## Tried

The rules above on PostgreSQL, with a stand-in for the file server. The whole path in a virtual machine with a real NeroFS and
its SMB bridge: ask, yes, password, write, close. Not yet tried: a real phone.

# ADR 0108: Keys that prepare changes

Status: accepted, 1 January 2027.
Builds on ADR 0053 (services), 0082 (groups), 0084 (keys for other programs), 0106 (groups that follow a role).

## Context

Adding one service takes an administrator about eleven steps. They want a program of their choice, a script, a tool or an
assistant, to do that work, with a key like those of a cloud provider: a name, an end, and read or write for each area.

The keys of ADR 0084 cannot become that: they promise that a stolen key opens no door. And some programs read names that
other people gave and act on them. One of them may be written to give orders, so what protects the network must not depend on what the program thinks.

## Decision

1. **A second kind of key**, with its own tables, its own router (`/api/manage/v1`, `routes/manage.js`) and its own list of
   areas. No key of ADR 0084 gains anything. With no such key the router answers nobody but a program that asks to be connected.
2. **No secret is handed over.** The program makes a pair (P-256) and keeps the private half, in the TPM of a PC where there is
   one. The server holds the public half only. Each request is signed after RFC 9421 over the method, the path, the query, the
   id of this server and the digest of the body, in one exact form. It is good once and for a minute. Anything that could be
   read in two ways is refused before a key is looked up, and until the signature holds every refusal is the same.
3. **Connecting.** The program shows a code of eight characters and four words made from its public key. An owner or
   administrator types the code, compares the words, and gives the own password and second factor. The code is no secret: it can
   only connect that program.
4. **A key prepares; a person decides.** A program sends a list of up to 20 changes (`services/manageSteps.js`, a closed
   list). The server does them in one transaction, notes what they came to, and undoes them. What it noted is what the page
   shows: ids, names, addresses, ports, members, former names, worked out by the server and never said by the program. One press
   does all of it or nothing.
5. **What is approved is what was shown.** The approval carries the SHA-256 of what the page got. The server does the list
   again, works the same out again, and commits only if it is the same. If a name, an address or a member changed meanwhile,
   nothing is done and the list is over.
   One thing is left out of the page: a hidden device that is in the group, or has an access to the service, that the list
   changes. Naming it would give it away to whoever approves.
6. **One thing happens at once**: taking an access away from somebody who does not run the network, in a list of nothing else, ten
   times a day in an organisation. Everything else waits, also what concerns only the maker of the key, and also what takes
   away: a group may be there to keep somebody out.
7. **Never, for any key**, because no step exists for it: accounts, roles, passwords, second factors, keys, hidden segments,
   Nero Nuke, survival mode, sign-in, bots, backup. Hidden segments are left out whole, whoever made the key.
8. **Not from the internet.** The console's name may be reachable from everywhere. This router answers private addresses and
   those of the mesh only, over https only. This is a second wall: behind some proxies the server sees only the proxy.
9. **It ends** on its date (a year at most) or, without one, after 90 days unused; and with a revocation, with its maker's
   password, role or account, and after a restore. Once a year somebody is asked whether it is still needed. What it may do is
   never changed: another key is made.
10. **Limits**: 10 keys, 20 waiting lists and 100 changes a day for each. What was rejected is refused for a day, through any key.
11. **While a stand-in may be in command** (survival mode) nothing is prepared and nothing approved.
12. **The log** says who approved, through which key, and each change as if it had been made in the console.

## What a stolen PC or a misled program gives

It can read what the key reads, and put lists in front of an administrator. It can take up to ten accesses a day from people who
do not run the network. It opens nothing. Somebody who approves without reading is the weak point that remains: this is why the
page shows addresses beside names, and names that changed lately.

Other programs of the same Windows user can ask the TPM for a signature while they run there.

## Not done

- Changing access rules, DNS, and approving or blocking devices through a key.
- A key vouched for by NeroID for all products.
- A session of NeroID does not say yet whether it was opened with a passkey or only with a password.

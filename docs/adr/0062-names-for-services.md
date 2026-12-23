# ADR 0062: A name in the network for every service

- Status: Accepted
- Date: 2026-12-24

## Context

[ADR 0034](0034-mesh-names-for-profiles.md) gives every device a name that a phone with a
store app finds too. A service ([ADR 0053](0053-services.md)) had none: people opened
`smb://100.64.0.1`, or the name of the machine it runs on, which says nothing about what is there
and changes when the program moves.

A web server in front would give names to web pages only. A shared folder, a desktop and a
printer need one as well, and it has to come and go with the service, not with somebody's edit of
a configuration file.

## Decision

1. **The name is a column of the service.** It is made from what the service is called, an
   administrator may write another, and it goes when the service is removed, whatever removes it.
   Calling the service something else in the console leaves it as it is: people have it saved.
2. **The resolver of the mesh answers it**, the one that profiles already point at. No profile
   changes. The control plane sends each node the names of the services that it, or a device it
   serves, may open, with the address and the port.
3. **Who may open the port may learn the name.** The gateway judges each question with the
   function that judges packets, for that one port: a block, a quarantine, an ended access and a
   closed sub-network hide the name as they stop the traffic. A hidden name gets the answer of one
   that does not exist, for every type of question, over UDP and TCP. A visible one that has no
   record of the type asked for gets an empty answer. A device with an exit has bare names it may not
   see asked there, exactly as unknown ones.
4. **One name, one thing.** Devices and services of an organisation share the names. A device
   that joins or is renamed cannot take the name of a service; if a document held both, the
   service would win.
5. **A name that was given up rests for 30 days.** Somebody still has it saved, with a password
   behind it. Only the same port of the same device gets it back sooner.
6. **Some names are never given**: `wpad`, `isatap`, `localhost`, `local` and those of digits only.
   Computers ask for them by themselves with the ending of the network behind, and whoever had
   `wpad` would be the proxy of every PC. The nodes refuse them too, whatever the document says.
7. **The ending is that of the organisation**: its search domain, or `<name>.neronet`. An
   administrator of the organisation chooses a private one (`.internal`, `home.arpa`, `.neronet`).
   A part of a public domain could be anybody's, and their site would lead into the mesh, so only
   who runs the installation sets one, until a record in the DNS can prove whose it is. Never a
   whole domain of two parts, nor one that covers the console or a gateway. The nodes take no
   service name under another ending, nor for an address outside the mesh.
8. **A new ending does not break the old names.** They work for 30 days more, unless the ending
   was changed less than a day before: that puts a mistake right.
9. **The pages show the new name once it works everywhere.** A gateway declares
   `service-names-v1`. While one that serves phones does not, people go on seeing the name of the
   device, and the card of the service says what to update.

## Consequences

- Two services on one device have two names and one address. An address for each comes later.
- A name brings no certificate. HTTPS without a warning needs a front door of our own, which is a
  decision of its own.
- An answer is good for up to a minute on the device that asked. The packets are judged
  regardless.
- A whole home network ([ADR 0061](0061-whole-home-networks.md)) has no name itself; the things in
  it do, as before.

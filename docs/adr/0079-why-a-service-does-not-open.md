# ADR 0079: "Does not open?" says why, and sends it to an administrator

Status: accepted. 25 December 2026. Builds on [ADR 0053](0053-services.md) and [ADR 0056](0056-alerts-outside-the-console.md).

## Context

A page that does not open looks the same whether the phone is not connected, nobody let the person in, the computer is off or
its program stopped. Whoever runs the network could find out with four pages of the console. Everybody else could only write
"it does not work". NeroNet knows three of the four answers already.

## Decision

Each service in "Your services" has "Does not open?". It shows four lines, and a button sends them to the administrators:

1. **A device of the person is connected.** A device with our program, by its heartbeat; one with a store app, by the last
   handshake its gateway saw (ADR 0042).
2. **They may use it**, as the list of services judges it (ADR 0053).
3. **The computer is on**, by its heartbeat, with the time it was last heard of. One that waits for an administrator (ADR 0045)
   is shown as that and is not asked.
4. **The program answers.** Only the computer can say. The control plane puts the port into the answer to its next heartbeat, and
   the node opens a connection where a visitor would and closes it again. A thing of the home network is asked itself, and is
   not woken. The word comes back at once, within the 15 seconds between two heartbeats.

No new connection is held open for this, and nothing is measured before somebody asks.

## What a person may learn

- Only somebody with an access gets an answer. For anybody else the service is not there, as everywhere (404).
- That a rule keeps them out, never which. The name of the computer they see in the list already. New to them is when it was last
  heard of.
- What was found is theirs until they send it. Then whoever may see the service sees it, with their name, until an administrator
  marks it as done or for a week. What nobody sent is deleted after an hour.
- At most 10 looks a minute for one person. An alert about one person's messages comes at most every 10 minutes.

## What the node agrees to

`service-check-v1`. It looks at no more than 8 ports for one answer of the control plane and says only yes or no. What the
node itself has refused to open, because its owner did not offer that network or closed the port, is not touched and counts as
closed. The rest the control plane could try with a device of its own, so this tells it nothing new. The word is believed only from the node that was asked, once, for 25 seconds.

## Limits

- UDP and whole home networks have no program to ask. An older node, and one that runs without an interface of the system, cannot
  look at its own programs. The line then says that it cannot be seen.
- Answering means taking a connection. A program that takes one and then shows an error counts as answering.
- What lies between the phone and the computer is not tried: only the phone could do that, and a page opened over https may not
  open one that is not.
- The time a sleeping computer or a stopped program takes to be recognised is the time to the next heartbeat plus 5 seconds.
- The person has to reach the console for it. At home, or with an https address of its own, that works while the phone is not
  connected to the network.

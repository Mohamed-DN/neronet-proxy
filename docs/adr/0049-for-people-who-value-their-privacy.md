# ADR 0049: NeroNet is for people who value their privacy

- Status: Accepted (owner's decision, 2026-12-22)
- Date: 2026-12-22
- Supersedes: [ADR 0006](0006-target-market-banks-and-public-administration.md)

## Context

[ADR 0006](0006-target-market-banks-and-public-administration.md) chose banks and public
administration over individuals. The owner has decided the opposite: NeroNet is for people
who love their privacy and want a network of their own.

## Decision

The person NeroNet is made for runs, or knows somebody who runs, one small server for
their own devices and those of family, friends or a small group. They are often not
technical.

1. **The server reports to nobody.** No usage statistics, no analytics, no call home. A
   feature that has to contact a third party says which one, and is off until somebody
   chooses it.
2. **Few records.** A new record about a person or a device states its purpose and how
   long it is kept. What is shown to one person about another is the least that works.
3. **Easy to run.** One host is the normal installation. High availability is optional.
4. **Reachable from restrictive networks.** The access methods that pass blocks stay, are
   chosen automatically, and never claim to be invisible.
5. **Plain words, no terminal.** A screen a member sees does not ask for networking
   knowledge, and nobody has to run a command to join or use the network.

## Consequences

- No feature is removed. Single sign-on, roles, the audit trail, organisations and the
  strict profile (`regulated` in the API and the database, a name kept for compatibility)
  protect small groups too.
- The order of work is at the top of the [roadmap](../ROADMAP.md).
- Known gap: the audit trail keeps addresses and browser names without an end. Retention
  is in the first group of the roadmap.
- Earlier decision records keep their wording. They were argued for another audience, and
  where they rest on ADR 0006 alone they can be reopened.
- No certification or framework is a target. The controls that exist stay listed in
  [`compliance/`](../../compliance/compliance-mapping.md).

# Easy installation for everybody

Status: planned. Written on 2026-12-23. Useful functions and security come first (owner,
2026-12-23): nothing here starts before they allow it. Nothing is published yet, so today nobody
can follow these ways from a download page.

NeroNet is easy to run almost anywhere, because its containers behave the same everywhere. The
storage server, NeroFS, is not: it must know that a confirmed file is on the disk. So there are
two ways, and the person is asked only where the server shall live.

1. **NeroNet alone:** `neronet-server` ([ADR 0054](adr/0054-a-server-without-a-terminal.md)),
   on any computer with a container engine.
2. **NeroNet and NeroFS together:** one ready-made system on a PC of its own or in a virtual
   machine. Its plan, and what may be promised for files on each platform, is
   `plan/EASY-INSTALL.md` in the NeroFS repository.

## What each platform gets

| Where the server lives | Way for NeroNet | Tried | What is missing |
|---|---|---|---|
| Linux server | `neronet-server` with Docker | Yes, in CI | Podman; a package |
| Proxmox, VMware ESXi, KVM | `neronet-server` in a Linux machine; later the ready-made system | As Linux | The ready-made system |
| Windows | `neronet-server` with Docker Desktop | Builds in CI, never run | A run on a real PC; a start before anybody signs in |
| Mac | `neronet-server` with Docker Desktop | Builds in CI, never run | A run on a real Mac |
| A PC of its own | The ready-made system, from a USB stick | No | Everything |

Docker Desktop is free for personal use and small companies, and
[not for everybody](https://docs.docker.com/subscription/desktop-license/). The guide has to say
so before it sends somebody to that download. Podman is the free way for the others, once it is
tried.

A computer that sleeps takes the network with it. The guide says so for Windows and Mac, and
recommends a machine that stays on.

This table is about the server. Which devices can join is in the [roadmap](ROADMAP.md).

## Order

1. Run `neronet-server` on a real Windows PC and a real Mac, and with Podman on Linux.
2. Say the licence terms of Docker Desktop in the guide, and offer Podman.
3. Put the NeroNet server into the ready-made system, with one account and one recovery sheet
   for network and files.
4. Help with the name and the router, the hardest step for most people: look whether the router
   can open the ports when asked, and never do it without a yes.

## Rules

The easy way is as strict as the one for experts: images by digest, a signed program, nothing
open to the Internet unless chosen, no key on the screen, a backup before each update.

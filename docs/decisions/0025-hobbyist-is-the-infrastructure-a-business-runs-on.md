# 0025. Hobbyist is the infrastructure a business runs on

Status: ACCEPTED
Date:   2026-12-01

Accepted by Uzair on 2026-12-02. This supersedes ADR 0007. Nothing here is
built beyond the CLI shape of Phase A. The numbers 0023 and 0024 are held by PR #225 and PR #230.

## Context

ADR 0007 widened Hobbyist from a Postgres tool to a single-box platform for
developers, and gave it one wedge: everything sleeps, and everything wakes on
demand. It also said that a capability that cannot sleep does not obviously
belong here, and it kept end-user auth, secrets management and DNS management
out of scope.

Two things have changed since.

Fahed runs Hobbyist in production and is the design partner for running it on
more than one node. That work is ADR 0024 (PR #230) and is not decided here.

Uzair has set a wider direction, first recorded in his 2026-11-18 comment on
PR #225 and shaped into a design on 2026-12-01
(`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`).
His reasoning: replacing SaaS with open source is hard because SaaS is polish,
and open source lags because each product is isolated. Each project polishes
itself and stops at its own edge. The platforms that install everything as a
marketplace install each product in isolation, with shared login at best. What
makes a suite such as Gmail and Drive compelling is that the parts work
together.

## Decision

**Hobbyist is the infrastructure a business runs on: easy to install, easy to
use, on hardware the business owns.** It has two layers, and each has its own
wedge.

| Layer | For | Wedge |
|---|---|---|
| Developer primitives: databases, workers, containers, queues | Developers | Everything that can sleep does, and wakes on demand |
| Business capabilities: identity, mail, drive, chat, meet | People who never open a terminal | Nothing is installed alone. Shared login is the floor, working together is the product |

1. **One org per box, or none.** A box is solo, which is Hobbyist as it is
   today, or it has exactly one org. An org brings accounts, a portal, and a
   Studio where an admin adds people and decides who can open what. Products
   need the org. Solo boxes have none.
2. **Capabilities, not software.** `hobby add mail`, never `hobby add
   roundcube`. Hobbyist does not support every product. It offers a short
   catalogue of capabilities and chooses the software behind each.
3. **Every catalogue entry gets an extension written by us**, inside that
   software's own plugin system, so the products work together instead of
   sitting side by side.
4. **Extensions talk to Hobbyist, not to each other.** One extension per
   product, not one per pair, and the software behind a capability can be
   replaced without breaking the others.
5. **The catalogue rule.** Where two capabilities must share live data (the
   chat of a meeting being there in chat afterwards), one piece of software
   is chosen that covers both. Extensions are for reaching across (attaching a
   drive file from mail), never for keeping two databases in step.
6. **Identity is not a product you add.** The org is identity. Hobbyist is the
   login for every product, over OpenID Connect, so speaking OpenID Connect is
   an entry requirement for any software in the catalogue.
7. **Sleep is a property of a resource kind, not the identity of the
   project.** Some kinds are long lived. A capability is not refused for being
   unable to sleep.
8. **One binary, two roles.** A laptop install keeps every server command,
   because local development is real. The first command decides the role.

### What this does to ADR 0007's four guards

- **Guard 1, additive by construction:** kept.
- **Guard 2, the phase gate:** already removed by ADR 0010.
- **Guard 3, the wedge breaks ties:** kept for the developer layer. In the
  business layer the tie-break is working together: a product that cannot be
  made to work with the others does not enter the catalogue.
- **Guard 4, the out-of-scope list:** reworded in three places. "End-user auth
  as a service" becomes: accounts for an org's own people are in scope; an
  auth service for other people's applications is not. "Multi-tenancy across
  different owners" stays out, and one org per box makes it structural.
  "Multi-node anything" is left to ADR 0024. Secrets management and DNS
  management stay out as general services; Hobbyist handing a product its own
  login settings, and telling a person which DNS record to create, are not
  those services.

### Explicitly not decided here

- Which software sits behind each capability.
- The extension interface between a product and Hobbyist.
- Volumes, which mail and drive both need and which are not built.
- Multi-node, which is ADR 0024.

## Consequences accepted

- **The audience is no longer only developers.** People who never see a
  terminal will use what Hobbyist installs. Copy, error messages and the
  portal are now product surface.
- **Extensions are written in whatever language the host product demands.**
  ADR 0006 (TypeScript everywhere) holds for Hobbyist itself and needs a
  carve-out for extensions.
- **Each catalogue entry is standing maintenance.** When the upstream ships a
  version, our extension has to follow. The size of the catalogue is the real
  budget, more than any feature, which argues for very few entries done
  deeply.
- **The "runs on a five dollar VPS" promise now depends on what is added.** A
  solo box keeps it. An org with several long lived products will not fit in
  one gigabyte, and the documentation has to say so per capability.
- **"This is not a business" still holds.** Nothing here adds a hosted tier,
  billing or metering.
- **The named failure mode gets more likely again.** A platform abandoned at
  40 percent is the risk ADR 0007 named. The guard is the phasing in the
  design: each phase is useful alone, and no real capability is started until
  identity is in daily use.

## What would have to change to revisit

If, six months after the first real capability ships, Uzair is not using an
org on his own box daily, the business layer was the wrong call, and the
response is to stop at identity and the developer layer and delete the
catalogue rather than carry it.

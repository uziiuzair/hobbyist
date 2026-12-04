# 0026. Accounts and one org, with Better Auth inside the daemon

Status: ACCEPTED
Date:   2026-12-01

Accepted by Uzair on 2026-12-02. This supersedes ADR 0008's single operator credential and ADR
0018's token model, phase by phase as each is built. Until a phase ships, 0008
and 0018 describe the code. Nothing here is built. It depends on ADR 0025.

## Context

Studio is gated by one operator credential (ADR 0008): argon2id, set on the
box by `hobby studio passwd`, checked in `loginHandler` in
`packages/cli/src/daemon/studio/routes.ts`. A remote CLI exchanges that
password for a named token (ADR 0018, `tokenHandler` in the same file), and
ADR 0018 says plainly that a token is as powerful as the operator password
and that there are no accounts and no scopes.

ADR 0025 gives a box an org, which means more than one person, and makes
Hobbyist the login for the products an org adds. One shared password cannot
do either.

ADR 0008 named this moment in its own revisit clause: "the auth surface
growing past a single operator".

## Decision

**Accounts, the org, and the OpenID Connect provider are built on the Better
Auth library, running inside the daemon, storing to its own sqlite file.**

Three shapes were considered:

1. **Better Auth inside the daemon, in `$HOBBY_HOME/identity.db`.** One
   process, nothing new to run, no Docker needed, and Studio, the portal and
   the CLI keep talking to one daemon API. A separate file keeps the library's
   schema upgrades away from `state.db`.
2. **Identity as a separate supervised process.** Survives daemon restarts.
   Costs a second process and bends "the daemon API is the only control
   surface" for little gain now. It remains the escape route, the way the
   proxy became its own process in PR #226.
3. **Identity as a Hobbyist project** (an app plus a Postgres). Rejected:
   login would depend on Docker and on waking, and a person would need to be
   logged in to manage the project that hosts login.

Shape 1 was chosen by Uzair. Keycloak was considered and dropped: it is a JVM
service, which works against the small-box promise, and Better Auth is a
TypeScript library (ADR 0006).

### What survives from ADR 0008

- **Shell access to the box is the root of trust.** The first admin is created
  only by a command run on the box. A fresh install is never open, and no
  route reachable from the network can create an account.
- **No outbound mail.** No emailed verification or reset. An admin resets a
  person's password, which yields a one-time link the admin hands over. An
  admin's own password is reset on the box.
- **argon2id**, `HttpOnly` `Secure` `SameSite=Strict` cookies, rate limiting
  with backoff, the security headers and the cross-origin write refusal.
- **A failed login never reveals whether an account exists.**
- **The unix socket has no check.** Filesystem permissions are its
  authentication, and a caller there is the box owner.

### The model

- **A box is solo or has one org.** Solo is today, unchanged, with no
  accounts. All projects on an org box belong to the org.
- **Four kinds of caller:** the box owner (unix socket, operator password,
  legacy token), an admin (an account, box owner over the network, creates
  people), a developer, and a member (the portal and the apps they were
  given, no Studio, no CLI).
- **A developer is trusted with the box.** A developer can deploy code and
  run SQL as a Postgres superuser on a shared Docker daemon. The org
  separates what people see and which apps they can open. It does not
  contain someone hostile. This is handled as policy that extends from
  identity: an admin grants CLI and Studio developer access to a person on
  the same screen as app access, labelled as the ability to run code on the
  server, and it is checked on every request so that taking it away is
  immediate.
- **Default-deny by route.** Every control-plane route is classified in one
  table beside the route table. A route with no classification is admin-only.
  Routes that create admins or register products answer on the unix socket
  only.
- **Identity does not eject.** `hobby eject` hands over a project. Accounts
  stay with the box.

### Coexistence

The operator password and every existing token keep working after an admin
account exists, as the box owner, until an explicit later command retires
them. A box with no admin account behaves exactly as it does today.

### The dependency

Better Auth is a new foundational dependency inside the process that holds
every database password. It is pinned to an exact version. Its routes are
mounted behind an exact allowlist, and a test fails when an upgrade adds an
endpoint that is neither allowed nor refused. Upgrades are deliberate changes
with their own review.

Whether Better Auth can do all of this is unproven. The gate in section 7 of
the design is run before any identity code, and its result is filed at
`docs/identity/research/`. This ADR should not be accepted before that result
exists.

## Consequences accepted

- **Two login paths exist for a while**, which is a larger surface than one.
  It is the cost of not breaking existing installs. Both share one throttle
  and one failure message so neither is the weaker door.
- **The auth surface is now much larger than ADR 0008's**, and it is still
  the largest security surface in the project. The design's section 17
  records a security review and what it changed.
- **Toward products Hobbyist speaks OpenID Connect, not SAML.** Better Auth
  has no official SAML identity provider.
- **Removing a person does not change what they already saw.** Connection
  strings and env values they read stay valid until rotated.
- **Real isolation between people is not offered**, and saying so plainly is
  part of the product.

## What would have to change to revisit

A `no` on the gate items the design cannot live without. A security defect in
Better Auth that cannot be contained by the allowlist. Or a need to isolate
people from each other on one box, which this design does not attempt and
which would be a different and far larger project.

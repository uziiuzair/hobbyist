# `docs/identity/` accounts, the org, and Hobbyist as the login

**Status:** RATIFIED. Phases B (accounts) and C (the org, people and roles)
are built and walked (`research/2026-12-02-phase-b-walked.md`,
`research/2026-12-02-phase-c-walked.md`). Who may call each route is in
`specs/2026-12-04-route-permissions.md`. Permissions, roles and scope
(`docs/superpowers/specs/2026-12-04-permissions-roles-and-scope-design.md`)
are built and walked (`research/2026-12-04-permissions-walked.md`). Phases D
and E are not built. Opened by ADR 0026, which depends on ADR
0025. Both were accepted on 2026-12-02. The design is
`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`,
amended by `specs/2026-12-02-addresses-without-tailscale-and-local-certificates.md`.
The plan for Phases B to E is
`docs/superpowers/plans/2026-12-02-phases-b-to-e-accounts-org-provider-and-cli-sign-in.md`.

## What this capability is

Everything about who a person is to a box and what they may do:

- Accounts, sessions and password handling (Better Auth inside the daemon).
- The org: one per box, or none.
- Roles and CLI policy: who is an admin, who may use the CLI and Studio.
- The portal, and app access.
- Hobbyist as the OpenID Connect provider for products.
- The address adapters: how the box and each product get a hostname and a
  certificate (tailnet, custom domain, local names).

## What does not belong here

- **Studio's visual design** and its existing screens: `docs/studio/`.
- **CLI output conventions and the command surface**: `docs/cli/`.
- **Multi-node, the mesh and the shared index**: `docs/fleet/`, on PR #230.
- **Any one product** (mail, drive): each gets its own folder when it is
  started, with its own ADR.
- **Project data and eject**: `docs/portability/`. Identity does not eject.

## Layout

```
research/   prior art, the gate results, measurements. Dated, may be wrong.
specs/      what is being built, actionable without the conversation.
```

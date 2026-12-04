# Who may call each control-plane route

Status: SUPERSEDED BY 2026-12-04-route-permissions.md
Date:   2026-12-02

The classification section 10.4 of
`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`
asks for, confirmed route by route against the code. The source of truth is
`ROUTES` in `packages/cli/src/daemon/routes.ts`. This page is a copy for
reading, and `packages/cli/test/route-classification.test.ts` fails when the
two disagree.

**Enforced.** The gate on the network listener
(`packages/cli/src/daemon/studio/routes.ts`, `handle`) looks each request up
in this table and asks `decide` in `studio/authorize.ts`. On a box with no
accounts the only callers there are (the box password, and tokens made with
it) are the box owner, who is allowed every route that is not socket-only,
as before.

## The classes

Over the network. The unix socket is never asked: it is the box owner.

| Class | Who may call it |
|---|---|
| open | Anyone, signed in or not |
| socket-only | Nobody over the network, the box owner included. It takes a shell on the box. Signed in, the answer is 404, in the words an unknown route gets. Not signed in, it is 401, like every other path |
| admin | The box owner (box password, or a token made with it) and admins |
| developer | Those, and people an admin gave CLI access to |

A member (a person with no CLI access) may call nothing here. A path that
matches no route is treated as admin, and then answers 404.

The third column marks routes whose answer or effect matters most, for when
CLI access can be narrowed: `secrets` hands back credentials, `runs-code`
runs what the caller sent. Nothing reads it yet.

## The routes

| Route | Class | Marked |
|---|---|---|
| `GET /v1/health` | open |  |
| `GET /v1/version` | admin |  |
| `POST /v1/identity/admins` | socket-only |  |
| `POST /v1/identity/admins/password` | socket-only |  |
| `POST /v1/identity/admins/role` | socket-only |  |
| `GET /v1/org` | admin |  |
| `POST /v1/org` | socket-only |  |
| `GET /v1/people` | admin |  |
| `POST /v1/people` | admin |  |
| `POST /v1/people/:id/admin` | admin |  |
| `POST /v1/people/:id/cli-access` | admin |  |
| `POST /v1/people/:id/reset-password` | admin |  |
| `DELETE /v1/people/:id` | admin |  |
| `POST /v1/import` | admin |  |
| `GET /v1/preflight` | admin |  |
| `GET /v1/projects` | developer |  |
| `POST /v1/projects` | developer |  |
| `GET /v1/projects/:name` | developer |  |
| `DELETE /v1/projects/:name` | developer |  |
| `POST /v1/projects/:name/resources` | developer | runs-code |
| `GET /v1/projects/:name/crons` | developer |  |
| `GET /v1/projects/:name/allowlist` | admin |  |
| `POST /v1/projects/:name/allowlist` | admin |  |
| `DELETE /v1/projects/:name/allowlist` | admin |  |
| `POST /v1/projects/:name/sleep-policy` | admin |  |
| `POST /v1/projects/:name/branch` | developer |  |
| `POST /v1/projects/:name/reset` | developer |  |
| `POST /v1/projects/:name/expiry` | developer |  |
| `POST /v1/projects/:name/diff` | developer |  |
| `POST /v1/projects/:name/eject` | developer, admin with release=true | secrets |
| `POST /v1/projects/:name/adopt` | admin |  |
| `GET /v1/projects/:name/queues` | developer |  |
| `POST /v1/projects/:name/snapshots` | developer |  |
| `GET /v1/projects/:name/snapshots` | developer |  |
| `DELETE /v1/snapshots/:id` | developer |  |
| `POST /v1/snapshots/:id/restore` | developer |  |
| `GET /v1/resources/:id` | developer |  |
| `DELETE /v1/resources/:id` | developer |  |
| `POST /v1/resources/:id/start` | developer |  |
| `POST /v1/resources/:id/stop` | developer |  |
| `GET /v1/resources/:id/connection` | developer | secrets |
| `GET /v1/resources/:id/logs` | developer | secrets |
| `POST /v1/resources/:id/query` | developer | runs-code |
| `GET /v1/resources/:id/extensions` | developer |  |
| `POST /v1/resources/:id/extensions` | developer |  |
| `GET /v1/resources/:id/settings` | developer |  |
| `POST /v1/resources/:id/settings` | developer |  |
| `POST /v1/resources/:id/deploy` | developer | runs-code |
| `POST /v1/resources/:id/env` | developer | secrets |
| `GET /v1/resources/:id/queue/messages` | developer |  |
| `POST /v1/resources/:id/queue/messages` | developer |  |
| `DELETE /v1/resources/:id/queue/messages` | developer |  |
| `POST /v1/resources/:id/queue/retention` | developer |  |

## Where this differs from the design's starting list

Section 17.8 of the design was a starting point to confirm. Three things came
out of confirming it:

- `POST /v1/projects/:name/eject` is one route with two classes. Plain, it is
  a developer's. With `release=true` it stops Hobbyist managing the project,
  and is an admin's.
- Deleting a snapshot and restoring one (`/v1/snapshots/:id`) are a
  developer's, as the design listed, including a restore in place.
- `GET /v1/projects/:name/allowlist` is an admin's along with the two routes
  that change it, so one screen is not half visible.
- **Admins manage admins, in Studio, signed in as themselves** (Uzair,
  2026-12-04: a company cannot be asked to find a shell to promote or
  offboard an admin). `POST /v1/people/:id/admin`, and removing an admin
  with `DELETE /v1/people/:id`, are an admin's. Inside the handler they are
  refused to the box password and to tokens made with it
  (`requireAdminAccount` in `routes.ts`), which are the box owner everywhere
  else: a leaked one could otherwise make an admin that outlives it. An
  independent review also showed one admin could unmake another, reset their
  password with a link, redeem it and make them an admin again. That is
  closed without taking admin management away: an admin's password is never
  reset by link, a link never sets one, and someone just unmade cannot be
  reset by link for a day. The same change can be made from the box, for when
  no admin can sign in: `POST /v1/identity/admins/role`, socket-only, behind
  `hobby auth admin make` and `unmake`.
- Creating a project is a developer's, but choosing how long it stays awake
  while doing so is refused to a developer inside the handler
  (`refuseSleepPolicyForDeveloper`), since the sleep-policy route is an
  admin's.
- A deploy that names a folder on the server is refused to a developer inside
  the handler, not by class (`refuseServerPathForDeveloper` in `routes.ts`):
  creating or redeploying an app from an image is still a developer's.
  Uploading code from another machine is not built, so until it is a
  developer cannot deploy anything that has to be built on the box.

## What is outside this table

Not control-plane routes, and not classified here: the Studio routes
(`/studio/login`, `/studio/logout`, `/studio/session`, `/studio/token`),
`/identity/sign-in/email`, `/identity/set-password`, the Studio bundle, and everything that is not on
this listener at all: the Postgres proxy, the HTTP wake router, the queue
endpoint, the TLS ask path and MCP.

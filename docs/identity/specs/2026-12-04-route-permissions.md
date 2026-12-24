# What each control-plane route needs

Status: RATIFIED
Date:   2026-12-04

Supersedes `2026-12-02-route-classification.md`. The design is
`docs/superpowers/specs/2026-12-04-permissions-roles-and-scope-design.md`.

The source of truth is `ROUTES` in `packages/cli/src/daemon/routes.ts`. This
page is a copy for reading, and `packages/cli/test/route-permissions.test.ts`
fails when the two disagree. The same test holds a frozen copy of what each
route's class was before permissions, and proves every route still decides
the same way for every kind of caller there was then.

## How to read it

Over the network. The unix socket is never asked: it is the box owner.

| Needs | Who may call it |
|---|---|
| open | Anyone, signed in or not |
| socket-only | Nobody over the network. Signed in, the answer is 404, as for a route that does not exist. Not signed in, 401 |
| signed-in | Anyone signed in, about themselves |
| a permission | The box owner and admins. Anyone else who holds that permission, and for a permission about a project, on a project in their list |

A project that is not in a person's list answers 404, in the words the route
uses for a project that does not exist. A path that matches no route is
treated as needing `box.manage`, and then answers 404.

The permissions, what each covers, and which cannot be contained are in
`packages/identity/src/access.ts` (`PERMISSIONS`).

## The routes

| Route | Needs |
|---|---|
| `GET /v1/health` | open |
| `GET /v1/version` | `box.read` |
| `POST /v1/identity/admins` | socket-only |
| `POST /v1/identity/admins/password` | socket-only |
| `POST /v1/identity/admins/role` | socket-only |
| `GET /v1/org` | `people.read` |
| `POST /v1/org` | socket-only |
| `POST /v1/fleet/init` | socket-only |
| `POST /v1/fleet/authority/recovery-key` | socket-only |
| `POST /v1/fleet/authority/export` | socket-only |
| `POST /v1/fleet/invites` | socket-only |
| `POST /v1/fleet/join` | socket-only |
| `GET /v1/fleet` | socket-only |
| `POST /v1/fleet/reconcile` | socket-only |
| `POST /v1/fleet/names/repair` | socket-only |
| `POST /v1/fleet/voters/promote` | socket-only |
| `POST /v1/fleet/voters/:node/demote` | socket-only |
| `POST /v1/fleet/voters/:node/allow` | socket-only |
| `POST /v1/fleet/leave` | socket-only |
| `DELETE /v1/fleet/members/:node` | socket-only |
| `POST /v1/fleet/members/:node/forget-projects` | socket-only |
| `GET /v1/people` | `people.read` |
| `GET /v1/people/changes` | `people.read` |
| `POST /v1/people` | `people.manage` |
| `POST /v1/people/:id/admin` | `admins.manage` |
| `POST /v1/people/:id/cli-access` | `people.manage` |
| `GET /v1/people/:id/access` | `people.read` |
| `POST /v1/people/:id/access` | `people.manage` |
| `POST /v1/people/access/preview` | `people.read` |
| `GET /v1/access` | signed-in |
| `POST /v1/people/:id/reset-password` | `people.manage` |
| `DELETE /v1/people/:id` | `people.manage` |
| `POST /v1/import` | `box.manage` |
| `GET /v1/preflight` | `box.read` |
| `GET /v1/projects` | `project.read` |
| `POST /v1/projects` | `project.create` |
| `GET /v1/projects/:name` | `project.read` |
| `DELETE /v1/projects/:name` | `project.delete` |
| `POST /v1/projects/:name/resources` | `resource.manage` |
| `GET /v1/projects/:name/crons` | `project.read` |
| `GET /v1/projects/:name/allowlist` | `box.manage` |
| `POST /v1/projects/:name/allowlist` | `box.manage` |
| `DELETE /v1/projects/:name/allowlist` | `box.manage` |
| `POST /v1/projects/:name/sleep-policy` | `box.manage` |
| `POST /v1/projects/:name/branch` | `data.branch` |
| `POST /v1/projects/:name/reset` | `data.branch` |
| `POST /v1/projects/:name/expiry` | `data.branch` |
| `POST /v1/projects/:name/diff` | `data.branch` |
| `POST /v1/projects/:name/eject` | `secrets.read`, `box.manage` with release=true |
| `POST /v1/projects/:name/adopt` | `box.manage` |
| `GET /v1/projects/:name/queues` | `project.read` |
| `POST /v1/projects/:name/snapshots` | `data.branch` |
| `GET /v1/projects/:name/snapshots` | `project.read` |
| `DELETE /v1/snapshots/:id` | `data.branch` |
| `POST /v1/snapshots/:id/restore` | `data.branch` |
| `GET /v1/resources/:id` | `project.read` |
| `DELETE /v1/resources/:id` | `resource.manage` |
| `POST /v1/resources/:id/start` | `resource.manage` |
| `POST /v1/resources/:id/stop` | `resource.manage` |
| `GET /v1/resources/:id/connection` | `secrets.read` |
| `GET /v1/resources/:id/logs` | `secrets.read` |
| `POST /v1/resources/:id/query` | `database.query` |
| `GET /v1/resources/:id/extensions` | `resource.manage` |
| `POST /v1/resources/:id/extensions` | `resource.manage` |
| `GET /v1/resources/:id/settings` | `project.read` |
| `POST /v1/resources/:id/settings` | `resource.manage` |
| `POST /v1/resources/:id/deploy` | `app.deploy` |
| `POST /v1/resources/:id/env` | `app.deploy` |
| `GET /v1/resources/:id/queue/messages` | `secrets.read` |
| `POST /v1/resources/:id/queue/messages` | `queue.write` |
| `DELETE /v1/resources/:id/queue/messages` | `queue.write` |
| `POST /v1/resources/:id/queue/retention` | `resource.manage` |

## Checks that live inside a handler

Things a permission on a route cannot say, in
`packages/cli/src/daemon/routes.ts`:

- Creating an app or a worker also needs `app.deploy`, because it builds and
  runs code in the same call. Creating a database or a queue does not.
- Choosing how long a project stays awake while creating it also needs
  `box.manage` (`refuseSleepPolicyForDeveloper`).
- `refuseServerPathForDeveloper`: only an admin may have the daemon build
  from a folder on the server.
- `requireAdminAccount`: making, unmaking and removing an admin needs an
  admin signed in with their own account, not the box password or a token.
- A schema diff reads a second project, and resetting a branch copies its
  parent's data. In both, the other project has to be the caller's to see
  (`diffSchemasRoute`, `resetBranchRoute`).
- A snapshot belongs to the project whose id was written into it when it was
  taken, never to whoever holds that name now (`projectOfSnapshot`). One
  taken before 2026-12-04 carries no id and is in nobody's list.
- An app or worker binds a database in its own project only
  (`readDatabaseBinding`).
- A snapshot of a pinned project restores pinned only for someone who holds
  `box.manage`.
- A project body carries the address allowlist only for someone who holds
  `box.manage` (`projectFor`).
- A list that spans projects shows each caller their own
  (`visibleProjects`).
- A project, a branch, or a restore into a new project joins its maker's
  list (`joinCallerToProject`), and a deleted project leaves every list.

## What a project list does not hide

Project names are unique across the box. Someone who may create a project,
or branch one, learns that a name is taken when they try to use it, whether
or not that project is in their list. Nothing else about it is shown. Hiding
this would mean names per person, which this does not do.

## What is outside this table

The Studio routes (`/studio/login`, `/studio/logout`, `/studio/session`,
`/studio/token`), `/identity/sign-in/email`, `/identity/set-password`, the
Studio bundle, and everything that is not on this listener at all: the
Postgres proxy, the HTTP wake router, the queue endpoint, the TLS ask path
and MCP.

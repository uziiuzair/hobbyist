# Permissions, roles and scope

Status: RATIFIED
Date:   2026-12-04

Extends ADR 0026 and
`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`
(sections 10.3 and 10.4). Nothing here is built.

## 1. Intent, and the why

The People screen shows what a person can reach as "Everything" or "Nothing
yet". That is accurate and it is not good enough for a company: nobody can
see what "Developer" actually allows, and nobody can say "Sam, on these two
projects, without the passwords".

Uzair's decisions on 2026-12-04:

- **The templated roles stay**: admin, developer, member. They get structure.
- **Approach B** of the three laid out: named permissions under the templates,
  and scope on the assignment.

So this is role-based access control (a role is a named bundle of
permissions) with a small, fixed set of attributes on who holds it (which
projects, and whether secrets and code-running actions are included). It is
deliberately not a policy language.

## 2. Goals, non-goals, anti-goals

### Goals

- A person's access can be read, in words, by an admin and by the person.
- An admin can give someone developer access to some projects and not others.
- An admin can give someone developer access without the two powers that
  cannot be contained: reading secrets, and running code.
- Every control-plane route says which permission it needs. A route that does
  not say is closed.
- App access in Phase D uses this model and nothing parallel to it.
- A box with no accounts, and a box whose people were set up before this,
  behave exactly as they do today.

### Non-goals (this project)

- Custom roles made in Studio. The model allows them later as data.
- Groups or teams of people.
- Access that starts or ends at a time.
- Scope finer than a project (one database inside a project).
- Deny rules. Access is the sum of what was granted, and nothing subtracts.
- A policy language or an editor for one.

### Anti-goals

- **A permission that looks like a wall and is not one.** See section 6.
- **A second place that decides.** One function answers "may this caller do
  this", as today.
- **A role stored in a session or a token.** It is read from the database on
  every request, as today.

## 3. What exists today

- Three roles, derived on each request: `roleOf` in
  `packages/identity/src/org.ts`. Admin is a flag on the account, developer
  is CLI access being on, member is everyone else in the org.
- 53 control-plane routes in one table (`ROUTES` in
  `packages/cli/src/daemon/routes.ts`), each with a class: open, socket-only,
  admin, or developer. 33 are developer, 15 are admin.
- One decision function: `decide` in
  `packages/cli/src/daemon/studio/authorize.ts`.
- The caller is attached to each request (`Caller` in
  `packages/cli/src/daemon/route-table.ts`), so a handler can ask who is
  calling.
- CLI access is stored as a record, not a boolean:
  `{ enabled, scope: { projects: 'all', actions: 'all' } }`
  (`packages/identity/src/policy.ts`). It was shaped for this.
- Routes that hand back secrets or run code are marked (`sensitive` on a
  route). Nothing reads the mark yet.
- Three checks live inside handlers because a class could not express them:
  a developer may not deploy from a server folder, may not set a project's
  sleep policy when creating it, and only an admin's own account may change
  who is an admin.

## 4. Approaches

| | What it is | Trade-off |
|---|---|---|
| A | A catalogue of permissions. Templates are fixed bundles. Routes name a permission | Readable access, no scoping. A developer still has every project |
| **B (chosen)** | A, plus scope on the assignment: which projects, and whether secrets and code-running are included | Answers "which project". A fixed set of attributes, not a language |
| C | Policy documents with arbitrary conditions, custom roles, an editor | Most flexible, several times the work, and standing maintenance. The scope risk the root `CLAUDE.md` names |

Uzair picked B. It leaves a clean path to custom roles (new bundles, as data)
without committing to C.

## 5. The model

### 5.1 Permissions

A permission is a name, `area.action`. The catalogue is a fixed list in code,
one entry per thing a person can be allowed to do, not one per route. Each
entry says three things:

- **What it covers**, in a sentence a person can read.
- **Its scope**: `box` (about the box or the org as a whole) or `project`
  (about one project and what is in it).
- **Whether it can be contained.** See section 6.

The starting catalogue (Claude's call, to be confirmed route by route while
planning, the way the classes were):

| Permission | Scope | Contained | Covers |
|---|---|---|---|
| `project.read` | project | yes | See a project and what is in it, and its state |
| `project.create` | box | yes | Make a new project |
| `project.delete` | project | yes | Delete a project and its data |
| `resource.manage` | project | yes | Create, start, stop, configure and delete databases, queues and the like |
| `data.branch` | project | yes | Branch, reset, diff, snapshot and restore |
| `queue.write` | project | yes | Send to and purge a queue |
| `database.query` | project | **no** | Run SQL, as a database superuser |
| `app.deploy` | project | **no** | Build and run code |
| `secrets.read` | project | **no** | Connection strings, env values, logs, eject output |
| `box.read` | box | yes | Version and host checks |
| `box.manage` | box | **no** | Import, adopt, release, sleep policy, the address allowlist |
| `people.read` | box | yes | See who is in the org and their access |
| `people.manage` | box | yes | Add and remove people, reset passwords, change access |
| `admins.manage` | box | yes | Make, unmake and remove admins |
| `app.open` | app | yes | Open one app (Phase D) |

### 5.2 Roles

A role is a name and a set of permissions. The three templates, as data:

| Role | Permissions |
|---|---|
| Admin | Every permission, on everything. Cannot be scoped |
| Developer | `project.read`, `project.create`, `project.delete`, `resource.manage`, `data.branch`, `queue.write`, and, unless switched off for this person, `database.query`, `app.deploy`, `secrets.read` |
| Member | Nothing in the control plane. `app.open` on the apps they were given |

Templates cannot be edited. That is what "templated" means here: an admin
picks one and narrows it with scope, and does not change what it contains.

### 5.3 Scope: the attributes on an assignment

What a person holds is a role plus attributes. For a developer:

| Attribute | Values | Default |
|---|---|---|
| Projects | All projects, or a named list | All |
| Secrets | Included or not (`secrets.read`) | Included |
| Running code | Included or not (`database.query`, `app.deploy`) | Included |
| Creating projects | Allowed or not (`project.create`) | Allowed when projects is "all", not otherwise |

The defaults are today's developer, exactly. So every person who has CLI
access now keeps what they have, and nobody's access changes when this ships.

A project in a list is held by its id, not its name: a name can be reused
after a delete, and a list must not come to mean a different project. A
deleted project drops out of every list. A project a developer creates is
added to their own list.

Admin has no attributes. A member's attributes are the apps they may open,
which arrive with Phase D.

### 5.4 Deciding

One question, asked in one place:

> May this caller do `permission` on `this project` (or on the box)?

- Not signed in: no.
- The box owner (unix socket, box password, a token made with it): yes, as
  today, with the existing exceptions for socket-only routes and for managing
  admins.
- An admin: yes.
- Anyone else: yes when their role includes the permission, their attributes
  have not switched it off, and for a project permission the project is in
  their list.

Each route in the table names the permission it needs and how to find the
project it is about (from the project name in the path, or by looking up the
resource or snapshot it names). The four classes become two: `open` and
`socket-only` stay as they are, and everything else is "needs this
permission". A route that names none is refused to everyone but an admin and
the box owner, which is today's default deny.

**Lists are filtered, not refused.** A developer with two projects who asks
for the project list gets those two. This is the one place the model reaches
into a handler, and it is written once (a function that filters projects by
caller) and used wherever a list crosses projects.

**A project that is not yours does not exist.** Asking for one answers 404,
not 403. One thing still shows: project names are unique across the box, so
someone who may create or branch a project learns that a name is taken when
they try to use it. Found by the independent review, and unavoidable without
names per person.

### 5.5 Seeing it

- **The Access column** says what a person has in a few words: "Everything",
  "Developer, all projects", "Developer, 2 projects, no secrets", "No apps
  yet".
- **An Access dialog per person** (a modal, per
  `packages/studio/DESIGN.md`): pick the role, pick the projects, and two
  switches. Each permission the choice gives is listed underneath in words,
  so the admin sees the result before saving.
- **`GET /v1/people/:id/access`** answers with the same thing as data: role,
  attributes, and the permissions that follow, each with whether it is
  contained. Studio reads it, and so can a script.
- **A person can see their own access.** The same answer for themselves, with
  no permission needed.

### 5.6 A record of changes

Every change to who can do what is written down: who changed it, for whom,
from what to what, and when. Append-only, in `identity.db`, readable by an
admin. Claude's call: "enterprise grade" without this is a claim nobody can
check afterwards. It records changes to access only, not what people then did
with it. It can be cut from this project without touching the rest.

## 6. The honesty rule: walls and policies

A developer who can run SQL as a superuser or deploy code is running code on
the box. Code on the box can reach other projects' data and the daemon's own
files. Hobbyist does not isolate projects from each other (root `CLAUDE.md`,
and design 17.1).

So permissions come in two kinds, and the difference is shown wherever access
is shown:

- **Contained.** Reading a project, managing its resources, branching its
  data. Scoped to a project, this is a real limit. A person without it cannot
  do it through Hobbyist, and Hobbyist is the only way to do it.
- **Not contained.** `database.query`, `app.deploy`, `secrets.read`,
  `box.manage`. Scoped to a project, this is a rule about what Hobbyist will
  do for someone, not a limit on what the code they run can reach. A person
  holding one is trusted with the box.

The dialog says this in one sentence when either switch is on, and the Access
column marks it. A developer with both switches off is contained for real:
that is the combination a company can give to someone it does not fully
trust.

## 7. Order of work

Each step is useful alone and changes nothing for anyone until an admin
chooses to.

1. **The catalogue, and every route naming a permission.** Templates
   reproduce today's classes exactly, proven by a test that walks all 53
   routes and compares the old answer with the new for every kind of caller.
   No behaviour changes.
2. **Scope by project.** The assignment record, the filter on lists, 404 for
   a project that is not yours.
3. **The two switches**, and with them the three checks that live in handlers
   today move into the model where they fit.
4. **Seeing it**: the access answer, the Access column, the dialog.
5. **The record of changes.**

## 8. What this does to what is built

- `RouteClass` loses `admin` and `developer`. `decide` becomes the function
  in 5.4. The route table gains a permission and a project finder per route.
- `CliPolicy` (`packages/identity/src/policy.ts`) becomes the assignment
  record. The stored shape is already a record with a `scope`, so existing
  rows read as "all projects, everything included".
- `POST /v1/people/:id/cli-access` stays and means "developer with the
  defaults, or member". A new route sets the full assignment.
- The written classification
  (`docs/identity/specs/2026-12-02-route-classification.md`) is superseded by
  a table of routes and permissions, kept true by the same kind of test.
- Phase D's app access becomes `app.open` on an app, held the way a project
  permission is held on a project. Phase E's personal tokens carry no
  permissions of their own: a token is the person, and the person's access is
  read when it is used.

## 9. Left to the builder

- The exact names in the catalogue, and which permission each of the 53
  routes needs, confirmed against each handler.
- Table and column names for the assignment and the record of changes.
- How a route finds its project for resources and snapshots.
- Wording in Studio, within the rule in section 6.

## 10. Approved by Uzair, 2026-12-04

He approved this design without answering the three questions that stood
here, so each took the recommended answer. They are Claude's calls, made on
his approval, and his to reverse:

1. **A read-only template, Viewer, is added.** It holds `project.read` and
   nothing else: no secrets, no code, no changes. It takes the same project
   list a developer does. It is the one template that is contained with no
   switches to remember.
2. **The record of changes (5.6) is in this project**, as the last step.
3. **The Access column** reads as in 5.5, with the detail in the dialog.

The plan is
`docs/superpowers/plans/2026-12-04-permissions-roles-and-scope.md`.

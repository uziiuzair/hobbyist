# Permissions, roles and scope: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person's access is a templated role (admin, developer, viewer, member) made of named permissions, narrowed by which projects and by whether secrets and code-running are included, decided in one place and readable in Studio.

**Architecture:** A fixed catalogue of permissions and role templates lives in `packages/identity`. Each control-plane route names the permission it needs and how to find its project. The gate asks one function. A person's assignment is stored in the record that holds CLI access today, so existing people read as today's defaults.

**Tech Stack:** TypeScript, Node test runner, Better Auth 1.7.29 (a small local plugin adds one table), React and Headless UI for Studio.

**Spec:** `docs/superpowers/specs/2026-12-04-permissions-roles-and-scope-design.md`

## Global Constraints

- No em-dashes anywhere.
- Nobody's access changes when this ships. A person with CLI access today holds "developer, all projects, secrets and code included". A box with no accounts behaves exactly as before.
- One function decides. A role is never stored in a session or a token: it is read from the database on every request.
- A route that names no permission is refused to everyone but an admin and the box owner.
- A project that is not in a person's list answers 404, never 403.
- Permissions that cannot be contained (`database.query`, `app.deploy`, `secrets.read`, `box.manage`) are marked wherever access is shown.
- Studio: forms and confirmations are modals (`packages/studio/DESIGN.md`).
- The suite gate: `npm test` shows the same 2 baseline failures in `packages/cli/test/output.test.ts` and no others.
- Do not edit `packages/core/src/runtime.ts`, `docker.ts`, `packages/app/src/app.ts`, `packages/cli/src/daemon/hibernator.ts` or `reconcile.ts`.

## Review Focus

1. **A developer limited to one project reaching another** through a route that names its project indirectly: a resource id, a snapshot id, a branch whose parent is elsewhere, a list. Expected: 404, and lists that omit it. Tests in Task 3.
2. **An old stored record.** A person whose stored policy is the old shape, or is missing, or is not JSON. Expected: old "enabled" reads as developer with defaults, everything else as member. Test in Task 3.
3. **A project deleted and its name reused.** Expected: the new project is not in anyone's list. Test in Task 3.
4. **A switch turned off while signed in.** Expected: the next request is refused. Test in Task 4.
5. **An admin narrowing themselves or the last admin.** Expected: an admin has no assignment to narrow, and setting one on an admin is refused. Test in Task 4.

---

### Task 1: the catalogue, the templates, and the question

**Files:** Create `packages/identity/src/access.ts`. Test `packages/identity/test/access.test.ts`. Export from `packages/identity/src/index.ts`.

**Interfaces (produces):**

```ts
export type Permission =
  | 'project.read' | 'project.create' | 'project.delete' | 'resource.manage' | 'data.branch' | 'queue.write'
  | 'database.query' | 'app.deploy' | 'secrets.read'
  | 'box.read' | 'box.manage' | 'people.read' | 'people.manage' | 'admins.manage' | 'app.open'
export interface PermissionInfo { name: Permission; scope: 'box' | 'project' | 'app'; contained: boolean; covers: string }
export const PERMISSIONS: readonly PermissionInfo[]
export type RoleName = 'admin' | 'developer' | 'viewer' | 'member'
export interface Assignment {
  role: 'developer' | 'viewer' | 'member'
  projects: 'all' | string[]      // project ids
  secrets: boolean
  runsCode: boolean
  createProjects: boolean
}
export const DEVELOPER_DEFAULTS: Assignment   // all projects, secrets, runsCode, createProjects: today's developer
export const MEMBER: Assignment
export type Access = { kind: 'everything' } | { kind: 'assigned'; assignment: Assignment } | { kind: 'none' }
export function permissionsOf(access: Access): Permission[]
export function can(access: Access, permission: Permission, projectId?: string | null): boolean
export function describeAccess(access: Access): string
export function parseAssignment(stored: string | null | undefined): Assignment   // never throws
export function assertAssignment(input: unknown): Assignment                      // throws HobbyError('usage')
```

- `can` for a project permission with a project id that is null or unknown is true only when `projects` is `'all'`.
- `createProjects` is forced false by `assertAssignment` for a viewer and a member.

- [ ] Step 1: tests. Each template's permission set is exactly the table in the spec (5.2), viewer is `project.read` only. `can` matrix: developer with a list has `project.read` on a listed id and not on another; with secrets off has no `secrets.read`; with code off has neither `database.query` nor `app.deploy`. `describeAccess` gives "Everything", "Developer, all projects", "Developer, 2 projects, no secrets", "Developer, 1 project, no secrets, no code", "Viewer, all projects", "No apps yet". `parseAssignment`: old `{"enabled":true,...}` is `DEVELOPER_DEFAULTS`, old `{"enabled":false}`, null, `'not json'` and `'[]'` are `MEMBER`, a v2 record round-trips. `assertAssignment` refuses an unknown role, a non-array projects, a viewer with `createProjects`, and duplicate or empty project ids. Every permission in a template exists in `PERMISSIONS`, and every uncontained one is exactly `database.query`, `app.deploy`, `secrets.read`, `box.manage`.
- [ ] Step 2: run, expect failure (module missing).
- [ ] Step 3: implement.
- [ ] Step 4: run, expect pass.
- [ ] Step 5: commit `feat(identity): a catalogue of permissions and four role templates`.

### Task 2: every route names a permission (no behaviour change)

**Files:** Modify `packages/cli/src/daemon/route-table.ts`, `packages/cli/src/daemon/routes.ts`, `packages/cli/src/daemon/studio/authorize.ts`, `packages/cli/src/daemon/studio/routes.ts`. Create `docs/identity/specs/2026-12-04-route-permissions.md`; mark `2026-12-02-route-classification.md` `SUPERSEDED BY` it. Tests: `packages/cli/test/route-permissions.test.ts`; update `route-classification.test.ts`, `authorize.test.ts`.

**Interfaces:**

```ts
export type RouteAccess =
  | { class: 'open' }
  | { class: 'socket-only' }
  | { class: 'signed-in' }                                   // any signed-in caller, about themselves
  | { class: 'guarded'; permission: Permission; project?: ProjectFinder }
export type ProjectFinder = (ctx: DaemonContext, params: Record<string, string>) => string | null   // a project id, or null when it cannot be found
// RouteDef: `class` and `adminWhen` are replaced by `access: RouteAccess` and `accessFor?: (url: URL) => RouteAccess`
export function decide(access: RouteAccess, caller: Caller, projectId: string | null): 'allow' | 401 | 403 | 404
// Caller for an account carries `access: Access` beside `role`
```

Mapping from today's classes (confirm each against its handler): `version`, `preflight` are `box.read`. `import`, `adopt`, eject with `release=true`, `sleep-policy`, the three `allowlist` routes are `box.manage`. `GET v1/org`, `GET v1/people` are `people.read`. Adding, removing, resetting and CLI access are `people.manage`. `v1/people/:id/admin` is `admins.manage`. Listing and reading projects, resources, crons, queues, extensions, settings, snapshots list, queue peek are `project.read`. `POST v1/projects` is `project.create`. `DELETE v1/projects/:name` is `project.delete`. Resource create, delete, start, stop, settings, extensions, queue create and retention are `resource.manage`. Branch, reset, expiry, diff, snapshot take, delete and restore are `data.branch`. Queue send and purge are `queue.write`. `query` is `database.query`. `deploy`, and creating an app or worker resource, are `app.deploy` (creating any other kind stays `resource.manage`: decided in the handler by kind). `connection`, `logs`, `env`, plain `eject` are `secrets.read`.

- [ ] Step 1: tests. **Equivalence:** a frozen copy of today's class per route (53 entries, in the test) and, for each route and each caller of {not signed in, box owner, admin, developer with defaults, member}, `decide` gives what the old table gave. **Coverage:** every route has an access, no guarded route lacks a permission, and every project-scoped permission has a project finder. **The written table** matches the code.
- [ ] Step 2: run, expect failure.
- [ ] Step 3: implement. Finders: by `:name` through `ctx.store.getProjectByName`, by resource `:id` through its `projectId`, by snapshot `:id` through its manifest (null when the project is gone).
- [ ] Step 4: run the new tests and the whole suite. No existing gate test may change its expected answer.
- [ ] Step 5: commit `refactor(daemon): every route names the permission it needs`.

### Task 3: assignments, and scope by project

**Files:** Modify `packages/identity/src/policy.ts` (becomes the assignment store), `org.ts` (`Role` gains `viewer`; `roleOf` reads the assignment), `people.ts` (`listPeople` returns the assignment and its description), `packages/cli/src/daemon/studio/authorize.ts` (`callerFor` loads the assignment), `packages/cli/src/daemon/routes.ts` (list filter, 404, project create joins the list, project delete prunes lists). Tests: `packages/identity/test/assignment.test.ts`, `packages/cli/test/scope.test.ts`.

**Interfaces:**

```ts
export async function getAssignment(identity: Identity, accountId: string): Promise<Assignment>
export async function setAssignment(identity: Identity, accountId: string, assignment: Assignment): Promise<void>   // refuses an admin target
export async function addProjectToAssignment(identity: Identity, accountId: string, projectId: string): Promise<void>
export async function dropProjectEverywhere(identity: Identity, projectId: string): Promise<void>
// routes.ts
function visibleProjects(req: IncomingMessage, projects: Project[]): Project[]
```

- [ ] Step 1: tests. A developer limited to project A: `GET v1/projects` lists A only; `GET v1/projects/B`, any `v1/projects/B/...`, a resource of B by id, a snapshot of B by id, and a branch from B all answer 404 with the body an unknown project gets; the same on A answer as before. A viewer on A can read A and gets 403 on every write to A. A developer without `createProjects` gets 403 on `POST v1/projects`; with it, the new project is in their list on the next request. Deleting a project removes its id from every list; a new project with the same name is in nobody's list. Old stored shapes read as in Task 1. `POST v1/people/:id/cli-access` with `enabled: true` stores the developer defaults, with `false` stores member, and leaves a narrowed developer narrowed only when told to.
- [ ] Step 2: run, expect failure.
- [ ] Step 3: implement.
- [ ] Step 4: run, and the whole suite.
- [ ] Step 5: commit `feat: developer access can be limited to a list of projects`.

### Task 4: the two switches, and the access routes

**Files:** Modify `packages/cli/src/daemon/routes.ts`. Tests: `packages/cli/test/access-routes.test.ts`, additions to `scope.test.ts`.

Routes: `GET v1/people/:id/access` (`people.read`) and `POST v1/people/:id/access` (`people.manage`), body an assignment, answer `{ role, assignment, description, permissions: [{ name, covers, scope, contained }] }`. `GET v1/access` (`signed-in`): the caller's own. The sleep-policy check inside project create becomes a `can(..., 'box.manage')` check. `refuseServerPathForDeveloper` and `requireAdminAccount` stay where they are.

- [ ] Step 1: tests. Secrets off: `connection`, `logs`, `env`, plain `eject` are 403, everything else a developer does is unchanged. Code off: `query`, `deploy`, and creating an app or worker are 403; creating a postgres is allowed. A switch turned off between two requests refuses the second, same cookie. Setting an assignment on an admin is 409. A developer cannot read or set anyone's access (403) and can read their own. The access answer for each template lists exactly the template's permissions and marks the four uncontained ones. An unknown project id in an assignment is refused with 400.
- [ ] Step 2 to 5 as above. Commit `feat: developer access without secrets, or without running code`.

**Independent review of Tasks 2 to 4 here**, before Studio is built on them: a fresh reviewer, the range of those three commits, the same brief shape as the Phase C gate review.

### Task 5: the record of changes

**Files:** Modify `packages/identity/src/identity.ts` (a local plugin adding an `accessChange` table), create `packages/identity/src/changes.ts`, modify the people and access routes to write to it. Test `packages/identity/test/changes.test.ts`, `packages/cli/test/access-routes.test.ts`.

```ts
export interface AccessChange { at: string; by: string; byName: string; about: string; aboutName: string; what: 'added' | 'removed' | 'access' | 'admin' | 'password-reset'; before: string; after: string }
export async function recordChange(identity: Identity, change: Omit<AccessChange, 'at'>): Promise<void>
export async function listChanges(identity: Identity, limit?: number): Promise<AccessChange[]>   // newest first
```

`GET v1/people/changes` (`people.read`). `by` is the account, `box owner` for the box password or a token, `this box` for the unix socket. `before` and `after` are `describeAccess` strings, so the record reads without a decoder. Nothing here can be edited or deleted through any route.

- [ ] Tests: each kind of change writes one row with who, whom, before and after; a refused change writes none; the list is newest first and capped; a developer gets 403.
- [ ] Commit `feat: a record of every change to who can do what`.

### Task 6: Studio

**Files:** Modify `packages/studio/src/api.ts`, `views/People.tsx`. Create `views/AccessModal.tsx`, `views/AccessChanges.tsx` (a modal opened from the People page). Tests: `packages/studio/test/api.test.ts`.

- The Access column shows the description from the daemon, with a small mark and the word "trusted" when any uncontained permission is held.
- "Change access" in the row menu opens the Access modal: role (Developer, Viewer, Member), projects (all, or pick from the list), and for a developer the two switches and "may create projects". Under them, the permissions the choice gives, each in words, the uncontained ones marked. When any uncontained one is on: "This is trust in the person, not a limit on what their code can reach."
- "Give CLI access" and "Take CLI access away" are replaced by "Change access".
- A viewer lands in Studio. A member lands on the member page, as today.
- "History" on the People page opens the record of changes.

- [ ] Tests for the api calls and the pure helpers. Then build, and look at every modal in a real browser against a live daemon before calling it done.
- [ ] Commit `feat(studio): see and change a person's access`.

### Task 7: walk it, and file the record

- [ ] On `arlo-workshop`: a developer limited to one of two projects, a viewer, the two switches, the record of changes. Write `docs/identity/research/<date>-permissions-walked.md`.
- [ ] Update `docs/identity/CLAUDE.md`, `claude_docs/INDEX.md`, the root `CLAUDE.md` phase table, the site CLI reference where it describes roles.

## Decisions made while writing this plan

1. Creating an app or a worker needs `app.deploy`, because it builds and runs code in the same call. Creating a database or a queue needs only `resource.manage`.
2. A new access class, `signed-in`, for the one route where a person reads their own access.
3. A snapshot whose project has been deleted can be touched only by someone with all projects.
4. `POST v1/people/:id/cli-access` stays as a shorthand for "developer with the defaults, or member".
5. The record of changes stores descriptions in words, not raw records.

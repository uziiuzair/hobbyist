# Phases B to E: accounts, the org, the login provider, and CLI sign-in

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A box can have one Organization with people in it, an admin decides who may use the CLI and which apps each person can open, and one test app proves that Hobby is the login for products.

**Architecture:** Better Auth runs inside the daemon in a new package, `packages/identity`, on its own `identity.db`. One function resolves a request to a principal, and one typed route table says what each principal may reach, default deny. Products are OpenID Connect clients on their own hostname, reached through one of three address adapters.

**Tech Stack:** TypeScript, Node test runner (`node --test`), `better-auth` 1.7.29 and `@better-auth/oauth-provider` 1.7.29 (both pinned exactly), `argon2`, `node:sqlite` and `bun:sqlite` through `packages/core/src/sqlite.ts`, React for Studio, Caddy as the front door.

**Spec:** `docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md` (sections 9 to 12 and 17), amended by `docs/identity/specs/2026-12-02-addresses-without-tailscale-and-local-certificates.md`. Evidence for what the library does: `docs/identity/research/2026-12-01-better-auth-gate.md`.

**How detailed each phase is.** Phases B and C are specified to the test. Phases D and E are specified to the task, the interface and the named tests, and each opens with a gate task, because three things they rest on are not yet verified (the amendment lists them). Their steps are written out after their gate task reports. That is a deliberate stop, not a gap.

## Global Constraints

- No em-dashes anywhere: docs, comments, commit messages, output.
- Old CLI contracts hold. Every command, flag, exit code and line of output that exists on `main` keeps working. A box with no admin account behaves exactly as today.
- New CLI output speaks as a friendly neighbour: warm, plain, Hobby is "I", no emoji. `--json` and output not going to a terminal stay plain.
- `better-auth` and `@better-auth/oauth-provider` are pinned to exactly `1.7.29`, no caret. The plan uses the library's internal adapter, which may move between versions.
- Signup is off. No route lets the network create an account, an admin, an Organization or a product.
- The unix socket never serves Better Auth routes and is never checked: it is the box owner.
- Tailscale is never required. Every flow must work with the domain adapter and with the local adapter alone.
- `identity.db`, its write-ahead files, the install secret and the local root key are mode 0600, set on every write.
- Identity does not eject. `hobby eject` and snapshots never touch `identity.db`.
- The suite gate is: `npm test` shows the same 2 baseline failures in `packages/cli/test/output.test.ts` (an untracked `hobby.json` above the worktree) and no others.
- Do not edit `packages/core/src/runtime.ts`, `packages/core/src/docker.ts`, `packages/app/src/app.ts`, `packages/cli/src/daemon/hibernator.ts` or `packages/cli/src/daemon/reconcile.ts`. Another session is changing them. If a task seems to need one, stop and say so.

## Review Focus

1. **A request carrying both a Studio session cookie and an account session cookie.** Expected: refused with 401, never resolved to the stronger of the two. Test in Task B6.
2. **`identity.db` present and the install secret missing or changed.** Expected: the daemon refuses to start identity and says which file, and never mints a new secret. The library will not refuse by itself. Test in Task B2.
3. **A path the gate and the router read differently** (`GET /.//identity/sign-up/email`, `//v1//identity/admins`). Expected: classified by normalized segments, the same answer as the plain path. Tests in Tasks B4 and C2.
4. **A person removed, or whose CLI access was switched off, while they hold a live session.** Expected: refused on their next request, with nothing cached. Test in Task C4.
5. **A library upgrade that adds an endpoint.** Expected: the build fails until the endpoint is put on the allowed or the refused list. Test in Task B4.

---

# Phase B: accounts

Done when: on a box with an operator password, `hobby auth admin create` makes an admin, that admin signs in to Studio by email, the operator password and existing tokens still work, and nothing else changed.

### Task B1: a raw database handle and the identity paths

**Files:**
- Modify: `packages/core/src/sqlite.ts`
- Modify: `packages/core/src/config.ts` (the `Paths` interface and `resolvePaths`)
- Test: `packages/core/test/sqlite-raw.test.ts`, `packages/core/test/config.test.ts`

**Interfaces:**
- Produces: `openRawDatabase(path: string): unknown` (the native `DatabaseSync` under Node, the native `Database` under Bun, not the normalised wrapper, because Better Auth detects the driver by the object it is given).
- Produces: `Paths.identityDbPath` (`join(home, 'identity.db')`), `Paths.identitySecretPath` (`join(home, 'identity.secret')`).

- [ ] **Step 1: Write the failing tests**

```ts
test('openRawDatabase returns the native handle, not the wrapper', () => {
  const db = openRawDatabase(join(mkdtempSync(join(tmpdir(), 'hobby-raw-')), 'x.db')) as { constructor: { name: string } }
  assert.match(db.constructor.name, /^(DatabaseSync|Database)$/)
})

test('the identity database and secret live in HOBBY_HOME', () => {
  const paths = resolvePaths({ HOBBY_HOME: '/tmp/h' })
  assert.equal(paths.identityDbPath, '/tmp/h/identity.db')
  assert.equal(paths.identitySecretPath, '/tmp/h/identity.secret')
})
```

- [ ] **Step 2: Run** `npx tsc --build`. Expected: FAIL, `openRawDatabase` and the two fields do not exist.
- [ ] **Step 3: Implement** both. `openRawDatabase` shares the `isBun()` branch with `openDatabase` and skips `normalise`.
- [ ] **Step 4: Run** `npx tsc --build && node --test packages/core/dist/test/sqlite-raw.test.js packages/core/dist/test/config.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): a raw sqlite handle and the identity paths`.

### Task B2: the identity package, its schema and its secret

**Files:**
- Create: `packages/identity/package.json`, `packages/identity/tsconfig.json` (copy the shape of `packages/pg/`), `packages/identity/src/index.ts`, `packages/identity/src/secret.ts`, `packages/identity/src/identity.ts`
- Modify: root `tsconfig.json` references, root `package.json` test glob if it does not already match `packages/*/dist/test/*.test.js`
- Test: `packages/identity/test/secret.test.ts`, `packages/identity/test/identity.test.ts`

**Interfaces:**
- Consumes: `openRawDatabase`, `Paths` from Task B1.
- Produces:

```ts
export function loadOrCreateSecret(paths: Paths): string
// Creates a 32 byte random secret, hex, mode 0600, when neither the secret nor identity.db exists.
// Throws HobbyError('conflict') naming paths.identitySecretPath when identity.db exists and the secret does not.

export interface IdentityOptions { paths: Paths; baseUrl: string; trustedOrigins?: string[] }
export interface Identity {
  readonly auth: unknown            // the Better Auth instance, typed inside the package only
  readonly baseUrl: string
  close(): void
}
export async function createIdentity(opts: IdentityOptions): Promise<Identity>
// Opens paths.identityDbPath, sets mode 0600 on it and its -wal and -shm files, runs migrations, returns.
```

- Configuration is the one recorded under "Configuration that worked" in the gate result, with these differences: no `oauthProvider`, `jwt` or `deviceAuthorization` plugin yet (Phases D and E add them), `basePath: '/identity'`, `advanced.useSecureCookies: true` unless `baseUrl` is `http://127.0.0.1`, and `advanced.defaultCookieAttributes: { sameSite: 'strict' }`.
- Password hashing reuses `hashPassword` and `verifyPassword` semantics from `packages/cli/src/daemon/studio/auth.ts`. Move those two functions and `DUMMY_CREDENTIAL_HASH` and `MIN_PASSWORD_LENGTH` into `packages/identity/src/password.ts` and re-export them from `auth.ts`, so there is one argon2id configuration on the box.

- [ ] **Step 1: Write the failing tests**

```ts
test('a first start creates the secret, mode 0600', () => { /* loadOrCreateSecret on an empty home: 64 hex chars, mode & 0o777 === 0o600 */ })
test('a second start returns the same secret', () => { /* two calls, equal */ })
test('identity.db present and the secret gone is refused, and no secret is written', () => {
  // create both, delete the secret, call again
  assert.throws(() => loadOrCreateSecret(paths), (e: unknown) => e instanceof HobbyError && e.message.includes(paths.identitySecretPath))
  assert.equal(existsSync(paths.identitySecretPath), false)
})
test('createIdentity makes identity.db mode 0600 and is safe to run twice', async () => { /* create, close, create again, no throw, mode 0600 on .db and any -wal, -shm */ })
test('the stored hash of a new password is argon2id', async () => { /* after Task B3 createAdmin exists: assert the account row password starts with $argon2id$ */ })
```

- [ ] **Step 2: Run** the two test files. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Migrations use `getMigrations(auth.options)` from `better-auth/db/migration`, then `runMigrations()`.
- [ ] **Step 4: Run.** Expected: PASS except the argon2id test, which waits for B3. Mark it `todo` here and remove the mark in B3.
- [ ] **Step 5: Run** `bun build --compile` of a three line script that calls `createIdentity` on a temp home and prints the table count. Expected: a number of 10 or more. This is the gate's check 2 held as a habit.
- [ ] **Step 6: Commit** `feat(identity): the package, its database and its install secret`.

### Task B3: creating an admin, and asking who a request is

**Files:**
- Create: `packages/identity/src/accounts.ts`
- Test: `packages/identity/test/accounts.test.ts`

**Interfaces:**
- Produces:

```ts
export interface Account { id: string; name: string; email: string; isAdmin: boolean }
export async function createAdmin(identity: Identity, input: { name: string; email: string; password: string }): Promise<Account>
// Refuses a password shorter than MIN_PASSWORD_LENGTH, an email with no "@", and an email already in use (HobbyError 'conflict').
export async function countAdmins(identity: Identity): Promise<number>
export async function whoIs(identity: Identity, headers: Headers): Promise<Account | null>
// Reads the session from the cookie, then reads the account row from the database. Never trusts session-cached fields.
export async function setPassword(identity: Identity, accountId: string, password: string): Promise<void>
// Also deletes every session of that account.
```

- `isAdmin` is a column Hobby adds to the user table through Better Auth's `user.additionalFields`, with `input: false` so no request can set it.
- Accounts are created through `(await auth.$context).internalAdapter.createUser` and `linkAccount`, as the gate did.

- [ ] **Step 1: Write the failing tests:** an admin can be created and `whoIs` returns it after `POST /identity/sign-in/email`; a 5 character password is refused; a duplicate email is refused; `setPassword` ends an existing session (`whoIs` returns null with the old cookie); `POST /identity/sign-up/email` returns 400 and `countAdmins` is unchanged; `POST /identity/update-user` with `{ isAdmin: true }` on a non-admin session leaves `isAdmin` false.
- [ ] **Step 2: Run.** Expected: FAIL, `accounts.js` not found.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS, including the argon2id test from B2.
- [ ] **Step 5: Commit** `feat(identity): admins, and who a request belongs to`.

### Task B4: an exact allowlist in front of Better Auth

**Files:**
- Create: `packages/identity/src/handler.ts`, `packages/identity/src/endpoints.ts`
- Test: `packages/identity/test/handler.test.ts`

**Interfaces:**
- Produces:

```ts
export const ALLOWED_ENDPOINTS: ReadonlyArray<{ method: string; path: string }>
// Phase B: POST sign-in/email, POST sign-out, GET get-session, POST change-password. Nothing else.
export const REFUSED_ENDPOINTS: ReadonlyArray<{ method: string; path: string }>
// Every other endpoint the library exposes with the plugins loaded, listed by hand.
export function listLibraryEndpoints(identity: Identity): Array<{ method: string; path: string }>
export function createIdentityHandler(identity: Identity): (req: IncomingMessage, res: ServerResponse, segments: string[]) => Promise<boolean>
// segments are the normalized path segments after "identity". Returns false, having written nothing, when the request is not allowed, so the caller answers 404.
```

- [ ] **Step 1: Write the failing tests**

```ts
test('every endpoint the library ships is either allowed or refused, by name', async () => {
  const known = new Set([...ALLOWED_ENDPOINTS, ...REFUSED_ENDPOINTS].map((e) => `${e.method} ${e.path}`))
  const unknown = listLibraryEndpoints(identity).map((e) => `${e.method} ${e.path}`).filter((e) => !known.has(e))
  assert.deepEqual(unknown, [], 'a library endpoint is on neither list: decide, then add it')
})
test('no endpoint is on both lists', () => { /* intersection is empty */ })
test('sign-up is not served', async () => { /* handler returns false for POST ['sign-up','email'] */ })
test('a path with empty segments is classified like the plain one', async () => { /* caller passes normalized segments, so //sign-up//email equals sign-up/email: false */ })
test('an allowed endpoint reaches the library', async () => { /* POST ['sign-in','email'] with a bad password: returns true and the response is 401 */ })
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Matching is on method plus the joined segments, equal, with `:param` segments matching one segment. No prefix match anywhere.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(identity): only named library endpoints are reachable`.

### Task B5: mount identity on the network listener, behind the existing throttle

**Files:**
- Modify: `packages/cli/src/daemon/context.ts` (`DaemonContext.identity?: Identity`), `packages/cli/src/daemon/server.ts` (create it at start when `identity.db` exists or an admin is being created), `packages/cli/src/daemon/studio/routes.ts` (`handle`, `UNAUTHENTICATED_PATHS`, `refuseCrossOrigin`), `packages/cli/src/daemon/studio/auth.ts` (`LoginThrottle`)
- Modify: `packages/cli/package.json` (depend on `@hobby.sh/identity`)
- Test: `packages/cli/test/identity-mount.test.ts`, `packages/cli/test/login-parity.test.ts`

**Interfaces:**
- Consumes: `createIdentityHandler`, `whoIs`.
- Produces: in `LoginThrottle`, `accountDelayMs(email: string): number` and `accountFail(email: string): void`, `accountSucceed(email: string): void`. A per-account key that only ever delays, capped at 5 seconds, and never refuses.
- Behaviour: in `handle`, after `refuseCrossOrigin`, a request whose first segment is `identity` goes to the identity handler and nowhere else. If `ctx.identity` is undefined, or the handler returns false, the answer is 404 with the standard error body. `POST identity/sign-in/email` is wrapped: `throttle.check(remoteKey)`, `throttle.reserve(remoteKey)`, wait `accountDelayMs(email)`, then the library, then `succeed` or leave the reservation, exactly as `loginHandler` does.
- The unix socket listener is not touched and so cannot reach any of this.

- [ ] **Step 1: Write the failing tests**

```ts
// identity-mount.test.ts
test('with no identity on the box, /identity/sign-in/email is 404', ...)
test('the unix socket app never serves /identity', ...)              // handleRequest directly: not_found
test('GET /.//identity/sign-up/email is 404, the same as the plain path', ...)
test('a cross-origin POST to /identity/sign-in/email is refused like any other write', ...)

// login-parity.test.ts: the operator login and the account login are one door
for (const [name, attempt] of [['wrong password', ...], ['unknown account', ...], ['throttled source', ...]]) {
  test(`${name}: both logins answer with the same status and body`, async () => {
    assert.equal(operator.status, account.status)
    assert.deepEqual(operator.body, account.body)
  })
}
test('twelve parallel wrong account passwords do not all reach a hash comparison', ...)   // the reserve-before-verify rule
test('one account failing does not lock out another account from the same source address', ...) // per-account key delays, never refuses
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The account login's failure body is rewritten to the operator login's exact body (`{ error: { code: 'unauthorized', message: 'invalid credentials' } }`, status 401) so the parity test compares bytes.
- [ ] **Step 4: Run** both files, then `npm test`. Expected: PASS, suite gate holds.
- [ ] **Step 5: Commit** `feat(daemon): account sign-in on the network listener, behind one throttle`.

### Task B6: one function resolves a request to a principal

**Files:**
- Create: `packages/cli/src/daemon/studio/principal.ts`
- Modify: `packages/cli/src/daemon/studio/routes.ts` (`handle` calls it; `isAuthenticated` stays exported as `(await resolvePrincipal(...)) !== null` so existing callers and tests hold)
- Test: `packages/cli/test/principal.test.ts`

**Interfaces:**
- Produces:

```ts
export type Principal =
  | { kind: 'box-owner'; via: 'operator-session' | 'legacy-token' }
  | { kind: 'account'; account: Account }
export async function resolvePrincipal(ctx: DaemonContext, req: IncomingMessage): Promise<Principal | null>
// Order: Studio session cookie, then account session cookie, then bearer token. Both cookies present: null.
// Throws ThrottledError exactly where isAuthenticated does today.
```

- In Phase B an account principal is always an admin (only admins exist) and passes the gate as the box owner does. Phase C replaces that sentence with the route table.

- [ ] **Step 1: Write the failing tests:** each of the three credentials resolves to the expected principal; a request with both cookies resolves to null and gets 401; an account whose row was deleted resolves to null on the next request with the same cookie; a wrong bearer token still counts against the throttle; every assertion in the existing `packages/cli/test/auth.test.ts` passes unmodified.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: suite gate holds.
- [ ] **Step 5: Commit** `feat(daemon): a request resolves to a principal`.

### Task B7: `hobby auth admin create`, on the box only

**Files:**
- Modify: `packages/cli/src/daemon/routes.ts` (new route `POST /v1/identity/admins`), `packages/cli/src/daemon/studio/routes.ts` (a `SOCKET_ONLY_PATHS` set checked in `handle` before authentication: 404 on the network listener for every caller)
- Modify: `packages/cli/src/cli/main.ts`, `packages/cli/src/cli/commands.ts` (`cmdAuthAdminCreate`), `site/src/content/docs/docs/reference/cli.md`
- Test: `packages/cli/test/auth-admin.test.ts`

**Interfaces:**
- Produces: `POST /v1/identity/admins` with `{ name, email, password }`, answering 201 `{ admin: { id, name, email } }`. Creates the identity database and secret on first use.
- Produces: `hobby auth admin create [--name <n>] [--email <e>] [--password-stdin] [--json]`. At a terminal it asks for what is missing and reads the password without echo, twice. With no terminal it needs `--name`, `--email` and `--password-stdin`.

- [ ] **Step 1: Write the failing tests:** over the socket the route creates an admin; the same request on the network listener is 404 with an operator session, with a legacy token, and with an admin session; `//v1//identity/admins` on the network listener is 404; the command with mismatched passwords exits 2 and creates nothing; the command to a remote box (`credentials.json` present, no local daemon) is refused with "run this on the box itself"; the password never appears in `--json` output or in any error.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Copy for the terminal path:

```
Let's create an admin for this box.
Name:
Email:
Password (12 characters or more, I will not show it):
Once more, to be sure:

Done. <name> can now sign in to Studio with that email and password.
The box password and your existing tokens still work, as before.
```

- [ ] **Step 4: Run** the file, `npm test`, and `node site/scripts/check-cli-reference.mjs`. Expected: PASS, suite gate holds.
- [ ] **Step 5: Commit** `feat(cli): hobby auth admin create`.

### Task B8: Studio signs in by email

**Files:**
- Modify: `packages/studio/src/views/Login.tsx`, `packages/studio/src/providers/auth-provider.tsx`, `packages/studio/src/api.ts`
- Modify: `packages/cli/src/daemon/studio/routes.ts` (`sessionHandler`)
- Test: `packages/studio/test/login.test.tsx`, `packages/cli/test/auth.test.ts` (one added case)

**Interfaces:**
- `GET /studio/session` keeps `{ authenticated }` and adds, only when authenticated, `who: { kind: 'box-owner' } | { kind: 'account', name, email, isAdmin }`. Unauthenticated answers are byte-for-byte what they are today.
- `Login.tsx`: email and password first. A plain link, "Use the box password", shows today's form. The link is always present, so the page reveals nothing about which credentials exist.
- A box owner signed in with the box password on a box that has an admin sees one notice: "The box password still works. Retiring it is a later step."

- [ ] **Step 1: Write the failing tests:** the email form posts to `/identity/sign-in/email`; the box password link is rendered with and without an operator credential; a failed sign-in shows the same message for both forms; `auth-provider` exposes `who`; `/studio/session` unauthenticated body equals `{"authenticated":false}` exactly.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, following `packages/studio/DESIGN.md`.
- [ ] **Step 4: Run** `npm test`. Expected: suite gate holds.
- [ ] **Step 5: Commit** `feat(studio): sign in with an account`.

### Task B9: walk Phase B on the bench, and file the record

- [ ] **Step 1:** On `arlo-workshop`, in a fresh `HOBBY_HOME` under `~/hobby-bench/`, with the branch build: set an operator password, issue a token, run `hobby auth admin create`, sign in to Studio by email and by box password, use the token. Never delete anything there.
- [ ] **Step 2:** Write `docs/identity/research/<date>-phase-b-walked.md` with the transcript and anything that surprised.
- [ ] **Step 3:** Update `docs/identity/CLAUDE.md` status and `claude_docs/INDEX.md`. Commit `docs: phase B walked on the bench`.

---

# Phase C: the org

Done when: `hobby create org` is real, an admin adds people in Studio, a member can reach nothing in the control plane, and a developer reaches exactly what the route table says.

### Task C1: turn the router into a table (no behaviour change)

`dispatch` in `packages/cli/src/daemon/routes.ts` is one chain of about forty `if (method === ... && segments...)` branches. The design (10.4) asks for a classification "beside the route table", and there is no table. This task makes one. It is a refactor guarded by the existing tests, and it ships with every route marked `admin`, which is the same as today for the only principals that exist.

**Files:**
- Create: `packages/cli/src/daemon/route-table.ts`
- Modify: `packages/cli/src/daemon/routes.ts`
- Test: `packages/cli/test/route-table.test.ts`

**Interfaces:**
- Produces:

```ts
export type RouteClass = 'open' | 'socket-only' | 'admin' | 'developer'
export interface RouteDef {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  pattern: string                      // 'v1/projects/:project/resources/:resource/query'
  class: RouteClass                    // required: an unclassified route cannot be written
  sensitive?: 'secrets' | 'runs-code'  // connection strings, env values, SQL, deploy
  handler: (ctx: DaemonContext, req: IncomingMessage, params: Record<string, string>, url: URL) => Promise<RouteResult>
}
export const ROUTES: ReadonlyArray<RouteDef>
export function matchRoute(method: string, segments: string[]): { route: RouteDef; params: Record<string, string> } | null
```

- `dispatch` becomes: normalize segments, `matchRoute`, call the handler, or throw `not_found` as today.

- [ ] **Step 1: Write the failing tests:** `matchRoute` finds `GET v1/health`; a pattern with two parameters returns both; an unknown path returns null; two entries never match the same method and segments (walk every pair with a sample path); every `class` is one of the four values.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Move each branch of `dispatch` into a `RouteDef`**, body unchanged, in the order it appears today. Do it in three commits of roughly equal size, running `npm test` after each. Order matters where an earlier branch shadows a later one: keep it, and let the pair test prove nothing overlaps.
- [ ] **Step 4: Run** `npm test`. Expected: suite gate holds, with no existing test edited.
- [ ] **Step 5: Commit** (the last of the three) `refactor(daemon): the control-plane routes are a table`.

### Task C2: classify every route

**Files:**
- Modify: `packages/cli/src/daemon/route-table.ts`
- Create: `docs/identity/specs/<date>-route-classification.md` (the table, generated from `ROUTES` by a test helper and pasted, so a reader can check it without reading code)
- Test: `packages/cli/test/route-classification.test.ts`

Classification, from section 17.8 of the design, confirmed route by route against the code while doing this task:

| Class | Routes |
|---|---|
| open | `GET v1/health` |
| socket-only | `POST v1/identity/admins`, `POST v1/org`, admin recovery, product registration (Phase D) |
| admin | `version`, `preflight`, `POST import`, `adopt`, `eject` with `release=true`, `allowlist`, `sleep-policy`, everything under `v1/people` and `v1/org` not listed above |
| developer | list, get, create and delete project; create resource; `crons`, `branch`, `reset`, `expiry`, `diff`, `queues`, `snapshots`, `eject`; resource get and delete, `start`, `stop`, `extensions`, `settings`, `queue/*` |
| developer, `sensitive: 'secrets'` | `connection`, `env`, `eject`, `logs` |
| developer, `sensitive: 'runs-code'` | `query`, `deploy` |

- [ ] **Step 1: Write the failing tests**

```ts
test('the written classification matches the table in code', () => { /* render ROUTES to markdown rows, compare with the spec file's table */ })
test('every route that returns a connection string or env values is marked sensitive', () => {
  for (const pattern of ['v1/projects/:project/resources/:resource/connection', /* env, eject, logs */]) assert.equal(find(pattern).sensitive, 'secrets')
})
test('import and release are admin, not developer', ...)
test('no route is open except health', () => assert.deepEqual(ROUTES.filter((r) => r.class === 'open').map((r) => r.pattern), ['v1/health']))
```

- [ ] **Step 2: Run.** Expected: FAIL (everything is `admin`).
- [ ] **Step 3: Classify.** Where a route in the code is not in the table above, it is `admin`, and it is named in the commit message.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(daemon): every control-plane route has a class`.

### Task C3: the org, and `hobby create org` for real

**Files:**
- Create: `packages/identity/src/org.ts`
- Modify: `packages/identity/src/identity.ts` (the organization plugin is already loaded: confirm `allowUserToCreateOrganization: false`), `packages/cli/src/daemon/routes.ts` or `route-table.ts` (`POST v1/org`, socket-only; `GET v1/org`, admin), `packages/cli/src/cli/main.ts`, `packages/cli/src/cli/commands.ts`, `packages/cli/src/cli/setup.ts`
- Test: `packages/identity/test/org.test.ts`, `packages/cli/test/create-org.test.ts`

**Interfaces:**
- Produces:

```ts
export interface Org { id: string; name: string; slug: string }
export type Role = 'admin' | 'developer' | 'member'
export async function getOrg(identity: Identity): Promise<Org | null>
export async function createOrg(identity: Identity, input: { name: string; slug: string; firstAdmin: Account }): Promise<Org>
// Throws HobbyError('conflict', 'this box already has an Organization') when one exists.
export async function roleOf(identity: Identity, accountId: string): Promise<Role | null>
// Read from the database every call. admin when isAdmin; developer when a CLI policy record is on (Task C5); member when in the org; null otherwise.
```

- `hobby create org <name>` stops being a stub. It runs on the box. If no admin exists it runs the admin questions from Task B7 first. The slug is derived from the name (lowercase, hyphens) and shown. `hobby create org` with no name uses the name recorded by `hobby setup` (`BoxConfig.org.name`) and asks to confirm.
- `hobby setup` stops saying "Organizations are not built yet" and offers to create it at the end: "Shall I create it now? (Y/n)".
- `hobby add <capability>` on a box with no org changes its message to: "This box has no Organization yet, and apps need one. Run hobby create org to make one." Exit code stays 7 for every capability, because none is built.

- [ ] **Step 1: Write the failing tests:** one org can be created and a second is refused; every existing admin becomes a member of it with the admin role; `roleOf` for an unknown id is null; `POST v1/org` on the network listener is 404 for every credential; the CLI creates admin and org in one run on a fresh box; a second `hobby create org` exits non-zero with the conflict message; `hobby ls --json` output on a box with no org is byte-identical to before (snapshot from `main`).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: suite gate holds. `packages/cli/test/not-built.test.ts` changes only where `create org` was asserted as a stub: update those cases, and say so in the commit.
- [ ] **Step 5: Commit** `feat: hobby create org makes the box's one Organization`.

### Task C4: the gate decides by principal and class

This is the security-critical task. Refusal tests are written first and must be seen to fail.

**Files:**
- Create: `packages/cli/src/daemon/studio/authorize.ts`
- Modify: `packages/cli/src/daemon/studio/routes.ts` (`handle`)
- Test: `packages/cli/test/authorize.test.ts`

**Interfaces:**
- Produces:

```ts
export type Decision = { allow: true } | { allow: false; status: 401 | 403 | 404 }
export async function authorize(ctx: DaemonContext, principal: Principal | null, route: RouteDef | null, listener: 'network'): Promise<Decision>
```

| | open | socket-only | admin | developer |
|---|---|---|---|---|
| no principal | allow | 404 | 401 | 401 |
| box owner | allow | 404 | allow | allow |
| account, admin | allow | 404 | allow | allow |
| account, developer | allow | 404 | 403 | allow |
| account, member | allow | 404 | 403 | 403 |
| account, not in the org | allow | 404 | 403 | 403 |
| path with no route | as `admin` | | | |

- `roleOf` is called on every request. Nothing about the role is read from the session.

- [ ] **Step 1: Write the failing tests,** one per cell of the table, plus: a developer whose CLI access is switched off between two requests is refused on the second with the same cookie; an admin demoted between two requests is refused an admin route on the second; a removed person gets 401 on the next request; `GET /.//v1/projects` as a member is 403, the same as the plain path; a route added to `ROUTES` in the test with a made-up pattern and class `admin` is refused to a developer.
- [ ] **Step 2: Run.** Expected: FAIL for every refusal (accounts pass as box owner after Phase B).
- [ ] **Step 3: Implement,** and delete the Phase B sentence in `principal.ts` that let any account through.
- [ ] **Step 4: Run** `npm test`. Expected: suite gate holds.
- [ ] **Step 5: Commit** `feat(daemon): default deny by route class`.

### Task C5: people, CLI policy and one-time links

**Files:**
- Create: `packages/identity/src/people.ts`, `packages/identity/src/policy.ts`, `packages/identity/src/links.ts`
- Modify: `packages/cli/src/daemon/route-table.ts` (routes under `v1/people`, all `admin`; `POST identity/set-password` on the identity allowlist as a Hobby endpoint, open, throttled)
- Test: `packages/identity/test/people.test.ts`, `packages/identity/test/links.test.ts`, `packages/cli/test/people-routes.test.ts`

**Interfaces:**
- Produces:

```ts
export interface CliPolicy { accountId: string; enabled: boolean; scope: { projects: 'all'; actions: 'all' } }
// A record, not a boolean, so it can narrow later without changing the gate's question.
export async function getCliPolicy(identity: Identity, accountId: string): Promise<CliPolicy>
export async function setCliAccess(identity: Identity, accountId: string, enabled: boolean): Promise<void>

export async function listPeople(identity: Identity): Promise<Array<Account & { role: Role }>>
export async function addPerson(identity: Identity, input: { name: string; email: string }): Promise<{ account: Account; link: OneTimeLink }>
export async function setAdmin(identity: Identity, accountId: string, isAdmin: boolean): Promise<void>   // refuses to demote the last admin
export async function resetPassword(identity: Identity, actor: Account, accountId: string): Promise<OneTimeLink> // refuses when the target is an admin
export async function removePerson(identity: Identity, accountId: string): Promise<void>               // refuses the last admin; ends their sessions

export interface OneTimeLink { url: string; expiresAt: string }
export async function redeemLink(identity: Identity, token: string, newPassword: string): Promise<void>
```

- Link tokens are 32 random bytes, stored as a SHA-256 hash, valid for 24 hours, used once, and a new link for the same person invalidates the old one. The URL is built from the stored box address, never from a request header.
- Routes: `GET v1/people`, `POST v1/people`, `POST v1/people/:id/admin`, `POST v1/people/:id/cli-access`, `POST v1/people/:id/reset-password`, `DELETE v1/people/:id`.

- [ ] **Step 1: Write the failing tests:** a link works once and then fails; an expired link fails; a reissue kills the earlier link; the stored value is not the token; an admin cannot reset another admin's password (403); the last admin cannot be demoted or removed; removing a person ends their sessions; `setCliAccess(false)` changes `roleOf` from developer to member on the next call; a link's host is the stored address even when the request's `Host` header is forged.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: suite gate holds.
- [ ] **Step 5: Commit** `feat: people, CLI access and one-time links`.

### Task C6: two narrowings for anyone who is not the box owner

**Files:**
- Modify: the `deploy` and `import` handlers in `packages/cli/src/daemon/routes.ts` (now `RouteDef` handlers, which must receive the principal: add `principal: Principal | 'socket'` to the handler arguments in `route-table.ts`)
- Test: `packages/cli/test/narrowing.test.ts`

- [ ] **Step 1: Write the failing tests:** a developer's deploy that names `source.path` on the server is refused with 403 and a message saying to upload instead; the same request over the socket, with the operator session, and with an admin session succeeds as today; `POST v1/import` as a developer is 403 (already `admin` class, asserted here so it cannot drift).
- [ ] **Step 2: Run.** Expected: FAIL on the first.
- [ ] **Step 3: Implement** in `readSourceInput`'s caller.
- [ ] **Step 4: Run** `npm test`. Expected: suite gate holds.
- [ ] **Step 5: Commit** `feat(daemon): a developer cannot deploy from a path on the server`.

### Task C7: Studio People, and setting a password from a link

**Files:**
- Create: `packages/studio/src/views/People.tsx`, `packages/studio/src/views/SetPassword.tsx`, `packages/studio/src/views/SignIn.tsx` (settings, marked `soon` per `packages/studio/src/nav.ts`), `packages/studio/src/providers/people-provider.tsx`
- Modify: `packages/studio/src/App.tsx`, `packages/studio/src/nav.ts`, `packages/studio/src/api.ts`
- Test: `packages/studio/test/people.test.tsx`

- The screen is the sketch in section 10.5 of the design. No org switcher. Active navigation uses a neutral fill and ink text.
- Adding a person shows the one-time link once, with a copy button and the sentence "Give this link to <name>. It works once and expires in 24 hours."
- Switching on CLI access shows, before it is confirmed: "<name> will be able to run code on this server."
- Removing a person shows: "This does not change anything <name> has already seen, such as database passwords. Rotate those if you need to."
- People is shown to admins only. A developer does not see it in navigation, and the route answers 403 regardless.

- [ ] **Step 1: Write the failing tests** for each of the four sentences above being rendered at its moment, for the screen being absent from a developer's navigation, and for the set-password page posting the token from the URL fragment.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: suite gate holds.
- [ ] **Step 5: Commit** `feat(studio): People`.

### Task C8: walk Phase C on the bench

- [ ] Steps 1 to 4 of "Done means" in section 15 of the design, on `arlo-workshop`, plus a member's session trying `GET /v1/projects` (403). Record in `docs/identity/research/<date>-phase-c-walked.md`. Commit.

---

# Phase D: Hobby as the login for products, and the portal

Done when: steps 5 to 7 of "Done means" hold on a box using the local adapter with no Tailscale, and on the bench using whichever adapter its gate allows.

### Task D0: the gate for this phase (no product code)

A throwaway spike, recorded in `docs/identity/research/<date>-phase-d-gate.md`. Every row is run, not read.

| # | Question | If no |
|---|---|---|
| 1 | Does the provider accept `https://hello.localhost/callback` as a redirect address? | Opt in `https` origins ending `.localhost` through `allowInsecureRedirectUri`, and test that nothing else passes it |
| 2 | Can an OpenID Connect client be created with no signed-in session (the unix socket has none)? Try the internal adapter, then a short-lived internal session | Stop and raise it: `hobby add` depends on it |
| 3 | Can Caddy's internal issuer take name constraints, and can the root certificate be read from the admin interface? | The daemon generates the root and gives it to Caddy |
| 4 | Over `https`, do `SameSite=Strict`, `Secure` and a `__Host-` cookie name work for the account session? | Record what does, and match the operator session as closely as the library allows |
| 5 | Does Safari treat `https://hello.localhost` with the local root trusted as a normal secure origin? | The local adapter is documented as Chrome and Firefox only |
| 6 | On Linux with Docker, does a container reach the box's name through the front door alias and verify the certificate (public, and local with the mounted root)? | The local adapter injects a host entry instead of relying on the alias |
| 7 | Tailscale Services: two names on one machine, each with a certificate. Needs Uzair to define a service in the tailnet admin console | The tailnet adapter uses one name and a port per product, labelled bench only |
| 8 | Is a grant refusal possible at token, refresh and userinfo by a hook, or only by deleting tokens? | Delete tokens, which the first gate showed works |
| 9 | Does `backchannel_logout_uri` deliver a logout to a client when a grant is removed? | Document that a product session can outlive removal |

- [ ] Run each, write the result, and rewrite the steps of D1 to D8 where an answer changes them. Commit `docs: the phase D gate`.

### Task D1: the address adapter seam, and the three adapters

**Files:** Create `packages/cli/src/daemon/addresses/adapter.ts`, `tailnet.ts`, `domain.ts`, `local.ts`. Modify `packages/cli/src/daemon/caddy.ts` (`buildConfig` gains a per-host issuer), `packages/core/src/box-config.ts` (version 2: the stored box address and issuer, with a reader that upgrades version 1).

**Interfaces:**

```ts
export interface AddressAdapter {
  kind: 'tailnet' | 'domain' | 'local'
  boxHostname(): string
  suggestProductHostname(product: string): string
  certificateFor(hostname: string): 'public-on-demand' | 'internal' | 'tailnet'
  containerTrust(): { mounts: Array<{ from: string; to: string }>; env: Record<string, string> }
}
export function adapterFor(config: BoxConfig): AddressAdapter
```

**Tests named:** each adapter answers the four questions for `hello`; the local adapter only ever answers for names ending `.localhost`; `buildConfig` emits the internal issuer for local names and the on-demand policy for others; a version 1 `config.json` still reads; the issuer is never taken from a request.

### Task D2: `hobby setup` makes the address real

Trusting the local root (the named, asked, reversible step in the amendment), `hobby setup trust` and `hobby setup untrust`, the DNS record shown for the domain adapter with a check that it resolves, and the wizard no longer saying "that part is not built". **Tests named:** declining trust leaves a working box and a stated consequence; the root's private key is mode 0600 and absent from `hobby eject` output; nothing is installed with no terminal unless `--trust-local-certificate` is passed; the fingerprint shown equals the one installed.

### Task D3: the provider

Add `jwt` and `oauthProvider` to `createIdentity`, issuer from the stored address. Extend `ALLOWED_ENDPOINTS` with discovery, `jwks`, `oauth2/authorize`, `oauth2/token`, `oauth2/userinfo`, `oauth2/revoke`, `oauth2/end-session`. Everything else the plugin adds goes on `REFUSED_ENDPOINTS`, dynamic registration included. Exempt `oauth2/token` and `oauth2/revoke` from the JSON-only rule in `refuseCrossOrigin` by exact normalized path, and refuse cookie authentication on them. **Tests named:** the Task B4 enumeration test passes with the new plugins; a form-encoded body is accepted on exactly those two paths and on no other; a request to `oauth2/token` carrying a session cookie is refused; discovery and every token name the stored issuer under forged `Host` headers; a redirect address that differs by a trailing slash is refused; a flow without PKCE is refused; there is no consent screen for a first-party client.

### Task D4: products and grants

`products` and `grants` tables in `state.db` through `packages/core/src/store.ts`. Interfaces: `registerProduct(ctx, { capability, hostname, callbackPath })` (socket-only route `POST v1/products`), `listProducts`, `grant(productId, { accountId } | { role })`, `revoke(...)`, `hasGrant(productId, accountId)`. **Tests named:** registration over the network is 404 for every credential; a product's redirect address is built from its stored hostname and declared path; a second product cannot take a hostname already used, Studio's own included.

### Task D5: the grant is enforced where it matters

A check in front of `oauth2/authorize`, and at token, refresh and userinfo by whichever mechanism D0 row 8 found. `revoke` deletes that person's refresh tokens for that client and calls back-channel logout if D0 row 9 holds. **Tests named:** a person without the grant gets the plain "you have not been given this app" page at authorize and no code; a refresh token issued before the grant was removed fails after; an access token issued before fails at userinfo after; a password reset revokes product refresh tokens; removing a person revokes them.

### Task D6: `hello`, the test app

A relying party served by the daemon on its own hostname from the adapter, never Studio's origin. `hobby add hello` registers it, asks to confirm the suggested address, and prints where it lives. Every other capability stays a stub. **Tests named:** the whole code flow against a real listener, cross-origin; `hello` shows the person's name and says it is a test app; `hobby add hello` on a box with no org is refused with the Task C3 message; `hobby add hello` twice is refused; `hello`'s responses carry their own strict content security policy.

### Task D7: Studio Apps, the portal and go links

The Apps screen as a people-by-apps grid, with "Hobby CLI and Studio" as the first row, labelled "can run code on this server" (it calls `setCliAccess`). The portal: same bundle, landing route chosen by role, tiles only for apps the person holds, account menu with change password and sign out. `GET /go/:name` on the box address redirects to the product's full address for a signed-in person who holds it, and to the portal otherwise. **Tests named:** a member lands on the portal and Studio's routes refuse them; no tile is rendered for an app not granted; `/go/hello` for a person without the grant does not reveal that `hello` exists; the redirect target comes from the product record only.

### Task D8: walk Phase D

Steps 5 to 7 of "Done means", twice: on a Linux box with Docker using the local adapter and no Tailscale, and on `arlo-workshop`. Record in `docs/identity/research/<date>-phase-d-walked.md`.

---

# Phase E: the CLI signs in as a person

Done when: step 8 of "Done means" holds from a second machine.

### Task E0: the gate for this phase

Recorded in `docs/identity/research/<date>-phase-e-gate.md`: the device plugin's code length and alphabet, expiry, whether attempts can be limited, whether approval can require the password again by a hook or must be wrapped by our own route, and whether the token it yields can be replaced by one of ours. If approval cannot be hardened as section 17.5 requires, stop and bring Uzair the fallback (an email and password prompt in the terminal).

### Task E1: personal tokens

A store in `identity.db`: `hbp_` prefix (legacy tokens keep `hob_`, so a token is only ever checked against one store), stored hashed, named, with an expiry, a last-used time, and the account it belongs to. Interfaces: `issuePersonalToken(identity, accountId, name, ttlDays)`, `verifyPersonalToken(identity, plain): Account | null`, `listPersonalTokens`, `revokePersonalToken`. `resolvePrincipal` gains the third branch for the new prefix. **Tests named:** a personal token resolves to its account and never to box owner; its power is `roleOf` at the moment of use (switch CLI access off, the next request is 403); an expired or revoked token is 401; a wrong `hbp_` token costs one verify and counts against the throttle; a password reset and a removal both revoke the person's tokens.

### Task E2: the approval page

In Studio, at a fixed path on the box address. The person types the code (it is never read from the URL), sees which machine name asked and "this lets that machine run code on this server as you", and enters their password again. Wrong codes are throttled per account and per source. **Tests named:** a link carrying the code as a query parameter shows an empty field; approval without the password is refused; a member (CLI access off) is told they have not been given CLI access and no token is issued; five wrong codes delay the sixth.

### Task E3: `hobby auth signin` for a person

`hobby auth signin <url>` asks the box what it supports. A box with an org and the device flow gets the new path: print the address and the code, wait, store the personal token in `credentials.json` with mode set on that write and every write. A box without gets today's password prompt, unchanged, and `hobby login <url>` is always today's behaviour. `hobby auth whoami` prints the person, the server and the Organization. `hobby auth token ls` and `hobby auth token rm <name>` list and revoke the person's own tokens. **Tests named:** against a daemon from `main` (the recording daemon in `packages/cli/test/new-grammar.test.ts`), `auth signin` sends exactly what `login` sends; the token never appears in output, in `--json`, or in `hobby.json`; `credentials.json` is 0600 after a second write to a file that was 0644; Ctrl+C while waiting leaves no partial credential.

### Task E4: walk the whole thing

All nine steps of "Done means" in section 15 of the design, in order, on `arlo-workshop` with a second machine for step 8. Record in `docs/identity/research/<date>-done-means-walked.md`. Then update the root `CLAUDE.md` phase table, `docs/identity/CLAUDE.md` and `claude_docs/INDEX.md`, and move ADR 0008 and 0018 notes to say which parts 0026 has now replaced.

---

# Phase F: deploy by uploading (added 2026-12-04, not yet designed)

Uzair's decision, 2026-12-04: **the CLI deploys an artifact.** What is built
on the developer's machine is what is sent. A Next.js app is built there and
its bundle is deployed. Python has no build step in that sense, so it is sent
however Python likes to be run.

Why this is needed, from the code. `hobby deploy` sends the daemon a folder
path (`cmdDeploy` in `packages/cli/src/cli/commands.ts`, `readSourceInput` in
`packages/cli/src/daemon/routes.ts`). That only works when the CLI and the
daemon see the same disk. Two things follow:

- From another machine, a deploy names a folder that does not exist on the
  box.
- A person with CLI access is refused a server folder on purpose
  (`refuseServerPathForDeveloper`), so today they can only deploy an image.

Uploading fixes both, and it is the `hobby deploy` of the original vision
("uploading artifacts and hobby.json").

This phase is **not planned to the task**. It needs a short design first,
because these are product decisions and not details:

1. **What an artifact is.** A compressed folder plus the app spec
   (`hobby.json`)? Or a built image pushed to a registry the box runs?
2. **Who knows how to run it.** "However Python likes" means something on the
   box turns a folder of Python into a running container. Either Hobbyist
   ships a small set of runtimes (Node, Python, static files) and picks one
   from the spec, or the developer always supplies a Dockerfile and the box
   builds from the uploaded folder.
3. **Where the build happens.** Next.js built on the laptop means the laptop
   and the box must agree on platform (a Mac laptop, a Linux box) for
   anything with native parts. A build on the box from uploaded source does
   not have that problem and costs the box's memory.
4. **Limits.** How big an upload may be, where it is kept, and for how long.
5. **Order.** It depends on Phase E (the CLI signing in as a person) to be
   useful to anyone but the box owner. It does not depend on Phase D.

What is already settled by the design and holds here: an upload is unpacked
into a folder the daemon chooses, never one the caller names, and deploying is
a developer's route marked as running code.

---

# Phase G: what a fleet asks of identity (added 2026-12-09, from the review of PR #230)

ADR 0024 (PROPOSED, PR #230, Fahed's) joins several boxes into a fleet. Its
rework of 2026-12-09 (`4b5faf3`) leans on this plan for four things that are
not in it. They are listed here so identity is built with them in mind. The
fleet itself (the mesh, the index, the fleet listener, the fleet document) is
not built and is not this plan's work.

How a fleet uses identity, in one paragraph: one box in the fleet holds the
org and its accounts, and is called the identity node. A person signs in once
and their personal token (Task E1) is good on every box. When a person asks
box R to change a project that lives on box O, R does not pass the token to
O. R asks the identity node "may this person make this exact request?", and
the identity node answers with a short signed pass that only O will accept,
once, for 30 seconds. The source is section F5 of
`docs/fleet/specs/2026-11-23-mesh-and-membership-design.md` on PR #230.

Order: G1 can be built now. G2 to G4 need Phase E. G3 to G5 also need the
fleet, so they wait for ADR 0024 to be accepted and its F0 measurements to
pass.

### Task G1: decide a request without running it (buildable now)

Today the gate (Task C4) decides and the route runs in one motion. A fleet
needs the decision on its own: given a principal, a method and a path, return
the action, the project and allow or refuse, using the same route table and
classes (Tasks C1 and C2), and run nothing. Interface:
`decideRequest(identity, principal, method, path): { action, projectId, allowed, reason }`.
The gate then calls this same function, so there is one place that decides.
**Tests named:** for every row of the route table, `decideRequest` and the
gate agree; a path with a query string classifies the same as without; an
unknown path is refused as admin-only, as the gate does today; nothing is
written and no handler is called.

### Task G2: a personal token is checked by the box that holds the accounts (needs E1)

On the identity node nothing changes. On any other box in a fleet,
`resolvePrincipal` cannot look an `hbp_` token up locally, because
`identity.db` is on another box. It asks the identity node. Until the fleet
exists this is a seam only: the lookup behind `verifyPersonalToken` becomes
an interface with one local implementation. **Tests named:** the local
implementation passes every E1 test unchanged; a lookup that cannot reach its
store fails closed with 401 and a message that says sign-in is unavailable,
never with box-owner power.

### Task G3: the authorize endpoint and the signed pass (needs E1 and the fleet)

`POST /v1/fleet/identity/authorize` on the identity node's fleet listener,
callable only by a box holding a member certificate. It takes the token, the
method, the path with its query string, the SHA-256 of the body, and the box
the pass is for. It runs G2 then G1, and if allowed returns a pass signed
with the identity node's own key: person, action, project, audience, method,
path, body digest, issued at, expires 30 seconds later, and a one-use id. The
caller never names the action. It is not a Better Auth route, so it stays
outside the Task B4 allowlist, and it is added to "What is outside this
table" in `docs/identity/specs/2026-12-02-route-classification.md`. A wrong
token here counts against the same throttle as a wrong token anywhere.
**Tests named:** a member with CLI access off is refused and no pass is made;
switching access off refuses the very next call; the pass names the action
the path implies even when the caller is malicious; a caller without a member
certificate gets nothing; the signing key never leaves the box and is not in
`identity.db` exports handed to products.

### Task G4: no second org inside a fleet (needs the fleet)

`hobby create org` (Task C3) is refused on a box that is in a fleet, with a
message that says the fleet has, or can only get, its org from a box that
joins with one. Accepted limitation, Uzair 2026-12-09: a fleet that starts
with no org gets one only by a box that already has an org joining it.
**Tests named:** refused on a fleet box whether or not the fleet has an org;
unchanged on a box that is not in a fleet.

### Task G5: say plainly that an admin acts on every box (needs the fleet)

No new code. An org admin can do everything that is not socket-only (10.2),
and in a fleet that holds on every box, including one that was solo before it
joined. The join step, `docs/identity/CLAUDE.md` and the Studio People screen
say so in one sentence each, and ADR 0026 gains a dated note pointing at ADR
0024. **Tests named:** none. Walked by reading the three places.

---

## Decisions made while writing this plan, for Uzair to check

1. **The router becomes a table in Phase C (Task C1).** The design assumed a route table existed. It does not. Making `class` a required field of each route is stronger than the design's "a test compares two tables", because an unclassified route cannot be written at all.
2. **Roles are derived, not stored as one field.** Admin is a flag on the account, developer is a CLI policy record that is on, member is everyone else in the org. This keeps "switch CLI access off" a single write that the gate sees on the next request.
3. **The per-account throttle only delays, up to 5 seconds, and never refuses**, so one person's typos cannot lock out a colleague behind the same address.
4. **`hobby add <capability>` keeps exit code 7 on a box with no org**, with a message that points at `hobby create org`. The design's "refused" is met by the message; the code stays honest about the capability not being built.
5. **Box configuration moves to version 2 in Phase D** to hold the stored address and issuer, with version 1 files still readable.
6. **`hobby setup` offers to create the Organization at the end** once Phase C lands, so the wizard's promise becomes real in one run.
7. **Personal tokens last 90 days by default**, renewable by signing in again. Not in the design. Easy to change.

## What this plan does not cover

- Any real capability (mail, drive, chat, meet), the extension interface, and volumes.
- External SAML sign-in and SCIM sync.
- Retiring the operator password.
- Going from an org back to solo.
- Multi-node, which is ADR 0024 and Fahed's. Phase G lists only what a fleet
  needs from identity.

# Orgs, identity and the new CLI shape: design

Status: RATIFIED (design approved by Uzair on 2026-12-01; nothing built)
Date:   2026-11-30
Branch: `feat/org-identity` (worktree `.claude/worktrees/org-identity`)

Nothing in this document is built. Every command, route, table and screen
below is a proposal until its phase ships.

## 1. Intent, and the why

Hobbyist today is a convenience layer for developers: a project, a Postgres,
apps and workers that sleep and wake, on one box. Uzair is widening it into
**the infrastructure a business runs on**. The direction was first recorded in
his 2026-11-18 comment on PR #225 and shaped further in the conversation this
document comes out of.

The why, in his words, paraphrased closely:

- Replacing SaaS with open source is hard because SaaS is polish and
  perfection, and open source lags because each product is isolated. Each
  project polishes itself and stops at its own edge.
- The tools that "install everything and are a marketplace" install each
  product in isolation. Shared login at best, no working together.
- What makes Gmail and Drive compelling is that they interoperate. Hobby
  offering capabilities that interoperate is what makes it stand out.

So the platform gets two layers, each with its own wedge:

| Layer | For | Wedge |
|---|---|---|
| Developer primitives: databases, workers, containers, queues | Developers | Everything that can sleep does, and wakes on demand |
| Business capabilities: identity, mail, drive, chat, meet | People who never open a terminal | Nothing is installed alone. Shared login is the floor, working together is the product |

This document designs the **first slice** of that: the new CLI shape, and the
identity primitives (accounts, orgs, a portal, Hobby as the login for
products) that every later capability depends on. It does not design any real
capability.

The first user is Uzair himself, as an org of one, moving his own internal
tools to open source (he already runs Cloudreve on a box under his desk over
Tailscale). Fahed is the design partner for multi-node, which is his track and
is not in this document (PR #230, PR #225).

## 2. Vision decisions already made

These were decided by Uzair in conversation. They frame this slice and should
be carried into the ADRs in Phase 0.

1. **One org per box, or none.** `hobby create org <slug>` creates the org.
   A box is either solo (no org) or has exactly one org. An org brings an
   Okta-like view in the browser, and a Studio where an admin adds people and
   decides who has access to which app. (Uzair first described an org
   switcher and `--org` flags, then settled on one org per box on 2026-11-30,
   which removes both.)
2. **Solo mode is today's Hobby.** `hobby create project <slug>` makes sleep
   and wake projects with no org and no accounts. It suits solo projects and a
   laptop. Products are not available in solo mode: `hobby add` needs the org.
3. **Capabilities, not software.** `hobby add mail`, never
   `hobby add roundcube`. Hobby does not support every product. It supports a
   short catalogue of capabilities, and picks the software behind each.
4. **Every catalogue entry gets a custom extension written by us**, so the
   products work together rather than sit side by side.
5. **One binary, two roles.** A laptop install still contains the full server
   commands, because local development is real and not everyone has a server.
   The entry point decides the role: `hobby auth signin` connects a developer
   machine to a server, after which `hobby link` attaches a folder to an
   existing project and `hobby deploy` sends artifacts and `hobby.json` to it.
6. **`hobby.json` becomes the app spec**, like `wrangler.toml` or Fly's
   `fly.toml`: databases, schedules, attachments and so on.
7. **Multi-user accounts via Better Auth, inside the daemon.** Users sign in
   with accounts created for them. The operator becomes an admin with an email
   and a password, not today's password-only credential.
8. **Both directions of single sign-on.** First, Hobby is the login for
   products. Second, the admin portal and user sync accept an external
   directory over SAML.
9. **Old CLI contracts hold.** Hobby has real users, so this is a phased
   project: the new shape arrives beside the old one.
10. **ADR 0018 is obsolete**, and other ADRs will change because the scope is
    changing.
11. **What a developer can do through the CLI is policy that comes from
    identity**, the same place app access comes from. It is not a property of
    holding a token.
12. **Box admins create people.** Nobody else does.
13. **Identity does not eject.** `hobby eject` hands over a project. Accounts
    stay with the box.

Proposals from Claude that Uzair accepted or did not object to, recorded as
proposals rather than as his decisions:

- Identity is not a product you add. An org is identity: `create org` brings
  users, login and the portal, and every later `hobby add` plugs into it.
- Extensions talk to Hobby, not to each other. One extension per product
  instead of one per pair, and swapping the software behind a capability does
  not break the others.
- Catalogue rule: where two capabilities must share live data (meeting chat
  that is simply there in chat afterwards), pick one piece of software that
  covers both. Extensions are for reaching across (attach a drive file from
  mail), never for keeping two databases in step.

## 3. Goals, non-goals, anti-goals

### Goals

- A person can walk the new CLI flow end to end and see what is real and what
  is not yet.
- A box can have accounts: an admin with email and password, users created by
  the admin (from Phase C, with roles), and sessions.
- A box can have one org, with people in it.
- Studio has screens to manage people, app access and CLI access.
- A signed-in person who is not technical sees a portal of the apps they were
  given, and one click signs them into an app through Hobby.
- All of it is provable on the test bench with one placeholder app, before any
  real capability exists.
- An existing install upgrades with nothing broken and nothing to do.

### Non-goals (this project)

- Any real capability: mail, drive, chat, meet, office.
- The extension interface between products and Hobby.
- `hobby.json` as a full app spec. Its design is a separate project.
- External SAML sign-in and SCIM user sync. Designed for, not built.
- Multi-node. Fahed's track.
- More than one org on a box. One box, one org. "Multi-tenancy across
  different owners" stays out of scope.
- Isolation between people at the container or operating system level. See
  17.1.
- Removing or renaming any existing command.
- Self-service signup, outbound email, billing, metering.

### Anti-goals

Things that would make this a failure even if it works:

- An upgrade that breaks an existing install, a script, or a stored token.
- A bootstrap window where a fresh box accepts a first admin from the network.
- A second way to log in that is weaker than the first.
- A stub that looks like a working command.
- Hobby drifting into a marketplace or an installer.
- Login depending on Docker, or on anything that sleeps.

## 4. What exists today

Grounded in the tree at `2ec15f7`.

- **CLI dispatch** is a `switch` in `run` in `packages/cli/src/cli/main.ts`,
  one function per verb in `packages/cli/src/cli/commands.ts`. Verbs: `new`,
  `create`, `branch`, `reset`, `expire`, `diff`, `ls`, `pg`, `connect`,
  `sleep`, `wake`, `pin`, `unpin`, `allow`, `logs`, `rm`, `deploy`, `cron`,
  `env`, `link`, `adopt`, `queue`, `import`, `snapshot`, `eject`, plus `init`,
  `login`, `logout`, `remote`, `token`, `studio`, `daemon`, `update`, `mcp`.
- `cmdNew` creates a project. `cmdCreate` creates a resource in a project and
  accepts exactly `postgres`, `app` or `worker` as its first positional.
  `cmdInit` takes no positionals and runs the box preflight.
- **Remote CLI** (ADR 0018): `cmdLogin` exchanges the operator password for a
  named API token, stored in `$HOBBY_HOME/credentials.json`
  (`packages/cli/src/cli/remote.ts`). `cmdLink` writes only the project name
  into `hobby.json`.
- **Studio auth** (ADR 0008): one operator credential, argon2id, set on the box
  by `hobby studio passwd`. `packages/cli/src/daemon/studio/routes.ts` holds
  `loginHandler`, `tokenHandler`, `isAuthenticated` and `createStudioApp`.
  The gate is default-deny around `UNAUTHENTICATED_PATHS`, and classifies a
  request from normalized path segments (`pathSegments`), which fixed a real
  bypass. Sessions are in memory and die when the credential file changes.
- **Two listeners.** The unix socket (CLI, MCP) has no auth: filesystem
  permissions are the authentication. The loopback TCP listener sits behind
  `createStudioApp` and is the only one Caddy or a tailnet reaches.
- **State** is sqlite, through `packages/core/src/sqlite.ts`, which wraps
  `node:sqlite` under Node and `bun:sqlite` under Bun behind one small
  interface. `projects` and `resources` are the tables in
  `packages/core/src/store.ts`. `Project` in `packages/core/src/types.ts` is
  the top of the tree: there is no org.
- **Studio** is a React app in `packages/studio`, served as a static bundle by
  the daemon. `packages/studio/src/providers/auth-provider.tsx` holds the
  session state, `packages/studio/src/views/Login.tsx` the password form,
  `packages/studio/src/nav.ts` the rail. `packages/studio/DESIGN.md` is the
  design system new screens follow.
- **Tests** run under Node (`node --test`), and the shipped binary is compiled
  with Bun (ADR 0006). Anything added must work under both.

## 5. Approaches

### Where accounts live

1. **Better Auth inside the daemon, in its own sqlite file.** Replaces the
   password gate in place. Studio, the portal and the CLI keep talking to the
   daemon API. One process, nothing new to run, no Docker needed. A separate
   file keeps Better Auth's schema upgrades away from `state.db` and makes
   "take your users with you" one file.
2. **Identity as a separate supervised process beside the daemon.** Survives
   daemon restarts and gives a cleaner wall. Costs a second process and bends
   "the daemon API is the only control surface" for little gain at this stage.
3. **Identity as a Hobby project** (an app plus a Postgres). Uses the platform
   to host itself. But login would then depend on Docker and on waking, and
   you would need to be logged in to manage the project that hosts login.

**Picked: 1, by Uzair.** It is the smallest, it fits how Studio is served now,
and it can be lifted into 2 later if daemon restarts hurt, the way the proxy
was in PR #226. 3 is rejected because of the anti-goal above.

Keycloak was considered earlier and dropped: it is a JVM service, which works
against the small-box promise, and Better Auth is a TypeScript library that
runs in the daemon (ADR 0006).

### How the new CLI arrives

1. **New grammar beside the old, in the same binary.** Old verbs untouched.
   New commands are routed by their first positional where a verb is shared.
2. **A separate experimental binary or a flag** that switches grammars.
3. **Rename and break**, with a migration note.

**Picked: 1, by Uzair** ("organize this as a phasing project so that old CLI
contracts hold"). 2 splits the documentation and hides the flow he wants to
walk. 3 breaks real users.

## 6. Phases

Each phase is useful alone and leaves every existing contract intact.

| Phase | Ships | Existing users notice |
|---|---|---|
| 0 | The record: two proposed ADRs, this design, a spike that proves Better Auth runs in the daemon | Nothing |
| A | New CLI grammar, mostly stubs | New commands in `hobby --help`, marked not built |
| B | Accounts: admins created on the box, with email and password, alongside the operator password. No other users yet | Nothing unless they create an admin |
| C | The org, people, roles, CLI policy, the default-deny gate, Studio People screen | Nothing unless they create the org |
| D | Hobby as login for products, the portal, app access, one placeholder app | Nothing unless they add it |
| E | The CLI signs in as a person | `hobby login` keeps working |

Later, each its own project and not designed here: `hobby.json` as app spec,
the first real capability and the extension interface, external SAML and SCIM,
retiring the operator password and legacy tokens.

## 7. Phase 0: the record, and the gate

### ADRs

Numbers 0023 and 0024 are taken by PR #225 and PR #230. Both ADRs below are
written as `PROPOSED` for Uzair to accept.

- **ADR 0025: Hobbyist is the infrastructure a business runs on.** Supersedes
  ADR 0007. Carries section 2 of this document: two layers, two wedges, orgs,
  capabilities not software, the catalogue rule, extensions talk to Hobby.
  Rewords guard 3 (the wedge breaks ties) to apply to the developer layer, and
  makes sleep a property of a resource kind. Rewords guard 4: "end-user auth
  as a service" becomes "accounts for an org's own people are in scope; an
  auth service for other people's applications is not". Leaves the multi-node
  line to ADR 0024. The root `CLAUDE.md` is rewritten only after this ADR is
  accepted, in its own change.
- **ADR 0026: Accounts and orgs, with Better Auth inside the daemon.**
  Supersedes ADR 0008's single operator credential and ADR 0018's token model,
  by phase. Records the three approaches above, the parts of ADR 0008 that
  survive (see 9.2), and that this adds a foundational dependency. Creates the
  `docs/identity/` capability folder with its scope guard, and the index rows
  `docs/CLAUDE.md` requires.

### The gate before any identity code

A throwaway spike, on the test bench, answering yes or no to each of these.
If any is no, stop and come back with what was found.

1. Better Auth runs inside the daemon process under Node (the test runner) and
   under the Bun-compiled binary, against a `node:sqlite` and a `bun:sqlite`
   handle respectively.
2. Its schema can be created and upgraded at daemon start, programmatically,
   with no separate CLI step for the operator.
3. Password hashing can be replaced with the argon2id already used by
   `packages/cli/src/daemon/studio/auth.ts`.
4. Public signup can be switched off entirely.
5. The organization plugin and the OAuth provider plugin
   (`@better-auth/oauth-provider`, with the `jwt` plugin) load together and
   complete an authorization code flow against a test client.
6. A per-user, per-client refusal can be enforced at the authorize step
   (needed for app access in Phase D), either through the plugin or by a check
   in front of it.
7. A device authorization flow is available for the CLI (Phase E), or, if it
   is not, what the alternative is.

Items 5 to 7 rest on Better Auth documentation read on 2026-11-30 and are not
verified against a running version. Better Auth moves fast (1.5 to an 1.8 beta
in a short span, and the 1.7 upgrade forces a full SCIM re-sync), so the
version is pinned exactly, and upgrades are deliberate changes with their own
review.

## 8. Phase A: the new CLI shape

### Grammar

```
hobby auth signin [<host>]        sign in to a server (Phase A: alias of login)
hobby auth signout [<host>]
hobby auth whoami

hobby                             first run on a terminal: the setup wizard
hobby setup                       the same wizard by name, with flags to run unattended
hobby create org <slug>           stub until Phase C
hobby create project <slug>
hobby init project <slug>         stub
hobby add <capability>            stub

hobby link <project>              unchanged
hobby deploy                      unchanged
```

### Rules

- **No existing command changes behaviour, output, or exit code.** The
  existing test suite passes unmodified, and that is the check.
- **Shared verbs are disambiguated by the first positional.** `hobby create`
  accepts `postgres`, `app`, `worker` today (`cmdCreate`); `org` and `project`
  are new first positionals routed before `cmdCreate` sees them. `hobby init`
  takes no positionals today (`cmdInit`); `init project` is routed first. A
  resource kind may never be named `org` or `project`, and that is asserted in
  a test.
- **`hobby create project <slug>` is real in Phase A**, as the new spelling of
  `hobby new <slug>`: same code path, same flags. There is no `--org` flag
  anywhere: with one org per box it would name the only thing it could mean.
  Claude's call, following from Uzair's one-org decision.
- **`hobby auth signin <host>` is real in Phase A**, as the new spelling of
  `hobby login <url>`: same exchange, same `credentials.json`. `auth signout`
  maps to `logout`. `auth whoami` prints the current remote and, until Phase
  E, "the box operator".
- **A stub says so and fails.** It prints what the command will do, one line
  saying it is not built, and exits non-zero. With `--json` it prints an error
  envelope with code `not_built`. `hobby --help` lists stubs under their own
  heading, "Planned, not built". Claude's call: a stub that exits zero is a
  stub that looks real to a script.
- **`hobby add` with no capability lists the catalogue** as planned names
  only: `mail`, `drive`, `chat`, `meet`. None is built. The list is a
  statement of direction and says so.
- Deliberately not stubbed: user and member management verbs, `hobby.json`
  spec commands, anything for products beyond `add`. Uzair's instruction is
  not to create every action, because what is kept, added or cut is not yet
  known.
- `docs/cli/` gets the new grammar documented with each command marked real
  or planned. MCP parity for new real commands follows the existing rule that
  CLI and MCP are clients of one API; stubs get no MCP tool.

### Voice

Uzair, 2026-12-01: status messages should be cheerful, playful and friendly,
and this matters. Of four directions shown (sleepy and awake, friendly
neighbour, workshop tinkerer, bright and bubbly) he picked **friendly
neighbour**: warm, calm, plain sentences, like a helpful person. No running
joke, no emoji.

```
% hobby
Hello, and welcome to Hobbyist.
Would you like to set up an Organization? (Y/n)

Setting things up for you...
  accounts      ready
  studio        ready

Still waiting on your DNS record.
Nothing for you to do. I will finish the
certificate as soon as it appears.

All set. Acme is ready.
Visit https://hobby.acme.com

Sorry, that did not work: port 443 is
in use by another program (nginx, pid 812).
Stop it, then run hobby setup again.

hobby add mail is not built yet.
It is on the way.
```

Rules that go with it. These are Claude's, for Uzair to check:

- **An error still says three things, in order:** what happened, why, and what
  to do next. Warmth goes around those, never instead of them.
- **Waiting is reassured.** If nothing is needed from the person, say so.
- **Hobby speaks as "I", the person is "you".**
- **No warmth on destructive confirmations or security messages.** Deleting a
  project, changing the box's address and a refused sign-in are stated
  plainly.
- **`--json`, and any output that is not going to a terminal, is unchanged and
  plain.** The voice is for people at a prompt, and nothing a script parses
  moves.
- **Existing commands keep their current wording in this project.** The voice
  applies to the wizard and the new commands. Bringing old commands into it
  is a later change of its own, since their output is a contract today.
- No em-dashes, per the repository rule.

## 9. Phase B: accounts

### 9.1 Shape

- A new package, `packages/identity` (`@hobby.sh/identity`), wraps Better Auth
  and depends only on `better-auth`, its plugins, and `@hobby.sh/core`. It
  exposes: create an identity instance from a database handle, a base URL and
  a secret; a Node request handler for Better Auth's own routes; "who is this
  request" returning a principal or nothing; and the few admin operations the
  daemon needs (create first admin, create user, reset a password). Claude's
  call: a package rather than more files under `daemon/studio/`, so it can be
  tested with no daemon. If it turns out to need three siblings to be used, it
  becomes a module inside the daemon instead, per the root `CLAUDE.md`.
- **Storage:** `$HOBBY_HOME/identity.db`, mode 0600, opened through a raw
  handle exported from `packages/core/src/sqlite.ts`. Not `state.db`.
- **Secret:** a random per-install secret in `$HOBBY_HOME`, mode 0600, created
  on first use.
- **Routes:** Better Auth's handler is mounted on the TCP listener only, under
  one path prefix, inside `createStudioApp`. It is added to the gate using the
  same normalized-segment classification the gate already uses, never a prefix
  match on the raw URL. The unix socket never serves it.
- **Email and password** sign-in is on. **Signup is off.** There is no route by
  which the network can create an account.

### 9.2 What survives from ADR 0008

- **Shell access to the box is the root of trust.** The first admin is created
  only over the unix socket, by a command run on the box, with the password
  read silently through `Io.readLine`. A fresh install is never open.
- **No outbound mail.** No email verification, no emailed reset. An admin
  resets a user's password in Studio, which yields a one-time link the admin
  hands over. An admin who loses their own password runs a command on the box.
- **argon2id**, `HttpOnly` `Secure` `SameSite=Strict` cookies, rate limiting
  with backoff, the existing security headers and the cross-origin write
  refusal all stay.
- **The login failure oracle rule stays:** a failed login never reveals
  whether an account exists.
- **Rate limiting keeps one source of truth for "who is calling".** The
  client address must be derived the way `remoteKey` does it, trusting
  `X-Forwarded-For` only when the request carries the front door secret.
  Better Auth's own address handling must be configured to match or be
  bypassed in favour of the existing `LoginThrottle`. This is reviewed as
  security code.

### 9.3 Coexistence with the operator password

This is the "old contracts hold" part, and it is Claude's call for Uzair to
check:

- **A box with no admin account behaves exactly as today.** Password login,
  `hobby studio passwd`, `hobby login`, tokens: unchanged.
- **Creating an admin does not disable the operator password or any token.**
  They keep working, as the "box owner" principal (see 10.2). Studio shows
  the email form first, with the operator password as a secondary option, and
  shows the box owner a notice that the old credential is still live.
- **Retiring the operator password is an explicit command run on the box**, in
  a later project. Two live login paths is a larger surface than one, which is
  the cost of not breaking anyone. Both paths share the same throttle and the
  same failure message so neither is the weaker door.

### 9.4 Bootstrap command

In Phase B the first admin is created by `hobby auth admin create`, on the
box. It prompts for name, email and password. From Phase C, `hobby create org`
runs the same step when no admin exists, so the day-one flow is one command.

### 9.5 Studio

- `Login.tsx` gains email and password, and keeps the operator password form
  as the secondary option, shown only where an operator credential exists.
  Whether one exists must not be learnable by an unauthenticated caller, so
  the form is always available behind a plain "use the box password" link.
- `auth-provider.tsx` learns who is signed in (name, email, role), not only
  whether someone is.

### 9.6 Resolving a request to a principal

Added after the builder check. These are Claude's calls.

One function replaces the boolean `isAuthenticated` and returns a principal or
nothing. It tries, in this order, and stops at the first that matches:

1. The existing Studio session cookie (operator password login): box owner.
2. A Better Auth session cookie: that account.
3. A bearer token. Legacy tokens keep their existing `hob_` prefix and resolve
   to box owner through `verifyToken`. Personal tokens (Phase E) carry a
   different prefix, so one token is only ever checked against one store and a
   wrong token costs one verify, not two.

The two session cookies have different names, so a request never has to be
guessed. If both cookies are present the request is refused, and the person
signs out of one.

In Phase B the only accounts that exist are admins created on the box (9.4),
and each is allowed everything, as the operator password is today. **Phase B
does not let an admin create further users.** That moves to Phase C, where
roles and the default-deny gate arrive together, so there is never a build in
which an ordinary account holds box-owner power. Changed after the security
review, finding C2.

Better Auth is mounted under a single `identity/` path prefix. Its routes are
not added to `UNAUTHENTICATED_PATHS` one by one: the prefix is handed to
Better Auth, which authenticates its own routes, and an allowlist in front of
it names the Better Auth endpoints that are reachable at all. An endpoint the
library ships that is not on the allowlist returns 404.

The two login paths are held to one behaviour by a shared test: the same
inputs (wrong password, unknown account, throttled source) produce the same
status and body from both, both run a real argon2 comparison on every
attempt, and both count against one throttle. Timing is not asserted to the
millisecond, only that neither path returns before a hash comparison has run.

## 10. Phase C: the org

### 10.1 Model

A box is in one of two modes.

| | Solo | Org |
|---|---|---|
| How you get there | The default. Every install today | `hobby create org <slug>`, run on the box |
| Accounts | None needed. Operator password as today | Admins and people, with email and password |
| Projects | As today | The same projects. All of them belong to the org |
| Products (`hobby add`) | Refused, with "create the org first" | Available |
| Portal | None | Yes |

- `hobby create org <slug>` becomes real: run on the box, it creates the org
  and, if no admin exists, the first admin. A second `create org` is refused.
- Because there is one org, a project needs no org column and no flag. Every
  project on an org box is the org's, including the ones that existed before.
- Going from org back to solo is not in this slice. Claude's call.
- `hobby ls` and Studio output on a solo box is byte-for-byte what it is today.

### 10.2 Who can do what

| Principal | How they arrive | Can |
|---|---|---|
| Box owner | Unix socket, operator password, a legacy token | Everything, as today |
| Admin | Account session | Everything the box owner can do over the network, and create people. Socket-only actions (17.2) stay on the box |
| Developer | Account session, later a personal CLI token | What the CLI policy gives them (10.3) |
| Member | Account session | The portal, and the apps they were given. No Studio, no CLI |

An admin account is box owner over the network. That is what makes it
possible to retire the operator password later without losing anything.
Claude's call, following from "box admins create people".

### 10.3 CLI policy

Uzair's decision: that a developer is in practice trusted with the box is
handled as **policy that extends from identity**, not as a fact buried in a
token. Claude's reading of that, for him to correct:

- Access to the CLI and to Studio's developer side is granted to a person the
  same way an app is granted, on the same screen, by an admin. It appears
  beside the apps as "Hobby CLI and Studio", labelled plainly: "can run code
  on this server".
- In this slice the policy is one switch per person: on makes them a
  developer, off leaves them a member.
- It is built as a policy record, not a boolean, so it can later narrow by
  project or by kind of action (read, deploy, run SQL, read secrets) without
  changing how the gate asks the question.
- The policy is read when a request is made, never baked into a token, so
  switching it off takes effect on the person's next command.

### 10.4 Enforcement

This is the security-critical part of the whole project.

- One place resolves a request to a principal (9.6), and one place decides. It
  sits where `isAuthenticated` sits today, in front of the unmodified
  control-plane app.
- **Default-deny by route.** Every control-plane route is classified
  explicitly: open, socket-only, admin, or developer. A route that is not
  classified is admin-only. A new route added later without a classification
  is therefore closed, and a test fails if the route table and the
  classification disagree.
- The classification is one typed table in code, keyed by method and path
  pattern, living beside the route table in `packages/cli/src/daemon/routes.ts`
  and read by the gate. Not decorators and not a separate file: the test that
  compares the two walks both tables, so they must be plain data. Claude's
  call, added after the builder check.
- Routes that hand back secrets (connection strings with passwords, env
  values, arbitrary SQL as superuser) are marked in the classification, so the
  later narrowing of CLI policy has something to key on.
- The unix socket stays as it is: no check, box owner.
- Tests are written first for the refusals: a member cannot reach any
  control-plane route, a developer cannot reach an admin route, a person whose
  CLI access was switched off is refused on the next request, and the path
  normalization bypass fixed in `pathSegments` stays fixed with the new gate.

### 10.5 Studio

Follows `packages/studio/DESIGN.md`. Active navigation uses a neutral fill and
ink text, never a tinted pill with an accent bar.

```
+--------------------------------------------------------------+
|  Acme                  Projects   People   Apps       (UH) v |
+--------------------------------------------------------------+
| People                                        [ Add person ] |
|                                                              |
|  Name            Email               Role        Access      |
|  Uzair Hayat     uzair@acme.test     Admin       everything  |
|  Sam Okoro       sam@acme.test       Developer   CLI, hello  |
|  Dana Reyes      dana@acme.test      Member      hello       |
+--------------------------------------------------------------+
```

- No org switcher. The org's name is shown, and that is all.
- **People:** list, add a person (name, email; yields a one-time set-password
  link to hand over), make or unmake an admin, reset password, remove. Only
  admins see this screen.
- **Apps** arrives in Phase D, and is where CLI access is switched on.
- A "Sign-in" settings page exists with external directory marked as planned,
  following the `soon` status convention in `packages/studio/src/nav.ts`.

## 11. Phase D: Hobby as the login for products, and the portal

### 11.1 Provider

- Better Auth's OAuth provider plugin makes the daemon an OpenID Connect
  provider. **Toward products Hobby speaks OpenID Connect, not SAML.** Better
  Auth has no official SAML identity provider. "Speaks OpenID Connect" is
  therefore an entry requirement for any software chosen for the catalogue.
- The provider needs one stable HTTPS base URL for the box. It is taken from
  existing configuration (`studioHosts` in `packages/core/src/config.ts`), and
  the provider refuses to turn on without one. Changing that URL later breaks
  every product's login, and the command that changes it says so.
- Products are first-party, so there is no consent screen.

### 11.2 Products and app access

- A `products` table in `state.db`: the product, its capability, its
  OpenID Connect client, where it lives, and its state.
- App access is a grant from a product to a person or to a role, stored beside
  it, managed on the Studio **Apps** screen as a people-by-apps grid.
- **The grant is enforced when the product asks Hobby to sign someone in**, not
  only by hiding a tile. A person without the grant is refused at the
  authorize step and sees a plain "you have not been given this app" page.

### 11.3 The placeholder app

`hobby add hello` is real in this phase, and is the only
capability that is.

- `hello` is a small relying party served by the daemon itself. It needs no
  Docker and nothing that sleeps. It signs the visitor in through Hobby with
  the standard authorization code flow and shows who they are.
- It exists to prove the whole chain (client registration, grant, portal tile,
  sign-in, refusal) and later becomes the conformance check a real capability
  has to pass. It is labelled as a test app everywhere it appears.
- Every other capability name stays a stub.

### 11.4 The portal

What a signed-in person lands on when they are not an admin or a developer.

```
+--------------------------------------------------------------+
|  Acme                                                 (DR) v |
+--------------------------------------------------------------+
|                                                              |
|   Your apps                                                  |
|                                                              |
|   +-----------+                                              |
|   |           |                                              |
|   |   Hello   |                                              |
|   |  test app |                                              |
|   +-----------+                                              |
|                                                              |
+--------------------------------------------------------------+
```

- Same React bundle as Studio, a different landing route chosen by role.
  Admins and developers land in Studio and have a link to the portal.
- Tiles are the apps the person was given. No tile for
  an app they cannot open.
- The account menu has change password and sign out. Nothing else.

### 11.5 Addresses: two adapters, tailnet preferred

Added 2026-12-01, after a research pass on how other platforms solve internal
routing and login callbacks. The research report is not yet filed in the
repository. Its claims from specifications and vendor documentation are
treated as sound, and the rest as leads.

**What already exists.** The "listener" and the "what to listen for" are in
`packages/cli/src/daemon/caddy.ts` today: Caddy listens, the daemon pushes
routes to it through the admin API, and Caddy asks the daemon whether a
hostname is real before it issues a certificate (on-demand TLS with `askUrl`).
A product is more rows in what the daemon pushes, not new machinery.

**What prior art settles.**

- Each product gets its own hostname, never a path on a shared one. Cloudron,
  CapRover, Coolify and Dokploy do this. YunoHost uses paths, and its login
  layer is documented as breaking callbacks.
- The login address is one exact string. OpenID Connect requires it to be
  identical in the discovery document, in every token, and in each product's
  configuration, so no provider may answer differently to callers inside and
  outside the box.
- A container reaches the box's own public name by putting the front door on
  the product's Docker network under an alias equal to that name. The
  container gets the front door directly, with the real certificate, and no
  extra DNS server is needed.
- Cloudron is the model for callbacks: the product declares its callback path,
  the platform builds the full address, hands the product its login settings
  as environment variables, and redoes that when the product moves.

**Uzair's decision: a dual adapter, with the tailnet preferred.** Tailnet
addressing only applies where Hobby ships with Tailscale or the customer turns
it on, so addressing is an adapter with two implementations.

An address adapter answers three questions and nothing else:

| Question | Tailnet adapter | Domain adapter |
|---|---|---|
| What is this product's hostname? | A name on the tailnet | A hostname the person confirms at `hobby add`, suggested from the product |
| Who listens and holds the certificate? | The tailnet client on the box | Caddy, as today |
| How does a container reach it? | Front door alias on the product network | Front door alias on the product network |

Everything else is shared and adapter-blind: the product record, the route
pushed to the front door, the OpenID Connect client, the callback address
built from the product's declared path, the settings injected into the
product, and the portal tile.

- **Tailnet adapter.** One machine on a tailnet has one name and one
  certificate. Several product names on one machine depend on Tailscale
  Services, which the research notes report as generally available since
  February 2026. That is unverified and goes to the gate. If it does not hold,
  the bench falls back to one name with a port per product, which is weak
  separation (browser cookies ignore ports) and is for the bench only. Whether
  this works on Headscale is unknown and matters to Fahed's mesh work (PR
  #230), so the adapter is written against "a tailnet", not against Tailscale
  the company.
- **Domain adapter.** On a box reachable from the internet, a wildcard DNS
  record plus the on-demand certificates Hobby already issues is enough, with
  no new certificate machinery. On a private box with its own domain,
  certificates need a DNS challenge and a Caddy built with the DNS provider's
  module. That second case is designed for, not built in this project.
- **The choice is made once, at `hobby setup`, and recorded for the box**
  (11.6). Hobby never switches adapter by itself afterwards, because switching
  changes every product's address and the login address with them. Changing
  it later is an explicit command that re-points every product and signs
  everyone out.
- **A name change is handled by Hobby, not by hand.** Because the callback
  address and the injected settings are built by Hobby from the stored
  address, one command rebuilds all of them.
- **Go links.** The portal answers `<portal address>/go/<name>` for every
  product, generated from the product record with nothing to create by hand.
  Bare short names (`go/mail`, `mail/`) are a tailnet feature only (11.6):
  they cannot have a certificate of their own, so they redirect to the
  product's full address, and they are unreliable on domain-joined Windows.

This project builds the adapter seam, the tailnet adapter (the bench needs
it), and the domain adapter for a public box (it reuses what exists).

Added to the Phase 0 gate:

- On the bench, one machine presents two product names on the tailnet, each
  with its own trusted certificate.
- A container on a product network reaches the login address by its real name
  through the front door alias, and the certificate verifies with no extra
  root installed. Checked on macOS (the bench) and on Linux (production),
  since Docker's host networking differs between them.

### 11.6 First run: the setup wizard and the box configuration file

Uzair's design, 2026-12-01. On a fresh install, typing `hobby` starts a
wizard that sets up the org and how the box is addressed in one pass. His
transcript, with Claude's additions marked `(+)`:

```
% hobby
Welcome to Hobbyist
Would you like to set up an Organization? (Y/n): Y
What would you like to call this Organization?: Acme
(+) Admin email: uzair@acme.com
(+) Admin password: ********
Setting up Org...
Checking for Tailscale
Would you like to install Tailscale? (Y/n): Y
Installing Tailscale
Log in to Tailscale: https://login.tailscale.com/a/...
Logged in
Organization set up, visit https://...
```

and when Tailscale is declined:

```
Would you like to install Tailscale? (Y/n): N
Setting up Caddy
Would you like to set up a custom domain? (Y/n): Y
Your hostname: hobby.acme.com
Set up this DNS record at your DNS provider
  Type  Name             Value
  A     hobby.acme.com   203.0.113.5
Issuing certificate
Issued            (or: Certificate pending, waiting for DNS)
Organization set up, visit https://hobby.acme.com
```

What exists today, for contrast: `hobby init` (`cmdInit`) runs the preflight
and writes nothing. Box settings have no file. `resolveConfig` in
`packages/core/src/config.ts` reads flags, then `HOBBY_*` environment
variables, then a `hobby.json` found by walking up from the working directory,
then defaults. Tailscale is noticed, never managed
(`packages/cli/src/daemon/tailnet.ts`).

Rules:

- **The wizard starts on bare `hobby` only when there is a terminal and no
  `config.json`.** With no terminal (a script, a pipe, CI) bare `hobby` prints
  help as it does today, and `hobby setup` is the same wizard by name, with
  flags for every answer so it can run unattended. Claude's call, so that
  nothing calling `hobby` from a script starts waiting on a prompt.
- **Answering no to the org question leaves a solo box**, which is today's
  Hobby. The wizard records that it was asked, and does not ask again.
- **The wizard asks for the admin's email and password.** Uzair's transcript
  does not show it, and an org cannot exist without its first admin (9.4).
  It runs on the box, so the root of trust in 9.2 is unchanged.
- **The org takes a display name** ("Acme"), and Hobby derives the slug.
- **Installing Tailscale is a change of posture.** Today Hobby only notices a
  tailnet. The wizard installs the official package only after the yes,
  prints the exact command before running it, and needs the person's own
  administrator rights. If a tailnet is already present and signed in, it is
  used and nothing is installed. This overlaps an open question on PR #230
  (whether the installer should install the Tailscale package) and the answer
  should be the same in both places.
- **A custom domain with records created by hand means the box must be
  reachable from the internet.** The person creates the address record, and
  Hobby then issues one certificate per hostname with the on-demand
  machinery it already has (`askUrl` in `packages/cli/src/daemon/caddy.ts`).
  A wildcard certificate is not used, because proving a wildcard needs a new
  DNS record at every renewal, which nobody will do by hand. A box that is
  not reachable from the internet and wants its own domain needs a DNS
  provider token instead: designed for, not built in this project.
- **Hobby itself lives on one hostname, with paths** (Uzair, 2026-12-01), so
  setup needs exactly one DNS record:

  | Address | What |
  |---|---|
  | `hobby.acme.com/` | The portal |
  | `hobby.acme.com/studio` | Studio |
  | `hobby.acme.com/identity` | Sign-in, and the login address products use |
  | `hobby.acme.com/go/<name>` | Go links |

  These are all Hobby's own code, served by one daemon from one bundle, so
  sharing an origin costs nothing. It also means the tailnet adapter needs
  only the machine's one tailnet name for everything up to and including
  Phase C.
- **Products do not live on paths. Each gets its own address, one of two
  kinds** (Uzair, 2026-12-01):
  1. **A tailnet address**, on a tailnet box. This is also where short names
     belong: on a tailnet a product's name can resolve as a bare word, so
     `mail/` and `go/mail` are natural there.
  2. **A custom domain**, on a domain box. `hobby add mail` suggests a name
     from the product (`mail.acme.com`, `drive.acme.com`), the person can
     change it, and Hobby prints the one DNS record to create and issues that
     hostname's certificate, with "pending" as a state, as at setup.

  ```
  % hobby add mail
  Address for mail [mail.acme.com]:
  Set up this DNS record at your DNS provider
    Type  Name            Value
    A     mail.acme.com   203.0.113.5
  Issuing certificate
  Issued
  mail is ready, visit https://mail.acme.com
  ```

  Products stay off Hobby's own origin for the two reasons already recorded:
  a scripting flaw in a product on Hobby's origin would be a Studio takeover
  (17.4), and path-hosted apps are where callbacks and cookies break in prior
  art (11.5). There is no wildcard record: each product has one record,
  created when it is added.
- **Sibling names share a site.** `mail.acme.com` and `hobby.acme.com` are the
  same site to a browser, so Hobby's cookies are bound to its exact hostname
  and never to `acme.com` (17.2), and nothing relies on same-site rules to
  keep a product away from Hobby.
- **Short names on a tailnet** depend on the same thing the tailnet adapter
  depends on, several named services on one machine, and go to the same gate
  check. `<portal>/go/<name>` works on every box regardless.
- **The wizard suggests a subdomain such as `hobby.acme.com`** rather than the
  company's bare domain, which usually already carries a website and mail.
- **Studio moves to `/studio` on an org box only.** A solo box and every
  existing install keep Studio at `/`, where it is today.
- **"Certificate pending" is a state, not a failure.** The wizard finishes,
  the daemon keeps checking, and `hobby setup` run again resumes rather than
  starting over.
- **The answers are recorded in `$HOBBY_HOME/config.json`.** JSON, not a
  database: it is small, a person should be able to read and fix it, and
  `state.db` is for state. Claude's call. No secret goes in it.
- **Precedence is flags, then environment, then the project's `hobby.json`,
  then `config.json`, then defaults.** An existing install has no
  `config.json` and is started with environment variables, so it behaves
  exactly as today, and is never dropped into the wizard: a box that already
  has state is not a fresh install.
- **`hobby setup` can be run again at any time** (Uzair). It shows what is
  recorded and offers to change it. Two cases matter:
  - A solo box runs it later to create the org. Nothing about existing
    projects changes.
  - An org box runs it to change how it is addressed. This is the explicit
    change 11.5 describes: Hobby never does it by itself, the wizard says
    what will break (every product's address, the login address, everyone
    signed out), asks for a typed confirmation, then rebuilds every callback
    and injected setting from the new address.
- **Declining both Tailscale and a custom domain gives local-only names**
  (`studio.localhost`, `mail.localhost`), and the wizard says plainly that the
  org is reachable from this machine only. Claude's call, not yet confirmed by
  Uzair: it lets the org features be tried on any laptop with nothing to set
  up, and a later `hobby setup` moves the box to a real address. That
  browsers treat `*.localhost` as this machine and as a secure origin is from
  memory and goes to the Phase 0 gate.
- `hobby init` keeps working exactly as it does now.

Phasing: the wizard's shape, the checks and the recording are real in Phase A,
with the org step a stub. The org step becomes real in Phase C, and the
addressing branches in Phase D.

The day-one flow becomes: install, `hobby`, then `hobby add`.

## 12. Phase E: the CLI signs in as a person

- `hobby auth signin <host>` stops being an alias. It starts a device flow:
  the CLI prints a URL and a short code, the person approves in the browser
  where they are already signed in, and the CLI receives a personal token.
  Claude's call, for two reasons: no password is ever typed into a terminal,
  and it is the only flow that still works once sign-in goes through an
  external directory. If the gate (7, item 7) finds no device flow, the
  fallback is an email and password prompt, and this section is revised.
- The personal token goes in the same `credentials.json`, never in
  `hobby.json`, for the reason `remote.ts` already states.
- A personal token stands for the person. What it can do is the person's CLI
  policy at the moment of use (10.3), which ends "a token is as powerful as
  the operator password" for everyone but admins and the box owner.
- `hobby auth whoami` prints the person, the server and the org.
- `hobby login <url>` and existing tokens keep working, as the box owner, for
  as long as the operator password exists.

## 13. Designed for, not built

So later projects do not have to undo this one:

- **External SAML sign-in and SCIM sync** use Better Auth's SSO and SCIM
  packages, attached to the org. Accounts are keyed so that a person created by
  hand and the same person arriving from a directory can be linked.
- **Per-person credentials** are what Fahed asked the membership design in
  PR #230 to leave room for. A personal token from Phase E is that credential.
- **Real capabilities** register the way `hello` does: an OpenID Connect
  client, a product row, grants, a portal tile.

## 14. Test bench

- The machine Uzair named is listed by Conduit as `arlo-workshop` (he wrote
  `arlo-workspace`; assumed to be the same box). Apple silicon, 18 GB of
  memory, macOS, Homebrew and the Tailscale app present. No Hobby, Docker,
  Node or Bun installed as of 2026-11-30.
- The bench runs the branch build with its own `HOBBY_HOME`, with Studio
  exposed over the tailnet by `tailscale serve`, which gives the HTTPS base
  URL Phase D needs.
- Phases A to E need no Docker by design. If the daemon turns out to refuse to
  start without Docker, that is found in Phase 0 and raised with Uzair rather
  than worked around by installing a container runtime on his machine.
- Installing Node and Bun on the bench is within what "test bench" means.
  Installing a container runtime is asked first.

## 15. Done means

Shown on `arlo-workshop`, in this order:

1. An existing-style install (operator password, one project, one token) is
   upgraded to the branch build. Password login, the token, and every existing
   command work unchanged. The existing test suite passes unmodified.
2. `hobby add hello` on that solo box is refused with "create the org first".
3. `hobby create org acme` creates the org and an admin with email and
   password. A second `hobby create org` is refused.
4. The admin signs in to Studio by email and adds two people.
5. `hobby add hello`, and the admin gives it to the first person only, and
   gives CLI access to the second person only.
6. The first person signs in, lands on the portal, sees one tile, clicks it,
   and is signed in to `hello` with no second login. Studio's API refuses them.
7. The second person, not given `hello`, is refused at sign-in to it.
8. From a second machine, the second person runs `hobby auth signin`, approves
   in the browser, and `hobby link` and `hobby ls` work. The admin switches
   their CLI access off, and their next command is refused.
9. Every stub says it is not built and exits non-zero.

## 16. Left to the builder

- File and symbol layout inside `packages/identity`, and table and column
  names in `identity.db` and `state.db`.
- Exact Better Auth configuration, within the constraints in 7, 9.2 and 10.3.
- The path prefix Better Auth is mounted under.
- Wording of CLI output and Studio copy, following the existing output
  conventions in `docs/cli/` and the repo rule against em-dashes.
- Visual detail of the new Studio screens, within `packages/studio/DESIGN.md`.
- The order of work inside a phase.

## 17. Security review, and what it changed

A separate security analysis of this design was run on 2026-11-30 against the
code at `2ec15f7`. Two of its claims were spot-checked and hold:
`readSourceInput` in `packages/cli/src/daemon/routes.ts` takes a daemon-side
`source.path` from the request body, and `refuseCrossOrigin` in
`packages/cli/src/daemon/studio/routes.ts` answers 415 to any body that is not
JSON. The rest is recorded as reviewed, not independently verified. Its claims
about Better Auth's behaviour are from documentation and go to the Phase 0
gate.

Everything in this section is a requirement on the build, and overrides an
earlier section where the two differ.

### 17.1 What an org does and does not separate

**A developer is trusted with the box.** A developer can deploy code, run SQL
as a Postgres superuser, and start containers on the shared Docker daemon.
That is code execution on the machine. Orgs separate **what people see and
which apps they can open**. They do not contain a developer who means harm.
This is stated in the ADR, in the docs, and on the Studio screen where CLI
access is switched on. Uzair's decision is that this is handled as CLI policy
that extends from identity (10.3): an admin decides who holds that power, sees
plainly what it is, and can take it away.

Two narrowings reduce the easy paths without pretending to be isolation:

- A deploy by anyone but the box owner may not name a path on the server. It
  takes an uploaded artifact or an image reference only. Today `deploy` takes
  a daemon-side path, which would let a developer build with `HOBBY_HOME` as
  the context and read every database password.
- `POST /v1/import` is box-owner-only, because it reaches services on the
  host's loopback.

### 17.2 Changes to the gate

- **A fifth route class: socket-only.** Creating the first admin, creating an
  admin, admin recovery and registering a product are refused on the TCP
  listener for every caller, the box owner included, and decided by which
  listener the request arrived on. "Unclassified means box-owner-only" is not
  enough, because the operator password and legacy tokens are box owner over
  the network.
- **Better Auth sits behind an exact allowlist** of method plus normalized
  path segments. A test enumerates the library's own endpoint table with every
  plugin loaded and fails on any endpoint that is neither allowed nor
  explicitly refused, so a library upgrade that adds an endpoint fails the
  build instead of opening a door.
- **Membership and role are read from the database on every request.** The
  session's own idea of the active org is never trusted, and cookie caching of
  session data is off. Removing a person or changing their role takes effect
  on their next request.
- **OpenID Connect endpoints that take form-encoded bodies** (token, revoke,
  device) are exempted from the JSON-only rule by exact path, never by prefix,
  and on those paths cookie authentication is refused.
- **Account sessions match operator sessions:** same idle timeout, `__Host-`
  cookie prefix where the library allows it.
- **Throttling gains a per-account key** that delays rather than locks out.
  Behind `tailscale serve` there is no front door secret, so every person
  shares one source key and one person's typos would lock out the org.
- **Unknown email runs a dummy argon2 comparison**, as `loginHandler` does
  today with `DUMMY_CREDENTIAL_HASH`.

### 17.3 Changes to people and passwords

One org per box removes the review's cross-org findings: there is no second
org for a snapshot, a project name or a password reset to leak into.

- **An admin may reset the password of anyone who is not an admin.** An
  admin's own password is reset on the box only. Claude's call. A reset
  revokes that person's sessions, personal tokens and product refresh tokens.
- **Removing a person does not change what they already saw.** Connection
  strings, env values and eject output they read stay valid. The People screen
  says so on removal and points at rotation.
- **Identity does not eject** (Uzair). `hobby eject` is unchanged and never
  touches `identity.db`. Project snapshots do not include it either. Keeping a
  copy of `identity.db` and the install secret is a plain file copy by the box
  owner, and the docs say which two files.

### 17.4 Changes to the provider

- **One issuer URL, built from the box's one hostname at `hobby setup`
  (11.6) and stored.** Not derived from `studioHosts`, the `Host` header or
  forwarded headers. Reset links and
  redirects are built from it. The authorize endpoint answers on that host
  only.
- **Products live on their own origin, never on Studio's.** One scripting flaw
  in a product on Studio's origin would be a Studio takeover. This changes
  11.3: `hello` is still served by the daemon, but on its own hostname, so it
  exercises a real cross-origin sign-in.
- Redirect addresses match exactly. PKCE and `state` are required. A product
  cannot register itself over the network.
- **App access is checked at authorize, at token, at refresh and at
  userinfo.** Access tokens are short-lived, and removing a grant revokes
  refresh tokens. There is no back-channel logout in this slice, so a session
  inside a product can outlive removal of the grant until that product's own
  session ends. This is documented, not hidden.

### 17.5 Changes to CLI sign-in

Because a developer token is code execution on the box (17.1), approving a
device code is a serious act:

- The approval page never accepts a code pre-filled from a link. The person
  types it.
- It shows where the request came from and what the token can do, and asks
  for the password again.
- Codes are short-lived and attempts are throttled.
- Personal tokens are named, listed, revocable and expiring. The role is read
  when the token is used, not fixed when it is issued.
- The device flow never yields box owner.

### 17.6 Data at rest

- `identity.db` and its write-ahead files are mode 0600, set the way
  `store.ts` does it for `state.db`.
- If `identity.db` exists and the install secret is missing, the daemon
  refuses to start identity rather than minting a new secret.
- `credentials.json` and the token file get their mode set on every write,
  not only at creation.
- One-time links carry at least 128 bits, are stored hashed, work once, expire
  quickly, and are invalidated by a reissue.

### 17.7 Smaller points

- The design names what stays outside the gate and is not org-aware: the queue
  enqueue listener, the HTTP wake router, the TLS ask path, the Postgres
  proxy, the unix socket and MCP.

### 17.8 Starting classification of existing routes

From the review, to be confirmed route by route against
`packages/cli/src/daemon/routes.ts` during planning:

| Class | Routes |
|---|---|
| Open | `GET health` |
| Admin | `version`, `preflight`, `POST import`, `adopt`, `eject?release=true`, `allowlist`, `sleep-policy` |
| Developer | list, get, create and delete project, create resource, `crons`, `branch`, `reset`, `expiry`, `diff`, `queues`, `snapshots` (including delete and restore by id), `eject` |
| Developer, marked as secret-bearing or code-running | `connection`, `logs`, `query`, `env`, `deploy`, `eject` |
| Developer, other resource routes | get and delete, `start`, `stop`, `extensions`, `settings`, `queue/*` |

### 17.9 Added to the Phase 0 gate

In addition to section 7:

- The full endpoint list with every plugin loaded, and proof the allowlist
  blocks the rest.
- Signup, org creation by users, dynamic client registration and invitations
  can each be switched off.
- Cookie name and prefix, cookie caching off, session lifetimes configurable.
- Which endpoints change state on a GET, and which need non-JSON bodies.
- The issuer is fixed by configuration and `Host` is ignored.
- A grant refusal works at token and refresh, not only at authorize.
- Exact redirect matching and PKCE can be enforced.
- How signing keys and client secrets are stored, and what happens when the
  secret is missing.
- Device flow: code entropy, expiry, attempt limiting, and a hook to require
  the password again at approval.
- Unknown email runs a hash comparison, and the library's own rate limiter can
  be turned off in favour of `LoginThrottle`.

## 18. Decided on 2026-11-30, after the reviews

By Uzair:

- That a developer is trusted with the box is handled as CLI policy that
  extends from identity (10.3, 17.1).
- One org per box, or none. Solo mode has no products (10.1).
- Box admins create people (10.2).
- Identity does not eject (17.3).

## 19. Confirmed by Uzair on 2026-12-01

He approved this design as written, which confirms the calls that were listed
here as open:

- Declining both Tailscale and a custom domain gives local-only names (11.6).
- "Tailnet preferred" means the first thing the wizard offers, never a
  fallback at run time (11.5).
- CLI policy is one switch per person now, shaped to narrow later (10.3).
- The operator password and old tokens keep working after an admin exists,
  until an explicit later retirement (9.3).
- The test bench is `arlo-workshop`.

Every other item marked "Claude's call" in this document was in front of him
when he approved, and stands unless he says otherwise.

# Phase 0 and Phase A: the record, the gate, and the new CLI shape: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** File the decisions, prove on the bench that the identity design can be built, and ship the new CLI grammar and first-run wizard with every unbuilt command an honest stub.

**Architecture:** Phase 0 is documents plus a throwaway spike whose only output is a yes or no per gate item. Phase A adds commands beside the existing ones in `packages/cli/src/cli/main.ts`, routed by first positional where a verb is shared, plus one new file for the wizard and one for the box configuration file. No existing command changes behaviour, output or exit code.

**Tech Stack:** TypeScript, Node test runner (`node --test`), Bun for the compiled binary, no CLI framework (the hand-written `parseArgs` in `main.ts`).

**Spec:** `docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`

**Scope of this plan:** Phases 0 and A only. Phases B to E (accounts, the org, the provider and portal, CLI sign-in) get their own plan after Task 2, because their interfaces depend on what the spike finds about Better Auth. Do not start them from this plan.

## Global Constraints

- No em-dashes anywhere: code, comments, docs, commit messages, CLI output.
- No existing command changes behaviour, output or exit code. The existing test suite passes unmodified. `npm test` at the repository root is the check.
- Every claim in a document cites `path/to/file.ts` with a symbol name.
- Anything not built is marked as not built. A stub prints that it is not built and exits non-zero.
- CLI voice for new output is "friendly neighbour" (spec section 8, Voice): warm, calm, plain sentences, Hobby is "I", the person is "you", no emoji, no running joke. Errors say what happened, why, and what to do next. `--json` output and any output not going to a terminal is plain.
- Code must run under Node (tests) and Bun (compiled binary). Use Node-compatible APIs only.
- Nothing is created at the root of `~/ooozzy`. Work stays in the worktree `.claude/worktrees/org-identity` on branch `feat/org-identity`.
- On the bench (`arlo-workshop`): installing Node and Bun with Homebrew is allowed. Installing a container runtime or Tailscale packages is not, without asking Uzair first. Never delete anything there.
- Commits end with the attribution trailer used in commit `cc896f8`. Do not push.

## Review Focus

1. **Bare `hobby` in a script or pipe on a fresh box.** A person expects help text and the old exit code 2, never a prompt waiting on stdin. Pinned in Task 6.
2. **Bare `hobby` on an existing install that has `state.db` but no `config.json`.** A person expects help as today, not the wizard. Pinned in Task 6.
3. **A hostname typed into the wizard with a scheme, a path, a trailing dot or capitals** (`https://Hobby.Acme.com/`). A person expects it accepted and stored as `hobby.acme.com`, or refused with a reason. Pinned in Task 6.
4. **Ctrl+D or an empty answer at a wizard prompt.** A person expects the default for a yes or no question, and for a required answer a plain refusal, never a half-written `config.json`. Pinned in Tasks 3 and 6.
5. **`hobby create postgres db --project p` and `hobby init --json`.** A person expects exactly today's behaviour after `create org`, `create project` and `init project` are added to the same verbs. Pinned in Task 5.

---

### Task 1: File the decisions

**Files:**
- Create: `docs/decisions/0025-hobbyist-is-the-infrastructure-a-business-runs-on.md`
- Create: `docs/decisions/0026-accounts-and-one-org-with-better-auth-in-the-daemon.md`
- Create: `docs/identity/CLAUDE.md`
- Create: `docs/identity/research/2026-12-01-internal-routing-and-login-callbacks.md`
- Modify: `docs/decisions/CLAUDE.md` (index table), `docs/CLAUDE.md` (capability table), `claude_docs/INDEX.md`

**Interfaces:**
- Consumes: the spec, sections 2, 5, 7, 9.2, 10, 11.5, 11.6, 17.
- Produces: `docs/identity/research/` and `docs/identity/specs/` as the homes later tasks file into.

- [ ] **Step 1: Write ADR 0025, status `PROPOSED`, date 2026-12-01.** Format per `docs/decisions/CLAUDE.md`: context, decision, consequences accepted, what would have to change to revisit. Content is spec section 2 and section 7's ADR 0025 paragraph: two layers and two wedges, one org per box or none, capabilities not software, a short catalogue with a custom extension per entry, extensions talk to Hobby, the catalogue rule, sleep as a property of a resource kind, guard 4 reworded for accounts. State that it supersedes ADR 0007 on acceptance, leaves multi-node to ADR 0024 (PR #230), and that the root `CLAUDE.md` is rewritten only after acceptance. Do not edit ADR 0007 or the root `CLAUDE.md`.
- [ ] **Step 2: Write ADR 0026, status `PROPOSED`, date 2026-12-01.** Content is spec sections 5 (the three approaches, pick 1, Keycloak rejected), 9.2 (what survives from ADR 0008), 9.3 (coexistence), 10.1 to 10.4, 17.1 (a developer is trusted with the box, handled as CLI policy) and that Better Auth is a new foundational dependency pinned to an exact version. State that it supersedes ADR 0008's single credential and ADR 0018's token model by phase, on acceptance. Do not edit 0008 or 0018.
- [ ] **Step 3: Write `docs/identity/CLAUDE.md`** as the scope guard: identity is accounts, the org, roles and CLI policy, the portal, Hobby as the login for products, and the address adapters. Not filed here: Studio visual design (`docs/studio/`), CLI output conventions (`docs/cli/`), multi-node (`docs/fleet/` on PR #230).
- [ ] **Step 4: File the research report.** Copy `/private/tmp/claude-501/-Users-uzairhayat-ooozzy-hobbyist/d9b9714d-b450-48f2-b6de-149ff02cb70d/scratchpad/reports/Internal routing and login callbacks.md` to the research path above. If the scratchpad file is gone, write a short note in its place that the report was lost and section 11.5 of the spec carries its conclusions. Add a header: `Status: NOTES`, the date, and this caveat verbatim: "Claims from specifications and vendor documentation are treated as sound. Claims sourced to blogs and Wikipedia are leads. The paragraph on `extra_hosts` is wrong: use the front door network alias pattern. A tailnet machine has one name, which this report misses: see section 11.5 of the design." Replace any em-dash.
- [ ] **Step 5: Update the three indexes** with one row each for 0025, 0026 and the `identity/` folder.
- [ ] **Step 6: Verify.** Run: `grep -rn $'\xe2\x80\x94' docs/decisions/0025-* docs/decisions/0026-* docs/identity/` Expected: no output. Run: `git status --short` Expected: only the files listed above.
- [ ] **Step 7: Commit** with message `docs: propose ADR 0025 and 0026, open docs/identity`.

### Task 2: The gate

A throwaway spike. No tests, no product code, nothing merged from it. Its deliverable is one document.

**Files:**
- Create: `docs/identity/research/2026-12-01-better-auth-gate.md`
- Spike code lives on the bench under `~/hobby-gate/` and in the session scratchpad. It is never committed.

**Interfaces:**
- Consumes: spec sections 7, 11.5, 11.6, 14, 17.9.
- Produces: a table of gate items, each `yes`, `no` or `not tested`, with the Better Auth version pinned, the exact configuration that produced each yes, and the hardware stated. The plan for Phases B to E is written from this document.

- [ ] **Step 1: Prepare the bench.** On `arlo-workshop`: `brew install node bun`, then record `node --version`, `bun --version`, `sw_vers`. Do not install Docker or anything else.
- [ ] **Step 2: Pin versions.** Look up the current stable `better-auth` and `@better-auth/oauth-provider` versions and record the exact numbers. Read their current documentation for: sqlite adapters, programmatic migrations, password hash override, disabling signup, the organization plugin, the OAuth provider plugin, device authorization, rate limiting, cookie options.
- [ ] **Step 3: Run each check and record yes or no with the evidence.** Checks, numbered as the result table must number them:
  1. Runs inside a plain Node HTTP server (the shape of `createStudioApp` in `packages/cli/src/daemon/studio/routes.ts`) on a `node:sqlite` handle.
  2. The same code compiled with `bun build --compile` runs on a `bun:sqlite` handle.
  3. Schema is created and upgraded programmatically at start.
  4. Password hashing replaced by argon2id (the `argon2` package already in `packages/cli/package.json`).
  5. Signup is off: the signup endpoint is unreachable or refuses.
  6. An unknown email at sign-in still runs a hash comparison.
  7. The library's own rate limiter can be turned off.
  8. The full endpoint list with every needed plugin loaded can be enumerated in code, and a front allowlist of method plus path blocks the rest.
  9. Org creation by users, invitations and dynamic client registration can each be switched off.
  10. Cookie name and prefix (`__Host-`), cookie caching off, session lifetime configurable.
  11. Which endpoints change state on GET, and which need non-JSON bodies. List them.
  12. The organization plugin and the OAuth provider plugin load together and complete an authorization code flow with PKCE against a test client on a different origin.
  13. The issuer is fixed by configuration and a request with a different `Host` header does not change it.
  14. Exact redirect matching is enforced.
  15. A per-user, per-client refusal works at authorize, at token and at refresh.
  16. How signing keys and client secrets are stored, and what happens when the secret is missing while the database exists.
  17. Device authorization flow exists: code entropy, expiry, attempt limiting, a hook to require the password again at approval. If it does not exist, say what the alternative is.
  18. The Hobby daemon from this branch starts on the bench with no container runtime, far enough to serve Studio. Run `hobby daemon` with a fresh `HOBBY_HOME` and record what happens.
  19. Tailscale on the bench: can one machine present two named services, each with its own trusted certificate (Tailscale Services). Read-only investigation: `tailscale version`, `tailscale status`, the documentation. Do not change the tailnet's configuration. If proving it needs an admin console change, record `not tested` and what Uzair would need to switch on.
  20. `*.localhost` names in Safari, Chrome and Firefox on macOS: do they resolve to this machine and count as a secure origin. Check by documentation, and by `curl` for resolution.
  21. A container reaching the login address by its real name through a front door network alias, with the certificate verifying: `not tested` on the bench (no container runtime). Record it as owed on a Linux box before Phase D.
- [ ] **Step 4: Write the result document.** Header: `Status: NOTES`, date, hardware (`arlo-workshop`, the `sw_vers` and version output), the pinned versions. Then the table, then one section per `no` saying what the spec assumed and what the options are.
- [ ] **Step 5: Stop on any `no` among checks 1 to 5, 8, 12, 13 or 15.** Those are the ones the design cannot proceed without. Report to Uzair with the options and do not continue to the Phase B plan. Phase A (Tasks 3 to 7) does not depend on the gate and continues either way.
- [ ] **Step 6: Commit** the result document only, with message `docs: results of the identity gate on the bench`.

### Task 3: The box configuration file

**Files:**
- Create: `packages/core/src/box-config.ts`
- Modify: `packages/core/src/config.ts` (`Paths`, `resolvePaths`), `packages/core/src/index.ts` (export)
- Test: `packages/core/test/box-config.test.ts`

**Interfaces:**
- Produces:

```ts
// packages/core/src/config.ts, added to Paths
boxConfigPath: string            // join(home, 'config.json')

// packages/core/src/box-config.ts
export type Addressing =
  | { kind: 'tailnet'; hostname: string }
  | { kind: 'domain'; hostname: string }
  | { kind: 'local' }

export interface BoxConfig {
  version: 1
  // 'wanted' is recorded in Phase A, when the org itself is not built yet.
  org: { intent: 'declined' } | { intent: 'wanted'; name: string }
  addressing: Addressing | null   // null on a solo box
  setupAt: string                 // ISO 8601
}

export function readBoxConfig(paths: Paths): BoxConfig | null
export function writeBoxConfig(paths: Paths, config: BoxConfig): void
export function normalizeHostname(input: string): string   // throws HobbyError('usage', ...)
```

- [ ] **Step 1: Write the failing tests** in `packages/core/test/box-config.test.ts`, each against a fresh temp `HOBBY_HOME`:
  - `readBoxConfig returns null when the file is absent`.
  - `writeBoxConfig then readBoxConfig round-trips` for one config of each `Addressing` kind and for `addressing: null`.
  - `writeBoxConfig creates the file with mode 0600`, asserting `statSync(path).mode & 0o777 === 0o600`, and again after a second write over an existing 0644 file.
  - `writeBoxConfig leaves no partial file`: after a write, the directory holds `config.json` and no `config.json.tmp`.
  - `readBoxConfig throws HobbyError usage naming the absolute path when the file is not valid JSON`, and `when version is not 1`.
  - `normalizeHostname`: `'https://Hobby.Acme.com/'` gives `'hobby.acme.com'`; `'hobby.acme.com.'` gives `'hobby.acme.com'`; `'  hobby.acme.com  '` gives `'hobby.acme.com'`; each of `''`, `'acme'` (no dot), `'hobby acme.com'`, `'hobby.acme.com/studio'`, `'-bad.acme.com'`, `'*.acme.com'`, `'203.0.113.5'` throws `HobbyError` with code `usage`.
- [ ] **Step 2: Run to see them fail.** Run: `npm test` Expected: failures naming `box-config`.
- [ ] **Step 3: Implement.** `writeBoxConfig` writes to `config.json.tmp` then renames, and calls `chmodSync(path, 0o600)` after every write (the pattern `packages/cli/src/daemon/studio/auth.ts` uses for the credential file). `normalizeHostname` strips a scheme, one trailing slash and one trailing dot, lowercases, then requires two or more labels of `[a-z0-9-]`, none starting or ending with `-`, and refuses an IPv4 literal.
- [ ] **Step 4: Run.** Run: `npm test` Expected: all pass, including every pre-existing test.
- [ ] **Step 5: Commit** with message `feat(core): the box configuration file`.

### Task 4: Stubs that say so and fail

**Files:**
- Modify: `packages/cli/src/cli/exit.ts`, `packages/cli/src/cli/commands.ts`, `packages/cli/src/cli/main.ts`
- Modify: `site/src/content/docs/docs/reference/cli.md` (exit code table)
- Test: `packages/cli/test/not-built.test.ts`

**Interfaces:**
- Produces:

```ts
// exit.ts
export const EXIT_NOT_BUILT = 7

// commands.ts
export class NotBuiltError extends Error {
  constructor(readonly command: string, readonly willDo: string)
}
// errorEnvelope's first parameter widens to: ErrorCode | 'daemon_unreachable' | 'not_built'
```

- `handleError` in `main.ts` gains a branch for `NotBuiltError` before its other branches. Human output, to stderr, exactly two lines:

```
hobby <command> is not built yet. It is on the way.
When it is ready, it will <willDo>.
```

  With `--json`, to stderr: `errorEnvelope('not_built', 'hobby <command> is not built yet', 'it will <willDo>')`. Returns `EXIT_NOT_BUILT`.

- [ ] **Step 1: Write the failing tests** using the fake `Io` pattern from `packages/cli/test/commands.test.ts`: a `run` call that reaches a `NotBuiltError` returns `7`; stderr holds the two lines above with the command and `willDo` substituted; with `--json` stderr parses as JSON with `error.code === 'not_built'`; stdout is empty in both.
- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement** the constant, the class, the envelope widening and the `handleError` branch. Until Task 5 adds real callers, export a `throwNotBuilt(command, willDo): never` helper from `commands.ts` and call it from the test.
- [ ] **Step 4: Add exit code 7 to the table in the site CLI reference** as "the command is planned and not built yet". Run: `cd site && npm run check:cli` Expected: passes.
- [ ] **Step 5: Run `npm test`.** Expected: all pass.
- [ ] **Step 6: Commit** with message `feat(cli): a not-built exit and message for planned commands`.

### Task 5: The new grammar

**Files:**
- Modify: `packages/cli/src/cli/main.ts` (dispatch and the `USAGE` table), `packages/cli/src/cli/commands.ts`
- Modify: `site/src/content/docs/docs/reference/cli.md`
- Create: `docs/cli/specs/2026-12-01-new-grammar.md`
- Test: `packages/cli/test/new-grammar.test.ts`

**Interfaces:**
- Consumes: `NotBuiltError` (Task 4); existing `cmdNew`, `cmdCreate`, `cmdInit`, `cmdLogin`, `cmdLogout`, `activeRemote`.
- Produces, in `commands.ts`:

```ts
export const PLANNED_CAPABILITIES = ['mail', 'drive', 'chat', 'meet'] as const
export function cmdAdd(io: Io, positionals: string[], flags: Flags): number
export function cmdAuthWhoami(io: Io, paths: Paths, flags: Flags): number
```

Routing, all decided on the first positional before any existing handler sees the arguments:

| Typed | Does |
|---|---|
| `hobby create project <slug> [flags]` | Calls `cmdNew` with `<slug>` and the same flag spec as `new` (`bool: json, empty, pin`; `multi: extension, setting`). Same output as `hobby new`. |
| `hobby create org <name>` | Throws `NotBuiltError('create org', 'create your organization, with you as its first admin')` |
| `hobby create <postgres\|app\|worker> ...` | `cmdCreate`, unchanged |
| `hobby init project <slug>` | Throws `NotBuiltError('init project', 'start a project from this folder and write its hobby.json')` |
| `hobby init [--json]` | `cmdInit`, unchanged |
| `hobby add` | Lists `PLANNED_CAPABILITIES`, exit 0 (see copy below) |
| `hobby add <capability>` | For a planned name: `NotBuiltError('add <capability>', 'add <capability> to your organization and sign your people in to it')`. For any other name: `UsageError` naming the four planned names. |
| `hobby auth signin <host> [--name n]` | `cmdLogin`, same flags and output as `hobby login` |
| `hobby auth signout [host]` | `cmdLogout`, same as `hobby logout` |
| `hobby auth whoami [--json]` | `cmdAuthWhoami` |
| `hobby auth` or an unknown subcommand | `UsageError('usage: hobby auth <signin|signout|whoami>')` |

`hobby add` with no capability prints, to stdout:

```
Here is what I am planning to offer. None of these is built yet.

  mail
  drive
  chat
  meet

I will let you know here when one is ready.
```

With `--json`: `{"planned":["mail","drive","chat","meet"],"built":[]}`.

`hobby auth whoami` prints `You are the box operator on this machine.` with no remote, or `You are the box operator on <url>.` with one. With `--json`: `{"principal":"box-operator","remote":<url or null>}`.

`USAGE` rows are added for `create`, `init`, `add` and `auth`. Planned rows carry the suffix `(planned, not built)` in their third column. `printHelp` prints rows whose third column ends with that suffix after all others, under a blank line and the heading `planned, not built:`. Keep every row in the one `USAGE` table, in the existing row shape, because `site/scripts/check-cli-reference.mjs` parses it.

- [ ] **Step 1: Write the failing tests:**
  - Each row of the routing table: the planned ones return `7` with the stated `willDo` in stderr; `add bogus` returns `2`.
  - `hobby create project shop` and `hobby new shop` against the same fake `Api` produce byte-identical stdout and the same exit code, with and without `--json`, and with `--empty` and `--pin`.
  - `hobby auth signin https://box.test` calls the same code path as `hobby login https://box.test` (same prompt text, same failure with no input).
  - **Unchanged contracts:** `hobby create postgres db --project p` reaches `createResource` on the fake `Api` exactly as before; `hobby create widget x --project p` still fails with the existing usage text `usage: hobby create <postgres|app|worker> <name> --project <project>`; `hobby init --json` still reaches the preflight.
  - `'org'` and `'project'` are not resource kinds: `const kinds: ResourceKind[] = ['postgres', 'app', 'worker', 'queue']` and assert neither name is in it, with a comment that a kind by either name would be unreachable from `hobby create`.
  - `hobby --help` prints the heading `planned, not built:` once, after every non-planned row, and `hobby help add` prints the `add` rows.
- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement** the routing, the two functions, the rows and the help ordering.
- [ ] **Step 4: Document.** Write `docs/cli/specs/2026-12-01-new-grammar.md`, status `RATIFIED`, listing every new command as real or planned, citing the functions. Add the four verbs and their flags to the site CLI reference, marking planned commands as planned. Run: `cd site && npm run check:cli` Expected: passes.
- [ ] **Step 5: Run `npm test`.** Expected: all pass, pre-existing tests unmodified.
- [ ] **Step 6: Commit** with message `feat(cli): create org and project, init project, add, auth, mostly as stubs`.

### Task 6: The setup wizard

**Files:**
- Create: `packages/cli/src/cli/setup.ts`
- Modify: `packages/cli/src/cli/main.ts` (`Io`, the bare-`hobby` branch, a `setup` verb, the `USAGE` table)
- Modify: `site/src/content/docs/docs/reference/cli.md`, `docs/cli/specs/2026-12-01-new-grammar.md`
- Test: `packages/cli/test/setup.test.ts`

**Interfaces:**
- Consumes: `readBoxConfig`, `writeBoxConfig`, `normalizeHostname`, `BoxConfig` (Task 3); `createTailnetDetector` from `packages/cli/src/daemon/tailnet.ts`.
- Produces:

```ts
// main.ts, added to Io
isTTY: boolean        // real Io: process.stdin.isTTY === true && process.stdout.isTTY === true

// setup.ts
export interface SetupDeps {
  detectTailnet(): Promise<string | null>   // the machine's tailnet name, or null
  now(): Date
}
export async function cmdSetup(io: Io, paths: Paths, flags: Flags, deps: SetupDeps): Promise<number>
export function isFreshInstall(paths: Paths): boolean   // no config.json and no state.db
```

Flags for `hobby setup`: `bool: json, no-org`; `value: org, addressing, hostname`. `--addressing` takes `tailnet`, `domain` or `local`. When every answer the flow needs is supplied by flags, no prompt is shown.

The flow, with exact copy. `[...]` is the default taken on an empty answer or end of input.

```
Hello, and welcome to Hobbyist.

Would you like to set up an Organization? (Y/n)
```

On no: write `{ org: { intent: 'declined' }, addressing: null }` and print:

```
No problem. This box is set up for your own projects.
Run hobby new <name> to make your first one.
If you want an Organization later, run hobby setup again.
```

On yes:

```
What would you like to call it?
```

An empty name is refused with `I need a name to continue.` and asked again, up to three times, then the wizard exits `2` having written nothing. Then:

```
Organizations are not built yet, so I will remember that you want one called <name>.
```

Then addressing. If `detectTailnet()` returns a name:

```
I found Tailscale on this machine, signed in as <tailnet name>.
Would you like to use it? (Y/n)
```

Yes records `{ kind: 'tailnet', hostname: <tailnet name> }`. If no tailnet is found, or the person says no:

```
Would you like to set up a custom domain? (Y/n)
```

Yes asks `Your hostname, for example hobby.acme.com:`, runs `normalizeHostname`, and on a throw prints the error message and asks again, up to three times. It records `{ kind: 'domain', hostname }` and prints:

```
Set up this DNS record at your DNS provider.

  Type  Name              Value
  A     <hostname>        this server's public IP address

I cannot issue the certificate yet. That part is not built.
```

No records `{ kind: 'local' }` and prints:

```
I will use local names, such as studio.localhost.
Your Organization will be reachable from this machine only.
You can change this later by running hobby setup again.
```

The wizard does not offer to install Tailscale in this phase. When no tailnet is found it says nothing about Tailscale. Installing it is Phase D and needs Uzair's go-ahead.

It ends with:

```
All set. I have saved your answers.
```

With `--json` and all answers from flags, stdout is the written `BoxConfig` as JSON and nothing else.

Rerun: when `config.json` exists, the wizard first prints `Here is what I have for this box:` followed by one line each for the organization and the addressing, then `Would you like to change it? (y/N)`. No exits `0` with nothing written. Yes runs the flow above and overwrites.

Bare `hobby` (no arguments), in `run`:

| Terminal | Fresh install | Does |
|---|---|---|
| yes | yes | Runs `cmdSetup`, returns its exit code |
| yes | no | Help, exit `2`, as today |
| no | either | Help, exit `2`, as today |

`hobby setup` always runs the wizard. With no terminal and an answer missing, it fails with exit `2` and `I need a terminal to ask you questions. Pass --no-org, or --org with --addressing, to run without one.`

The wizard does not run the preflight in this phase. `hobby init` is unchanged and still does. (The spec has setup running the same checks. On a bench with no container runtime the preflight fails, and the wizard must still be walkable there, so joining them waits for the Phase B to E plan. Record this in the grammar spec as a known difference.)

- [ ] **Step 1: Write the failing tests** with a fake `Io` whose `readLine` returns queued answers and whose `isTTY` is set per test, and a temp `HOBBY_HOME`:
  - Decline the org: `config.json` holds `intent: 'declined'`, `addressing: null`; stdout holds the three "No problem" lines; exit `0`.
  - Org yes, tailnet found, use it: recorded `kind: 'tailnet'` with the detector's name.
  - Org yes, tailnet found, declined, custom domain yes, answer `https://Hobby.Acme.com/`: recorded `kind: 'domain', hostname: 'hobby.acme.com'`; stdout holds the DNS table with `hobby.acme.com` and the line `I cannot issue the certificate yet. That part is not built.`
  - Org yes, no tailnet, custom domain no: recorded `kind: 'local'`; stdout holds `reachable from this machine only`.
  - An empty org name is refused: answers `['y', '', '', '']` exit `2`, stdout holds `I need a name to continue.` three times, and `config.json` does not exist.
  - Empty answers take the defaults elsewhere: answers `['', 'Acme', '']` with a tailnet present record `intent: 'wanted'`, `name: 'Acme'` and `kind: 'tailnet'`.
  - End of input at the first prompt (`readLine` resolves `''` forever) takes the default yes, then fails on the name as above, and writes nothing.
  - Three bad hostnames (`acme`, `*.acme.com`, `203.0.113.5`) exit `2` and write nothing.
  - Rerun with an existing config and answer no: the file's bytes are unchanged.
  - Flags only: `hobby setup --org Acme --addressing domain --hostname hobby.acme.com --json` with `isTTY: false` writes the config, prints it as JSON, calls `readLine` zero times.
  - `hobby setup` with `isTTY: false` and no flags exits `2` with the "I need a terminal" line and writes nothing.
  - Bare `hobby`: the three rows of the table above. For "terminal, not fresh", create an empty `state.db` in the temp home first and assert `readLine` was never called and stdout starts with the existing help text.
  - No output line contains an emoji or an em-dash: assert against `/[\u{2014}\u{1F300}-\u{1FAFF}]/u` over all captured output.
- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement** `setup.ts`, the `Io.isTTY` field (real value in `main`'s `Io`, and add `isTTY: false` to every existing fake `Io` only where TypeScript requires it, which is a type-only change to those tests), the bare-`hobby` branch and the `setup` verb. `SetupDeps.detectTailnet` in production wraps `createTailnetDetector`.
- [ ] **Step 4: Document** `hobby setup` and bare `hobby` in the grammar spec and the site CLI reference. Run: `cd site && npm run check:cli` Expected: passes.
- [ ] **Step 5: Run `npm test`.** Expected: all pass.
- [ ] **Step 6: Commit** with message `feat(cli): the first-run setup wizard`.

### Task 7: Walk it on the bench

**Files:**
- Create: `docs/cli/research/2026-12-01-new-cli-shape-on-the-bench.md`

**Interfaces:**
- Consumes: the built branch.

- [ ] **Step 1: Build and copy.** On `arlo-workshop`, clone the repository into `~/hobby-bench/`, check out `feat/org-identity` (push is not allowed from this plan, so transfer with `git bundle` over the Conduit machine tools, or ask Uzair to push the branch), `npm install`, `npm run build`.
- [ ] **Step 2: Walk the flow** with `HOBBY_HOME=~/hobby-bench/home` and record the full transcript of each: bare `hobby` on a fresh home (through a pseudo terminal, for example `script -q /dev/null`), `hobby setup` rerun, `hobby --help`, `hobby add`, `hobby add mail` and its exit code, `hobby create org Acme` and its exit code, `hobby auth whoami`, `hobby setup --no-org --json` on a second fresh home, and bare `hobby` piped (`hobby </dev/null | cat`) with its exit code.
- [ ] **Step 3: Check against the spec's done-means item 9** (every stub says it is not built and exits non-zero) and Review Focus items 1 and 2. Record pass or fail for each.
- [ ] **Step 4: Write the research note:** status `NOTES`, hardware stated, the transcripts, and anything that read wrong in the friendly neighbour voice, quoted, for Uzair to react to.
- [ ] **Step 5: Commit** with message `docs: the new CLI shape walked on the bench`.

---

## After this plan

Write the plan for Phases B to E from the spec and from `docs/identity/research/2026-12-01-better-auth-gate.md`. If the gate stopped at Task 2 Step 5, that plan waits for Uzair.

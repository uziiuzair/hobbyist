# The new command shape

Status: RATIFIED
Date:   2026-12-01

The first phase of the CLI described in
`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`,
section 8. New commands arrive beside the existing ones. **No existing command
changes its behaviour, its output or its exit code**, and that is tested
(`packages/cli/test/new-grammar.test.ts`).

## What is real and what is planned

| Command | State | Where |
|---|---|---|
| `hobby create project <name>` | Real. `hobby new` by another name | `case 'create'` in `run`, `packages/cli/src/cli/main.ts`, calling `cmdNew` |
| `hobby create org [name]` | Real since 2026-12-02 (Phase C). Creates the box's one Organization, and its first admin when there is none | `cmdCreateOrg` in `packages/cli/src/cli/commands.ts`, routed in `main.ts` before the Api is built |
| `hobby init project <name>` | Planned, not built. Exit 7 | the `init` branch in `run` |
| `hobby add` | Real. Lists the planned catalogue | `cmdAdd`, `packages/cli/src/cli/commands.ts` |
| `hobby add <capability>` | Planned, not built, for `mail`, `drive`, `chat`, `meet`. Exit 7. Any other name is a usage error | `cmdAdd`, `PLANNED_CAPABILITIES` |
| `hobby auth signin <url>` | Real. `hobby login` by another name | the `auth` branch in `run`, calling `cmdLogin` |
| `hobby auth signout [url]` | Real. `hobby logout` by another name | the `auth` branch, calling `cmdLogout` |
| `hobby auth whoami` | Real. Always "the box operator" until people can sign in as themselves | `cmdAuthWhoami` |

## Rules

- **A planned command says so and fails.** It throws `NotBuiltError`
  (`commands.ts`), which `handleError` (`main.ts`) prints as two plain lines on
  stderr and turns into `EXIT_NOT_BUILT`, 7 (`exit.ts`). With `--json` it is
  the usual error envelope with the code `not_built`. It never exits 0.
- **One invocation did change, knowingly.** `hobby init` ignores positionals,
  so `hobby init project` used to run the host checks. It is now the planned
  command and exits 7. Nobody is thought to have typed it.
- **Shared verbs are split on the first word after the verb, and only that.**
  `hobby create org ...` and `hobby create project ...` are new. In
  `hobby create --project org postgres db`, `org` is a project's name and the
  command means what it always meant. The same holds for `hobby init project`.
- **No resource kind may be named `org` or `project`.** It would be
  unreachable from `hobby create`. A test fails to compile when a kind is
  added without that list being looked at.
- **`hobby --help` lists planned commands last, under `planned, not built:`.**
  They stay in the one `USAGE` table, marked by the suffix
  `(planned, not built)`, because `site/scripts/check-cli-reference.mjs` parses
  that table and the site page has to document planned verbs too, as planned.
- **Voice.** New output is written as a friendly neighbour would say it: warm,
  calm, plain sentences, Hobby is "I", the person is "you", no emoji. An error
  still says what happened, why, and what to do. `--json` output is plain.
  Existing commands keep their current wording: their output is a contract.

## `hobby setup`, the first-run wizard

Real, in `cmdSetup`, `packages/cli/src/cli/setup.ts`. Answers are stored by
`writeBoxConfig`, `packages/core/src/box-config.ts`, in `$HOBBY_HOME/config.json`.

| Typed | At a terminal, fresh install | At a terminal, not fresh | No terminal |
|---|---|---|---|
| `hobby` | The wizard | Help, exit 2, as before | Help, exit 2, as before |
| `hobby setup` | The wizard | Shows what is recorded, asks before changing it | Needs flags, otherwise exit 2 |

- **Fresh** means `HOBBY_HOME` does not exist, or exists and is empty
  (`isFreshInstall`). An install that predates the wizard has `state.db`, and
  a laptop that only ran `hobby login` has `credentials.json`, so typing
  `hobby` on either never starts it.
- **Three answers that are neither yes nor no end the wizard** the same way,
  with nothing written. Only an empty answer means "the default".
- **Nothing is written until every answer is in hand.** Three unusable answers
  to a question that needs one (the Organization's name, a hostname) end the
  wizard with exit 2 and the box untouched. An empty answer to a yes or no
  question takes the default shown in capitals.
- **Flags answer everything for unattended use:** `--no-org`, or `--org <name>`
  with `--addressing <tailnet|domain|local>`, and `--hostname` with `domain`.
- **A person is at a terminal** when `Io.isTTY` is true. It is optional and
  absent means no, so every fake `Io` written before it existed is a script.

### Recorded, not acted on

This is the part a reader must not mistake for more than it is:

- An Organization is **recorded as wanted**, with its name. None is created.
- Addressing is **recorded**. Nothing reads it back yet except `hobby setup`.
- The wizard uses a tailnet it finds. It does **not** offer to install
  Tailscale.
- For a custom domain it prints the DNS record to create, with the value
  written as "this server's public IP address". It does not detect the
  address, check the record, or issue a certificate.
- It does **not** run the host checks `hobby init` runs. The design
  (section 11.6) has setup running them. They are kept apart for now because
  those checks fail on a machine with no container runtime, and the wizard has
  to be walkable there. Joining them is owed in the next phase's plan.

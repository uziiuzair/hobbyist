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
| `hobby create org <name>` | Planned, not built. Exit 7 | same branch, `NotBuiltError` |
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

## Not here yet

`hobby setup`, the first-run wizard, is specified in the same design (section
11.6) and documented in this file when it lands.

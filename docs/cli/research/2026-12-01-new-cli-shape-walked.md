# The new CLI shape, walked in a terminal

Status: NOTES
Date:   2026-12-01

Task 7 of `docs/superpowers/plans/2026-12-01-phase-0-and-a-record-gate-and-cli-shape.md`.
The commands in `docs/cli/specs/2026-12-01-new-grammar.md`, typed for real,
with their output and exit codes.

## Where this was run, and why not on the bench

Apple M5 Pro, macOS 26.3.2, Node 24.19.0, the branch `feat/org-identity` at
the commit this file is added on top of, built with `npm run build`. A fresh
`HOBBY_HOME` per case. "In a terminal" means under a pseudo terminal
(`script -q /dev/null`), so `stdin` and `stdout` are both a tty, with the
answers typed in after a short delay.

**It was not run on the bench (`arlo-workshop`), and that is owed.** The
branch is not pushed, and the two ways tried to get it there without a push
did not work: the bench tool takes commands of at most 4000 characters, and
serving the patch over the tailnet from this machine was refused by the
session's permission rules. The bench has public `main` cloned and built at
`~/hobby-bench/hobbyist`, with Node and Bun installed, so once the branch is
pushed this walk is one `git fetch` and a rerun.

## Checked against the plan

| Check | Result |
|---|---|
| Every planned command says it is not built and exits non-zero (design, done-means 9) | Pass. `add mail`, `create org`, `init project` all exit 7 |
| Bare `hobby` in a script or pipe on a fresh box prints help and exits 2, with no prompt (Review Focus 1) | Pass. Case 4: exit 2, nothing written |
| Bare `hobby` on a box that is not fresh prints help, never the wizard (Review Focus 2) | Pass. Case 3 |
| A pasted address with a scheme, capitals and a trailing slash is stored as the bare name (Review Focus 3) | Pass. Case 1 stored `hobby.acme.com` |
| The saved file is private | Pass. `-rw-------` |
| The process exits by itself after the wizard | Pass. No case hung |

## The transcript

Tailnet names are replaced with `<machine>.<tailnet>.ts.net`. In case 1 the
first `y` appears above the greeting because it was typed before the prompt
was drawn. That is the test harness typing early, not the wizard.

```
=== 1. bare hobby, fresh home, in a terminal. typed: y, Acme, n, y, https://Hobby.Acme.com/
y
Hello, and welcome to Hobbyist.

Would you like to set up an Organization? (Y/n)
What would you like to call it?
Acme
Organizations are not built yet, so I will remember that you want one called Acme.

I found Tailscale on this machine, signed in as <machine>.<tailnet>.ts.net.
Would you like to use it? (Y/n)
n
Would you like to set up a custom domain? (Y/n)
y
Your hostname, for example hobby.acme.com:
https://Hobby.Acme.com/

Set up this DNS record at your DNS provider.

  Type  Name            Value
  A     hobby.acme.com  this server's public IP address

I cannot issue the certificate yet. That part is not built.

All set. I have saved your answers.
=== 1b. what was saved
{
  "version": 1,
  "org": {
    "intent": "wanted",
    "name": "Acme"
  },
  "addressing": {
    "kind": "domain",
    "hostname": "hobby.acme.com"
  },
  "setupAt": "<time>"
}
-rw-------
=== 2. hobby setup again, in a terminal. typed: (enter)
Here is what I have for this box:
  Organization: Acme (wanted, Organizations are not built yet)
  Address:      custom domain, hobby.acme.com

Would you like to change it? (y/N)

Nothing changed.
=== 3. bare hobby on that box again, in a terminal: first 2 lines and exit code
hobby: your postgres, your box, their convenience

=== 4. bare hobby in a pipe, fresh home
hobby: your postgres, your box, their convenience
[exit 2] files written: 0
=== 5. hobby setup --no-org --json, no terminal
{"version":1,"org":{"intent":"declined"},"addressing":null,"setupAt":"<time>"}
[exit 0]
=== 5b. hobby setup, no terminal, no flags
I need a terminal to ask you questions. Pass --no-org, or --org with --addressing, to run without one.
[exit 2]
=== 6. planned commands
$ hobby add mail
hobby add mail is not built yet. It is on the way.
When it is ready, it will add mail to your organization and sign your people in to it.
[exit 7]
$ hobby create org Acme
hobby create org is not built yet. It is on the way.
When it is ready, it will create your organization, with you as its first admin.
[exit 7]
$ hobby init project shop
hobby init project is not built yet. It is on the way.
When it is ready, it will start a project from this folder and write its hobby.json.
[exit 7]
$ hobby add mail --json
{"error":{"code":"not_built","message":"hobby add mail is not built yet","hint":"it will add mail to your organization and sign your people in to it"}}
[exit 7]
=== 7. hobby add, hobby add roundcube, hobby auth whoami
Here is what I am planning to offer. None of these is built yet.

  mail
  drive
  chat
  meet

I will let you know here when one is ready.
[exit 0]
I do not know "roundcube". What I am planning to offer is mail, drive, chat and meet.
[exit 2]
You are the box operator on this machine.
[exit 0]
=== 8. the planned section of hobby --help
planned, not built:
  hobby init project <name>                            start a project from this folder (planned, not built)
  hobby create org <name>                              an organization, with you as its first admin (planned, not built)
  hobby add <capability>                               mail, drive, chat or meet (planned, not built)
```

## Wording for Uzair to react to

The plan fixed most of the copy. These lines were not in it and were written
during the build, in the friendly neighbour voice. Say which read wrong.

- At a yes or no question, after something that is neither:
  "Please answer y or n."
- After `hobby setup` on a box that is set up, when the answer is no:
  "Nothing changed."
- When a question that needs an answer gets none three times:
  "I could not get an answer I can use, so I have not changed anything."
  then "Run hobby setup again whenever you are ready."
- After an address that is not a hostname, for example `acme`:
  "\"acme\" is not a hostname I can use: it needs at least one dot, as in hobby.acme.com."
  then "Please try again, with a name such as hobby.acme.com:"
- For a capability that is not in the catalogue:
  "I do not know \"roundcube\". What I am planning to offer is mail, drive, chat and meet."
- The summary on a rerun: "Acme (wanted, Organizations are not built yet)".

One thing that reads oddly in the transcript and is worth a decision: the
wizard says "Organizations are not built yet, so I will remember that you want
one" and then still asks how the box should be addressed. Until Organizations
exist that second question has no effect. It is asked now so the flow can be
walked, and so the answer is already there when Organizations arrive.

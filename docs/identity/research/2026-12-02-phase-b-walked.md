# Phase B walked on the bench: accounts

Status: NOTES
Date:   2026-12-02

Phase B of
`docs/superpowers/plans/2026-12-02-phases-b-to-e-accounts-org-provider-and-cli-sign-in.md`,
run end to end against a real daemon. Branch `feat/org-identity` at `d2aa86b`.

## Hardware

`arlo-workshop`: Apple silicon, 18 GB, macOS 27.2.1, Node 26.14.0. No
container runtime, which Phase B does not need. A fresh `HOBBY_HOME` under
`~/hobby-bench/wb/`, the daemon on port 17432, driven with the `hobby` CLI and
`curl`. Nothing was deleted on that machine, and no process was left running.

A browser was not used. The Studio page was fetched and its bundle built, and
that is all that is claimed about the login page here. Someone still has to
look at it.

## What was done, and what came back

| # | Step | Result |
|---|---|---|
| 1 | Set a box password with `hobby studio passwd`, start the daemon | `/v1/health` 200 |
| 2 | Make a token the old way (`POST /studio/token`) and use it | 200, project list |
| 3 | Before any admin exists: sign in by email | 401 `invalid credentials`, the same words a wrong box password gets |
| 3 | Before any admin exists: `/studio/session`, and the files in `HOBBY_HOME` | `{"authenticated":false}`. No `identity.db`, no `identity.secret` |
| 4 | `hobby auth admin create --name ... --email ... --password-stdin` | exit 0. `identity.db` and `identity.secret` created, both `-rw-------` |
| 5 | `POST /v1/identity/admins` over the network, with a valid token | 404 `unknown route` |
| 6 | Sign in by email | 200 `{"ok":true}`. Cookie `__Secure-hobby.session_token`, `HttpOnly; Secure; SameSite=Strict`, 12 hours. The same response clears the box session cookie |
| 6 | `/studio/session` with that cookie | `{"authenticated":true,"who":{"kind":"account","name":"Ada Admin",...,"isAdmin":true}}` |
| 6 | `GET /v1/projects` with that cookie | 200 |
| 6 | Sign in by email with a wrong password | 401 `invalid credentials` |
| 7 | Box password login, the token from step 2, `hobby ls` | all work, unchanged |
| 8 | Stop the daemon, start it again, sign in by email | 200. The cookie from step 6 is still a live session |

## What surprised

- **An account session survives a daemon restart, and a box password session
  does not.** Account sessions are rows in `identity.db`. Box password
  sessions are held in memory (`packages/cli/src/daemon/studio/session.ts`)
  and end when the daemon stops. The design asked for the two kinds of
  session to match (17.2). They do not on this point, and the account
  behaviour is the better one. Not changed here. Worth a decision.
- **Account sessions last 12 hours flat.** The box session has an idle
  timeout and an absolute limit. Bringing the two together is still owed.

## Not shown here

- The login page in a real browser, and `Secure` cookies over plain
  `http://127.0.0.1` in Safari, which is the browser likeliest to refuse them.
- Anything behind the front door (Caddy), since the bench has no container
  runtime.
- The interactive form of `hobby auth admin create`. It is covered by tests
  with a fake terminal, not by this walk.

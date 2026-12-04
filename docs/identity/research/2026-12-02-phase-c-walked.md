# Phase C walked on the bench: the org, people and roles

Status: NOTES
Date:   2026-12-02

Phase C of
`docs/superpowers/plans/2026-12-02-phases-b-to-e-accounts-org-provider-and-cli-sign-in.md`,
run end to end against a real daemon. Branch `feat/org-identity` at `669d496`.

## Hardware

`arlo-workshop`: Apple silicon, 18 GB, macOS 27.2.1, Node 26.14.0. No
container runtime. A fresh `HOBBY_HOME` under `~/hobby-bench/wc/`, the daemon
on port 17432, driven with the `hobby` CLI and `curl`. Nothing was deleted on
that machine, and no process was left running.

The screens were looked at separately, in Chrome, against a daemon on a
development Mac (macOS 26.3.2, Node 24.19.0): the email sign-in page, the
People screen, adding a person, the one-time link, and the set-password page.
Not on the bench, and not in Safari.

## What was done, and what came back

| # | Step | Result |
|---|---|---|
| 1 | On a box with no Organization, `hobby add mail` | "This box has no Organization yet, and apps need one. Run hobby create org to make one." Exit 7 |
| 2 | `hobby create org "Acme Widgets"`, with the admin's details as flags | Made the admin, then the Organization. Exit 0 |
| 3 | `hobby create org Other` | "this box already has an Organization, Acme Widgets". Exit 4 |
| 4 | `hobby add mail` again | "hobby add mail is not built yet." Exit 7 |
| 5 | The admin signs in and adds Sam and Dana | 201 each, with a one-time link |
| 5 | Each sets a password from their link | 200. Sam's link used a second time: 401 |
| 6 | The admin gives CLI access to Sam only | 200 |
| 6 | Sam: projects, people, version | 200, 403, 403 |
| 6 | Dana: projects, health | 403, 200 |
| 6 | Dana: `/studio/session` | signed in, `role: member`, `org: Acme Widgets` |
| 7 | The admin switches Sam's CLI access off. Sam's next request, same cookie | 403 |
| 8 | Over the network: create an org with a box token, create an admin as an admin | 404, 404 |
| 9 | The old token, the box password login, `hobby ls` | all work, unchanged |
| 10 | `hobby auth admin passwd` for the admin | The old session is ended (401). The new password signs in |
| 11 | Make Dana an admin over the network, as an admin | 404 |
| 11 | `hobby auth admin make`, then `unmake`, for Dana, on the box | Both exit 0, and sign Dana out |
| 11 | `hobby auth admin unmake` for the only admin | Refused. Exit 4 |

## Reviews, the same day

Two independent reviews were run on Phase C's security-critical code before
this walk, and the walk above is of the code after their fixes.

**The gate.** Nobody got past it by path, method or query: a member, a
developer, a stranger and an account in no org were each tried against odd
spellings, encodings, repeated query parameters and other methods. What the
review did find, all fixed:

- One admin could take over another: unmake them, reset their password with
  a link, redeem it, make them an admin again. And a box token could make an
  admin over the network, which would outlive the token. **Who is an admin is
  now decided on the box only**, with `hobby auth admin make` and `unmake`.
  This goes against the People screen in section 10.5 of the design and
  follows section 17.2, which the design says overrides. It is Uzair's to
  confirm.
- A developer could pin a project awake by creating it that way.
- Setting a password from a link answered differently on a box with accounts
  and one without, a link's single use was not atomic, and a good link
  cleared the backoff a source had earned.
- People routes worked on a box with accounts and no Organization, so CLI
  access granted there would have switched itself on when one was made.
- A request reaching the control plane with no caller attached is taken for
  the unix socket. The network listener now attaches one before anything
  else.

## What surprised

- **A developer cannot deploy anything that has to be built on the box.** The
  design forbids a developer naming a folder on the server, and a folder on
  the server is the only way to hand the daemon code today. A developer can
  deploy an app from an image. Uploading code from another machine is the
  missing piece, and it is not in Phases D or E as planned.
- **One-time links are built on a loopback address** on a box with no
  hostname configured, which is no use to a person on another machine. Found
  by using the screen. Studio now shows the link on the address the admin's
  browser is on. The real fix is the stored box address of Phase D.
- **A member has nowhere to go.** They can sign in and are told there is
  nothing for them to open yet. That is honest, and it is the whole of what a
  member gets until apps exist.

## Not shown here

- Anything in Safari, or behind the front door (Caddy).
- The CLI as a person: `hobby` commands still act as the box owner. A person
  with CLI access uses Studio. Signing the CLI in as a person is Phase E.
- A developer redeploying an existing app from a folder: refused in a
  reviewer's run by hand, not covered by a test here.

## Changed on 2026-12-04

Uzair's decision: admins are managed by admins, in Studio, not from a shell.
A company cannot be asked to find one to promote or offboard an admin. So the
"on the box only" rule above, and step 11's 404, no longer hold:

- An admin makes, unmakes and removes admins on the People screen.
- The box password and tokens made with it still cannot, over the network: a
  leaked one must not be able to make an admin that outlives it.
- The takeover the review found is closed another way. An admin's password is
  never reset by link, a link never sets one, and someone just unmade as an
  admin cannot be reset by link for a day.
- `hobby auth admin make` and `unmake` stay, for when no admin can sign in.

Not walked on the bench again after this change. Covered by tests through the
real gate (`packages/cli/test/authorize.test.ts`).

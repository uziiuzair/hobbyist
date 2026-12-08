# Permissions, roles and scope: walked

Status: NOTES
Date:   2026-12-04

The plan in
`docs/superpowers/plans/2026-12-04-permissions-roles-and-scope.md`, run end
to end against a real daemon. Branch `feat/org-identity`.

## Hardware, and where it was not run

A development Mac: Apple M5 Pro, macOS 26.3.2, Node 24.19.0. A fresh
`HOBBY_HOME`, the daemon on port 17532, driven with the `hobby` CLI and
`curl`. The Studio screens (the Access dialog, the History dialog, the
People list) were looked at in Chrome against the same kind of daemon.

**Not on the bench.** `arlo-workshop` had a daemon already running, and one
box runs one daemon by design, so a second one for this walk was refused.
The bench has the build, and its running daemon was restarted onto it.

## What was done, and what came back

| # | Step | Result |
|---|---|---|
| 1 | Sam, just added, asks for the project list and for his own access | 403. "No apps yet" |
| 2 | The admin makes Sam a developer on `shop` only, without secrets | 200. "Developer, 1 project, no secrets" |
| 2 | Sam's project list | `shop` only |
| 2 | Sam asks for `blog`, which is not his | 404 `no project named blog` |
| 2 | Sam asks for `nosuch`, which does not exist | 404 `no project named nosuch`: the same answer |
| 2 | Sam ejects `shop`, which hands back credentials | 403 |
| 2 | Sam makes a project | 403 |
| 2 | Sam branches `shop` to the name `blog` | 409: the name is taken. This is the one thing a list does not hide |
| 3 | The admin lets Sam make projects. He makes `mine` | 201, and his list is now `shop` and `mine` |
| 4 | The admin makes Sam a viewer on all projects | "Viewer, all projects". He lists all three |
| 4 | As a viewer: delete `shop`, branch it, make a project | 403, 403, 403 |
| 5 | Sam sets his own access, and reads the record of changes | 403, 403 |
| 5 | Sam reads his own access | 200 "Viewer, all projects" |
| 6 | The admin reads the record | Each change, newest first, with who, whom, before and after |

## The independent review, the same day

A fresh reviewer went over the gate before the Studio screens were built on
it, sending real requests through it. The gate itself held against every
path, method, encoding and caller tried. The holes were all of one kind: **a
handler reaching a second project the gate never checked.**

| Found | Now |
|---|---|
| Resetting a branch copied its parent's data, and could pause the parent, for someone who could not see the parent | Refused |
| A snapshot was matched to a project by name, so whoever next took a deleted project's name got its snapshots | A snapshot carries its project's id and is matched on that. Older ones belong to nobody's list |
| An app or worker could be bound by id to a database in another project, and handed its connection string | A binding is to the same project only |
| Setting env values needed only the permission to read secrets, and worked with running code off | Needs `app.deploy` |
| Two changes to one person's access at the same moment could undo each other | Writes are one at a time per person |
| The old CLI access switch could write an assignment onto an admin, and someone unmade as an admin returned to whatever was stored before | Refused, and an unmade admin is a member |

A test now walks the route table and, for every route about a project,
checks that one that is not the caller's answers exactly as one that does
not exist. A new route with the wrong check fails the build.

## What surprised

- **A change the short description did not show left no row in the record.**
  Letting someone make projects reads the same in the People list before and
  after. Found on this walk. The record now uses a fuller description and
  compares everything.
- **A project name being taken is visible** to someone who may create or
  branch, whether or not the project is in their list. Names are unique
  across the box, so this cannot be hidden without names per person. Said in
  the design and on the route permissions page.
- **Snapshots outlive their project and are filed by name.** That was true
  before permissions, and harmless when everyone could see everything.

## Not shown here

- Anything with a real container runtime: a real deploy, a real reset
  copying real data, a database binding reaching a real container. The
  refusals are before any of that runs.
- Safari, and anything behind the front door.
- The CLI as a person. A developer or a viewer uses Studio. The CLI still
  acts as the box owner until Phase E.

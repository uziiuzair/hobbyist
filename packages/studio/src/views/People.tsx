/**
 * People
 *
 * The people in this box's Organization, and what an admin may do to them
 * (ADR 0026): add, make or unmake an admin, give or take CLI access, reset a
 * password, remove. Admins and the box owner only. The daemon refuses the
 * routes behind every button here to anyone else, whatever this page shows.
 *
 * Four sentences on this page are not decoration and should not be softened:
 * what CLI access really is, that a link works once, that removing someone
 * does not un-show them what they saw, and that no mail is sent.
 */

import { useCallback, useEffect, useState, type SubmitEvent } from "react";
import * as api from "../api.js";
import { Page } from "../components/reusable/page.js";
import { Table, type Column } from "../components/reusable/table.js";
import { Button } from "../components/reusable/button.js";
import { Badge } from "../components/reusable/badge.js";
import { CopyCode } from "../components/reusable/copy-code.js";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// A link an admin was just handed, and who it is for. Shown once: it is in
// the daemon's answer and nowhere else, so leaving this page loses it and
// the way back is to reset that person's password.
interface FreshLink {
  name: string;
  link: api.OneTimeLink;
}

// What is about to happen, waiting for a yes. One at a time.
type Pending =
  | { kind: "cli-on"; person: api.Person }
  | { kind: "remove"; person: api.Person }
  | { kind: "reset"; person: api.Person }
  | { kind: "make-admin"; person: api.Person }
  | { kind: "unmake-admin"; person: api.Person };

function roleWord(role: api.Role): string {
  if (role === "admin") return "Admin";
  if (role === "developer") return "Developer";
  return "Member";
}

export function People({
  who,
  org,
}: {
  who: api.Who | undefined;
  org: { name: string } | null | undefined;
}) {
  const [people, setPeople] = useState<api.Person[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [fresh, setFresh] = useState<FreshLink | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);

  const [name, setName] = useState<string>("");
  const [email, setEmail] = useState<string>("");

  const hasOrg = org !== null && org !== undefined;

  const load = useCallback(() => {
    api
      .listPeople()
      .then((result) => {
        setPeople(result.people);
        setError(null);
      })
      .catch((err: unknown) => {
        setPeople([]);
        setError(message(err));
      });
  }, []);

  useEffect(() => {
    if (hasOrg) load();
  }, [hasOrg, load]);

  // Runs one change, then reads the list again: the daemon is the only thing
  // that knows what a person is now.
  async function act(change: () => Promise<FreshLink | null>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const link = await change();
      if (link !== null) setFresh(link);
      setPending(null);
      load();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  function handleAdd(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (name.trim() === "" || email.trim() === "") return;
    void act(async () => {
      const added = await api.addPerson(name.trim(), email.trim());
      setName("");
      setEmail("");
      return { name: added.person.name, link: added.link };
    });
  }

  if (!hasOrg) {
    return (
      <Page
        title="People"
        description="The people in this box's Organization."
      >
        <div className="border-line bg-surface rounded-card border p-5">
          <p className="text-ink text-sm font-medium">
            This box has no Organization yet.
          </p>
          <p className="text-ink-2 mt-2 text-sm leading-relaxed">
            Until it does there is nobody to add: it is a box for your own
            projects. To give it one, run <CopyCode>hobby create org</CopyCode>{" "}
            in a shell on the box.
          </p>
        </div>
      </Page>
    );
  }

  const myEmail = who?.kind === "account" ? who.email : null;
  const manageAdmins = api.mayManageAdmins(who);

  const columns: Column<api.Person>[] = [
    {
      key: "name",
      header: "Name",
      cell: (person) => (
        <span className="text-ink">
          {person.name}
          {person.email === myEmail && (
            <span className="text-ink-3"> (you)</span>
          )}
        </span>
      ),
    },
    { key: "email", header: "Email", cell: (person) => person.email },
    {
      key: "role",
      header: "Role",
      cell: (person) => (
        <span className="flex items-center gap-2">
          {roleWord(person.role)}
          {!person.hasPassword && <Badge tone="soon">No password yet</Badge>}
        </span>
      ),
    },
    {
      key: "access",
      header: "Access",
      cell: (person) => api.accessLabel(person),
    },
    {
      key: "actions",
      header: "",
      className: "text-right whitespace-nowrap",
      cell: (person) => (
        <span className="flex items-center justify-end gap-1.5">
          {person.role === "member" && (
            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={busy}
              onClick={() => setPending({ kind: "cli-on", person })}
            >
              Give CLI access
            </Button>
          )}
          {person.role === "developer" && (
            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await api.setPersonCliAccess(person.id, false);
                  return null;
                })
              }
            >
              Take CLI access away
            </Button>
          )}
          {person.role !== "admin" && (
            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={busy}
              onClick={() => setPending({ kind: "reset", person })}
            >
              {person.hasPassword ? "Reset password" : "New link"}
            </Button>
          )}
          {person.role !== "admin" && manageAdmins && (
            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={busy || !person.hasPassword}
              onClick={() => setPending({ kind: "make-admin", person })}
            >
              Make admin
            </Button>
          )}
          {person.role === "admin" && manageAdmins && (
            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={busy}
              onClick={() => setPending({ kind: "unmake-admin", person })}
            >
              Unmake admin
            </Button>
          )}
          {person.role === "admin" && !manageAdmins && (
            <span className="text-ink-3 text-xs">
              Sign in as an admin to change
            </span>
          )}
          {(person.role !== "admin" || manageAdmins) && (
            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={busy}
              onClick={() => setPending({ kind: "remove", person })}
            >
              Remove
            </Button>
          )}
        </span>
      ),
    },
  ];

  return (
    <Page
      title="People"
      description={`The people in ${org.name}, and what each of them can reach on this box.`}
    >
      {error !== null && <div className="notice notice-danger">{error}</div>}

      {fresh !== null && (
        <div className="border-line bg-surface rounded-card flex flex-col gap-3 border p-5">
          <p className="text-ink text-sm font-medium">
            Give this link to {fresh.name}. It works once and expires in 24
            hours.
          </p>
          <CopyCode>
            {api.linkOnThisOrigin(fresh.link.url, window.location.origin)}
          </CopyCode>
          <p className="text-ink-2 text-sm leading-relaxed">
            I do not send mail, so it is yours to pass on, however you like.
            This is the only time I will show it. If it is lost, make a new
            one from the list below.
          </p>
          <div>
            <Button
              type="button"
              variant="ghost"
              size="small"
              onClick={() => setFresh(null)}
            >
              Done
            </Button>
          </div>
        </div>
      )}

      {pending !== null && (
        <div className="border-line bg-surface rounded-card flex flex-col gap-3 border p-5">
          {pending.kind === "cli-on" && (
            <>
              <p className="text-ink text-sm font-medium">
                {pending.person.name} will be able to run code on this server.
              </p>
              <p className="text-ink-2 text-sm leading-relaxed">
                CLI access means deploying apps, running SQL as a database
                superuser, and reading every project's connection strings and
                env values. It is trust in the person, not a fence around
                them. You can take it away again, and that takes effect on
                their next request.
              </p>
            </>
          )}
          {pending.kind === "remove" && (
            <>
              <p className="text-ink text-sm font-medium">
                Remove {pending.person.name}?
              </p>
              <p className="text-ink-2 text-sm leading-relaxed">
                They are signed out now and cannot sign in again. This does
                not change anything {pending.person.name} has already seen,
                such as database passwords. Rotate those if you need to.
              </p>
            </>
          )}
          {pending.kind === "reset" && (
            <>
              <p className="text-ink text-sm font-medium">
                {pending.person.hasPassword
                  ? `Reset ${pending.person.name}'s password?`
                  : `Make a new link for ${pending.person.name}?`}
              </p>
              <p className="text-ink-2 text-sm leading-relaxed">
                {pending.person.hasPassword
                  ? "Their current password stops working and they are signed out now. You get a link for them to choose a new one."
                  : "The link you made before stops working. You get a new one to pass on."}
              </p>
            </>
          )}
          {pending.kind === "make-admin" && (
            <>
              <p className="text-ink text-sm font-medium">
                Make {pending.person.name} an admin?
              </p>
              <p className="text-ink-2 text-sm leading-relaxed">
                An admin can do everything on this box that you can, including
                adding and removing people and admins. They are signed out so
                it takes effect, and sign in again as an admin.
              </p>
            </>
          )}
          {pending.kind === "unmake-admin" && (
            <>
              <p className="text-ink text-sm font-medium">
                Take admin away from {pending.person.name}?
              </p>
              <p className="text-ink-2 text-sm leading-relaxed">
                They are signed out now and become a member, with no CLI
                access. Their password cannot be reset by link for a day after
                this. The last admin cannot be unmade.
              </p>
            </>
          )}
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant={pending.kind === "remove" ? "danger" : "primary"}
              size="small"
              disabled={busy}
              onClick={() => {
                const { kind, person } = pending;
                void act(async () => {
                  if (kind === "cli-on") {
                    await api.setPersonCliAccess(person.id, true);
                    return null;
                  }
                  if (kind === "remove") {
                    await api.removePerson(person.id);
                    return null;
                  }
                  if (kind === "make-admin" || kind === "unmake-admin") {
                    await api.setPersonAdmin(person.id, kind === "make-admin");
                    return null;
                  }
                  const reset = await api.resetPersonPassword(person.id);
                  return { name: person.name, link: reset.link };
                });
              }}
            >
              {pending.kind === "cli-on" && "Give CLI access"}
              {pending.kind === "remove" && "Remove"}
              {pending.kind === "reset" && "Yes, make the link"}
              {pending.kind === "make-admin" && "Make admin"}
              {pending.kind === "unmake-admin" && "Unmake admin"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="small"
              disabled={busy}
              onClick={() => setPending(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      <Table
        columns={columns}
        rows={people ?? []}
        rowKey={(person) => person.id}
        empty={
          <span className="text-ink-3 text-sm">
            {people === null ? "Loading" : "Nobody yet."}
          </span>
        }
      />

      <form
        className="border-line bg-surface rounded-card flex flex-col gap-3 border p-5"
        onSubmit={handleAdd}
      >
        <p className="text-ink text-sm font-medium">Add a person</p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="field">
            <label htmlFor="person-name">Name</label>
            <input
              id="person-name"
              className="input"
              autoComplete="off"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="person-email">Email</label>
            <input
              id="person-email"
              className="input"
              type="email"
              autoComplete="off"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || name.trim() === "" || email.trim() === ""}
          >
            Add person
          </Button>
        </div>
        <p className="text-ink-3 text-xs leading-normal">
          They start as a member, with no password. You get a link for them to
          choose one. An admin's own password is never reset from here: that
          is done on the box, with <CopyCode>hobby auth admin passwd</CopyCode>
          .
        </p>
      </form>
    </Page>
  );
}

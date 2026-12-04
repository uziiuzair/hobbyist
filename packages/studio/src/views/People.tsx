/**
 * People
 *
 * The people in this box's Organization, and what an admin may do to them
 * (ADR 0026): add, make or unmake an admin, give or take CLI access, reset a
 * password, remove. Admins and the box owner only. The daemon refuses the
 * routes behind every action here to anyone else, whatever this page shows.
 *
 * Every action is a modal, per DESIGN.md ("Forms live in modals, always"):
 * the page itself is a list and one button. Each row has an actions menu,
 * each action asks first in a dialog of its own, and removing someone is a
 * danger dialog that wants their email typed, the way deleting a project
 * wants its name.
 *
 * Four sentences here are not decoration and should not be softened: what
 * CLI access really is, that a link works once, that removing someone does
 * not un-show them what they saw, and that no mail is sent.
 */

import {
  useCallback,
  useEffect,
  useState,
  type ReactNode,
  type SubmitEvent,
} from "react";
import { Menu, MenuButton, MenuItem, MenuItems } from "@headlessui/react";
import * as api from "../api.js";
import { cn } from "../utils/cn.js";
import { Modal } from "../components/Modal.js";
import { Page } from "../components/reusable/page.js";
import { Table, type Column } from "../components/reusable/table.js";
import { Button } from "../components/reusable/button.js";
import { Badge } from "../components/reusable/badge.js";
import { CopyCode } from "../components/reusable/copy-code.js";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// A link an admin was just handed, and who it is for. Shown once: it is in
// the daemon's answer and nowhere else, so closing the dialog loses it and
// the way back is to make a new one for that person.
interface FreshLink {
  name: string;
  link: api.OneTimeLink;
}

type ActionKind =
  | "cli-on"
  | "cli-off"
  | "make-admin"
  | "unmake-admin"
  | "reset"
  | "remove";

interface PendingAction {
  kind: ActionKind;
  person: api.Person;
}

function roleWord(role: api.Role): string {
  if (role === "admin") return "Admin";
  if (role === "developer") return "Developer";
  return "Member";
}

// What each action's dialog says. One place, so the words that matter can be
// read together and none of them drifts.
function describeAction(action: PendingAction): {
  title: string;
  body: ReactNode;
  confirm: string;
  busy: string;
  danger: boolean;
} {
  const { person } = action;
  switch (action.kind) {
    case "cli-on":
      return {
        title: `Give ${person.name} CLI access`,
        body: (
          <>
            <p className="text-ink text-sm font-medium">
              {person.name} will be able to run code on this server.
            </p>
            <p className="text-ink-2 mt-2 text-sm leading-relaxed">
              CLI access means deploying apps, running SQL as a database
              superuser, and reading every project's connection strings and
              env values. It is trust in the person, not a fence around them.
              You can take it away again, and that takes effect on their next
              request.
            </p>
          </>
        ),
        confirm: "Give CLI access",
        busy: "Giving access",
        danger: false,
      };
    case "cli-off":
      return {
        title: `Take CLI access away from ${person.name}`,
        body: (
          <p className="text-ink-2 text-sm leading-relaxed">
            Their next request to the command line or Studio is refused. They
            stay signed in, as a member. This does not change anything{" "}
            {person.name} has already seen, such as database passwords. Rotate
            those if you need to.
          </p>
        ),
        confirm: "Take access away",
        busy: "Taking access away",
        danger: false,
      };
    case "make-admin":
      return {
        title: `Make ${person.name} an admin`,
        body: (
          <p className="text-ink-2 text-sm leading-relaxed">
            An admin can do everything on this box that you can, including
            adding and removing people and admins. They are signed out so it
            takes effect, and sign in again as an admin.
          </p>
        ),
        confirm: "Make admin",
        busy: "Making admin",
        danger: false,
      };
    case "unmake-admin":
      return {
        title: `Take admin away from ${person.name}`,
        body: (
          <p className="text-ink-2 text-sm leading-relaxed">
            They are signed out now and become a member, with no CLI access.
            Their password cannot be reset by link for a day after this. The
            last admin cannot be unmade.
          </p>
        ),
        confirm: "Unmake admin",
        busy: "Unmaking admin",
        danger: false,
      };
    case "reset":
      return person.hasPassword
        ? {
            title: `Reset ${person.name}'s password`,
            body: (
              <p className="text-ink-2 text-sm leading-relaxed">
                Their current password stops working and they are signed out
                now. You get a link for them to choose a new one. I do not
                send mail, so the link is yours to pass on.
              </p>
            ),
            confirm: "Reset password",
            busy: "Resetting",
            danger: false,
          }
        : {
            title: `Make a new link for ${person.name}`,
            body: (
              <p className="text-ink-2 text-sm leading-relaxed">
                The link you made before stops working. You get a new one to
                pass on.
              </p>
            ),
            confirm: "Make new link",
            busy: "Making link",
            danger: false,
          };
    case "remove":
      return {
        title: `Remove ${person.name}`,
        body: (
          <p className="text-ink-2 text-sm leading-relaxed">
            They are signed out now and cannot sign in again. This does not
            change anything {person.name} has already seen, such as database
            passwords. Rotate those if you need to. It cannot be undone:
            adding them again makes a new person.
          </p>
        ),
        confirm: "Remove person",
        busy: "Removing",
        danger: true,
      };
  }
}

async function runAction(action: PendingAction): Promise<FreshLink | null> {
  const { kind, person } = action;
  if (kind === "cli-on" || kind === "cli-off") {
    await api.setPersonCliAccess(person.id, kind === "cli-on");
    return null;
  }
  if (kind === "make-admin" || kind === "unmake-admin") {
    await api.setPersonAdmin(person.id, kind === "make-admin");
    return null;
  }
  if (kind === "remove") {
    await api.removePerson(person.id);
    return null;
  }
  const reset = await api.resetPersonPassword(person.id);
  return { name: person.name, link: reset.link };
}

// One dialog for every action on a person. Removing asks for their email to
// be typed, the way deleting a project asks for its name.
function ActionModal({
  action,
  onClose,
  onDone,
}: {
  action: PendingAction;
  onClose: () => void;
  onDone: (link: FreshLink | null) => void;
}) {
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState<string>("");

  const text = describeAction(action);
  const needsTyping = action.kind === "remove";
  const ready = !busy && (!needsTyping || typed.trim() === action.person.email);

  function confirm(): void {
    if (!ready) return;
    setBusy(true);
    setError(null);
    runAction(action)
      .then((link) => onDone(link))
      .catch((err: unknown) => {
        setError(message(err));
        setBusy(false);
      });
  }

  return (
    <Modal
      title={text.title}
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <Button
            type="button"
            size="small"
            variant="ghost"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="small"
            variant={text.danger ? "danger" : "primary"}
            disabled={!ready}
            onClick={confirm}
          >
            {busy && <span className="spinner" />}
            {busy ? text.busy : text.confirm}
          </Button>
        </>
      }
    >
      {text.body}
      {needsTyping && (
        <div className="field" style={{ marginTop: 14 }}>
          <label htmlFor="confirm-remove">
            Type <span className="mono">{action.person.email}</span> to confirm
          </label>
          <input
            id="confirm-remove"
            className="input mono"
            value={typed}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
      )}
      {error !== null && (
        <div className="notice notice-danger" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

function AddPersonModal({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: (link: FreshLink) => void;
}) {
  const [name, setName] = useState<string>("");
  const [email, setEmail] = useState<string>("");
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const ready = !busy && name.trim() !== "" && email.trim() !== "";

  function handleSubmit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    api
      .addPerson(name.trim(), email.trim())
      .then((added) => onAdded({ name: added.person.name, link: added.link }))
      .catch((err: unknown) => {
        setError(message(err));
        setBusy(false);
      });
  }

  return (
    <Modal
      title="Add a person"
      description="They start as a member, with no password. You get a link for them to choose one."
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <Button
            type="button"
            size="small"
            variant="ghost"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form="add-person-form"
            size="small"
            variant="primary"
            disabled={!ready}
          >
            {busy && <span className="spinner" />}
            {busy ? "Adding" : "Add person"}
          </Button>
        </>
      }
    >
      <form id="add-person-form" onSubmit={handleSubmit}>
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
            spellCheck={false}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        {error !== null && (
          <div className="notice notice-danger" style={{ marginTop: 12 }}>
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

// The one time a link is shown. It closes only on its own button, not on
// Escape or a stray click on the scrim: losing it by accident means making
// another. The link is long and has no spaces, so it gets a box that wraps
// and a button that copies it, not the one-line treatment a command gets.
function LinkModal({
  fresh,
  onClose,
}: {
  fresh: FreshLink;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<boolean>(false);
  const url = api.linkOnThisOrigin(fresh.link.url, window.location.origin);

  function copy(): void {
    void navigator.clipboard.writeText(url).then(() => setCopied(true));
  }

  return (
    <Modal
      title={`A link for ${fresh.name}`}
      description={`Give this link to ${fresh.name}. It works once and expires in 24 hours.`}
      onClose={() => undefined}
      footer={
        <>
          <Button
            type="button"
            size="small"
            variant="ghost"
            onClick={onClose}
            data-autofocus="false"
          >
            {copied ? "Done" : "Close without copying"}
          </Button>
          <Button type="button" size="small" variant="primary" onClick={copy}>
            {copied ? "Copied" : "Copy link"}
          </Button>
        </>
      }
    >
      <div
        className="mono bg-surface-2 text-ink-2 border-line rounded-md border px-3 py-2 text-xs leading-relaxed break-all select-all"
        data-testid="one-time-link"
      >
        {url}
      </div>
      <p className="text-ink-2 mt-3 text-sm leading-relaxed">
        I do not send mail, so it is yours to pass on, however you like. This
        is the only time I will show it. If it is lost, make a new one from
        that person's actions.
      </p>
    </Modal>
  );
}

interface MenuEntry {
  kind: ActionKind;
  label: string;
  danger?: boolean;
  // Why it cannot be chosen, when it cannot. Shown in place of the label's
  // hint, so a greyed row explains itself.
  disabled?: string;
}

function entriesFor(person: api.Person, manageAdmins: boolean): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (person.role === "member") {
    entries.push({ kind: "cli-on", label: "Give CLI access" });
  }
  if (person.role === "developer") {
    entries.push({ kind: "cli-off", label: "Take CLI access away" });
  }
  if (person.role !== "admin") {
    entries.push({
      kind: "reset",
      label: person.hasPassword ? "Reset password" : "Make a new link",
    });
  }
  if (manageAdmins && person.role !== "admin") {
    entries.push({
      kind: "make-admin",
      label: "Make admin",
      disabled: person.hasPassword ? undefined : "Needs a password first",
    });
  }
  if (manageAdmins && person.role === "admin") {
    entries.push({ kind: "unmake-admin", label: "Unmake admin" });
  }
  if (person.role !== "admin" || manageAdmins) {
    entries.push({ kind: "remove", label: "Remove", danger: true });
  }
  return entries;
}

function ActionsMenu({
  person,
  entries,
  onPick,
}: {
  person: api.Person;
  entries: MenuEntry[];
  onPick: (kind: ActionKind) => void;
}) {
  if (entries.length === 0) {
    return (
      <span className="text-ink-3 text-xs">Sign in as an admin to change</span>
    );
  }
  return (
    <Menu>
      <MenuButton
        aria-label={`Actions for ${person.name}`}
        className={cn(
          // A bare <button> keeps the browser's own grey face and system
          // font unless told otherwise, so both are set here.
          "inline-flex items-center rounded-sm border border-transparent px-2 py-1",
          "bg-transparent font-sans text-ink-2 cursor-pointer text-xs",
          "hover:bg-surface-2 hover:text-ink data-open:bg-surface-2 data-open:text-ink",
          "focus:outline-none data-focus:border-line-strong",
        )}
      >
        Actions
      </MenuButton>
      <MenuItems
        transition
        anchor="bottom end"
        className={cn(
          // The same floating treatment the Select menu uses, so every
          // popover in the interface is one thing.
          "z-40 min-w-48 rounded-card border border-line-strong bg-surface-2/90 p-1",
          "backdrop-blur-[20px] shadow-[var(--shadow-pop)]",
          "[--anchor-gap:6px] focus:outline-none",
          "origin-top transition duration-100 ease-out",
          "data-closed:scale-95 data-closed:opacity-0",
        )}
      >
        {entries.map((entry) => (
          <MenuItem key={entry.kind} disabled={entry.disabled !== undefined}>
            <button
              type="button"
              onClick={() => onPick(entry.kind)}
              className={cn(
                "flex w-full flex-col items-start rounded-sm px-2.5 py-1.5 text-left",
                "border-0 bg-transparent font-sans",
                "cursor-pointer text-sm select-none focus:outline-none",
                entry.danger === true ? "text-danger" : "text-ink-2",
                "data-focus:bg-surface-3",
                entry.danger === true ? "" : "data-focus:text-ink",
                "data-disabled:cursor-not-allowed data-disabled:opacity-50",
              )}
            >
              <span>{entry.label}</span>
              {entry.disabled !== undefined && (
                <span className="text-ink-3 text-xs">{entry.disabled}</span>
              )}
            </button>
          </MenuItem>
        ))}
      </MenuItems>
    </Menu>
  );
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
  const [adding, setAdding] = useState<boolean>(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [fresh, setFresh] = useState<FreshLink | null>(null);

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
      header: <span className="sr-only">Actions</span>,
      className: "text-right whitespace-nowrap",
      cell: (person) => (
        <ActionsMenu
          person={person}
          entries={entriesFor(person, manageAdmins)}
          onPick={(kind) => setPending({ kind, person })}
        />
      ),
    },
  ];

  return (
    <Page
      title="People"
      description={`The people in ${org.name}, and what each of them can reach on this box.`}
      actions={
        <Button type="button" variant="primary" onClick={() => setAdding(true)}>
          Add person
        </Button>
      }
    >
      {error !== null && <div className="notice notice-danger">{error}</div>}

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

      <p className="text-ink-3 text-xs leading-normal">
        An admin's own password is never reset from here. That is done on the
        box, with <CopyCode>hobby auth admin passwd</CopyCode>.
      </p>

      {adding && (
        <AddPersonModal
          onClose={() => setAdding(false)}
          onAdded={(link) => {
            setAdding(false);
            setFresh(link);
            load();
          }}
        />
      )}

      {pending !== null && (
        <ActionModal
          action={pending}
          onClose={() => setPending(null)}
          onDone={(link) => {
            setPending(null);
            if (link !== null) setFresh(link);
            load();
          }}
        />
      )}

      {fresh !== null && (
        <LinkModal fresh={fresh} onClose={() => setFresh(null)} />
      )}
    </Page>
  );
}

/**
 * Change a person's access
 *
 * The dialog behind "Change access" on the People screen. An admin picks a
 * role template, which projects, and for a developer whether secrets and
 * running code are included. Underneath, every permission the choice gives
 * is listed in words before anything is saved.
 *
 * That list comes from the daemon (POST /v1/people/access/preview), not from
 * a copy of the catalogue kept here: there is one definition of what a role
 * holds, and this page only shows it.
 *
 * The one sentence that must not be softened is the one about trust. A
 * permission that runs code or hands over a credential cannot be contained
 * by a project list, so whoever holds one is trusted with the box. The
 * dialog says so whenever the choice includes one.
 */

import { useEffect, useState } from "react";
import type { Project } from "@hobby.sh/core";
import * as api from "../api.js";
import { Modal } from "../components/Modal.js";
import { Button } from "../components/reusable/button.js";
import { Badge } from "../components/reusable/badge.js";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const ROLES: Array<{
  role: api.Assignment["role"];
  label: string;
  says: string;
}> = [
  {
    role: "developer",
    label: "Developer",
    says: "Works on projects: creates and manages what is in them.",
  },
  {
    role: "viewer",
    label: "Viewer",
    says: "Reads projects and changes nothing. No secrets, no code.",
  },
  {
    role: "member",
    label: "Member",
    says: "Nothing in Studio or the command line. Opens the apps they are given.",
  },
];

export function AccessModal({
  person,
  onClose,
  onSaved,
}: {
  person: api.Person;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [assignment, setAssignment] = useState<api.Assignment>(
    person.assignment ?? api.defaultsFor("member"),
  );
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [preview, setPreview] = useState<api.AccessAnswer | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .listProjects()
      .then((result) => setProjects(result.projects))
      .catch(() => setProjects([]));
  }, []);

  // What this choice would give, asked again whenever the choice changes.
  // A stale answer is dropped, so the list never shows an earlier choice.
  useEffect(() => {
    let current = true;
    api
      .previewAccess(assignment)
      .then((answer) => {
        if (current) setPreview(answer);
      })
      .catch(() => {
        if (current) setPreview(null);
      });
    return () => {
      current = false;
    };
  }, [assignment]);

  const scoped = assignment.role !== "member";
  const limited = assignment.projects !== "all";
  const chosen = assignment.projects === "all" ? [] : assignment.projects;
  const trusted =
    preview !== null && preview.permissions.some((p) => !p.contained);

  function pickRole(role: api.Assignment["role"]): void {
    if (role === assignment.role) return;
    // A developer switched to viewer, or back, keeps their projects. The
    // switches start from that role's defaults.
    const next = api.defaultsFor(role);
    setAssignment(
      role === "member" || assignment.role === "member"
        ? next
        : { ...next, projects: assignment.projects },
    );
  }

  function toggleProject(id: string): void {
    const next = chosen.includes(id)
      ? chosen.filter((other) => other !== id)
      : [...chosen, id];
    setAssignment({ ...assignment, projects: next });
  }

  function save(): void {
    if (busy) return;
    setBusy(true);
    setError(null);
    api
      .setPersonAccess(person.id, assignment)
      .then(() => onSaved())
      .catch((err: unknown) => {
        setError(message(err));
        setBusy(false);
      });
  }

  return (
    <Modal
      title={`Access for ${person.name}`}
      description={
        preview === null ? "Working out what this gives." : preview.description
      }
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <Button
            type="button"
            size="small"
            variant="ghost"
            onClick={onClose}
            disabled={busy}
            data-autofocus="false"
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="small"
            variant="primary"
            disabled={busy}
            onClick={save}
          >
            {busy && <span className="spinner" />}
            {busy ? "Saving" : "Save access"}
          </Button>
        </>
      }
    >
      {/* This dialog is the tallest in Studio. Its body scrolls inside
          itself so the buttons stay on screen, however small the window. */}
      <div className="max-h-[58vh] overflow-y-auto pr-1">
      <fieldset className="m-0 border-0 p-0">
        <legend className="text-ink-3 mb-2 p-0 text-xs">Role</legend>
        <div className="flex flex-col gap-2">
          {ROLES.map((option) => (
            <label
              key={option.role}
              className="flex cursor-pointer items-start gap-2"
            >
              <input
                type="radio"
                name="role"
                className="mt-1"
                checked={assignment.role === option.role}
                disabled={busy}
                onChange={() => pickRole(option.role)}
              />
              <span className="flex flex-col">
                <span className="text-ink text-sm">{option.label}</span>
                <span className="text-ink-3 text-xs leading-normal">
                  {option.says}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {scoped && (
        <fieldset className="m-0 mt-4 border-0 p-0">
          <legend className="text-ink-3 mb-2 p-0 text-xs">Projects</legend>
          <div className="flex flex-col gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="radio"
                name="projects"
                checked={!limited}
                disabled={busy}
                onChange={() =>
                  setAssignment({ ...assignment, projects: "all" })
                }
              />
              <span className="text-ink">
                All projects, and any made later
              </span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="radio"
                name="projects"
                checked={limited}
                disabled={busy}
                onChange={() =>
                  setAssignment({
                    ...assignment,
                    projects: [],
                    createProjects: false,
                  })
                }
              />
              <span className="text-ink">Only these</span>
            </label>
            {limited && (
              <div className="border-line bg-surface-2 ml-6 flex max-h-40 flex-col gap-1.5 overflow-y-auto rounded-md border p-2.5">
                {projects === null && (
                  <span className="text-ink-3 text-xs">Loading</span>
                )}
                {projects !== null && projects.length === 0 && (
                  <span className="text-ink-3 text-xs">
                    This box has no projects yet.
                  </span>
                )}
                {(projects ?? []).map((project) => (
                  <label
                    key={project.id}
                    className="flex cursor-pointer items-center gap-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      checked={chosen.includes(project.id)}
                      disabled={busy}
                      onChange={() => toggleProject(project.id)}
                    />
                    <span className="text-ink mono">{project.name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
        </fieldset>
      )}

      {assignment.role === "developer" && (
        <fieldset className="m-0 mt-4 border-0 p-0">
          <legend className="text-ink-3 mb-2 p-0 text-xs">Included</legend>
          <div className="flex flex-col gap-2">
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={assignment.secrets}
                disabled={busy}
                onChange={(event) =>
                  setAssignment({ ...assignment, secrets: event.target.checked })
                }
              />
              <span className="flex flex-col">
                <span className="text-ink">Secrets</span>
                <span className="text-ink-3 text-xs leading-normal">
                  Connection strings, env values, logs.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={assignment.runsCode}
                disabled={busy}
                onChange={(event) =>
                  setAssignment({
                    ...assignment,
                    runsCode: event.target.checked,
                  })
                }
              />
              <span className="flex flex-col">
                <span className="text-ink">Running code</span>
                <span className="text-ink-3 text-xs leading-normal">
                  SQL as a database superuser, and deploying apps.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={assignment.createProjects}
                disabled={busy}
                onChange={(event) =>
                  setAssignment({
                    ...assignment,
                    createProjects: event.target.checked,
                  })
                }
              />
              <span className="flex flex-col">
                <span className="text-ink">Making new projects</span>
                <span className="text-ink-3 text-xs leading-normal">
                  A project they make is added to their own list.
                </span>
              </span>
            </label>
          </div>
        </fieldset>
      )}

      <div className="mt-4">
        <div className="text-ink-3 mb-2 text-xs">What this gives</div>
        {preview === null ? (
          <p className="text-ink-3 m-0 text-sm">Working it out.</p>
        ) : preview.permissions.length === 0 ? (
          <p className="text-ink-2 m-0 text-sm leading-relaxed">
            Nothing in Studio or the command line.
            {assignment.role === "member" &&
              " Apps are not built yet, so for now a member can sign in and that is all."}
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {preview.permissions.map((permission) => (
              <li
                key={permission.name}
                className="text-ink-2 flex items-start justify-between gap-3 text-sm leading-normal"
              >
                <span>{permission.covers}</span>
                {!permission.contained && (
                  <Badge tone="preview" className="flex-none">
                    Trusted
                  </Badge>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {trusted && (
        <div className="notice" style={{ marginTop: 14 }} role="note">
          Anything marked Trusted runs code on this server or hands over a
          password. That is trust in {person.name}, not a limit on what their
          code can reach: a project list does not contain it.
        </div>
      )}
      {scoped && limited && chosen.length === 0 && (
        <div className="notice" style={{ marginTop: 14 }} role="note">
          No project is picked, so {person.name} will see none.
        </div>
      )}
      </div>
      {error !== null && (
        <div className="notice notice-danger" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

/**
 * Projects Page
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Oct 30, 2026
 */

import { useMemo, useState } from "react";
import type { FormEvent } from "react";
import * as api from "../api.js";
import { navigate } from "../lib/router.js";
import { formatBytes, formatSince, readStats } from "../lib/format.js";
import { describeError } from "../lib/errors.js";
import {
  createProjectWithDefaults,
  DEFAULT_POSTGRES_NAME,
} from "../lib/createProject.js";
import { State, stateClass, summarise } from "../components/State.js";
import { MachineStrip } from "../components/MachineStrip.js";
import { Modal } from "../components/Modal.js";
import type { RailProject } from "../components/Shell.js";
import { Page } from "../components/reusable/page.js";
import { Search } from "../components/reusable/search.js";
import { Table } from "../components/reusable/table.js";
import type { Column } from "../components/reusable/table.js";
import { Button } from "../components/reusable/button.js";

interface Props {
  rows: RailProject[];
  freeBytes: number | null;
  onChanged: () => void;
}

type Filter = "all" | "awake" | "sleeping";

const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: "all", label: "All" },
  { value: "awake", label: "Awake" },
  { value: "sleeping", label: "Asleep" },
];

// The home page shows what the API returns and nothing it does not: the
// project list, the machine strip (awake count, databases, free disk, all
// read from the daemon), and a way to add a project. A "Recommended" block
// of hardcoded security findings used to sit below the list (issue #121);
// it read as a real alert about a real domain, and nothing backed it, so it
// is gone rather than replaced with something else invented.
export function Projects({ rows, freeBytes, onChanged }: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [creating, setCreating] = useState(false);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (needle.length > 0 && !row.project.name.toLowerCase().includes(needle))
        return false;
      const awake = row.resources.some((r) => r.state === "running");
      if (filter === "awake") return awake;
      if (filter === "sleeping") return !awake;
      return true;
    });
  }, [rows, query, filter]);

  const totals = useMemo(() => {
    const resources = rows.flatMap((row) => row.resources);
    return {
      databases: resources.length,
      awake: resources.filter((r) => r.state === "running").length,
      bytes: resources.reduce(
        (sum, r) => sum + (readStats(r).sizeBytes ?? 0),
        0,
      ),
    };
  }, [rows]);

  const columns: Column<RailProject>[] = [
    {
      // The lamp leads the row, so the column of them down the left edge
      // shows the whole box at a glance.
      key: "name",
      header: "Project",
      cell: (row) => {
        const summary = summarise(row.resources.map((r) => r.state));
        return (
          <span className="flex items-center gap-2">
            <State state={summary.state} label={summary.label} hideLabel />
            <span className="mono font-medium">{row.project.name}</span>
          </span>
        );
      },
    },
    {
      key: "state",
      header: "State",
      cell: (row) => {
        const summary = summarise(row.resources.map((r) => r.state));
        return (
          <span className={`state ${stateClass(summary.state)}`}>
            {summary.label}
          </span>
        );
      },
    },
    {
      key: "services",
      header: "Services",
      className: "font-mono text-data tabular-nums text-right",
      cell: (row) => row.resources.length,
    },
    {
      key: "size",
      header: "On disk",
      className: "font-mono text-data tabular-nums text-right",
      cell: (row) =>
        formatBytes(
          row.resources.reduce(
            (sum, r) => sum + (readStats(r).sizeBytes ?? 0),
            0,
          ),
        ),
    },
    {
      key: "active",
      header: "Last active",
      className: "font-mono text-data tabular-nums text-right",
      cell: (row) =>
        formatSince(
          row.resources
            .map((r) => readStats(r).lastActiveAt ?? null)
            .filter((v): v is string => v !== null)
            .sort()
            .pop(),
        ),
    },
  ];

  return (
    <>
      <Page
        title="Projects"
        description={
          <MachineStrip
            awake={totals.awake}
            total={totals.databases}
            freeBytes={freeBytes}
          />
        }
        actions={
          // The create control is always here, so a second project is one
          // click away whether the list holds one project or fifty.
          <Button
            type="button"
            variant="primary"
            onClick={() => setCreating(true)}
          >
            New project
          </Button>
        }
      >
        {rows.length === 0 ? (
          <div className="empty">
            <h3>No projects</h3>
            <p>
              A project holds your databases and apps. Everything in it sleeps
              when nothing is using it.
            </p>
            <Button type="button" onClick={() => setCreating(true)}>
              New project
            </Button>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <div className="w-full max-w-80">
                <Search
                  placeholder="Search projects"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Search projects"
                />
              </div>
              <div className="segmented" role="group" aria-label="Show">
                {FILTERS.map((entry) => (
                  <button
                    key={entry.value}
                    type="button"
                    className="segment"
                    aria-pressed={filter === entry.value}
                    onClick={() => setFilter(entry.value)}
                  >
                    {entry.label}
                  </button>
                ))}
              </div>
            </div>

            {visible.length === 0 ? (
              <div className="empty">
                <h3>No projects match</h3>
                <p>Nothing here fits that search and filter.</p>
                <Button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                  }}
                >
                  Clear search
                </Button>
              </div>
            ) : (
              <Table
                columns={columns}
                rows={visible}
                rowKey={(row) => row.project.id}
                rowHref={(row) =>
                  `#/projects/${encodeURIComponent(row.project.name)}`
                }
              />
            )}
          </>
        )}
      </Page>

      {creating && (
        <NewProjectModal
          onClose={() => setCreating(false)}
          onCreated={(name) => {
            setCreating(false);
            onChanged();
            navigate(`/projects/${encodeURIComponent(name)}`);
          }}
        />
      )}
    </>
  );
}

// The same two shapes `hobby new` offers (packages/cli/src/cli/commands.ts,
// cmdNew): a project with a postgres named primary in it, or, with the box
// ticked, a project and nothing else (`hobby new --empty`). The sequence and
// the rollback live in lib/createProject.ts so they can be tested without a
// DOM and stay the CLI's sequence.
function NewProjectModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const [empty, setEmpty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function submit(event: FormEvent): void {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    createProjectWithDefaults(api, trimmed, { empty })
      .then(() => onCreated(trimmed))
      .catch((err: unknown) => {
        setError(
          err instanceof Error
            ? describeError(err, err.message)
            : String(err),
        );
        setBusy(false);
      });
  }

  return (
    <Modal
      title="New project"
      description={
        empty
          ? "A project holds your databases. This one starts with nothing in it; add a database or deploy into it afterwards."
          : `A project holds your databases. This one starts with a Postgres named ${DEFAULT_POSTGRES_NAME}.`
      }
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form="new-project-form"
            variant="primary"
            disabled={busy || name.trim().length === 0}
          >
            {busy && <span className="spinner" />}
            {busy ? "Creating" : "Create project"}
          </Button>
        </>
      }
    >
      <form id="new-project-form" onSubmit={submit}>
        <div className="field">
          <label htmlFor="new-project-name">Name</label>
          <input
            id="new-project-name"
            className="input mono"
            value={name}
            placeholder="blog"
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
          />
          <p className="field-hint">
            Lowercase letters, numbers and dashes. This becomes the database
            name in your connection string.
          </p>
        </div>
        <div className="field">
          <label className="text-ink flex cursor-pointer items-center gap-2 text-sm font-normal">
            <input
              type="checkbox"
              checked={empty}
              disabled={busy}
              onChange={(e) => setEmpty(e.target.checked)}
            />
            Start empty, with no database
          </label>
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

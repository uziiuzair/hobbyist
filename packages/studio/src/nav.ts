/**
 * The feature map
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Aug 20, 2026
 */

import type { ResourceKind } from "@hobby.sh/core";

/**
 * One list of everything Studio will eventually hold, in the order the rail
 * shows it. The rail renders this, the coming soon page reads this, and the
 * router resolves against this, so a feature can only ever appear in all
 * three places or none.
 *
 * A rail that only shows what is finished tells you what Studio does. A rail
 * that shows the whole map tells you what Hobbyist is, which is the more
 * useful thing to know when you are deciding whether to depend on it. The
 * cost of showing unbuilt destinations is that a reader could mistake one for
 * a working page, so every entry carries a status and every status that is
 * not `ready` is stated on the row and again on the page it opens. Nothing is
 * listed here that is not in CLAUDE.md's phase table: the rail is a mirror of
 * the roadmap, never a wishlist that grew its own scope.
 */
export type NavStatus =
  // Built and usable now.
  | "ready"
  // Real data behind it, but the page only lists: no detail view, and some
  // facts the equivalent managed dashboard would show are not readable here.
  | "preview"
  // Nothing is built. The page says so and points at whatever does work today.
  | "soon";

export interface NavItem {
  /** Route segment under `#/projects/:name/`. */
  id: string;
  label: string;
  status: NavStatus;
  /** Set when the page lists resources of exactly one kind. */
  kind?: ResourceKind;
  /** What the feature does. Present tense, one sentence a person can read. */
  blurb: string;
  /**
   * The rough shape of the page, for a destination that is not ready: the
   * coming soon page draws a skeleton of it behind its notice.
   */
  shape?: "table" | "chart" | "form";
  /**
   * Shown only to the box owner and admins, on a box that has accounts. The
   * rail hiding a row is a courtesy: the daemon refuses the routes behind it
   * to everyone else regardless.
   */
  adminOnly?: boolean;
}

export interface NavGroup {
  id: string;
  label: string;
  items: NavItem[];
}

export const PROJECT_NAV: NavGroup[] = [
  {
    id: "compute",
    label: "Compute",
    items: [
      {
        id: "apps",
        label: "Apps",
        status: "preview",
        kind: "app",
        blurb:
          "Long running containers of any runtime, woken by the HTTP router on the first request.",
      },
      {
        id: "workers",
        label: "Workers",
        status: "preview",
        kind: "worker",
        blurb:
          "Request handlers on workerd, deployed from a wrangler manifest, asleep between requests.",
      },
      {
        id: "durable-objects",
        label: "Durable Objects",
        status: "preview",
        blurb:
          "Single instance stateful objects with their own SQLite storage and alarms that survive a sleep.",
      },
      {
        id: "queues",
        label: "Queues",
        status: "ready",
        kind: "queue",
        blurb:
          "Durable message queues that hold a backlog while their consumer sleeps, and wake it to drain.",
      },
    ],
  },
  {
    id: "storage",
    label: "Storage",
    items: [
      {
        id: "databases",
        label: "Databases",
        status: "ready",
        kind: "postgres",
        blurb:
          "Postgres instances that sleep when nothing is connected and wake on the first query.",
      },
      {
        id: "d1",
        label: "D1",
        status: "soon",
        blurb:
          "SQLite databases a worker binds and queries, with a browser for their tables.",
      },
      {
        id: "kv",
        label: "KV",
        status: "soon",
        blurb: "Key value namespaces a worker reads and writes.",
      },
      {
        id: "object-storage",
        label: "Object storage",
        status: "soon",
        blurb:
          "S3 compatible buckets on your own disk, addressable from workers and apps.",
      },
      {
        id: "volumes",
        label: "Volumes",
        status: "soon",
        blurb:
          "Persistent disks attached to compute, so an app can hold state that is not a database.",
      },
      {
        id: "branches",
        label: "Branches",
        status: "soon",
        blurb:
          "Copy on write clones of a database, made in the time it takes to reflink a data directory.",
      },
      {
        id: "backups",
        label: "Backups",
        status: "soon",
        blurb:
          "Whole project snapshots, taken with every resource quiesced, and restored into a new project.",
      },
    ],
  },
  {
    id: "observe",
    label: "Observe",
    items: [
      {
        id: "logs",
        shape: "chart",
        label: "Logs",
        status: "soon",
        blurb:
          "Container output for every resource in the project, in one place, without an SSH session.",
      },
      {
        id: "metrics",
        shape: "chart",
        label: "Metrics",
        status: "soon",
        blurb:
          "Connections, wake counts and cold start times over a window longer than the tab has been open.",
      },
    ],
  },
  {
    id: "connect",
    label: "Connect",
    items: [
      {
        id: "domains",
        shape: "form",
        label: "Domains and TLS",
        status: "soon",
        blurb:
          "Hostnames routed to apps and workers, with certificates issued on demand.",
      },
    ],
  },
  {
    id: "manage",
    label: "Manage",
    items: [
      {
        id: "settings",
        shape: "form",
        label: "Settings",
        status: "soon",
        blurb:
          "The sleep timer, pinning a project awake, and renaming or deleting it.",
      },
      {
        id: "eject",
        shape: "form",
        label: "Eject",
        status: "soon",
        blurb:
          "A docker-compose.yml and your data directory, handed over so Hobbyist can be removed.",
      },
    ],
  },
];

export const ACCOUNT_NAV: NavGroup[] = [
  {
    id: "organisation",
    label: "Organisation",
    items: [
      {
        id: "",
        label: "Projects",
        status: "ready",
        blurb: "Every project on this box.",
      },
      {
        id: "people",
        label: "People",
        status: "ready",
        adminOnly: true,
        blurb: "The people in this box's Organization, and what each can reach.",
      },
      {
        id: "sign-in",
        label: "Sign-in",
        status: "soon",
        adminOnly: true,
        shape: "form",
        blurb:
          "How people prove who they are: passwords held on this box, or your company directory.",
      },
      {
        id: "machine",
        shape: "form",
        label: "Machine",
        status: "soon",
        blurb:
          "The box itself: disk, filesystem capabilities, daemon version, and what is awake right now.",
      },
      {
        id: "mcp",
        label: "MCP",
        status: "soon",
        blurb:
          "The tools an agent gets over the daemon API, and which ones are enabled.",
      },
    ],
  },
];

/** Every project scoped item, flattened, for the router. */
export const PROJECT_ITEMS: NavItem[] = PROJECT_NAV.flatMap(
  (group) => group.items,
);

export function findProjectItem(id: string | undefined): NavItem | undefined {
  if (id === undefined) return undefined;
  return PROJECT_ITEMS.find((item) => item.id === id);
}

export function findAccountItem(id: string | undefined): NavItem | undefined {
  if (id === undefined) return undefined;
  return ACCOUNT_NAV.flatMap((group) => group.items).find(
    (item) => item.id === id,
  );
}

/** The word the rail and the page put on a row that is not finished. */
export function statusLabel(status: NavStatus): string | null {
  if (status === "preview") return "Preview";
  if (status === "soon") return "Soon";
  return null;
}

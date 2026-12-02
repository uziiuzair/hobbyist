/**
 * App Shell
 *
 * @author Uzair Hayat <business@uziiuzair.com>
 *
 * Last updated: Aug 16, 2026
 */

import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import type { Project, Resource, WorkerResource } from "@hobby.sh/core";
import { navigate } from "../lib/router.js";
import { describeWho, mayManagePeople, type Who } from "../api.js";
import { Wrapper } from "./reusable/wrapper.js";
import { Button } from "./reusable/button.js";
import { Badge } from "./reusable/badge.js";
import { ACCOUNT_NAV, PROJECT_NAV } from "../nav.js";
import type { NavItem } from "../nav.js";

// The rail is the Cloudflare idea, and it now carries the same thing
// Cloudflare's does: the whole product, not the part of it that is finished.
// What it does not borrow is the silence. Cloudflare can list fifteen
// destinations because all fifteen work; here some of them are empty rooms,
// so every one that is not built is marked Soon on the row and says what it
// is and what it is not on the page it opens. The map lives in nav.ts, which
// is also what the router resolves against, so a destination cannot appear in
// the rail without a page behind it that admits its own state.

export interface RailProject {
  project: Project;
  resources: Resource[];
}

function Chevron() {
  return (
    <svg
      className="chev"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4 2.5 7.5 6 4 9.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GridIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x="1.5"
        y="1.5"
        width="4.5"
        height="4.5"
        rx="1"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <rect
        x="8"
        y="1.5"
        width="4.5"
        height="4.5"
        rx="1"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <rect
        x="1.5"
        y="8"
        width="4.5"
        height="4.5"
        rx="1"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <rect
        x="8"
        y="8"
        width="4.5"
        height="4.5"
        rx="1"
        stroke="currentColor"
        strokeWidth="1.2"
      />
    </svg>
  );
}

function ProjectSwitcher({
  projects,
  current,
}: {
  projects: RailProject[];
  current?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (ref.current && !ref.current.contains(event.target as Node))
        setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const label = current ?? "All projects";

  return (
    <div className="switcher" ref={ref}>
      <Button
        type="button"
        className="switcher-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="name">{label}</span>
        <svg
          className="chev"
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3.5 7.5 6 10l2.5-2.5M3.5 4.5 6 2l2.5 2.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </Button>

      {open && (
        <div className="switcher-menu" role="menu">
          <Button
            type="button"
            className="switcher-item"
            role="menuitem"
            aria-current={current === undefined}
            onClick={() => {
              setOpen(false);
              navigate("/");
            }}
          >
            <GridIcon />
            All projects
          </Button>
          {projects.map((row) => {
            const awake = row.resources.some((r) => r.state === "running");
            return (
              <Button
                key={row.project.id}
                type="button"
                className="switcher-item"
                role="menuitem"
                aria-current={row.project.name === current}
                onClick={() => {
                  setOpen(false);
                  navigate(`/projects/${encodeURIComponent(row.project.name)}`);
                }}
              >
                <span
                  className={`state ${awake ? "state-awake" : "state-sleeping"}`}
                >
                  <span className="dot" />
                </span>
                {row.project.name}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// The caret a Cloudflare style group carries: it points right when the group
// is closed and rotates down when it opens, so the rail reads as a tree that
// is currently folded rather than a list that mysteriously grew.
function Caret() {
  return (
    <svg
      className="caret"
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3.5 1.5 7 5l-3.5 3.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// How many of a kind this project holds. Durable Objects are the exception
// and are counted from what every worker declares, because they are not
// resources in the store: see views/DurableObjects.tsx.
function countFor(item: NavItem, resources: Resource[]): number | null {
  if (item.id === "durable-objects") {
    return resources
      .filter((r): r is WorkerResource => r.kind === "worker")
      .reduce(
        (sum, w) => sum + (w.config.manifest?.durableObjects.length ?? 0),
        0,
      );
  }
  if (item.kind === undefined) return null;
  return resources.filter((r) => r.kind === item.kind).length;
}

function ProjectItem({
  item,
  projectName,
  resources,
  currentSection,
  currentResource,
}: {
  item: NavItem;
  projectName: string;
  resources: Resource[];
  currentSection?: string;
  currentResource?: string;
}) {
  const here = currentSection === item.id;
  const count = countFor(item, resources);

  return (
    <a
      className={`rail-link${here && currentResource !== undefined ? " is-trail" : ""}`}
      href={`#/projects/${encodeURIComponent(projectName)}/${item.id}`}
      aria-current={here && currentResource === undefined ? "page" : undefined}
    >
      <span className="rail-name">{item.label}</span>
      {/* Only `soon` earns a badge here. A preview page is a working list with
          fewer columns than a managed dashboard would show, and its missing
          half is stated on the page itself; badging it in the rail too would
          put a caveat on a row that does its job. */}
      {item.status === "soon" ? (
        <Badge tone="soon" className="ml-auto">
          Soon
        </Badge>
      ) : count !== null && count > 0 ? (
        <span className="count">{count}</span>
      ) : null}
    </a>
  );
}

// The group is what folds now. Its header is the control, so there is one
// caret per section rather than one per row, and the sections a given project
// never uses (Storage, Connect) collapse to a single line each.
//
// Children stay mounted and are hidden in CSS rather than unmounted, because
// the horizontal rail on a narrow screen has no room for a header and needs
// to show the items regardless of what was folded on a wide one.
function RailGroup({
  label,
  open,
  onToggle,
  children,
}: {
  label: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="rail-group">
      <Button
        type="button"
        variant="ghost"
        className={`rail-group-head${open ? " is-open" : ""}`}
        aria-expanded={open}
        onClick={onToggle}
      >
        <span>{label}</span>
        <Caret />
      </Button>
      <div className={`rail-items${open ? "" : " is-closed"}`}>{children}</div>
    </div>
  );
}

export function Shell({
  projects,
  currentProject,
  currentSection,
  currentResource,
  wide,
  crumbs,
  onLogout,
  who,
  children,
}: {
  projects: RailProject[];
  currentProject?: string;
  currentSection?: string;
  currentResource?: string;
  wide?: boolean;
  crumbs: ReactNode;
  onLogout: () => void;
  // Who is signed in, on a box that has accounts. Undefined everywhere else,
  // and then the foot of the rail is exactly what it always was.
  who?: Who;
  children: ReactNode;
}) {
  const signedInAs = describeWho(who);
  const anyAwake = projects.some((row) =>
    row.resources.some((r) => r.state === "running"),
  );
  const active = projects.find((row) => row.project.name === currentProject);
  const resources = active?.resources ?? [];

  // Every group starts collapsed. What the rail shows on arrival is five
  // section names, which is the shape of the product in five lines; opening
  // one is how you ask what is in it. Storing the override rather than seeding
  // state from the route matters, because the route changes on every click and
  // would otherwise keep reopening a group you deliberately shut.
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const isOpen = (key: string): boolean => folds[key] ?? false; // prettier-ignore
  const toggle = (key: string) => () => setFolds((prev) => ({ ...prev, [key]: !(prev[key] ?? false) })); // prettier-ignore

  return (
    <div className="shell">
      <nav className="rail" aria-label="main">
        <a className="rail-brand" href="#/">
          <span
            className={`rail-mark${anyAwake ? " is-awake" : ""}`}
            aria-hidden="true"
          >
            <i />
          </span>
          Hobbyist
        </a>

        <ProjectSwitcher projects={projects} current={currentProject} />

        {currentProject === undefined ? (
          // Account scope. Shorter than the project map because almost
          // everything Hobbyist does is scoped to a project: there is one
          // owner and one box, so there is no organisation layer to fill.
          ACCOUNT_NAV.map((group) => (
            <RailGroup
              key={group.id}
              label={group.label}
              open={isOpen(`group:${group.id}`)}
              onToggle={toggle(`group:${group.id}`)}
            >
              {group.items
                .filter((item) => item.adminOnly !== true || mayManagePeople(who))
                .map((item) => (
                <a
                  key={item.id}
                  className="rail-link"
                  href={item.id === "" ? "#/" : `#/${item.id}`}
                  aria-current={
                    (currentSection ?? "") === item.id ? "page" : undefined
                  }
                >
                  <span className="rail-name">{item.label}</span>
                  {item.status === "soon" ? (
                    <Badge tone="soon" className="ml-auto">
                      Soon
                    </Badge>
                  ) : item.id === "" ? (
                    <span className="count">{projects.length}</span>
                  ) : null}
                </a>
              ))}
            </RailGroup>
          ))
        ) : (
          <>
            {/* Overview is one row and was never a section. A group label over
                a single link spends a line saying nothing. */}
            <a
              className="rail-link rail-top"
              href={`#/projects/${encodeURIComponent(currentProject)}`}
              aria-current={
                currentSection === undefined && currentResource === undefined
                  ? "page"
                  : undefined
              }
            >
              <GridIcon />
              Overview
            </a>

            {/* The whole map, not the finished half. Every destination
                Hobbyist intends to have is listed, and the ones that are not
                built say so on the row and again on the page they open. A
                rail that hides them describes this Studio; a rail that shows
                them describes the project, which is the thing a reader is
                actually deciding about. */}
            {PROJECT_NAV.map((group) => (
              <RailGroup
                key={group.id}
                label={group.label}
                open={isOpen(`group:${group.id}`)}
                onToggle={toggle(`group:${group.id}`)}
              >
                {group.items.map((item) => (
                  <ProjectItem
                    key={item.id}
                    item={item}
                    projectName={currentProject}
                    resources={resources}
                    currentSection={currentSection}
                    currentResource={currentResource}
                  />
                ))}
              </RailGroup>
            ))}
          </>
        )}

        <div className="rail-foot">
          {signedInAs !== null && (
            <div
              className="dim text-xs leading-normal"
              style={{ padding: "0 10px 8px" }}
            >
              <div>{signedInAs}</div>
              {who?.kind === "box-owner" && (
                <div>
                  The box password still works. Retiring it is a later step.
                </div>
              )}
            </div>
          )}
          <Button
            type="button"
            className="rail-link"
            onClick={onLogout}
            style={{
              width: "100%",
              cursor: "pointer",
              background: "none",
              font: "inherit",
              textAlign: "left",
            }}
          >
            Sign out
          </Button>
        </div>
      </nav>

      <div className="main">
        <header className="topbar">
          {/* The bar has to agree with the page beneath it. A full bleed
              workbench under a breadcrumb centred in the reading measure
              leaves the crumb floating over nothing. */}
          <Wrapper wide={wide}>
            <nav className="crumbs" aria-label="breadcrumb">
              {crumbs}
            </nav>
          </Wrapper>
        </header>
        {children}
      </div>
    </div>
  );
}

export function Crumb({
  href,
  children,
  here,
}: {
  href?: string;
  children: ReactNode;
  here?: boolean;
}) {
  if (here === true || href === undefined)
    return <span className="here">{children}</span>;
  return (
    <>
      <a href={href}>{children}</a>
      <Chevron />
    </>
  );
}

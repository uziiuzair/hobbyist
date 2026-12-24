// The only place in Studio that knows an HTTP route exists. Every view goes
// through the functions here, never through a bare fetch() of its own, so
// there is exactly one place that has to agree with the daemon's contract.
//
// Studio holds no database credentials and opens no database connections:
// every one of these calls, including runQuery, is a request to the daemon
// over HTTP. That is what lets a query against a sleeping database wake it
// for free, see runQuery's comment below and the report for what that
// requires of the daemon.
//
// Type-only import: @hobby.sh/core also exports the Docker runtime and the
// sqlite-backed store (see packages/core/src/index.ts), both of which pull
// in node:child_process and node:sqlite. Importing only types keeps those
// modules out of the browser bundle entirely, verified by `npm run build`
// producing no such specifier in the output.
import type { Project, Resource } from "@hobby.sh/core";

export type ErrorCode =
  | "project_not_found"
  | "resource_not_found"
  | "name_taken"
  | "invalid_name"
  | "ambiguous_target"
  | "runtime_unavailable"
  | "wake_failed"
  | "wake_timeout"
  | "not_ready"
  | "conflict"
  | "usage"
  | "unauthorized"
  | "forbidden"
  | "internal"
  // Studio-side fallback for a response that did not match the documented
  // envelope at all, for example a proxy error page or a network failure.
  | "unreachable";

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  readonly status: number;

  constructor(code: ErrorCode, message: string, status: number, hint?: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.hint = hint;
  }
}

interface ErrorEnvelope {
  error: { code: ErrorCode; message: string; hint?: string };
}

function looksLikeErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (typeof value !== "object" || value === null || !("error" in value))
    return false;
  const err = (value as { error: unknown }).error;
  return (
    typeof err === "object" && err !== null && "code" in err && "message" in err
  );
}

const LOGIN_PATHS = new Set([
  "/studio/login",
  "/studio/token",
  "/identity/sign-in/email",
  "/identity/set-password",
]);
const unauthorizedHandlers = new Set<() => void>();

// Registers a listener for a 401 on any authenticated route. Returns the
// unsubscribe, so a provider can register in an effect and drop the handler
// on unmount. Only the auth provider is expected to call this; views keep
// reading ApiError off their own calls as before.
export function onUnauthorized(handler: () => void): () => void {
  unauthorizedHandlers.add(handler);
  return () => {
    unauthorizedHandlers.delete(handler);
  };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers: {
        ...(init?.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
        ...init?.headers,
      },
    });
  } catch (err) {
    throw new ApiError(
      "unreachable",
      err instanceof Error ? err.message : String(err),
      0,
    );
  }

  const text = await res.text();
  const body: unknown = text.length > 0 ? safeJsonParse(text) : undefined;

  if (!res.ok) {
    // A 401 from inside the app means the session is gone: the daemon
    // restarted (sessions are in memory, packages/cli/src/daemon/studio/
    // session.ts) or the idle expiry passed. Every view used to render it
    // as a bare "authentication required" box with no way back short of a
    // reload (issue #124); now the one place that sees every response tells
    // the auth provider, which returns to the login page. The login and
    // token routes are excluded: a wrong password is also a 401, and it
    // belongs to the form that sent it, not to the session.
    if (res.status === 401 && !LOGIN_PATHS.has(path)) {
      for (const handler of unauthorizedHandlers) handler();
    }
    if (looksLikeErrorEnvelope(body)) {
      throw new ApiError(
        body.error.code,
        body.error.message,
        res.status,
        body.error.hint,
      );
    }
    throw new ApiError(
      "unreachable",
      `request failed with status ${res.status}`,
      res.status,
    );
  }

  return body as T;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function jsonBody(body: unknown): RequestInit {
  return { method: "POST", body: JSON.stringify(body) };
}

// --- Session (Task 10 contract, see the report for the assumption this rests on) ---

// Password only. There is one operator credential and no user table (ADR
// 0008), and the daemon's login handler reads `password` alone
// (packages/cli/src/daemon/studio/routes.ts, loginHandler). The form used
// to collect a username the server never read (issue #123).
export function login(password: string): Promise<void> {
  return request("/studio/login", jsonBody({ password }));
}

export function logout(): Promise<void> {
  return request("/studio/logout", { method: "POST" });
}

// An account signing in with its own email and password (ADR 0026). Same
// shape of answer as login above, and the same single failure message
// whatever went wrong, so the form shows it as it comes.
export function signIn(email: string, password: string): Promise<void> {
  return request("/identity/sign-in/email", jsonBody({ email, password }));
}

// Who is signed in. Present only on a box that has accounts; a box with none
// says `{ authenticated }` alone, as it always has.
//
// `role` is what the person is right now, read by the daemon from its
// database when this was asked: an admin, a developer (an admin gave them
// CLI access), a member, or null for an account that is in no Organization.
// It decides what the page shows. It never decides what the daemon allows:
// the daemon asks itself again on every request.
export type Role = "admin" | "developer" | "viewer" | "member";

export type Who =
  | { kind: "box-owner" }
  | {
      kind: "account";
      name: string;
      email: string;
      isAdmin: boolean;
      role: Role | null;
    };

export interface SessionInfo {
  authenticated: boolean;
  who?: Who;
  // The box's Organization, or null when it has none.
  org?: { name: string } | null;
}

export function session(): Promise<SessionInfo> {
  return request("/studio/session");
}

// Where a signed-in person lands. Studio is the control plane: the box owner,
// admins and developers. Everyone else gets the page that says they are
// signed in and there is nothing for them to open yet (apps are not built).
export function landingFor(who: Who | undefined): "studio" | "member" {
  if (who === undefined || who.kind === "box-owner") return "studio";
  return who.role === "admin" ||
    who.role === "developer" ||
    who.role === "viewer"
    ? "studio"
    : "member";
}

// Whether to offer making, unmaking and removing admins. An admin signed in
// with their own account, and not the box password: the daemon refuses that
// to the box password and to tokens, so a leaked one cannot make an admin
// that outlives it.
export function mayManageAdmins(who: Who | undefined): boolean {
  return who !== undefined && who.kind === "account" && who.role === "admin";
}

// Whether to show the People screen. The daemon refuses the routes behind it
// to anyone else regardless.
export function mayManagePeople(who: Who | undefined): boolean {
  if (who === undefined) return false;
  return who.kind === "box-owner" || who.role === "admin";
}

// The few words Studio shows for who is signed in, or null when the daemon
// did not say.
export function describeWho(who: Who | undefined): string | null {
  if (who === undefined) return null;
  if (who.kind === "box-owner") return "Signed in with the box password";
  return who.name.trim().length > 0 ? who.name : who.email;
}

// --- Host ---

export interface Preflight {
  runtimeAvailable: boolean;
  filesystem: { path: string; reflinkSupported: boolean; freeBytes: number };
  ports: {
    proxy: { port: number; bound: boolean };
    studio: { port: number; bound: boolean };
  };
}

// Read only, and the daemon guarantees it mutates nothing, so Studio can poll
// it for the capacity panel. It is the closest thing to a plan quota that is
// actually true on a machine you own. Note it carries no memory figure: the
// panel shows disk and awake count rather than estimating RAM.
export function preflight(): Promise<Preflight> {
  return request("/v1/preflight");
}

// --- Projects ---

export function listProjects(): Promise<{ projects: Project[] }> {
  return request("/v1/projects");
}

export function createProject(name: string): Promise<{ project: Project }> {
  return request("/v1/projects", jsonBody({ name }));
}

export function getProject(
  name: string,
): Promise<{ project: Project; resources: Resource[] }> {
  return request(`/v1/projects/${encodeURIComponent(name)}`);
}

export function deleteProject(
  name: string,
  opts?: { force?: boolean },
): Promise<{ deleted: true }> {
  const qs = opts?.force === true ? "?force=true" : "";
  return request(`/v1/projects/${encodeURIComponent(name)}${qs}`, {
    method: "DELETE",
  });
}

// --- Resources ---

export function createResource(
  projectName: string,
  name: string,
): Promise<{ resource: Resource }> {
  return request(
    `/v1/projects/${encodeURIComponent(projectName)}/resources`,
    jsonBody({ kind: "postgres", name }),
  );
}

export function getResource(id: string): Promise<{ resource: Resource }> {
  return request(`/v1/resources/${encodeURIComponent(id)}`);
}

export function destroyResource(id: string): Promise<{ deleted: true }> {
  return request(`/v1/resources/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// The daemon's mechanical verbs are start/stop; Studio renders them as the
// wake/sleep language the rest of the product uses, same as the CLI does
// (see docs/cli/specs/2026-08-07-m1-daemon-control-api-and-verbs.md).
export function wakeResource(id: string): Promise<{ resource: Resource }> {
  return request(`/v1/resources/${encodeURIComponent(id)}/start`, {
    method: "POST",
  });
}

export function sleepResource(id: string): Promise<{ resource: Resource }> {
  return request(`/v1/resources/${encodeURIComponent(id)}/stop`, {
    method: "POST",
  });
}

export function connectionString(
  id: string,
): Promise<{ connectionString: string }> {
  return request(`/v1/resources/${encodeURIComponent(id)}/connection`);
}

export function logs(id: string, tail = 200): Promise<{ logs: string }> {
  return request(`/v1/resources/${encodeURIComponent(id)}/logs?tail=${tail}`);
}

export function eject(
  projectName: string,
): Promise<{ compose: string; dataDirs: string[] }> {
  return request(`/v1/projects/${encodeURIComponent(projectName)}/eject`, {
    method: "POST",
  });
}

// --- Deploy ---

// Only an app or a worker can be deployed; the daemon refuses any other kind
// with a `usage` error rather than a 404, so the caller learns which kind it
// actually addressed. `ignored` lists the wrangler keys a worker deploy read
// and did not act on, each with the reason the daemon gives.
export interface DeployResult {
  resource: Resource;
  image: string;
  logs: string;
  ignored?: Array<{ key: string; reason: string }>;
  // Where the resource is reached, computed by the daemon from whether
  // Caddy is on (issue #94). Absent from a daemon older than the field.
  url?: string;
}

export function deployResource(
  id: string,
  source?: { path: string },
): Promise<DeployResult> {
  return request(
    `/v1/resources/${encodeURIComponent(id)}/deploy`,
    jsonBody(source ?? {}),
  );
}

// --- Queues ---

// The queue list is project scoped, unlike every other queue route: depth and
// consumer are joins across the project's resources, so the daemon computes
// them in one pass rather than making Studio fan out per queue.
export interface QueueEntry {
  resource: Resource;
  depth: number;
  oldestMessageAgeSeconds: number | null;
  consumer: Resource | null;
}

export interface QueueMessage {
  id: string;
  timestampMs: number;
  attempts: number;
  contentType: string;
  body: unknown;
}

export function listQueues(
  projectName: string,
): Promise<{ queues: QueueEntry[] }> {
  return request(`/v1/projects/${encodeURIComponent(projectName)}/queues`);
}

// Non-destructive. peek() never touches lease_id, so a message read here is
// still exactly as deliverable afterwards as it was before.
export function peekQueue(
  id: string,
  limit?: number,
): Promise<{ messages: QueueMessage[] }> {
  const qs = limit === undefined ? "" : `?limit=${limit}`;
  return request(
    `/v1/resources/${encodeURIComponent(id)}/queue/messages${qs}`,
  );
}

// `body` is the value itself, not a pre-encoded string: the daemon runs the
// codec once, so no caller needs to know the queue's wire format.
export function sendQueueMessage(
  id: string,
  body: unknown,
  delaySeconds?: number,
): Promise<{ id: string }> {
  return request(
    `/v1/resources/${encodeURIComponent(id)}/queue/messages`,
    jsonBody({ body, delaySeconds }),
  );
}

export function purgeQueue(id: string): Promise<{ purged: number }> {
  return request(`/v1/resources/${encodeURIComponent(id)}/queue/messages`, {
    method: "DELETE",
  });
}

// Rejected outright outside Cloudflare's own bounds (60 seconds to 14 days),
// never clamped, so a value you think you set is a value that was set.
export function setQueueRetention(
  id: string,
  retentionSeconds: number,
): Promise<{ resource: Resource }> {
  return request(
    `/v1/resources/${encodeURIComponent(id)}/queue/retention`,
    jsonBody({ retentionSeconds }),
  );
}

// --- Query ---
//
// POST /v1/resources/:id/query now exists (packages/cli/src/daemon/routes.ts,
// dispatch's `action === 'query'` branch). Sql, Tables and Schema are all
// built against this one call.

export interface QueryColumn {
  name: string;
  dataType: string;
}

export interface QueryResult {
  columns: QueryColumn[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  command: string;
}

export function runQuery(
  resourceId: string,
  sql: string,
  params?: unknown[],
): Promise<QueryResult> {
  return request(
    `/v1/resources/${encodeURIComponent(resourceId)}/query`,
    jsonBody({ sql, params }),
  );
}

// --- People (ADR 0026). Every route here is an admin's. ---

// What a person who is not an admin holds: a role template and what narrows
// it. The daemon's packages/identity/src/access.ts is the definition; this
// is its shape on the wire.
export interface Assignment {
  role: "developer" | "viewer" | "member";
  // Every project, or these, by id.
  projects: "all" | string[];
  secrets: boolean;
  runsCode: boolean;
  createProjects: boolean;
}

export interface HeldPermission {
  name: string;
  // One sentence a person can read.
  covers: string;
  scope: "box" | "project" | "app";
  // False for a permission that cannot be contained: it runs code or hands
  // over a credential, so whoever holds it is trusted with the box.
  contained: boolean;
}

export interface AccessAnswer {
  role: Role | null;
  // Null for an admin, who holds everything and has nothing to narrow.
  assignment: Assignment | null;
  // A few words: "Developer, 2 projects, no secrets".
  description: string;
  permissions: HeldPermission[];
}

export interface Person {
  id: string;
  name: string;
  email: string;
  isAdmin: boolean;
  role: Role;
  // What they hold, in a few words, from the daemon.
  access: string;
  assignment: Assignment | null;
  // False for someone who was added and has not used their link yet.
  hasPassword: boolean;
}

// The address a person opens, once, to choose a password. No mail is sent:
// the admin who made it hands it over.
export interface OneTimeLink {
  url: string;
  expiresAt: string;
}

// The same link, on the address this browser is using.
//
// The daemon builds a link on the box's stored address and never on a
// request's Host header, so a forged header cannot point one somewhere else.
// On a box with no hostname configured that stored address is loopback,
// which only works on the box itself. The admin looking at this page is, by
// definition, on an address that reaches the box, so the page shows the link
// there. Only the origin changes: the token after the "#" is untouched.
export function linkOnThisOrigin(url: string, origin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!parsed.hash.startsWith("#/set-password/")) return url;
  return `${origin}/${parsed.hash}`;
}

export function listPeople(): Promise<{ people: Person[] }> {
  return request("/v1/people");
}

export function addPerson(
  name: string,
  email: string,
): Promise<{ person: Person; link: OneTimeLink }> {
  return request("/v1/people", jsonBody({ name, email }));
}

export function setPersonAdmin(id: string, admin: boolean): Promise<void> {
  return request(
    `/v1/people/${encodeURIComponent(id)}/admin`,
    jsonBody({ admin }),
  );
}

export function setPersonCliAccess(
  id: string,
  enabled: boolean,
): Promise<void> {
  return request(
    `/v1/people/${encodeURIComponent(id)}/cli-access`,
    jsonBody({ enabled }),
  );
}

export function resetPersonPassword(
  id: string,
): Promise<{ link: OneTimeLink }> {
  return request(
    `/v1/people/${encodeURIComponent(id)}/reset-password`,
    jsonBody({}),
  );
}

export function removePerson(id: string): Promise<void> {
  return request(`/v1/people/${encodeURIComponent(id)}`, { method: "DELETE" });
}

// Uses a one-time link. Open to anyone, because the person using it has no
// password yet. It does not sign them in.
export function setPasswordFromLink(
  token: string,
  password: string,
): Promise<void> {
  return request("/identity/set-password", jsonBody({ token, password }));
}

export function getPersonAccess(id: string): Promise<AccessAnswer> {
  return request(`/v1/people/${encodeURIComponent(id)}/access`);
}

export function setPersonAccess(
  id: string,
  assignment: Assignment,
): Promise<AccessAnswer> {
  return request(
    `/v1/people/${encodeURIComponent(id)}/access`,
    jsonBody(assignment),
  );
}

// What an assignment would give, without setting it on anyone. The dialog
// asks while an admin is choosing, so the list of permissions it shows comes
// from the daemon's one catalogue and is never a copy kept here.
export function previewAccess(assignment: Assignment): Promise<AccessAnswer> {
  return request("/v1/people/access/preview", jsonBody(assignment));
}

// The caller's own access.
export function myAccess(): Promise<AccessAnswer> {
  return request("/v1/access");
}

// One row of the record of changes to who can do what.
export interface AccessChange {
  at: string;
  by: string;
  byName: string;
  about: string;
  aboutName: string;
  what: "added" | "removed" | "access" | "admin" | "password-reset";
  before: string;
  after: string;
}

export function listAccessChanges(): Promise<{ changes: AccessChange[] }> {
  return request("/v1/people/changes");
}

// Whether a person holds anything that cannot be contained, which is what
// the People list marks. An admin always does. A developer does unless both
// switches are off.
export function isTrustedWithTheBox(person: {
  role: Role;
  assignment: Assignment | null;
}): boolean {
  if (person.role === "admin" || person.assignment === null) return true;
  return (
    person.assignment.role === "developer" &&
    (person.assignment.secrets || person.assignment.runsCode)
  );
}

// The assignment a dialog starts from when someone is switched to a role.
export function defaultsFor(role: Assignment["role"]): Assignment {
  if (role === "developer") {
    return {
      role,
      projects: "all",
      secrets: true,
      runsCode: true,
      createProjects: true,
    };
  }
  return {
    role,
    projects: role === "viewer" ? "all" : [],
    secrets: false,
    runsCode: false,
    createProjects: false,
  };
}

// One row of the record, as a sentence.
export function describeChange(change: AccessChange): string {
  const who = change.byName;
  const whom = change.aboutName;
  switch (change.what) {
    case "added":
      return `${who} added ${whom}`;
    case "removed":
      return `${who} removed ${whom}`;
    case "password-reset":
      return `${who} reset ${whom}'s password`;
    case "admin":
      return change.after === "Everything"
        ? `${who} made ${whom} an admin`
        : `${who} unmade ${whom} as an admin`;
    case "access":
      return `${who} changed ${whom}'s access`;
  }
}

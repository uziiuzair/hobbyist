// Permissions, role templates, and the one question the gate asks.
//
// The design is docs/superpowers/specs/2026-12-04-permissions-roles-and-scope-design.md.
// In short: a permission is a named thing a person may be allowed to do. A
// role is a named bundle of permissions. What a person holds is a role plus a
// few attributes that narrow it: which projects, and whether secrets and
// running code are included. That is all there is. No custom roles, no deny
// rules, no policy language, on purpose.
//
// This file is pure: no database, nothing imported from the rest of the
// package. The catalogue and the templates are data, and `can` is the only
// thing that reads them.

import { HobbyError } from '@hobby.sh/core'

export type Permission =
  | 'project.read'
  | 'project.create'
  | 'project.delete'
  | 'resource.manage'
  | 'data.branch'
  | 'queue.write'
  | 'database.query'
  | 'app.deploy'
  | 'secrets.read'
  | 'box.read'
  | 'box.manage'
  | 'people.read'
  | 'people.manage'
  | 'admins.manage'
  | 'app.open'

export interface PermissionInfo {
  name: Permission
  // What the permission is about: the box and its org as a whole, one
  // project and what is in it, or one app.
  scope: 'box' | 'project' | 'app'
  // Whether holding it only for some projects is a real limit.
  //
  // Contained: the thing can only be done through Hobbyist, so a person
  // without it cannot do it. Not contained: it runs code on the box or hands
  // over a credential, and code on the box can reach other projects and the
  // daemon's own files (Hobbyist does not isolate projects from each other).
  // Scoped to a project, an uncontained permission is a rule about what
  // Hobbyist will do for someone, not a limit on what they can reach. Anyone
  // holding one is trusted with the box, and every screen that shows access
  // says so.
  contained: boolean
  // One sentence a person can read.
  covers: string
}

export const PERMISSIONS: readonly PermissionInfo[] = [
  { name: 'project.read', scope: 'project', contained: true, covers: 'See a project, what is in it, and whether it is awake' },
  { name: 'project.create', scope: 'box', contained: true, covers: 'Make a new project' },
  { name: 'project.delete', scope: 'project', contained: true, covers: 'Delete a project and its data' },
  { name: 'resource.manage', scope: 'project', contained: true, covers: 'Create, start, stop, configure and delete databases and queues' },
  { name: 'data.branch', scope: 'project', contained: true, covers: 'Branch, reset, compare, snapshot and restore a project' },
  { name: 'queue.write', scope: 'project', contained: true, covers: 'Send messages to a queue, and empty it' },
  { name: 'database.query', scope: 'project', contained: false, covers: 'Run SQL, as a database superuser' },
  { name: 'app.deploy', scope: 'project', contained: false, covers: 'Build and run code on this server' },
  { name: 'secrets.read', scope: 'project', contained: false, covers: 'Read connection strings, env values, logs and exported credentials' },
  { name: 'box.read', scope: 'box', contained: true, covers: 'See the version and the health checks of this server' },
  { name: 'box.manage', scope: 'box', contained: false, covers: 'Import and release projects, pin them awake, and limit which addresses may connect' },
  { name: 'people.read', scope: 'box', contained: true, covers: 'See who is in the Organization and what they can do' },
  { name: 'people.manage', scope: 'box', contained: true, covers: 'Add and remove people, reset passwords, and change access' },
  { name: 'admins.manage', scope: 'box', contained: true, covers: 'Make, unmake and remove admins' },
  { name: 'app.open', scope: 'app', contained: true, covers: 'Open an app' },
]

const INFO = new Map(PERMISSIONS.map((info) => [info.name, info]))

export function permissionInfo(name: Permission): PermissionInfo {
  return INFO.get(name) as PermissionInfo
}

// The templates. `admin` is here for reading: an admin is a flag on the
// account, holds everything, and has no assignment to narrow.
export type RoleName = 'admin' | 'developer' | 'viewer' | 'member'

// What a developer holds before the attributes take anything away.
const DEVELOPER_PERMISSIONS: readonly Permission[] = [
  'project.read',
  'project.create',
  'project.delete',
  'resource.manage',
  'data.branch',
  'queue.write',
  'database.query',
  'app.deploy',
  'secrets.read',
]

// Read only. The one template that is contained with no switches to
// remember: nothing here runs code, hands over a credential, or changes
// anything.
const VIEWER_PERMISSIONS: readonly Permission[] = ['project.read']

// What a person who is not an admin holds: a template, and what narrows it.
export interface Assignment {
  role: 'developer' | 'viewer' | 'member'
  // Every project, or these, by id. An id and not a name: a name can be
  // reused after a delete, and a list must not come to mean another project.
  projects: 'all' | string[]
  // Developer only. Whether secrets.read is included.
  secrets: boolean
  // Developer only. Whether database.query and app.deploy are included.
  runsCode: boolean
  // Developer only. Whether project.create is included.
  createProjects: boolean
}

// Today's developer, exactly. A person who had CLI access before this
// existed holds this, so nobody's access changed when it shipped.
export const DEVELOPER_DEFAULTS: Assignment = {
  role: 'developer',
  projects: 'all',
  secrets: true,
  runsCode: true,
  createProjects: true,
}

// In the org, and nothing in the control plane. Apps arrive with Phase D.
export const MEMBER: Assignment = { role: 'member', projects: [], secrets: false, runsCode: false, createProjects: false }

// What a caller holds, as the gate sees it.
//
//   everything  an admin, and the box owner.
//   assigned    a person with an assignment.
//   none        an account that is in no org and is not an admin.
export type Access = { kind: 'everything' } | { kind: 'assigned'; assignment: Assignment } | { kind: 'none' }

// Every permission this access holds, whatever the project.
export function permissionsOf(access: Access): Permission[] {
  if (access.kind === 'everything') {
    return PERMISSIONS.map((info) => info.name)
  }
  if (access.kind === 'none') {
    return []
  }
  const { assignment } = access
  if (assignment.role === 'member') {
    return []
  }
  if (assignment.role === 'viewer') {
    return [...VIEWER_PERMISSIONS]
  }
  return DEVELOPER_PERMISSIONS.filter((permission) => {
    if (permission === 'secrets.read') return assignment.secrets
    if (permission === 'database.query' || permission === 'app.deploy') return assignment.runsCode
    if (permission === 'project.create') return assignment.createProjects
    return true
  })
}

// The question. May this access do `permission`, on this project when the
// permission is about a project.
//
// `projectId` is null when the request is about no project in particular,
// or about one that cannot be found. For a project permission that is
// allowed only to someone with every project: a person with a list may act
// on what is in their list and on nothing else.
export function can(access: Access, permission: Permission, projectId?: string | null): boolean {
  if (access.kind === 'everything') {
    return true
  }
  if (!permissionsOf(access).includes(permission)) {
    return false
  }
  if (permissionInfo(permission).scope !== 'project') {
    return true
  }
  const { projects } = (access as { assignment: Assignment }).assignment
  if (projects === 'all') {
    return true
  }
  return typeof projectId === 'string' && projects.includes(projectId)
}

// Whether this access may see this project at all. The filter for lists.
export function canSeeProject(access: Access, projectId: string): boolean {
  return can(access, 'project.read', projectId)
}

// A few words for a list: "Developer, 2 projects, no secrets".
export function describeAccess(access: Access): string {
  if (access.kind === 'everything') {
    return 'Everything'
  }
  if (access.kind === 'none') {
    return 'Nothing'
  }
  const { assignment } = access
  if (assignment.role === 'member') {
    return 'No Studio access'
  }
  const parts = [assignment.role === 'viewer' ? 'Viewer' : 'Developer']
  if (assignment.projects === 'all') {
    parts.push('all projects')
  } else if (assignment.projects.length === 0) {
    parts.push('no projects')
  } else {
    parts.push(`${assignment.projects.length} ${assignment.projects.length === 1 ? 'project' : 'projects'}`)
  }
  if (assignment.role === 'developer') {
    if (!assignment.secrets) parts.push('no secrets')
    if (!assignment.runsCode) parts.push('no code')
  }
  return parts.join(', ')
}

// The same, for the record of changes, where a row has to show everything
// that changed. Two things the short form leaves out are said here when they
// differ from what the project choice implies: someone limited to a list who
// may still make projects, and someone with every project who may not.
export function describeAccessInFull(access: Access): string {
  const short = describeAccess(access)
  if (access.kind !== 'assigned' || access.assignment.role !== 'developer') {
    return short
  }
  const { projects, createProjects } = access.assignment
  if (projects !== 'all' && createProjects) return `${short}, may make projects`
  if (projects === 'all' && !createProjects) return `${short}, may not make projects`
  return short
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function refuse(message: string): never {
  throw new HobbyError(
    'usage',
    message,
    'an assignment is { "role": "developer" | "viewer" | "member", "projects": "all" | [ids], "secrets": bool, "runsCode": bool, "createProjects": bool }'
  )
}

function readSwitch(input: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = input[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') refuse(`${key} must be true or false`)
  return value
}

// Checks an assignment someone is asking to set, and fills what they left
// out. Anything it cannot make sense of is refused: access is not a place
// for a best guess.
export function assertAssignment(input: unknown): Assignment {
  if (!isRecord(input)) {
    refuse('an assignment must be an object')
  }
  const role = input['role']
  if (role !== 'developer' && role !== 'viewer' && role !== 'member') {
    refuse('role must be developer, viewer or member. An admin has no assignment: that is decided separately')
  }

  if (role === 'member') {
    const given = input['projects']
    if (given !== undefined && !(Array.isArray(given) && given.length === 0)) {
      refuse('a member has no projects')
    }
    for (const key of ['secrets', 'runsCode', 'createProjects']) {
      if (input[key] === true) refuse(`a member does not have ${key}`)
    }
    return { ...MEMBER, projects: [] }
  }

  let projects: 'all' | string[] = 'all'
  const given = input['projects']
  if (given !== undefined && given !== 'all') {
    if (!Array.isArray(given) || !given.every((id): id is string => typeof id === 'string' && id.length > 0)) {
      refuse('projects must be "all" or a list of project ids')
    }
    if (new Set(given).size !== given.length) {
      refuse('projects lists the same project twice')
    }
    projects = [...given]
  }

  if (role === 'viewer') {
    for (const key of ['secrets', 'runsCode', 'createProjects']) {
      if (input[key] === true) refuse(`a viewer does not have ${key}. That is what makes it read only`)
      if (input[key] !== undefined && typeof input[key] !== 'boolean') refuse(`${key} must be true or false`)
    }
    return { role, projects, secrets: false, runsCode: false, createProjects: false }
  }

  return {
    role,
    projects,
    secrets: readSwitch(input, 'secrets', true),
    runsCode: readSwitch(input, 'runsCode', true),
    // Someone given every project may make more. Someone given a list may
    // not, unless that is asked for: a list is usually a boundary.
    createProjects: readSwitch(input, 'createProjects', projects === 'all'),
  }
}

// Reads what is stored for a person. Never throws: a stored value that
// cannot be read gives the least access there is, not an error on every
// request that person makes.
//
// Two shapes are stored. The current one carries `v: 2`. The one before it
// was `{ enabled, scope }`, from when CLI access was one switch: enabled was
// today's developer, and that is what it reads as.
export function parseAssignment(stored: string | null | undefined): Assignment {
  if (typeof stored !== 'string' || stored === '') {
    return { ...MEMBER, projects: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(stored)
  } catch {
    return { ...MEMBER, projects: [] }
  }
  if (!isRecord(parsed)) {
    return { ...MEMBER, projects: [] }
  }
  if (parsed['v'] === 2) {
    try {
      return assertAssignment(parsed)
    } catch {
      return { ...MEMBER, projects: [] }
    }
  }
  return parsed['enabled'] === true ? { ...DEVELOPER_DEFAULTS } : { ...MEMBER, projects: [] }
}

// What is written. The version is what lets parseAssignment tell the shapes
// apart.
export function serializeAssignment(assignment: Assignment): string {
  return JSON.stringify({ v: 2, ...assignment })
}

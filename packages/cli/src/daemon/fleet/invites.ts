// Invites and the authority's half of a join
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F2).
//
//   createInvite     `hobby fleet invite` (POST /v1/fleet/invites, the
//                    authority's socket): a single-use Headscale pre-auth key
//                    that expires with the invite, a one-time secret kept as
//                    its SHA-256 in fleet/authority/invites.json, and the
//                    join token (token.ts), returned once and kept nowhere.
//   claimJoin        the join endpoint, `POST /v1/fleet/join` on the fleet
//                    listener, the one route that takes no client
//                    certificate (F5). Steps 4 to 6: the checks, the claim,
//                    the node's certificates, its etcd user and a new epoch
//                    of the fleet document with it as a non-voter.
//   confirmJoin      `POST /v1/fleet/join/confirm`, with the node's new
//                    client certificate: the end of step 7. The invite goes
//                    from `claimed` to `joined`.
//   sweepMeshNodes   every minute: deletes from Headscale every node that is
//                    not a member and whose invite is no longer open
//                    (refused, expired, or none), so an abandoned or stolen
//                    join leaves no box on the mesh.
//
// An invite is `open`, then `claimed` (step 5) and `joined` (confirmed), or
// `refused` (step 4). The states and the file are the authority's alone:
// invites are never kept in etcd, where a voter can write anything.
//
// How a join is tied to the box that makes it: the request comes over the
// mesh, so its source address is the box's mesh IP, which Headscale gave it
// at step 2. The authority looks that address up in Headscale and requires
// the node there to have joined with this invite's own pre-auth key
// (Headscale keeps `pre_auth_key.id` for every node). So the secret alone is
// not enough, and neither is being on the mesh: the request must come from
// the box that spent this invite's key. That is the binding open question 7
// describes; the secret is kept beside it, as the spec does until the owner
// decides.
//
// The invite file's lock is the daemon's: one daemon per box
// (single-instance.ts) is the only writer, and every change to the file goes
// through withInviteLock, so a claim is read, checked and written with no
// other change between.
//
// Not built here: voter promotion (step 9, F3), recording an identity node
// (step 8, which needs the org's assertion key from ADR 0026 Phase E, so a
// box with an Organization is refused for now), and an admin inviting from
// another node with an assertion (needs Phase E).

import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { HobbyError, validateName, type Paths } from '@hobby.sh/core'
import type { DaemonContext } from '../context.js'
import type { RouteResult } from '../route-table.js'
import { DEFAULT_FLEET_PORT, requireFinishedAuthority, updateFleetDocument, withAuthorityIndex } from './authority.js'
import { caFiles, isJsonObject, loadAuthorityCa, readFleetJson, writeFileAtomic } from './ca-store.js'
import { AUTHORITY_NODE_ID, ROOT_COMMON_NAME, certificateToPem, signRequest } from './ca.js'
import { certificateFingerprint, readLocalFleetDocument, type FleetDocument, type VerifiedFleetDocument } from './document.js'
import { fleetLayout } from './etcd-config.js'
import { INDEX_PREFIX } from './index-client.js'
import { buildView } from './index-view.js'
import { fleetUserId } from './init.js'
import { leaveMeshDue, readRemovals } from './removal-records.js'
import { defaultFleetSystem, type FleetSystem } from './system.js'
import { encodeJoinToken, secretHash } from './token.js'

// `removed`: the node that claimed it left or was removed (F6). Its secret
// and keys resume nothing.
export type InviteState = 'open' | 'claimed' | 'joined' | 'refused' | 'removed'

export interface InviteClaim {
  nodeId: string
  label: string
  meshIp: string
  headscaleNodeId: string
  // SHA-256 of each signing request's public key (SPKI DER). A resumed
  // join must bring the same keys.
  clientKeySha256: string
  listenerKeySha256: string
  claimedAt: string
  // The certificates signed at step 6, PEM, so a lost answer can be sent
  // again. Not secret.
  certificates?: { client: string; listener: string }
  // The fleet document epoch that first listed the node.
  epoch?: number
}

export interface InviteRecord {
  // A short id for people and logs. Not the secret, and not derived from it.
  id: string
  secretSha256: string
  state: InviteState
  createdAt: string
  expiresAt: string
  // Recorded for F3's voter promotion, which is not built.
  noVote: boolean
  identity: boolean
  // Headscale's id for the invite's pre-auth key. The key itself is only in
  // the token.
  preAuthKeyId: string
  refused?: { at: string; reasons: string[] }
  claim?: InviteClaim
  joinedAt?: string
  removedAt?: string
}

interface InviteFile {
  version: 1
  invites: InviteRecord[]
}

export const DEFAULT_INVITE_EXPIRY = '1h'
const MIN_EXPIRY_MINUTES = 5
const MAX_EXPIRY_MINUTES = 7 * 24 * 60

// --- the file ------------------------------------------------------------------

let inviteQueue: Promise<unknown> = Promise.resolve()

export function withInviteLock<T>(body: () => Promise<T>): Promise<T> {
  const next = inviteQueue.then(body, body)
  inviteQueue = next.catch(() => {})
  return next
}

export function readInvites(paths: Paths): InviteRecord[] {
  const parsed = readFleetJson<InviteFile>(fleetLayout(paths.fleetDir).invites, isJsonObject)
  return parsed !== null && Array.isArray(parsed.invites) ? parsed.invites : []
}

function saveInvites(paths: Paths, invites: InviteRecord[]): void {
  const file: InviteFile = { version: 1, invites }
  writeFileAtomic(fleetLayout(paths.fleetDir).invites, `${JSON.stringify(file, null, 2)}\n`, 0o600)
}

// `1h`, `30m`, `2d` to minutes, within 5 minutes and 7 days.
export function parseExpiry(text: string): number {
  const match = /^(\d{1,5})(m|h|d)$/.exec(text)
  if (match === null) throw new HobbyError('usage', `--expires takes minutes, hours or days, like 30m, 1h or 2d, not ${text}`)
  const minutes = Number(match[1]) * (match[2] === 'm' ? 1 : match[2] === 'h' ? 60 : 24 * 60)
  if (minutes < MIN_EXPIRY_MINUTES || minutes > MAX_EXPIRY_MINUTES) {
    throw new HobbyError('usage', `an invite lasts from ${MIN_EXPIRY_MINUTES} minutes to 7 days, not ${text}`)
  }
  return minutes
}

// --- inviting ------------------------------------------------------------------

export interface InviteInput {
  expires?: string
  noVote?: boolean
  identity?: boolean
}

export interface InviteResult {
  invite: { id: string; createdAt: string; expiresAt: string; noVote: boolean; identity: boolean }
  fleet: { name: string; host: string }
  // The join token. Shown once: the authority keeps only the secret's hash
  // and the pre-auth key's id.
  token: string
}

export async function createInvite(ctx: DaemonContext, input: InviteInput, now: Date = new Date()): Promise<InviteResult> {
  const minutes = parseExpiry(input.expires ?? DEFAULT_INVITE_EXPIRY)
  const { record } = requireFinishedAuthority(ctx.paths)
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  const userId = await fleetUserId(system)
  // Single use is Headscale's default for `preauthkeys create`.
  const key = await system.headscale.createPreAuthKey(userId, `${minutes}m`)
  const secret = randomBytes(32).toString('base64url')
  const invite: InviteRecord = {
    id: randomBytes(4).toString('hex'),
    secretSha256: secretHash(secret),
    state: 'open',
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + minutes * 60_000).toISOString(),
    noVote: input.noVote === true,
    identity: input.identity === true,
    preAuthKeyId: key.id,
  }
  await withInviteLock(async () => {
    saveInvites(ctx.paths, [...readInvites(ctx.paths), invite])
  })
  const caPem = readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate, 'utf8')
  const token = encodeJoinToken({
    fleet: record.name,
    host: record.host,
    meshIp: record.meshIp,
    port: ctx.config.fleetPort ?? DEFAULT_FLEET_PORT,
    caSha256: certificateFingerprint(caPem),
    caPem,
    authKey: key.key,
    secret,
  })
  return {
    invite: { id: invite.id, createdAt: invite.createdAt, expiresAt: invite.expiresAt, noVote: invite.noVote, identity: invite.identity },
    fleet: { name: record.name, host: record.host },
    token,
  }
}

// --- the join endpoint ---------------------------------------------------------

export interface JoinRequest {
  secret: string
  label: string
  // PKCS#10, PEM. Only the keys are used (signRequest).
  requests: { client: string; listener: string }
  projects: string[]
  org: { name: string } | null
  assertionKey: string | null
}

export interface JoinAnswer {
  nodeId: string
  label: string
  meshIp: string
  fleet: { id: string; name: string }
  certificates: { client: string; listener: string }
  // The current fleet document, a JWT the node verifies against the CA it
  // pinned.
  document: string
  noVote: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseJoinRequest(body: unknown): JoinRequest {
  const usage = (message: string): never => {
    throw new HobbyError('usage', `the join request is malformed: ${message}`)
  }
  if (!isRecord(body)) usage('not an object')
  const b = body as Record<string, unknown>
  const requests = b['requests']
  if (typeof b['secret'] !== 'string' || b['secret'] === '') usage('secret is missing')
  if (typeof b['label'] !== 'string') usage('label is missing')
  if (!isRecord(requests) || typeof requests['client'] !== 'string' || typeof requests['listener'] !== 'string') usage('requests.client and requests.listener are missing')
  const projects = b['projects']
  if (!Array.isArray(projects) || !projects.every((p) => typeof p === 'string')) usage('projects is not a list of names')
  const org = b['org']
  if (org !== null && !(isRecord(org) && typeof org['name'] === 'string')) usage('org is neither null nor { name }')
  const assertionKey = b['assertionKey']
  if (assertionKey !== null && typeof assertionKey !== 'string') usage('assertionKey is neither null nor a string')
  return {
    secret: b['secret'] as string,
    label: b['label'] as string,
    requests: { client: (requests as Record<string, string>)['client'] as string, listener: (requests as Record<string, string>)['listener'] as string },
    projects: projects as string[],
    org: org === null ? null : { name: String((org as Record<string, unknown>)['name']) },
    assertionKey: assertionKey as string | null,
  }
}

// What is wrong with a label, or null. Labels follow the project-name rule,
// and `authority`, `root` and anything shaped like a node id are refused, so
// a command taking `<node>` can take either (F2 step 6).
export function labelProblem(label: string): string | null {
  try {
    validateName(label)
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  if (label === AUTHORITY_NODE_ID || label === ROOT_COMMON_NAME) return `the label ${label} is reserved`
  if (label.startsWith('node-')) return `a label may not start with node-, which is how node ids start`
  return null
}

async function requestKey(pem: string, which: string): Promise<string> {
  let request: x509.Pkcs10CertificateRequest
  try {
    request = new x509.Pkcs10CertificateRequest(pem)
  } catch {
    throw new HobbyError('usage', `the ${which} signing request is not PKCS#10`)
  }
  if (!(await request.verify())) throw new HobbyError('usage', `the ${which} signing request is not signed by the key it carries`)
  // Here, before the invite is claimed: found only at signing, a key of
  // another kind left the invite `claimed` for good with nothing signed (the
  // review of 2026-12-24, M9).
  const algorithm = request.publicKey.algorithm as { name?: string; namedCurve?: string }
  if (algorithm.name !== 'ECDSA' || algorithm.namedCurve !== 'P-256') {
    throw new HobbyError('usage', `every leaf certificate is ECDSA P-256, and the key of the ${which} signing request is not`)
  }
  return createHash('sha256').update(new Uint8Array(request.publicKey.rawData)).digest('hex')
}

function normalizeAddress(address: string | null): string | null {
  if (address === null) return null
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
}

// The mark on an answer that says "this invite will never work": the one
// thing that lets the joining node undo what it has done (join.ts
// undoRefusedJoin). Every other failure, from this file or from anything
// between the two boxes, carries no mark, and the node keeps its state for
// `--resume` (the review of 2026-12-24, S8).
export const INVITE_REFUSED = 'invite'

// A refusal of the invite itself.
function refusal(status: number, code: string, message: string, reasons?: string[], hint?: string): RouteResult {
  return { status, body: { error: { code, message, refused: INVITE_REFUSED, ...(reasons !== undefined ? { reasons } : {}), ...(hint !== undefined ? { hint } : {}) } } }
}

async function currentDocument(paths: Paths, fleetId: string): Promise<VerifiedFleetDocument> {
  const document = await readLocalFleetDocument(fleetLayout(paths.fleetDir).document, {
    fleetCa: readFileSync(caFiles(paths.fleetCaDir, 'fleet').certificate, 'utf8'),
    fleetId,
  })
  if (document === null) throw new HobbyError('conflict', 'this authority holds no fleet document')
  return document
}

function memberAt(document: FleetDocument, address: string): boolean {
  return document.members.some((m) => m.meshAddress === address)
}

// The join endpoint (F2 steps 4 to 6). `remoteAddress` is where the request
// came from on the mesh. Answers rather than throws for every refusal the
// node should show its operator.
export async function claimJoin(ctx: DaemonContext, remoteAddress: string | null, body: unknown, now: Date = new Date()): Promise<RouteResult> {
  const request = parseJoinRequest(body)
  const { record } = requireFinishedAuthority(ctx.paths)
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  const callerIp = normalizeAddress(remoteAddress)
  const clientKey = await requestKey(request.requests.client, 'client')
  const listenerKey = await requestKey(request.requests.listener, 'listener')
  const hash = secretHash(request.secret)

  return withInviteLock(async () => {
    const invites = readInvites(ctx.paths)
    const invite = invites.find((i) => i.secretSha256 === hash)
    if (invite === undefined) {
      return refusal(403, 'forbidden', 'no invite of this fleet has that secret', undefined, 'ask the fleet\'s owner for a new invite')
    }
    const save = (): void => saveInvites(ctx.paths, invites)

    // F6: a node that left or was removed still holds the secret and the
    // keys it joined with, and this route asks for no certificate. Its
    // invite resumes nothing: coming back is a new invite.
    if (invite.state === 'removed') {
      return refusal(409, 'conflict', `the box that joined with this invite, ${invite.claim?.label ?? 'a node'}, was taken out of the fleet`, undefined, 'ask for a new invite: joining again makes it a new node')
    }
    if (invite.state === 'claimed' || invite.state === 'joined') {
      const claim = invite.claim
      // `--resume` after a lost answer: the same box (address) with the same
      // keys proves itself with the secret it claimed with (step 6).
      if (claim !== undefined && claim.meshIp === callerIp && claim.clientKeySha256 === clientKey && claim.listenerKeySha256 === listenerKey) {
        return finishClaim(ctx, system, record, invite, save, request)
      }
      return refusal(409, 'conflict', 'this invite has been used already', undefined, 'every invite works once: ask for a new one')
    }
    if (invite.state === 'refused') {
      return refusal(409, 'conflict', `this invite was refused: ${(invite.refused?.reasons ?? []).join('; ')}`, invite.refused?.reasons ?? [], 'make a new invite once the cause is fixed')
    }

    // Step 4: every check, every reason.
    const document = (await currentDocument(ctx.paths, record.fleetId)).document
    const reasons: string[] = []
    if (now.getTime() >= Date.parse(invite.expiresAt)) reasons.push(`the invite expired at ${invite.expiresAt}`)
    const nodes = await system.headscale.listNodes()
    const meshNode = callerIp === null ? undefined : nodes.find((n) => n.ipAddresses.includes(callerIp))
    if (callerIp !== null && memberAt(document, callerIp)) {
      reasons.push(`${callerIp} is already a member of the fleet`)
    } else if (meshNode === undefined) {
      reasons.push(`the request did not come from a box on the fleet's mesh (${callerIp ?? 'no address'})`)
    } else if (meshNode.preAuthKeyId !== invite.preAuthKeyId) {
      reasons.push(`the box at ${callerIp ?? ''} did not join the mesh with this invite's key`)
    }
    const labelWrong = labelProblem(request.label)
    if (labelWrong !== null) reasons.push(labelWrong)
    else if (document.members.some((m) => m.label === request.label) || invites.some((i) => i.state === 'claimed' && i.claim?.label === request.label)) {
      reasons.push(`the label ${request.label} is used by a member already`)
    } else if (document.removed.some((r) => r.label === request.label)) {
      // Its projects are still in the index under that label (F6), and
      // `hobby fleet forget-projects <label>` has to mean that node.
      reasons.push(`the label ${request.label} is still listed for a node that was removed from the fleet with its projects in the index: \`hobby fleet forget-projects ${request.label}\` on the authority frees it, or join under another label`)
    }
    const taken = await takenProjectNames(system, ctx.paths, record.meshIp, request.projects, document)
    for (const name of taken) reasons.push(`the project name ${name} is taken in the fleet`)
    if (request.org !== null) {
      if (!invite.identity) {
        reasons.push(`this box has an Organization, ${request.org.name}, and the invite was not made with --identity`)
      } else if (document.identity !== null) {
        reasons.push(`the fleet has an identity node already, ${document.identity.node}`)
      } else if (request.assertionKey === null) {
        reasons.push('a box with an Organization joins as the identity node with its assertion key, which is ADR 0026 Phase E and not built yet')
      }
    }

    if (reasons.length > 0) {
      invite.state = 'refused'
      invite.refused = { at: now.toISOString(), reasons }
      save()
      // The box's mesh node goes: the pre-auth key was spent at step 2, and
      // a refused box has no business on the mesh. Never a member's.
      for (const node of nodes) {
        const mine = (callerIp !== null && node.ipAddresses.includes(callerIp)) || node.preAuthKeyId === invite.preAuthKeyId
        if (mine && !node.ipAddresses.some((ip) => memberAt(document, ip))) {
          await system.headscale.deleteNode(node.id).catch(() => {})
        }
      }
      return refusal(409, 'conflict', `the authority refused this join: ${reasons.join('; ')}`, reasons, 'fix the cause, then ask for a new invite: this one is spent')
    }

    // Step 5: the claim, under the lock, while the invite is still open.
    invite.state = 'claimed'
    invite.claim = {
      nodeId: `node-${randomUUID()}`,
      label: request.label,
      meshIp: callerIp as string,
      headscaleNodeId: (meshNode as { id: string }).id,
      clientKeySha256: clientKey,
      listenerKeySha256: listenerKey,
      claimedAt: now.toISOString(),
    }
    save()
    return finishClaim(ctx, system, record, invite, save, request)
  })
}

// Which of a joining box's project names the fleet has already: a name
// key, or a ready record of that name with its key missing, a member's or
// a removed node's (F6: that record holds the name until `hobby fleet
// forget-projects`, as it does for a create, index-node.ts reserve).
async function takenProjectNames(system: FleetSystem, paths: Paths, meshIp: string, names: readonly string[], document: FleetDocument): Promise<string[]> {
  if (names.length === 0) return []
  return withAuthorityIndex(system, paths, meshIp, 'node-client', async (admin) => {
    const view = buildView((await admin.readPrefix(INDEX_PREFIX)).entries, document, null)
    const held = new Set([...view.records, ...view.gone].filter((r) => r.state === 'ready').map((r) => r.name))
    return names.filter((name) => view.names.has(name) || held.has(name))
  })
}

// Step 6, each part done once and recorded, so a claim that stopped part way
// (etcd down, a lost answer) is finished by the node's `--resume`.
async function finishClaim(
  ctx: DaemonContext,
  system: FleetSystem,
  record: { name: string; meshIp: string; fleetId: string },
  invite: InviteRecord,
  save: () => void,
  request?: JoinRequest
): Promise<RouteResult> {
  const claim = invite.claim as InviteClaim
  if (claim.certificates === undefined) {
    if (request === undefined) throw new HobbyError('internal', 'a resumed claim with no certificates and no signing requests')
    const fleetCa = await loadAuthorityCa(ctx.paths, 'fleet')
    // The authority decides everything the certificates say (F2 step 6):
    // the requests supply the keys and nothing else.
    const client = await signRequest(fleetCa, request.requests.client, { profile: 'node-client', nodeId: claim.nodeId })
    const listener = await signRequest(fleetCa, request.requests.listener, { profile: 'listener', nodeId: claim.nodeId, meshIp: claim.meshIp })
    claim.certificates = { client: certificateToPem(client), listener: certificateToPem(listener) }
    save()
  }
  const certificates = claim.certificates
  // Whatever the invite's state says: a certificate the document revokes
  // is a node taken out (F6), and nothing here puts its etcd user back or
  // lists it again.
  const fingerprint = certificateFingerprint(certificates.client)
  if ((await currentDocument(ctx.paths, record.fleetId)).document.revoked.some((r) => r.fingerprint === fingerprint)) {
    return refusal(409, 'conflict', `${claim.label} was taken out of the fleet, and its certificate is revoked`, undefined, 'ask for a new invite: joining again makes it a new node')
  }
  await withAuthorityIndex(system, ctx.paths, record.meshIp, 'root', (admin) => admin.ensureNodeUser(claim.nodeId))
  const document = await updateFleetDocument(system, ctx.paths, record.meshIp, record.fleetId, (draft) => {
    if (draft.members.some((m) => m.id === claim.nodeId)) return false
    draft.members.push({
      id: claim.nodeId,
      label: claim.label,
      meshAddress: claim.meshIp,
      role: 'nonvoter',
      certFingerprints: [fingerprint],
      joinedAt: claim.claimedAt,
    })
    return true
  })
  if (claim.epoch === undefined) {
    claim.epoch = document.document.epoch
    save()
  }
  const answer: JoinAnswer = {
    nodeId: claim.nodeId,
    label: claim.label,
    meshIp: claim.meshIp,
    fleet: { id: record.fleetId, name: record.name },
    certificates,
    document: document.jwt,
    noVote: invite.noVote,
  }
  return { status: 200, body: answer }
}

// F6: the invite of a node that is leaving or being removed stops resuming
// (claimJoin). Under the invite lock, so a claim in flight is finished
// first and none starts after.
export async function retireInvite(paths: Paths, nodeId: string, now: Date = new Date()): Promise<void> {
  await withInviteLock(async () => {
    const invites = readInvites(paths)
    let changed = false
    for (const invite of invites) {
      if (invite.claim?.nodeId !== nodeId || (invite.state !== 'claimed' && invite.state !== 'joined')) continue
      invite.state = 'removed'
      invite.removedAt = now.toISOString()
      changed = true
    }
    if (changed) saveInvites(paths, invites)
  })
}

// The end of step 7: the node holds its certificates and the document.
export async function confirmJoin(ctx: DaemonContext, nodeId: string, now: Date = new Date()): Promise<RouteResult> {
  return withInviteLock(async () => {
    const invites = readInvites(ctx.paths)
    const invite = invites.find((i) => i.claim?.nodeId === nodeId)
    // Not a refusal of an invite: the confirmation of a join that is done.
    if (invite === undefined) return { status: 404, body: { error: { code: 'not_found', message: `no invite was claimed by ${nodeId}` } } }
    if (invite.state === 'claimed') {
      invite.state = 'joined'
      invite.joinedAt = now.toISOString()
      saveInvites(ctx.paths, invites)
    }
    return { status: 200, body: { nodeId, invite: invite.id, state: invite.state } }
  })
}

// --- the minute sweep ----------------------------------------------------------

export const SWEEP_EVERY_MS = 60_000

// Deletes every Headscale node that is not a member in the fleet document
// and whose invite is no longer open (refused, expired, or none at all).
// A `claimed` invite's node is spared: it is a member as soon as step 6
// publishes the document, and until then `--resume` may still finish it
// (an abandoned one is `hobby fleet remove`'s, F6). So is the node of a
// leave the authority is still working on or has only just answered (F6,
// removal-records.ts leaveMeshDue): it is no member once the document step
// is done, and it needs the mesh until it has the answer. Returns the ids
// deleted.
export async function sweepMeshNodes(ctx: DaemonContext, now: Date = new Date()): Promise<string[]> {
  let record: { fleetId: string }
  try {
    record = requireFinishedAuthority(ctx.paths).record
  } catch {
    return []
  }
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  const document = (await currentDocument(ctx.paths, record.fleetId)).document
  const invites = readInvites(ctx.paths)
  const leaving = readRemovals(ctx.paths)
    .filter((r) => r.finishedAt === undefined && !leaveMeshDue(r, system.timing.leaveGraceMs, now))
    .map((r) => r.meshAddress)
  const deleted: string[] = []
  for (const node of await system.headscale.listNodes()) {
    if (node.ipAddresses.some((ip) => memberAt(document, ip))) continue
    if (node.ipAddresses.some((ip) => leaving.includes(ip))) continue
    const invite = node.preAuthKeyId === null ? undefined : invites.find((i) => i.preAuthKeyId === node.preAuthKeyId)
    if (invite !== undefined && invite.state === 'claimed') continue
    if (invite !== undefined && invite.state === 'open' && Date.parse(invite.expiresAt) > now.getTime()) continue
    await system.headscale.deleteNode(node.id)
    deleted.push(node.id)
  }
  return deleted
}

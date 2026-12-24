// A whole fleet in one process, for the fleet tests: an authority made by
// `hobby fleet init` against fakes, data nodes joined by `joinFleet`, and
// each side's calls dispatched to the other's routes with the caller's
// certificate. Moved out of fleet-voters.test.ts, which it was written for.

import 'reflect-metadata'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HobbyError } from '@hobby.sh/core'
import { run, type Io } from '../src/cli/main.js'
import type { DaemonContext } from '../src/daemon/context.js'
import { caFiles } from '../src/daemon/fleet/ca-store.js'
import { parseCertificate, revocationListIsFrom } from '../src/daemon/fleet/ca.js'
import { readLocalFleetDocument } from '../src/daemon/fleet/document.js'
import { fleetLayout } from '../src/daemon/fleet/etcd-config.js'
import type { FleetHttpRequest } from '../src/daemon/fleet/fleet-client.js'
import { createInvite } from '../src/daemon/fleet/invites.js'
import { joinFleet } from '../src/daemon/fleet/join.js'
import { FLEET_ROUTES, authorityRoutes, dispatchFleetCall, nodeRoutes } from '../src/daemon/fleet/listener.js'
import { fakeFleet, type FakeFleet } from './fleet-fakes.js'
import { buildContext, withSocketDaemon } from './identity-helpers.js'

export async function hobby(argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env, cwd: mkdtempSync(join(tmpdir(), 'hobby-voters-cwd-')), isTTY: false, readLine: async () => '' }
  return { code: await run(argv, io), out, err }
}

export interface Box {
  ctx: DaemonContext
  fake: FakeFleet
  ip: string
  label: string
  id: string
  // Unreachable on the fleet listener.
  down?: boolean
  // Its etcd refuses every peer, as with a malformed list.
  peerRefuses?: boolean
}

export interface Fleet {
  env: NodeJS.ProcessEnv
  ctx: DaemonContext
  fake: FakeFleet
  boxes: Map<string, Box>
  calls: string[]
}

export const AUTHORITY_IP = '100.64.0.1'

export function fleetCaPem(ctx: DaemonContext): string {
  return readFileSync(caFiles(ctx.paths.fleetCaDir, 'fleet').certificate, 'utf8')
}

export function fleetIdOf(ctx: DaemonContext): string {
  return (JSON.parse(readFileSync(fleetLayout(ctx.paths.fleetDir).authorityRecord, 'utf8')) as { fleetId: string }).fleetId
}

export async function authorityDocument(ctx: DaemonContext) {
  const doc = await readLocalFleetDocument(fleetLayout(ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(ctx), fleetId: fleetIdOf(ctx) })
  assert.ok(doc)
  return doc
}

export async function peerOf(req: FleetHttpRequest, caPem: string) {
  if (req.client === undefined) return { der: null as Uint8Array | null, authorized: false, error: null as string | null }
  const cert = parseCertificate(req.client.certPem)
  const authorized = await cert.verify({ publicKey: parseCertificate(caPem).publicKey })
  return { der: new Uint8Array(cert.rawData), authorized, error: authorized ? null : 'CERT_SIGNATURE_FAILURE' }
}

// etcd's peer port, as the F0 run saw it: refused while the list the
// member reads is missing, empty, or not a DER list from the peer CA.
export async function peerPort(f: Fleet, host: string): Promise<{ status: number; body: unknown }> {
  const peerCa = parseCertificate(readFileSync(caFiles(f.ctx.paths.fleetCaDir, 'peer').certificate, 'utf8'))
  const box = f.boxes.get(host)
  const layout = fleetLayout((host === AUTHORITY_IP ? f.ctx : (box as Box).ctx).paths.fleetDir)
  if (box?.peerRefuses === true || box?.down === true) throw new HobbyError('runtime_unavailable', `I could not reach ${host}:2380: tls: bad certificate (fake)`)
  if (!existsSync(layout.etcdPeerCrl) || !(await revocationListIsFrom(new Uint8Array(readFileSync(layout.etcdPeerCrl)), peerCa))) {
    throw new HobbyError('runtime_unavailable', `I could not reach ${host}:2380: x509: malformed crl (fake)`)
  }
  return { status: 200, body: [] }
}

// The authority's calls to each node's routes, and each node's calls to
// the authority's, through dispatchFleetCall with the caller's certificate.
export function wire(f: Fleet): void {
  // Headscale deleting a node is the mesh closing on it (F6): its tailscaled
  // is logged out, and nothing reaches it or comes from it.
  const deleteNode = f.fake.system.headscale.deleteNode.bind(f.fake.system.headscale)
  f.fake.system.headscale.deleteNode = async (id) => {
    const ips = f.fake.state.nodes.find((n) => n.id === id)?.ipAddresses ?? []
    await deleteNode(id)
    for (const ip of ips) {
      const box = f.boxes.get(ip)
      if (box !== undefined) box.fake.state.backend = 'NeedsLogin'
    }
  }
  f.fake.system.fleetHttp = async (req) => {
    f.calls.push(`${req.host}${req.path}`)
    if (req.port === 2380) return peerPort(f, req.host)
    const box = f.boxes.get(req.host)
    if (box === undefined || box.down === true || !onMesh(f, req.host)) throw new HobbyError('runtime_unavailable', `I could not reach the fleet listener at ${req.host}:${req.port}: connect ETIMEDOUT (fake)`)
    const doc = await readLocalFleetDocument(fleetLayout(box.ctx.paths.fleetDir).document, { fleetCa: fleetCaPem(f.ctx), fleetId: fleetIdOf(f.ctx) })
    assert.ok(doc)
    if (req.expect !== box.id) throw new HobbyError('conflict', `the server at ${req.host} is not ${req.expect} (fake TLS)`)
    const result = await dispatchFleetCall(
      [...FLEET_ROUTES, ...nodeRoutes(box.ctx)],
      { method: req.method, path: req.path, peer: await peerOf(req, fleetCaPem(f.ctx)), remoteAddress: AUTHORITY_IP, body: JSON.parse(JSON.stringify(req.body ?? null)) },
      doc,
      box.id
    )
    return { status: result.status, body: JSON.parse(JSON.stringify(result.body)) }
  }
}

export function onMesh(f: Fleet, ip: string): boolean {
  return f.fake.state.nodes.some((n) => n.ipAddresses.includes(ip))
}

export function wireNode(f: Fleet, node: FakeFleet): void {
  node.system.fleetHttp = async (req) => {
    if (!onMesh(f, node.state.meshIp)) throw new HobbyError('runtime_unavailable', `I could not reach the fleet listener at ${req.host}:${req.port}: connect ETIMEDOUT (fake, off the mesh)`)
    const doc = await authorityDocument(f.ctx)
    const result = await dispatchFleetCall(
      [...FLEET_ROUTES, ...authorityRoutes(f.ctx)],
      { method: req.method, path: req.path, peer: await peerOf(req, fleetCaPem(f.ctx)), remoteAddress: node.state.meshIp, body: JSON.parse(JSON.stringify(req.body ?? null)) },
      doc,
      'authority'
    )
    return { status: result.status, body: JSON.parse(JSON.stringify(result.body)) }
  }
}

export async function withFleet(fn: (f: Fleet) => Promise<void>): Promise<void> {
  const fake = fakeFleet()
  await withSocketDaemon(async (env, ctx) => {
    ctx.fleetSystem = fake.system
    const keyFile = join(mkdtempSync(join(tmpdir(), 'hobby-voters-key-')), 'k')
    const init = await hobby(['fleet', 'init', '--name', 'acme', '--host', 'auth.acme.test', '--recovery-key-out', keyFile, '--json'], env)
    assert.equal(init.code, 0, init.err.join('\n'))
    const f: Fleet = { env, ctx, fake, boxes: new Map(), calls: [] }
    wire(f)
    await fn(f)
  })
}

export async function join_(f: Fleet, label: string, ip: string, opts: { noVote?: boolean } = {}): Promise<Box> {
  const { token } = await createInvite(f.ctx, opts.noVote === true ? { noVote: true } : {})
  const fake = fakeFleet({ meshIp: ip, meshOf: f.fake, clusterOf: f.fake })
  fake.state.installed.delete('headscale')
  wireNode(f, fake)
  const ctx = buildContext(mkdtempSync(join(tmpdir(), 'hb-voter-')))
  ctx.fleetSystem = fake.system
  const result = await joinFleet(ctx, { token, label })
  const box: Box = { ctx, fake, ip, label, id: result.node.id }
  f.boxes.set(ip, box)
  return box
}

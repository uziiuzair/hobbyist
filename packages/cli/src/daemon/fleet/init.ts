// `hobby fleet init`, on the box that will be the authority
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1 "Creating
// a fleet"). Built, in order:
//
//   ca            step 3: the fleet CA, the peer CA and the empty peer list
//   headscale     step 2: /etc/headscale/config.yaml, then restart Headscale
//   mesh          step 4: the `fleet` Headscale user, a single-use pre-auth
//                 key, `tailscale up`, and the mesh IP from `tailscale status`
//   certificates  the authority's leaf certificates for that mesh IP (F1
//                 "Certificates"): node client, listener, etcd server, etcd
//                 peer and root
//   etcd          step 5: etcd.env, then restart etcd as the only voter
//   etcd-users    step 5: the root and authority users, the authority role,
//                 `auth enable`, then a read as each user
//   fleet-document  step 5: the first fleet document, epoch 1, the authority
//                 its only member, signed with the fleet CA (document.ts),
//                 kept in fleet/document.json and written to /hobby/v1/fleet
//   recovery-key  step 6: the recovery key's public half, kept in fleet.json.
//                 The CLI made the key pair and keeps the private half
//                 (recovery.ts); the daemon never sees it.
//
// Step 1's DNS check runs first on every run, and only warns: whether the
// name points at this box cannot be decided reliably from behind a
// provider's NAT (dns-check.ts, and the spec's amendment of 2026-12-15).
// Once every step is done, init asks the fleet listener to start, which it
// does when the daemon runs in authority mode (listener.ts).
//
// The CA step is the 2026-12-15 F1a slice and works as it did: everything is
// made in a staging directory and renamed into place as fleet/. Every later
// step talks to a system service, so it cannot be staged. Instead each
// finished step is recorded in fleet/authority/fleet.json, and running `hobby
// fleet init` again with the same --name and --host carries on from the
// first unfinished step. Every step can be run again safely: it rewrites the
// same config, makes in Headscale and etcd only what is missing, and reissues
// certificates. Another name or host, or a fleet whose steps are all done, is
// refused.
//
// The system services are reached only through `FleetSystem` (system.ts), so
// the whole flow is tested against fakes.

import { X509Certificate, createPrivateKey, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { HobbyError, normalizeHostname, validateName } from '@hobby.sh/core'
import { getOrg } from '@hobby.sh/identity'
import { parseTailscaleIp, redactSecrets } from '../tailnet.js'
import type { DaemonContext } from '../context.js'
import {
  AUTHORITY_CERTS,
  INIT_STEPS,
  certPaths,
  doneSteps,
  isFinished,
  publishFleetDocument,
  readAuthorityRecord,
  saveAuthorityRecord,
  withAuthorityIndex,
  writeFleetDocumentToIndex,
  type AuthorityRecord,
  type FleetListenerState,
  type InitStep,
} from './authority.js'
import { caFiles, createAuthorityCas, loadAuthorityCa, readPeerRevocationList, writeFileAtomic } from './ca-store.js'
import { AUTHORITY_NODE_ID, certificateToPem, generateLeafKeys, issueCertificate, privateKeyToPem, type CertificateAuthority } from './ca.js'
import { checkDns, type DnsCheck } from './dns-check.js'
import { FLEET_DOCUMENT_KEY, FLEET_PROTOCOL, certificateFingerprint, readLocalFleetDocument, type FleetDocument } from './document.js'
import { ETCD_CLIENT_PORT, fleetLayout } from './etcd-config.js'
import { writeAuthorityEtcdEnv } from './etcd-member.js'
import { FLEET_HEADSCALE_USER, renderHeadscaleConfig, type HeadscaleTls } from './headscale.js'
import { INDEX_PREFIX, type IndexAdmin, type IndexStatus } from './index-client.js'
import { checkRecoveryRecipient } from './recovery.js'
import { defaultFleetSystem, type FleetSystem } from './system.js'

export { INIT_STEPS, certPaths, type InitStep }

export interface FleetInitInput {
  name: string
  host: string
  // Paths on this box to a certificate and key for Headscale. Both or
  // neither; neither means Headscale's built-in ACME.
  tlsCert?: string
  tlsKey?: string
  // The recovery key's public half, an age X25519 recipient (recovery.ts).
  // Required until the recovery-key step is done; ignored after.
  recoveryRecipient?: string
  // The caller has the private half somewhere a person can get it: written
  // to a file, or on their screen. Only then is the recovery-key step done.
  // Without it the recipient is held as pending, the step stays open and the
  // result says so, and the caller asks again with this set once it has
  // shown the key (the review of 2026-12-24, S6).
  recoveryKeyShown?: boolean
}

export interface CaSummary {
  subject: string
  // SHA-256 of the DER certificate, lowercase hex. What a node pins at join.
  sha256: string
  notAfter: string
}

// The F1 steps this build does not do yet, in order. None since F1c: the
// field stays in the answer so a script that reads it keeps working.
export const NOT_BUILT_STEPS: readonly string[] = []

export interface FleetInitResult {
  fleet: { name: string; host: string; createdAt: string }
  // True when this run carried on from an earlier one that stopped.
  resumed: boolean
  ca: { dir: string; fleet: CaSummary; peer: CaSummary; peerRevocationList: { number: number; revoked: number } }
  headscale: { serverUrl: string; tls: HeadscaleTls['mode']; user: string }
  mesh: { ip: string; hostname: string; headscaleNodeId: string | null }
  etcd: { endpoint: string; version: string; memberId: string; authEnabled: boolean; made: string[] }
  dns: DnsCheck
  fleetDocument: { key: string; fleetId: string; epoch: number; authorityGeneration: number; members: string[] }
  // `made` is false when an earlier run made it: the private half was shown
  // then, and the recipient sent this time was not used. `pending` is true
  // when the recipient is held and not in use yet, because the caller has
  // not said the private half was shown: the fleet is not finished until it
  // does. `replacedUnconfirmed` says an earlier run left another recipient
  // pending, whose private half is now void.
  recoveryKey: { recipient: string; made: boolean; pending: boolean; replacedUnconfirmed: boolean }
  // Whether the fleet listener is serving, which it does in authority mode.
  listener: FleetListenerState
  notBuilt: string[]
}

// The authority's host name on the mesh, and its etcd member name.
export const AUTHORITY_HOSTNAME = AUTHORITY_NODE_ID
// A pre-auth key for the authority's own join. It is used at once.
const AUTHORITY_KEY_EXPIRY = '10m'

async function summarize(ca: CertificateAuthority): Promise<CaSummary> {
  const digest = Buffer.from(await ca.certificate.getThumbprint('SHA-256')).toString('hex')
  return { subject: ca.certificate.subject, sha256: digest, notAfter: ca.certificate.notAfter.toISOString() }
}

interface TlsFiles {
  cert: string
  key: string
}

// Checked before anything is written: the files exist, the certificate names
// --host, and the key belongs to it. Headscale would otherwise start and
// fail every client's TLS handshake, which tailscaled reports badly.
function readTlsFiles(input: FleetInitInput, host: string): TlsFiles | null {
  if (input.tlsCert === undefined && input.tlsKey === undefined) return null
  if (input.tlsCert === undefined || input.tlsKey === undefined) {
    throw new HobbyError('usage', '--tls-cert and --tls-key go together', 'give both, or neither for a certificate from Headscale\'s built-in ACME')
  }
  let cert: string
  let key: string
  try {
    cert = readFileSync(input.tlsCert, 'utf8')
    key = readFileSync(input.tlsKey, 'utf8')
  } catch (err) {
    throw new HobbyError('usage', `I could not read the TLS files: ${err instanceof Error ? err.message : String(err)}`)
  }
  let parsed: X509Certificate
  try {
    parsed = new X509Certificate(cert)
  } catch {
    throw new HobbyError('usage', `${input.tlsCert} is not a PEM certificate`)
  }
  if (parsed.checkHost(host) === undefined) {
    throw new HobbyError('usage', `the certificate in ${input.tlsCert} does not name ${host}`, 'Headscale serves it as https://' + host)
  }
  let matches = false
  try {
    matches = parsed.checkPrivateKey(createPrivateKey(key))
  } catch {
    throw new HobbyError('usage', `${input.tlsKey} is not a PEM private key`)
  }
  if (!matches) throw new HobbyError('usage', `the key in ${input.tlsKey} does not belong to the certificate in ${input.tlsCert}`)
  return { cert, key }
}

export async function waitFor<T>(system: FleetSystem, limitMs: number, attempt: () => Promise<T | null>): Promise<{ value: T | null; lastError: unknown }> {
  const started = Date.now()
  let lastError: unknown = null
  for (;;) {
    try {
      const value = await attempt()
      if (value !== null) return { value, lastError: null }
    } catch (err) {
      lastError = err
    }
    if (Date.now() - started >= limitMs) return { value: null, lastError }
    await system.sleep(system.timing.pollMs)
  }
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// One run at a time per daemon, which is one per box (single-instance.ts).
let running = false

export async function initFleet(ctx: DaemonContext, input: FleetInitInput, now: Date = new Date()): Promise<FleetInitResult> {
  // The fleet name follows the project-name rule (packages/core/src/names.ts),
  // which also keeps it safe inside the CAs' distinguished names.
  validateName(input.name)
  const host = normalizeHostname(input.host)
  const tlsFiles = readTlsFiles(input, host)
  const system = ctx.fleetSystem ?? defaultFleetSystem()
  if (system.platform !== 'linux') {
    throw new HobbyError('usage', `a fleet's authority runs Headscale, which runs on Linux, and this box is ${system.platform}`, 'make the fleet on a small Linux box of its own')
  }
  if (running) {
    throw new HobbyError('conflict', 'hobby fleet init is already running on this box', 'wait for it to finish')
  }
  running = true
  try {
    return await runInit(ctx, system, input, host, tlsFiles, now)
  } finally {
    running = false
  }
}

async function runInit(
  ctx: DaemonContext,
  system: FleetSystem,
  input: FleetInitInput,
  host: string,
  tlsFiles: TlsFiles | null,
  now: Date
): Promise<FleetInitResult> {
  const paths = ctx.paths
  const layout = fleetLayout(paths.fleetDir)

  let record: AuthorityRecord | null = null
  if (existsSync(paths.fleetDir)) {
    record = readAuthorityRecord(layout)
    if (record === null || record.name !== input.name || record.host !== host) {
      throw new HobbyError(
        'conflict',
        'this box is already part of a fleet',
        record === null ? `its fleet state is in ${paths.fleetDir}` : `it is the authority of ${record.name} (${record.host}); its fleet state is in ${paths.fleetDir}`
      )
    }
    if (isFinished(record)) {
      throw new HobbyError('conflict', `this box is already the authority of ${record.name}, and every step of making it is done`, `its fleet state is in ${paths.fleetDir}`)
    }
  }
  const resumed = record !== null

  // ADR 0024 decision 2: the authority holds no project and no org.
  const projects = ctx.store.listProjects()
  if (projects.length > 0) {
    throw new HobbyError(
      'conflict',
      `this box has ${projects.length === 1 ? 'a project' : `${projects.length} projects`}, and a fleet's authority holds none`,
      'make the fleet on a fresh, small box of its own'
    )
  }
  if (ctx.identity !== undefined) {
    const org = await getOrg(ctx.identity)
    if (org !== null) {
      throw new HobbyError('conflict', `this box has an Organization, ${org.name}, and a fleet's authority holds none`, 'make the fleet on a fresh, small box of its own')
    }
  }

  // Before anything is written: the services install.sh puts on an authority.
  const missing: string[] = []
  for (const service of ['headscale', 'tailscaled', 'etcd'] as const) {
    if (!(await system.services.installed(service))) missing.push(service)
  }
  if (missing.length > 0) {
    throw new HobbyError(
      'usage',
      `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not installed on this box`,
      'install the fleet authority first: ./install.sh --fleet-authority, as root'
    )
  }
  if (tlsFiles !== null && system.headscaleGroupId() === null) {
    throw new HobbyError('usage', 'there is no headscale group on this box, so Headscale could not read the TLS key', 'install the fleet authority first: ./install.sh --fleet-authority, as root')
  }

  // The recovery key's public half is needed at the last step, and asked
  // for before the first, so a run never stops there for want of it.
  let recoveryRecipient: string | null = null
  if (record === null || !doneSteps(record).includes('recovery-key')) {
    if (input.recoveryRecipient === undefined) {
      throw new HobbyError('usage', 'fleet init needs the recovery key\'s public half', '`hobby fleet init` makes the key pair and sends it; POST /v1/fleet/init takes it as recoveryRecipient')
    }
    recoveryRecipient = checkRecoveryRecipient(input.recoveryRecipient)
  }

  // Step 1, as a warning (dns-check.ts).
  const dns = await checkDns(host, system.dns)

  if (record === null) {
    record = await createFleetWithCas(paths.fleetDir, input.name, host, now)
  }

  const current: AuthorityRecord = record
  const mark = (step: InitStep): void => {
    const done = doneSteps(current)
    if (!done.includes(step)) current.done = [...done, step]
    saveAuthorityRecord(layout, current)
  }
  const isDone = (step: InitStep): boolean => doneSteps(current).includes(step)
  // A failed step says which it was and how to carry on. Nothing is undone:
  // the next run starts at this step again.
  const step = async (name: InitStep, body: () => Promise<void>): Promise<void> => {
    if (isDone(name)) return
    try {
      await body()
    } catch (err) {
      const carryOn = `run \`hobby fleet init --name ${current.name} --host ${current.host}\` again to carry on from this step`
      if (err instanceof HobbyError) throw new HobbyError(err.code, `fleet init stopped at ${name}: ${err.message}`, err.hint === undefined ? carryOn : `${err.hint}, then ${carryOn}`)
      throw new HobbyError('internal', `fleet init stopped at ${name}: ${reason(err)}`, carryOn)
    }
    mark(name)
  }

  const fleetCa = await loadAuthorityCa(paths, 'fleet')
  const peerCa = await loadAuthorityCa(paths, 'peer')
  const tls: HeadscaleTls =
    tlsFiles !== null
      ? { mode: 'files', certFile: join(system.headscaleTlsDir, 'server.crt'), keyFile: join(system.headscaleTlsDir, 'server.key') }
      : { mode: 'acme' }

  await step('headscale', async () => {
    if (tlsFiles !== null && tls.mode === 'files') {
      const gid = system.headscaleGroupId() as number
      writeFileAtomic(tls.certFile, tlsFiles.cert, 0o644)
      writeFileAtomic(tls.keyFile, tlsFiles.key, 0o640)
      chownSync(tls.keyFile, process.getuid?.() ?? 0, gid)
      // writeFileAtomic made the directory 0700, which the headscale user
      // could not enter.
      chmodSync(system.headscaleTlsDir, 0o750)
      chownSync(system.headscaleTlsDir, process.getuid?.() ?? 0, gid)
    }
    writeFileAtomic(system.headscaleConfigPath, renderHeadscaleConfig({ host, tls }), 0o644)
    current.tls = tls.mode
    await system.services.restart('headscale')
    const ready = await waitFor(system, system.timing.headscaleReadyMs, async () => {
      await system.headscale.ping()
      return true
    })
    if (ready.value === null) {
      throw new HobbyError('runtime_unavailable', `Headscale did not answer within ${system.timing.headscaleReadyMs / 1000} seconds: ${reason(ready.lastError)}`, 'journalctl -u headscale says why')
    }
  })

  await step('mesh', async () => {
    const before = await readMeshIp(system)
    if (before === null || current.meshJoining !== true) {
      if (before !== null) {
        throw new HobbyError(
          'conflict',
          'tailscaled on this box is already logged in to a tailnet, and joining the fleet would move it off it',
          'run `tailscale logout` if this box should leave it'
        )
      }
      const userId = await fleetUserId(system)
      const key = (await system.headscale.createPreAuthKey(userId, AUTHORITY_KEY_EXPIRY)).key
      current.meshJoining = true
      saveAuthorityRecord(layout, current)
      await system.services.start('tailscaled')
      // The exit code of `tailscale up` is not trusted (F2 step 2): once in
      // the F0 run it reported a stale error after a join that worked. The
      // backend state below decides; the error is kept to explain a failure.
      let upError: unknown = null
      try {
        await system.tailscale.up([
          '--login-server',
          `https://${host}`,
          '--hostname',
          AUTHORITY_HOSTNAME,
          '--accept-dns=false',
          '--accept-routes=false',
          '--timeout',
          '60s',
        ], key)
      } catch (err) {
        upError = err
      }
      const joined = await waitFor(system, system.timing.meshReadyMs, () => readMeshIp(system))
      if (joined.value === null) {
        throw new HobbyError(
          'runtime_unavailable',
          `this box did not come onto the mesh${upError === null ? '' : `: ${redactSecrets(reason(upError), [key])}`}`,
          `tailscale status, and journalctl -u tailscaled -u headscale, say why`
        )
      }
      current.meshIp = joined.value
    } else {
      current.meshIp = before
    }
  })
  const meshIp = current.meshIp
  if (meshIp === undefined) throw new HobbyError('internal', 'the mesh step is recorded as done with no mesh IP')

  await step('certificates', async () => {
    mkdirSync(layout.certsDir, { recursive: true, mode: 0o700 })
    for (const spec of AUTHORITY_CERTS) {
      const keys = await generateLeafKeys()
      const ca = spec.ca === 'fleet' ? fleetCa : peerCa
      const certificate = await issueCertificate(
        ca,
        { profile: spec.profile, ...(spec.nodeId ? { nodeId: AUTHORITY_NODE_ID } : {}), ...(spec.meshIp ? { meshIp } : {}) },
        keys.publicKey,
        new Date()
      )
      const files = certPaths(layout, spec.file)
      writeFileAtomic(files.key, await privateKeyToPem(keys.privateKey), 0o600)
      writeFileAtomic(files.cert, certificateToPem(certificate), 0o644)
    }
  })

  const endpoint = `https://${meshIp}:${ETCD_CLIENT_PORT}`
  const withIndex = <T>(file: 'root' | 'node-client', use: (admin: IndexAdmin) => Promise<T>): Promise<T> =>
    withAuthorityIndex(system, paths, meshIp, file, use)
  const waitForEtcd = async (): Promise<IndexStatus> => {
    const healthy = await waitFor(system, system.timing.etcdReadyMs, () => withIndex('root', (admin) => admin.status()))
    if (healthy.value === null) {
      throw new HobbyError('runtime_unavailable', `etcd did not answer at ${endpoint} within ${system.timing.etcdReadyMs / 1000} seconds: ${reason(healthy.lastError)}`, 'journalctl -u hobby-etcd says why')
    }
    return healthy.value
  }

  await step('etcd', async () => {
    mkdirSync(layout.etcdData, { recursive: true, mode: 0o700 })
    chmodSync(layout.etcdData, 0o700)
    // etcd.env, read by the unit install.sh wrote (F3: etcd takes the peer
    // revocation list only as a flag or variable, never from a config file).
    writeAuthorityEtcdEnv(paths, { name: current.name, meshIp })
    rmSync(layout.legacyEtcdConfig, { force: true })
    await system.services.restart('etcd')
    await waitForEtcd()
  })

  let made: string[] = []
  await step('etcd-users', async () => {
    made = await withIndex('root', (admin) => admin.ensureAuthorityUsers())
    const status = await withIndex('root', (admin) => admin.status())
    if (!status.authEnabled) throw new HobbyError('runtime_unavailable', 'etcd still has authentication off after `auth enable`')
    // The authority's own certificate reads the index as the authority user.
    await withIndex('node-client', (admin) => admin.countKeys(INDEX_PREFIX))
  })

  await step('fleet-document', async () => {
    if (current.fleetId === undefined) {
      current.fleetId = randomUUID()
      saveAuthorityRecord(layout, current)
    }
    const fleetId = current.fleetId
    // A run that stopped after signing kept the document: write that one
    // again rather than sign a second epoch 1.
    const kept = await readLocalFleetDocument(layout.document, { fleetCa: fleetCa.certificate, fleetId })
    if (kept !== null) {
      await writeFleetDocumentToIndex(system, paths, meshIp, kept.jwt)
      return
    }
    const etcdStatus = await waitForEtcd()
    const document: FleetDocument = {
      epoch: 1,
      authorityGeneration: 1,
      fleetId,
      name: current.name,
      authorityHost: current.host,
      protocol: FLEET_PROTOCOL,
      etcdClusterId: etcdStatus.clusterId,
      members: [
        {
          id: AUTHORITY_NODE_ID,
          label: AUTHORITY_NODE_ID,
          meshAddress: meshIp,
          role: 'authority',
          certFingerprints: [certificateFingerprint(readFileSync(certPaths(layout, 'node-client').cert, 'utf8'))],
          joinedAt: current.createdAt,
        },
      ],
      revoked: [],
      identity: null,
      removed: [],
    }
    await publishFleetDocument(system, paths, meshIp, document, now)
  })

  // The last step is done only once the caller says a person can get at the
  // private half. Until then the recipient is pending, nothing is encrypted
  // to it, and a later run replaces it with that run's own: a CLI that
  // stopped between this answer and showing the key loses nothing (S6).
  let recoveryMade = false
  let recoveryPending = false
  let replacedUnconfirmed = false
  if (!isDone('recovery-key')) {
    if (recoveryRecipient === null) throw new HobbyError('internal', 'no recovery recipient at the recovery-key step')
    recoveryMade = true
    replacedUnconfirmed = current.pendingRecoveryRecipient !== undefined && current.pendingRecoveryRecipient !== recoveryRecipient
    if (input.recoveryKeyShown === true) {
      current.recoveryRecipient = recoveryRecipient
      delete current.pendingRecoveryRecipient
      mark('recovery-key')
    } else {
      current.pendingRecoveryRecipient = recoveryRecipient
      saveAuthorityRecord(layout, current)
      recoveryPending = true
    }
  }

  const status = await waitForEtcd()
  const kept = await readLocalFleetDocument(layout.document, { fleetCa: fleetCa.certificate, fleetId: current.fleetId as string })
  if (kept === null) throw new HobbyError('internal', 'the fleet-document step is recorded as done with no document')
  const listener: FleetListenerState =
    ctx.fleetListener === undefined
      ? { running: false, url: null, reason: 'this daemon is not in authority mode (HOBBY_FLEET_ROLE=authority)' }
      : await ctx.fleetListener.refresh()
  // The authority's own liveness key (F4, index-loop.ts).
  await ctx.fleetIndex?.refresh()
  let headscaleNodeId: string | null = null
  try {
    const node = (await system.headscale.listNodes()).find((n) => n.ipAddresses.includes(meshIp))
    headscaleNodeId = node?.id ?? null
  } catch {
    headscaleNodeId = null
  }
  const revocationList = readPeerRevocationList(paths)
  return {
    fleet: { name: current.name, host: current.host, createdAt: current.createdAt },
    resumed,
    ca: {
      dir: paths.fleetCaDir,
      fleet: await summarize(fleetCa),
      peer: await summarize(peerCa),
      peerRevocationList: { number: revocationList.number, revoked: revocationList.entries.length },
    },
    headscale: { serverUrl: `https://${host}`, tls: current.tls ?? tls.mode, user: FLEET_HEADSCALE_USER },
    mesh: { ip: meshIp, hostname: AUTHORITY_HOSTNAME, headscaleNodeId },
    etcd: { endpoint, version: status.version, memberId: status.memberId, authEnabled: status.authEnabled === true, made },
    dns,
    fleetDocument: {
      key: FLEET_DOCUMENT_KEY,
      fleetId: kept.document.fleetId,
      epoch: kept.document.epoch,
      authorityGeneration: kept.document.authorityGeneration,
      members: kept.document.members.map((m) => m.id),
    },
    recoveryKey: { recipient: (recoveryPending ? current.pendingRecoveryRecipient : current.recoveryRecipient) as string, made: recoveryMade, pending: recoveryPending, replacedUnconfirmed },
    listener,
    notBuilt: [...NOT_BUILT_STEPS],
  }
}

// The mesh IP once tailscaled reports BackendState Running, else null.
export async function readMeshIp(system: FleetSystem): Promise<string | null> {
  let stdout: string
  try {
    stdout = await system.tailscale.status()
  } catch {
    return null
  }
  return isRunning(stdout) ? parseTailscaleIp(stdout) : null
}

function isRunning(stdout: string): boolean {
  try {
    return (JSON.parse(stdout) as { BackendState?: unknown }).BackendState === 'Running'
  } catch {
    return false
  }
}

export async function fleetUserId(system: FleetSystem): Promise<string> {
  const find = async (): Promise<string | undefined> => (await system.headscale.listUsers()).find((u) => u.name === FLEET_HEADSCALE_USER)?.id
  const existing = await find()
  if (existing !== undefined) return existing
  await system.headscale.createUser(FLEET_HEADSCALE_USER)
  const created = await find()
  if (created === undefined) throw new HobbyError('runtime_unavailable', `Headscale did not list the ${FLEET_HEADSCALE_USER} user after making it`)
  return created
}

// The F1a CA step: fleet/ appears only once it holds both CAs, the empty
// peer list and the record. A second init racing this one loses at the
// rename, which refuses a directory that is already there and not empty.
async function createFleetWithCas(fleetDir: string, name: string, host: string, now: Date): Promise<AuthorityRecord> {
  const record: AuthorityRecord = { version: 1, name, host, createdAt: now.toISOString(), done: ['ca'] }
  const staging = `${fleetDir}.init-${randomBytes(6).toString('hex')}`
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  try {
    await createAuthorityCas(join(staging, 'authority', 'ca'), name, now)
    writeFileAtomic(join(staging, 'authority', 'fleet.json'), `${JSON.stringify(record, null, 2)}\n`, 0o600)
    try {
      renameSync(staging, fleetDir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOTEMPTY' || code === 'EEXIST') {
        throw new HobbyError('conflict', 'this box is already part of a fleet', `its fleet state is in ${fleetDir}`)
      }
      throw err
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return record
}

// `hobby fleet init`, on the box that will be the authority
// (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1 "Creating
// a fleet"). Built: the refusals that can be checked on one box, and step 3,
// the two CAs and the empty peer revocation list. Not built: the DNS check
// in step 1, Headscale (2), joining the mesh (4), etcd and the first fleet
// document (5) and the recovery key (6). The route answers with what was not
// done in `notBuilt`, and the CLI exits 7 for it.

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { HobbyError, normalizeHostname, validateName } from '@hobby.sh/core'
import { getOrg } from '@hobby.sh/identity'
import type { DaemonContext } from '../context.js'
import { createAuthorityCas, writeFileAtomic } from './ca-store.js'
import type { CertificateAuthority } from './ca.js'

export interface FleetInitInput {
  name: string
  host: string
}

export interface CaSummary {
  subject: string
  // SHA-256 of the DER certificate, lowercase hex. What a node pins at join.
  sha256: string
  notAfter: string
}

export interface FleetInitResult {
  fleet: { name: string; host: string; createdAt: string }
  ca: { dir: string; fleet: CaSummary; peer: CaSummary; peerRevocationList: { number: number; revoked: number } }
  // The F1 steps this build does not do yet, in order.
  notBuilt: string[]
}

export const NOT_BUILT_STEPS = ['dns-check', 'headscale', 'mesh', 'etcd', 'fleet-document', 'recovery-key'] as const

// What fleet init records about the fleet besides its keys. Read by nothing
// yet; the later steps need the name and the host.
interface AuthorityRecord {
  version: 1
  name: string
  host: string
  createdAt: string
}

async function summarize(ca: CertificateAuthority): Promise<CaSummary> {
  const digest = Buffer.from(await ca.certificate.getThumbprint('SHA-256')).toString('hex')
  return { subject: ca.certificate.subject, sha256: digest, notAfter: ca.certificate.notAfter.toISOString() }
}

export async function initFleet(ctx: DaemonContext, input: FleetInitInput, now: Date = new Date()): Promise<FleetInitResult> {
  // The fleet name follows the project-name rule (packages/core/src/names.ts),
  // which also keeps it safe inside the CAs' distinguished names.
  validateName(input.name)
  const host = normalizeHostname(input.host)

  const paths = ctx.paths
  if (existsSync(paths.fleetDir)) {
    throw new HobbyError('conflict', 'this box is already part of a fleet', `its fleet state is in ${paths.fleetDir}`)
  }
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

  // Everything is made in a staging directory beside fleet/ and renamed into
  // place in one step, so fleet/ exists only once it is complete. A second
  // init racing this one loses at the rename, which refuses a directory
  // that is already there and not empty.
  const staging = `${paths.fleetDir}.init-${randomBytes(6).toString('hex')}`
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  try {
    const stagedCaDir = join(staging, 'authority', 'ca')
    const cas = await createAuthorityCas(stagedCaDir, input.name, now)
    const record: AuthorityRecord = { version: 1, name: input.name, host, createdAt: now.toISOString() }
    writeFileAtomic(join(staging, 'authority', 'fleet.json'), `${JSON.stringify(record, null, 2)}\n`, 0o600)
    try {
      renameSync(staging, paths.fleetDir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOTEMPTY' || code === 'EEXIST') {
        throw new HobbyError('conflict', 'this box is already part of a fleet', `its fleet state is in ${paths.fleetDir}`)
      }
      throw err
    }
    return {
      fleet: { name: record.name, host: record.host, createdAt: record.createdAt },
      ca: {
        dir: paths.fleetCaDir,
        fleet: await summarize(cas.fleet),
        peer: await summarize(cas.peer),
        peerRevocationList: { number: cas.revocationList.number, revoked: cas.revocationList.entries.length },
      },
      notBuilt: [...NOT_BUILT_STEPS],
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

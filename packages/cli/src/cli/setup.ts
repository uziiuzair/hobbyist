// `hobby setup`: the first-run wizard, and the command to change its answers
// later. It asks two things: whether this box has an Organization, and if so
// how the box is addressed (a tailnet, a custom domain, or local names). The
// answers go in $HOBBY_HOME/config.json (packages/core/src/box-config.ts).
//
// What this file does NOT do, said here once so nobody reads the copy
// below as a promise. It does not create an Organization: it records that one
// is wanted, and `hobby create org` (commands.ts, cmdCreateOrg) creates it,
// because that needs a running daemon and setup may run before there is one. It does not install Tailscale, issue a certificate, or check the
// DNS record it prints. It does not run the box checks `hobby init` runs.
// Those arrive with the phases that build them; the design is
// docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md,
// section 11.6.
//
// Nothing is written until every answer is in hand. A wizard abandoned half
// way, by Ctrl+D or by three answers it could not use, leaves the box exactly
// as it found it.
//
// The voice is deliberate (section 8 of the design, "Voice"): a friendly
// neighbour. Warm, plain sentences, Hobby is "I", no emoji, no jokes. Errors
// still say what happened and what to do.

import { existsSync, readdirSync } from 'node:fs'
import {
  HobbyError,
  normalizeHostname,
  readBoxConfig,
  writeBoxConfig,
  type Addressing,
  type BoxConfig,
  type Paths,
} from '@hobby.sh/core'
import { UsageError, type Flags } from './commands.js'
import { EXIT_USAGE } from './exit.js'
import type { Io } from './main.js'

export interface SetupDeps {
  // This machine's tailnet name when a tailnet is present and signed in,
  // otherwise null. Injected because the real one shells out to `tailscale`.
  detectTailnet(): Promise<string | null>
  now(): Date
}

// A fresh install is a HOBBY_HOME that does not exist, or exists and holds
// nothing. Anything in it means hobby has been used here: state.db is an
// install that predates setup, credentials.json is a laptop that ran `hobby
// login` and is a client of some other box, and neither must be dropped into
// the wizard by typing `hobby`. Asking "is there anything at all" rather than
// naming those files means the next file hobby learns to write is covered
// without anyone remembering to add it here.
export function isFreshInstall(paths: Paths): boolean {
  if (!existsSync(paths.home)) {
    return true
  }
  try {
    return readdirSync(paths.home).length === 0
  } catch {
    // Unreadable is not fresh: something is there and it is not ours to
    // overwrite on a guess.
    return false
  }
}

const MAX_TRIES = 3

// Thrown when the person gave no usable answer after MAX_TRIES. Caught at the
// top of cmdSetup and turned into exit 2 with nothing written.
class GaveUp extends Error {}

async function askYesNo(io: Io, question: string, fallback: boolean): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    io.out(question)
    const answer = (await io.readLine()).trim().toLowerCase()
    if (answer === '') return fallback
    if (answer === 'y' || answer === 'yes') return true
    if (answer === 'n' || answer === 'no') return false
    io.out('Please answer y or n.')
  }
  // Only an empty answer means "the default". Three answers that are neither
  // yes nor no mean the question was not understood, and guessing the default
  // for someone who is confused is how a box gets set up by accident.
  throw new GaveUp()
}

async function askOrgName(io: Io): Promise<string> {
  io.out('What would you like to call it?')
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const name = (await io.readLine()).trim()
    if (name !== '') return name
    io.out('I need a name to continue.')
  }
  throw new GaveUp()
}

async function askHostname(io: Io): Promise<string> {
  io.out('Your hostname, for example hobby.acme.com:')
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    try {
      return normalizeHostname(await io.readLine())
    } catch (err) {
      if (!(err instanceof HobbyError)) throw err
      io.out(`${err.message}.`)
      if (attempt < MAX_TRIES - 1) {
        io.out('Please try again, with a name such as hobby.acme.com:')
      }
    }
  }
  throw new GaveUp()
}

function printDnsRecord(io: Io, hostname: string): void {
  const width = Math.max(hostname.length, 'Name'.length) + 2
  io.out('Set up this DNS record at your DNS provider.')
  io.out('')
  io.out(`  Type  ${'Name'.padEnd(width)}Value`)
  io.out(`  A     ${hostname.padEnd(width)}this server's public IP address`)
  io.out('')
  io.out('I cannot issue the certificate yet. That part is not built.')
}

async function askAddressing(io: Io, deps: SetupDeps): Promise<Addressing> {
  const tailnet = await deps.detectTailnet()
  if (tailnet !== null) {
    io.out(`I found Tailscale on this machine, signed in as ${tailnet}.`)
    if (await askYesNo(io, 'Would you like to use it? (Y/n)', true)) {
      return { kind: 'tailnet', hostname: tailnet }
    }
  }
  if (await askYesNo(io, 'Would you like to set up a custom domain? (Y/n)', true)) {
    const hostname = await askHostname(io)
    io.out('')
    printDnsRecord(io, hostname)
    return { kind: 'domain', hostname }
  }
  io.out('I will use local names, such as studio.localhost.')
  io.out('Your Organization will be reachable from this machine only.')
  io.out('You can change this later by running hobby setup again.')
  return { kind: 'local' }
}

function describe(config: BoxConfig): string[] {
  const org = config.org.intent === 'wanted' ? `${config.org.name} (noted here. hobby create org makes it)` : 'none'
  let address = 'not set'
  if (config.addressing?.kind === 'tailnet') address = `Tailscale, ${config.addressing.hostname}`
  if (config.addressing?.kind === 'domain') address = `custom domain, ${config.addressing.hostname}`
  if (config.addressing?.kind === 'local') address = 'local names, this machine only'
  return [`  Organization: ${org}`, `  Address:      ${address}`]
}

function flagString(flags: Flags, name: string): string | undefined {
  const value = flags[name]
  return typeof value === 'string' ? value : undefined
}

// Every answer from flags, for a script or a provisioning tool. Returns null
// when the flags do not answer everything, which with no terminal is an
// error and with one means "ask".
async function configFromFlags(flags: Flags, deps: SetupDeps): Promise<BoxConfig | null> {
  const noOrg = flags['no-org'] === true
  const orgName = flagString(flags, 'org')
  const addressing = flagString(flags, 'addressing')
  const hostname = flagString(flags, 'hostname')
  const setupAt = deps.now().toISOString()

  if (noOrg) {
    if (orgName !== undefined || addressing !== undefined || hostname !== undefined) {
      throw new UsageError('--no-org cannot be combined with --org, --addressing or --hostname')
    }
    return { version: 1, org: { intent: 'declined' }, addressing: null, setupAt }
  }
  if (orgName === undefined && addressing === undefined && hostname === undefined) {
    return null
  }
  if (orgName === undefined || addressing === undefined) {
    throw new UsageError('--org and --addressing go together: pass both, or neither')
  }
  const name = orgName.trim()
  if (name === '') {
    throw new UsageError('--org needs a name')
  }

  let resolved: Addressing
  if (addressing === 'tailnet') {
    const tailnet = await deps.detectTailnet()
    if (tailnet === null) {
      throw new HobbyError(
        'usage',
        'I could not find Tailscale signed in on this machine',
        'sign in to Tailscale and run this again, or pass --addressing domain or --addressing local'
      )
    }
    resolved = { kind: 'tailnet', hostname: tailnet }
  } else if (addressing === 'domain') {
    if (hostname === undefined) {
      throw new UsageError('--addressing domain needs --hostname, for example --hostname hobby.acme.com')
    }
    resolved = { kind: 'domain', hostname: normalizeHostname(hostname) }
  } else if (addressing === 'local') {
    resolved = { kind: 'local' }
  } else {
    throw new UsageError(`--addressing takes tailnet, domain or local, not "${addressing}"`)
  }
  if (addressing !== 'domain' && hostname !== undefined) {
    throw new UsageError('--hostname only goes with --addressing domain')
  }
  return { version: 1, org: { intent: 'wanted', name }, addressing: resolved, setupAt }
}

async function configFromQuestions(io: Io, deps: SetupDeps): Promise<BoxConfig> {
  const setupAt = deps.now().toISOString()
  if (!(await askYesNo(io, 'Would you like to set up an Organization? (Y/n)', true))) {
    return { version: 1, org: { intent: 'declined' }, addressing: null, setupAt }
  }
  const name = await askOrgName(io)
  io.out(`I will remember that you want one called ${name}. Setup only writes it down: hobby create org makes it.`)
  io.out('')
  const addressing = await askAddressing(io, deps)
  return { version: 1, org: { intent: 'wanted', name }, addressing, setupAt }
}

export async function cmdSetup(io: Io, paths: Paths, flags: Flags, deps: SetupDeps): Promise<number> {
  const json = flags.json === true

  const fromFlags = await configFromFlags(flags, deps)
  if (fromFlags !== null) {
    writeBoxConfig(paths, fromFlags)
    io.out(json ? JSON.stringify(fromFlags) : 'All set. I have saved your answers.')
    return 0
  }

  if (io.isTTY !== true) {
    io.err('I need a terminal to ask you questions. Pass --no-org, or --org with --addressing, to run without one.')
    return EXIT_USAGE
  }

  const existing = readBoxConfig(paths)
  if (existing === null) {
    io.out('Hello, and welcome to Hobbyist.')
    io.out('')
  } else {
    io.out('Here is what I have for this box:')
    for (const line of describe(existing)) {
      io.out(line)
    }
    io.out('')
    let change: boolean
    try {
      change = await askYesNo(io, 'Would you like to change it? (y/N)', false)
    } catch (err) {
      if (!(err instanceof GaveUp)) throw err
      change = false
    }
    if (!change) {
      io.out('Nothing changed.')
      return 0
    }
    io.out('')
  }

  let config: BoxConfig
  try {
    config = await configFromQuestions(io, deps)
  } catch (err) {
    if (err instanceof GaveUp) {
      io.out('')
      io.out('I could not get an answer I can use, so I have not changed anything.')
      io.out('Run hobby setup again whenever you are ready.')
      return EXIT_USAGE
    }
    throw err
  }

  writeBoxConfig(paths, config)
  io.out('')
  if (config.org.intent === 'declined') {
    io.out('No problem. This box is set up for your own projects.')
    io.out('Run hobby new <name> to make your first one.')
    io.out('If you want an Organization later, run hobby setup again.')
    return 0
  }
  io.out('All set. I have saved your answers.')
  io.out(`When the daemon is running, hobby create org will create ${config.org.name}.`)
  return 0
}

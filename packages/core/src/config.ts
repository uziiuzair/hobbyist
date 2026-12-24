// Filesystem layout and config resolution. Paths always come from
// $HOBBY_HOME (or ~/.hobby); config values come from flags, then HOBBY_*
// env vars, then a hobby.json found by walking up from cwd, then defaults.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { HobbyError } from './errors.js'

// Which subdirectory of a resource's own directory a caller wants. Phase 1
// had exactly one and hard-coded it; each kind now owns its own parts and
// nothing else writes into them.
//
//   pgdata  the postgres data directory. ADR 0003's plain PGDATA, unchanged,
//           so no existing resource's data moves.
//   bundle  a worker's built script and the manifest generated from its
//           wrangler file.
//   state   a worker's Miniflare persistence root: KV, R2, D1, cache.
//   do      a worker's Durable Object storage. Read (never written) by the
//           daemon's alarm mirror, which recovers pending alarm deadlines
//           from stopped objects' sqlite files, since a stopped container
//           cannot fire its own timer.
//   queue   a queue's messages.sqlite, written only by the daemon.
//
// An `app` has no part at all: ADR 0007 makes Phase 2 compute stateless and
// volumes wait for Phase 3.
export type ResourcePart = 'pgdata' | 'bundle' | 'state' | 'do' | 'queue'

export interface Paths {
  home: string
  statePath: string
  socketPath: string
  projectsDir: string
  configPath: string
  // What `hobby setup` recorded about this box (box-config.ts). Not the
  // project file above: that one is found by walking up from a working
  // directory, this one belongs to the machine.
  boxConfigPath: string
  // Accounts, sessions and the org (ADR 0026). Its own file, never state.db:
  // identity does not eject and is not in a snapshot.
  identityDbPath: string
  // The per-install secret Better Auth signs and encrypts with. Losing it
  // while identity.db survives is refused at start, never repaired.
  identitySecretPath: string
  // Everything about this box's place in a fleet (ADR 0024). Absent on a box
  // that never joined or made one, which is how a solo box is told apart.
  fleetDir: string
  // The authority's two CAs, their keys and the peer revocation list
  // (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1). Only
  // the authority has this directory.
  fleetCaDir: string
  // The resource's own directory, holding whichever parts its kind uses.
  resourceDir(project: string, resource: string): string
  resourcePath(project: string, resource: string, part: ResourcePart): string
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = env.HOBBY_HOME ?? join(homedir(), '.hobby')
  const projectsDir = join(home, 'projects')
  return {
    home,
    statePath: join(home, 'state.db'),
    socketPath: join(home, 'hobby.sock'),
    projectsDir,
    configPath: join(home, 'hobby.json'),
    boxConfigPath: join(home, 'config.json'),
    identityDbPath: join(home, 'identity.db'),
    identitySecretPath: join(home, 'identity.secret'),
    fleetDir: join(home, 'fleet'),
    fleetCaDir: join(home, 'fleet', 'authority', 'ca'),
    resourceDir(project: string, resource: string): string {
      return join(projectsDir, project, resource)
    },
    resourcePath(project: string, resource: string, part: ResourcePart): string {
      return join(projectsDir, project, resource, part)
    },
  }
}

// PostgreSQL 18's official image refuses to start when a bind mount lands
// directly at what used to be PGDATA (see docs/decisions/0003's 2026-08-07
// amendment). The corrected mount point, POSTGRES_HOME_CONTAINER_PATH in
// packages/pg/src/postgres.ts, is the postgres home directory, and the
// entrypoint places the real data directory in a subdirectory named after
// the major version: <mount>/<major>/docker. This is the one place that
// pattern is written down. Every caller that needs the true on-disk PGDATA
// path, not just the mount source, derives it from here rather than
// hardcoding the subdirectory itself.
const POSTGRES_MAJOR_VERSION = '18'

export function resolvePgdataPath(hostDataDir: string): string {
  return join(hostDataDir, POSTGRES_MAJOR_VERSION, 'docker')
}

export interface ProxyTlsConfig {
  certFile: string
  keyFile: string
  hostname: string
}

export interface HobbyConfig {
  image: string
  proxyPort: number
  // Which addresses the Postgres proxy binds. ADR 0017.
  //
  //   an address  bound literally, for example "127.0.0.1" or "10.0.0.5"
  //   "tailnet"   loopback plus this machine's Tailscale address
  //   "all"       every interface, the pre-0.1 behaviour, spelled out
  //
  // Defaults to loopback because, without proxyTls below, the proxy speaks
  // no TLS: it answers an SSLRequest with N, so anything reaching it over a
  // network sends its password in cleartext. Two boxes installed from
  // hobby.sh/install were measured reachable from the open internet before
  // this existed.
  proxyHost: string
  // TLS for the Postgres proxy. ADR 0019. The certificate and key are files
  // the operator provides (certbot's /etc/letsencrypt/live/<name>/ pair is
  // the expected case) and are re-read when they change, so a renewal needs
  // no restart. `hostname` is the name the certificate is for, and the host
  // the daemon puts in the public connection string. With this set, a
  // plaintext connection from another machine is refused, which is what
  // makes `proxyHost: "all"` safe to use. Null means no TLS, as before.
  proxyTls: ProxyTlsConfig | null
  studioPort: number
  apiPort: number
  // Where the HTTP wake router listens, on loopback. Caddy's catch-all route
  // points here and every request to an app or a worker passes through it,
  // because Caddy itself cannot trigger a wake (ADR 0009). This is to port
  // 443 what proxyPort is to 5432.
  httpPort: number
  // The suffix every app and worker hostname is built under:
  // <resource>.<project>.<domain>. Defaults to `localhost` because
  // *.localhost already resolves to loopback in browsers and in curl, so a
  // laptop install works with no DNS and no /etc/hosts edit. Set it to a
  // real domain to serve a real one.
  domain: string
  sleepAfterSeconds: number | null
  wakeTimeoutMs: number
  readinessPollMs: number
  // How long a redeploy of a running app keeps the previous container up
  // after the route has moved to the new one, so requests that started on
  // the old one can finish (deployApp's rolling path, packages/app/src/app.ts).
  // For a running worker, the most its swap waits for in-flight requests
  // before stopping the old container (drainWorker, packages/worker/src/worker.ts).
  // Optional so the many test config literals need not name it; absent
  // means 10 seconds (DEFAULT_DEPLOY_DRAIN_MS, packages/app/src/app.ts).
  deployDrainMs?: number
  // What putting an app to sleep does to its container. `freeze` pauses it
  // and pushes its memory out, so the wake is a thaw of the same process and
  // nothing boots; `stop` ends the process, so the wake is a cold start.
  // Read by the app kind only (stopApp, packages/app/src/app.ts): postgres
  // always stops, because a cleanly stopped data directory is what branching
  // and snapshots clone, and a worker always stops, because its runner
  // flushes Durable Object storage on SIGTERM. Optional so the many test
  // config literals need not name it; absent means `freeze`
  // (HOBBY_SLEEP_MODE).
  sleepMode?: SleepMode
  // How long a frozen app stays frozen before the hibernator stops it for
  // real (stopLongFrozen, packages/cli/src/daemon/hibernator.ts). Until then
  // it wakes by thawing; after, by a cold start. The stop is what closes the
  // app's connections to its database, so this is also how long a database
  // is kept awake by a sleeping app. Null means never. Optional so the many
  // test config literals need not name it; absent means an hour
  // (DEFAULT_FREEZE_STOP_AFTER_SECONDS, HOBBY_FREEZE_STOP_AFTER_SECONDS).
  freezeStopAfterSeconds?: number | null
  // Where the daemon's queue enqueue listener answers `POST /enqueue`.
  // Separate from apiPort: a compromised container should be able to reach
  // only this endpoint, with its own per-resource token, not the operator
  // control surface. See docs/queues/specs/2026-08-13-queues-design.md,
  // "Daemon API, two listeners". The listener itself is a later task; this
  // package only needs the number, to build the URL a worker's producer
  // binding is given. Required, like the ports above: packages/cli/src/daemon/server.ts's
  // queue listener used to fall back to a hardcoded port when this was
  // omitted, so a test config literal that left it out did not get an
  // ephemeral port, it got the production one, and collided with a real
  // daemon on the box. Making it required forces every literal to choose,
  // the same way proxyPort, apiPort and httpPort already do.
  queuePort: number
  // The HTTP front door (ADR 0009), opt-in and off by default. Starting it
  // binds :80 and :443 on the operator's box, which is a surprising side
  // effect for a daemon restart, and packages/cli/src/daemon/caddy.ts's own
  // warnOnFirstExposure says plainly that the auth surface behind it has
  // not been reviewed against a live host. See the spec's Decision 1.
  //
  // Deliberately named `caddy` rather than `ingress`: a parallel session
  // owns the ingress-mode taxonomy (decision
  // hobbyist.ingress-two-lanes-tailscale-byo, ADR 0015 pending), and this
  // implements exactly one of its two lanes. Squatting `ingress` from here
  // would make their ADR undo a name before defining one.
  caddyEnabled: boolean
  caddyAdminPort: number
  // Null means no Studio route is published and Caddy serves only the
  // catch-all, which is correct for a box that runs apps and does not
  // want its control plane on the network.
  caddyStudioHost: string | null
  // Extra hostnames Studio answers to, beyond loopback, caddyStudioHost and
  // this machine's tailnet name (studio/routes.ts's refuseUnknownHost). For
  // an operator who fronts Studio with their own reverse proxy or tunnel.
  // HOBBY_STUDIO_HOSTS, comma-separated. Optional, and absent means none.
  studioHosts?: string[]
  // This box's role in a fleet (ADR 0024). `authority` is authority mode
  // (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md, F1): the
  // daemon starts the fleet listener and nothing of the data plane, no
  // proxy, no Caddy, no containers, no hibernator, and refuses new projects.
  // HOBBY_FLEET_ROLE. Optional and absent on every other box, which behaves
  // exactly as before.
  fleetRole?: FleetRole
  // The fleet listener's port, on the mesh address only (F5). Optional;
  // absent means 7438. HOBBY_FLEET_PORT.
  fleetPort?: number
  // The project this directory belongs to, written by `hobby link` (ADR 0018).
  // Null means unlinked, and commands that need a project ask for one.
  project: string | null
}

const DEFAULT_CONFIG: HobbyConfig = {
  image: 'postgres:18-alpine',
  proxyPort: 5432,
  proxyHost: '127.0.0.1',
  proxyTls: null,
  studioPort: 8443,
  apiPort: 7432,
  httpPort: 7433,
  domain: 'localhost',
  sleepAfterSeconds: 300,
  wakeTimeoutMs: 30000,
  readinessPollMs: 25,
  deployDrainMs: 10_000,
  queuePort: 7434,
  caddyEnabled: false,
  caddyAdminPort: 2019,
  caddyStudioHost: null,
  project: null,
}

function findConfigFile(cwd: string): string | null {
  let dir = resolve(cwd)
  for (;;) {
    const candidate = join(dir, 'hobby.json')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function readFileConfig(cwd: string): Partial<HobbyConfig> {
  const path = findConfigFile(cwd)
  if (path === null) return {}
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text) as Partial<HobbyConfig>
  } catch (err) {
    // Every command resolves config before it does anything, so a malformed
    // hobby.json used to break all of them with a bare parse error that
    // named neither the file nor where it was found (issue #106). The path is
    // absolute because findConfigFile walks up from cwd: the broken file may
    // be several directories above where the command ran.
    throw new HobbyError(
      'usage',
      `hobby.json at ${resolve(path)} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      'fix the file, or delete it; `hobby link <project>` writes a fresh one'
    )
  }
}

// The unix socket the daemon listens on has to fit in sockaddr_un's
// sun_path, which is 104 bytes on macOS and the BSDs (108 on Linux), one of
// which is the terminating NUL. A HOBBY_HOME deep enough to push the socket
// past that used to fail at `hobby daemon` with a raw `listen EINVAL` and a
// stack, after `hobby init` had passed (issue #107). Checked at both, by
// length in bytes, since the limit is bytes and a path may hold more than
// ASCII. The smaller platform's limit is used everywhere: a HOBBY_HOME that
// only works on Linux is a surprise waiting for the next box.
export const SOCKET_PATH_MAX_BYTES = 103

export function assertSocketPathFits(socketPath: string): void {
  const length = Buffer.byteLength(socketPath, 'utf8')
  if (length <= SOCKET_PATH_MAX_BYTES) {
    return
  }
  throw new HobbyError(
    'usage',
    `the daemon socket path ${socketPath} is ${length} bytes long, and a unix socket path can be at most ${SOCKET_PATH_MAX_BYTES}`,
    'set HOBBY_HOME to a shorter path; the socket lives at $HOBBY_HOME/hobby.sock'
  )
}

// readFileConfig's cast above is unchecked: whatever JSON.parse produced is
// handed back exactly as written, with no narrowing to HobbyConfig's real
// types. That is silently harmless for a string, number or null field, but
// silently wrong for a boolean one: `{"caddyEnabled": "false"}` parses to
// the STRING "false", not the boolean, and `Boolean('false')` is `true`, so
// a hobby.json holding the word "false" starts Caddy. readEnvConfig above
// was hardened against exactly this failure mode for HOBBY_CADDY_ENABLED,
// with an allow-list that fails closed; this applies the same narrowing at
// the point every config source merges (resolveConfig below), so a file
// config can never enable caddyEnabled with anything other than the real
// boolean `true`. The next boolean field HobbyConfig grows should get this
// same one-line treatment here, at the boundary, rather than at whichever
// use site happens to read it first.
function sanitizeFileConfig(fileConfig: Partial<HobbyConfig>): Partial<HobbyConfig> {
  let sanitized = fileConfig
  // Refused by name rather than passed through: an unrecognised word would
  // otherwise reach stopApp as neither mode and be read as one of them by
  // whichever comparison happened to be written.
  if ('sleepMode' in sanitized && sanitized.sleepMode !== undefined) {
    sanitized = { ...sanitized, sleepMode: parseSleepMode('sleepMode in the config file', sanitized.sleepMode) }
  }
  if ('caddyEnabled' in sanitized) {
    const raw: unknown = sanitized.caddyEnabled
    sanitized = { ...sanitized, caddyEnabled: raw === true }
  }
  // proxyTls: anything but null or an object is normalized to an object of
  // whatever string fields it has, so a malformed value ("proxyTls": "yes")
  // reaches the daemon's proxyTlsFiles as a partial config it refuses by
  // name, rather than as a TypeError, and never as "no TLS".
  if ('proxyTls' in sanitized && sanitized.proxyTls !== null) {
    const raw: unknown = sanitized.proxyTls
    const field = (key: string): string => {
      const value: unknown = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)[key] : undefined
      return typeof value === 'string' ? value : ''
    }
    sanitized = { ...sanitized, proxyTls: { certFile: field('certFile'), keyFile: field('keyFile'), hostname: field('hostname') } }
  }
  return sanitized
}

// Every numeric variable goes through here rather than a bare Number(...):
// Number('5m') is NaN, and NaN is not an error anywhere downstream, it is a
// value. Stored as sleepAfterSeconds it became `null`, which means pinned,
// so a typo in HOBBY_SLEEP_AFTER_SECONDS silently turned hibernation off for
// every project created afterwards (issue #71); as a port it surfaced as a
// raw Node RangeError from `hobby init`. Refused here, by name, the same
// way routes.ts's parseSleepAfterSeconds refuses a bad `--sleep-after`.
function envInteger(name: string, raw: string, min: number, max: number): number {
  const value = Number(raw)
  if (!/^-?\d+$/.test(raw.trim()) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new HobbyError(
      'usage',
      `${name} must be a whole number between ${min} and ${max}, got "${raw}"`,
      `unset ${name} or give it a number of seconds, milliseconds or a port as its documentation says`
    )
  }
  return value
}

const PORT_MAX = 65535

export type SleepMode = 'freeze' | 'stop'

// Only the authority has a role so far. A data node's (F2) comes with joins.
export type FleetRole = 'authority'

export const DEFAULT_SLEEP_MODE: SleepMode = 'freeze'

// An hour. Long enough that someone who steps away from a site and comes
// back finds it thawing, short enough that a box does not carry a day's worth
// of frozen apps and the databases they hold awake.
export const DEFAULT_FREEZE_STOP_AFTER_SECONDS = 3600

function parseSleepMode(name: string, raw: unknown): SleepMode {
  if (raw === 'freeze' || raw === 'stop') {
    return raw
  }
  throw new HobbyError(
    'usage',
    `${name} must be "freeze" or "stop", got ${JSON.stringify(raw)}`,
    'freeze pauses a sleeping app and wakes the same process; stop ends it and wakes with a cold start'
  )
}

function readEnvConfig(env: NodeJS.ProcessEnv): Partial<HobbyConfig> {
  const config: Partial<HobbyConfig> = {}
  if (env.HOBBY_IMAGE !== undefined) config.image = env.HOBBY_IMAGE
  if (env.HOBBY_PROXY_PORT !== undefined) config.proxyPort = envInteger('HOBBY_PROXY_PORT', env.HOBBY_PROXY_PORT, 0, PORT_MAX)
  if (env.HOBBY_PROXY_HOST !== undefined) config.proxyHost = env.HOBBY_PROXY_HOST
  // All three or none. A partial set is kept partial (empty strings) rather
  // than dropped, so the daemon refuses to start and names what is missing,
  // instead of starting without TLS because one variable had a typo.
  const tlsCert = env.HOBBY_PROXY_TLS_CERT
  const tlsKey = env.HOBBY_PROXY_TLS_KEY
  const tlsHostname = env.HOBBY_PROXY_TLS_HOSTNAME
  if (tlsCert !== undefined || tlsKey !== undefined || tlsHostname !== undefined) {
    config.proxyTls = { certFile: tlsCert ?? '', keyFile: tlsKey ?? '', hostname: tlsHostname ?? '' }
  }
  if (env.HOBBY_STUDIO_PORT !== undefined) config.studioPort = envInteger('HOBBY_STUDIO_PORT', env.HOBBY_STUDIO_PORT, 0, PORT_MAX)
  if (env.HOBBY_API_PORT !== undefined) config.apiPort = envInteger('HOBBY_API_PORT', env.HOBBY_API_PORT, 0, PORT_MAX)
  if (env.HOBBY_HTTP_PORT !== undefined) config.httpPort = envInteger('HOBBY_HTTP_PORT', env.HOBBY_HTTP_PORT, 0, PORT_MAX)
  if (env.HOBBY_DOMAIN !== undefined) config.domain = env.HOBBY_DOMAIN
  if (env.HOBBY_SLEEP_AFTER_SECONDS !== undefined) {
    // 'null' is the one word accepted, and it means pinned on purpose. Any
    // other non-number is refused rather than becoming NaN, which stored as
    // null meant pinned by accident.
    config.sleepAfterSeconds =
      env.HOBBY_SLEEP_AFTER_SECONDS === 'null'
        ? null
        : envInteger('HOBBY_SLEEP_AFTER_SECONDS', env.HOBBY_SLEEP_AFTER_SECONDS, 1, Number.MAX_SAFE_INTEGER)
  }
  if (env.HOBBY_WAKE_TIMEOUT_MS !== undefined) {
    config.wakeTimeoutMs = envInteger('HOBBY_WAKE_TIMEOUT_MS', env.HOBBY_WAKE_TIMEOUT_MS, 1, Number.MAX_SAFE_INTEGER)
  }
  if (env.HOBBY_READINESS_POLL_MS !== undefined) {
    config.readinessPollMs = envInteger('HOBBY_READINESS_POLL_MS', env.HOBBY_READINESS_POLL_MS, 1, Number.MAX_SAFE_INTEGER)
  }
  if (env.HOBBY_SLEEP_MODE !== undefined) config.sleepMode = parseSleepMode('HOBBY_SLEEP_MODE', env.HOBBY_SLEEP_MODE)
  if (env.HOBBY_FREEZE_STOP_AFTER_SECONDS !== undefined) {
    // 'null' means never, on purpose, as it means pinned for the variable
    // above.
    config.freezeStopAfterSeconds =
      env.HOBBY_FREEZE_STOP_AFTER_SECONDS === 'null'
        ? null
        : envInteger('HOBBY_FREEZE_STOP_AFTER_SECONDS', env.HOBBY_FREEZE_STOP_AFTER_SECONDS, 1, Number.MAX_SAFE_INTEGER)
  }
  if (env.HOBBY_DEPLOY_DRAIN_MS !== undefined) {
    // Zero is allowed: it means stop the old container as soon as the route
    // has moved, which is what a test or an impatient operator wants.
    config.deployDrainMs = envInteger('HOBBY_DEPLOY_DRAIN_MS', env.HOBBY_DEPLOY_DRAIN_MS, 0, Number.MAX_SAFE_INTEGER)
  }
  if (env.HOBBY_QUEUE_PORT !== undefined) {
    config.queuePort = envInteger('HOBBY_QUEUE_PORT', env.HOBBY_QUEUE_PORT, 0, PORT_MAX)
  }
  // Fail closed: only the two conventional truthy spellings turn this on.
  // Everything else, including a typo like 'tru' or 'yes', is treated as
  // false rather than coerced with a bare Boolean(...), which would treat
  // any non-empty string ('0', 'false', 'off') as true. Starting Caddy binds
  // :80 and :443 on the operator's box (see HobbyConfig.caddyEnabled), so an
  // unrecognized value should not enable it.
  if (env.HOBBY_CADDY_ENABLED !== undefined) {
    const value = env.HOBBY_CADDY_ENABLED.toLowerCase()
    config.caddyEnabled = value === '1' || value === 'true'
  }
  if (env.HOBBY_CADDY_ADMIN_PORT !== undefined) {
    config.caddyAdminPort = envInteger('HOBBY_CADDY_ADMIN_PORT', env.HOBBY_CADDY_ADMIN_PORT, 0, PORT_MAX)
  }
  if (env.HOBBY_CADDY_STUDIO_HOST !== undefined) {
    config.caddyStudioHost = env.HOBBY_CADDY_STUDIO_HOST
  }
  // An empty value is unset, as a unit's `Environment=HOBBY_FLEET_ROLE=` is.
  // Anything else but `authority` is refused: a typo must not start a
  // fleet's authority as an ordinary box with Docker and a proxy.
  if (env.HOBBY_FLEET_ROLE !== undefined && env.HOBBY_FLEET_ROLE !== '') {
    if (env.HOBBY_FLEET_ROLE !== 'authority') {
      throw new HobbyError(
        'usage',
        `HOBBY_FLEET_ROLE must be "authority", got ${JSON.stringify(env.HOBBY_FLEET_ROLE)}`,
        'set it to authority on a fleet\'s authority box, and leave it unset everywhere else'
      )
    }
    config.fleetRole = 'authority'
  }
  if (env.HOBBY_FLEET_PORT !== undefined) {
    config.fleetPort = envInteger('HOBBY_FLEET_PORT', env.HOBBY_FLEET_PORT, 0, PORT_MAX)
  }
  if (env.HOBBY_STUDIO_HOSTS !== undefined) {
    config.studioHosts = env.HOBBY_STUDIO_HOSTS.split(',')
      .map((host) => host.trim().toLowerCase())
      .filter((host) => host.length > 0)
  }
  return config
}

export function resolveConfig(opts: {
  flags?: Partial<HobbyConfig>
  env?: NodeJS.ProcessEnv
  cwd?: string
}): HobbyConfig {
  const env = opts.env ?? process.env
  const cwd = opts.cwd ?? process.cwd()
  return {
    ...DEFAULT_CONFIG,
    ...sanitizeFileConfig(readFileConfig(cwd)),
    ...readEnvConfig(env),
    ...opts.flags,
  }
}

// Drives `initFleet` (packages/cli/src/daemon/fleet/init.ts) end to end
// inside the container 70-authority-in-docker.sh starts, against the real
// Headscale, tailscaled and etcd that scripts/fleet-install.sh installed.
// Run with bun, from the built tree mounted at /repo.
//
// The one stand-in is the service manager. systemd does not run in a plain
// container, so `unitServiceManager` below reads the very unit files on disk
// (Headscale's from its .deb, Tailscale's from its tarball, hobby-etcd.service
// as install.sh wrote it) and runs their ExecStart= itself, as their User=,
// with their EnvironmentFile=, RuntimeDirectory= and StateDirectory=. So the
// config files the daemon writes are the ones the services read.
//
//   bun drive-init.mjs init <name> <host> <tls cert> <tls key>   prints the result as JSON; the
//                                                                recovery key goes to /work/recovery.key
//   bun drive-init.mjs check <user cert name>                    etcd status and a read as that user
//   bun drive-init.mjs document                                  the fleet document from etcd, verified,
//                                                                and a forged one refused
//   bun drive-init.mjs export <out>                              hobby fleet authority export, as JSON
//   bun drive-init.mjs start|stop <service>                      a service from its unit (hobby, etcd, ...)
//   bun drive-init.mjs join <token file> <label> [--resume]      joinFleet (join.ts) on a data node, as JSON
//   bun drive-init.mjs reuse <token file>                        the join endpoint called again with the
//                                                                token's secret and new keys, as JSON
//   bun drive-init.mjs restart <service>                         stop, then start, a service from its unit
//   bun drive-init.mjs node-listener                             a data node's fleet listener (listener.ts
//                                                                startNodeListenerManager), until killed, as
//                                                                a node's daemon serves it; it reaches its
//                                                                services through the systemctl stand-in
//   bun drive-init.mjs status                                    fleetStatus (status.ts) on this box, as JSON
//
// 80-voters-in-docker.sh puts a `systemctl` on PATH that calls this file's
// start, stop, restart and the unit's text, so a daemon that asks systemd
// to restart etcd (voter-node.ts) gets the same as on a real box.

import { spawn, execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, chownSync, chmodSync } from 'node:fs'
import { join } from 'node:path'

const DIST = '/repo/packages/cli/dist/src/daemon/fleet'
const { initFleet, certPaths } = await import(`${DIST}/init.js`)
const { defaultFleetSystem } = await import(`${DIST}/system.js`)
const { fleetLayout } = await import(`${DIST}/etcd-config.js`)
const { openIndexAdmin, INDEX_PREFIX } = await import(`${DIST}/index-client.js`)
const { exportAuthority } = await import(`${DIST}/export.js`)
const { generateRecoveryKey, recoveryKeyFile } = await import(`${DIST}/recovery.js`)
const { FLEET_DOCUMENT_KEY, signFleetDocument, verifyFleetDocument } = await import(`${DIST}/document.js`)
const { createCa } = await import(`${DIST}/ca.js`)
const { openStore, resolvePaths } = await import('/repo/packages/core/dist/src/index.js')

const UNITS = {
  headscale: ['/etc/systemd/system/headscale.service', '/usr/lib/systemd/system/headscale.service', '/lib/systemd/system/headscale.service'],
  tailscaled: ['/etc/systemd/system/tailscaled.service', '/usr/lib/systemd/system/tailscaled.service'],
  etcd: ['/etc/systemd/system/hobby-etcd.service'],
  // The daemon's own unit, as install.sh --fleet-authority wrote it, with
  // HOBBY_FLEET_ROLE=authority.
  hobby: ['/etc/systemd/system/hobby.service'],
}
const LOGS = process.env.SERVICE_LOGS ?? '/work/logs'
const PIDS = '/run/hobby-test'

function unitFile(service) {
  return UNITS[service].find((p) => existsSync(p))
}

// The [Service] section of a unit, keys to lists of values.
function parseUnit(text) {
  const out = {}
  let section = ''
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const header = /^\[(.+)\]$/.exec(line)
    if (header) {
      section = header[1]
      continue
    }
    if (section !== 'Service') continue
    const eq = line.indexOf('=')
    const key = line.slice(0, eq)
    ;(out[key] ??= []).push(line.slice(eq + 1))
  }
  return out
}

function readEnvFile(path, env) {
  const optional = path.startsWith('-')
  const file = optional ? path.slice(1) : path
  if (!existsSync(file)) {
    if (optional) return
    throw new Error(`EnvironmentFile ${file} is missing`)
  }
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw)
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
  }
}

// systemd's rules, as far as these units use them: ${VAR} is replaced as
// one word, a bare $VAR is split on whitespace.
function expand(execStart, env) {
  const words = []
  for (const word of execStart.split(/\s+/).filter(Boolean)) {
    const bare = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(word)
    if (bare) {
      words.push(...(env[bare[1]] ?? '').split(/\s+/).filter(Boolean))
      continue
    }
    words.push(word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => env[name] ?? ''))
  }
  return words
}

function idOf(user) {
  return {
    uid: Number(execFileSync('id', ['-u', user], { encoding: 'utf8' }).trim()),
    gid: Number(execFileSync('id', ['-g', user], { encoding: 'utf8' }).trim()),
  }
}

function makeDir(path, mode, user) {
  mkdirSync(path, { recursive: true })
  chmodSync(path, mode)
  if (user !== 'root') {
    const { uid, gid } = idOf(user)
    chownSync(path, uid, gid)
  }
}

function pidFile(service) {
  return join(PIDS, `${service}.pid`)
}

function stopService(service) {
  if (!existsSync(pidFile(service))) return
  const pid = Number(readFileSync(pidFile(service), 'utf8'))
  try {
    process.kill(pid, 'SIGTERM')
  } catch {}
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      break
    }
    execFileSync('sleep', ['0.1'])
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {}
}

function running(service) {
  if (!existsSync(pidFile(service))) return false
  try {
    process.kill(Number(readFileSync(pidFile(service), 'utf8')), 0)
    return true
  } catch {
    return false
  }
}

function startService(service) {
  const file = unitFile(service)
  if (file === undefined) throw new Error(`no unit for ${service}`)
  const unit = parseUnit(readFileSync(file, 'utf8'))
  const user = unit.User?.[0] ?? 'root'
  const env = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: user === 'root' ? '/root' : '/var/lib/' + service }
  for (const e of unit.Environment ?? []) {
    const [k, ...v] = e.split('=')
    env[k] = v.join('=')
  }
  for (const f of unit.EnvironmentFile ?? []) readEnvFile(f, env)
  for (const name of (unit.RuntimeDirectory ?? []).flatMap((v) => v.split(/\s+/))) makeDir(`/run/${name}`, parseInt(unit.RuntimeDirectoryMode?.[0] ?? '0755', 8), user)
  for (const name of (unit.StateDirectory ?? []).flatMap((v) => v.split(/\s+/))) makeDir(`/var/lib/${name}`, parseInt(unit.StateDirectoryMode?.[0] ?? '0755', 8), user)
  for (const name of (unit.CacheDirectory ?? []).flatMap((v) => v.split(/\s+/))) makeDir(`/var/cache/${name}`, parseInt(unit.CacheDirectoryMode?.[0] ?? '0755', 8), user)
  const argv = expand(unit.ExecStart[0], env)
  const command = user === 'root' ? argv : ['runuser', '-u', user, '--', ...argv]
  mkdirSync(LOGS, { recursive: true })
  mkdirSync(PIDS, { recursive: true })
  const log = openSync(join(LOGS, `${service}.log`), 'a')
  const child = spawn(command[0], command.slice(1), {
    cwd: unit.WorkingDirectory?.[0] ?? '/',
    env,
    detached: true,
    stdio: ['ignore', log, log],
  })
  closeSync(log)
  child.unref()
  writeFileSync(pidFile(service), String(child.pid))
  writeFileSync(join(LOGS, `${service}.cmd`), `${command.join(' ')}\n`)
}

const unitServiceManager = {
  kind: 'systemd',
  async installed(service) {
    return unitFile(service) !== undefined
  },
  async start(service) {
    if (!running(service)) startService(service)
  },
  async restart(service) {
    stopService(service)
    startService(service)
  },
  async stop(service) {
    stopService(service)
  },
}

const paths = resolvePaths(process.env)

// This node's own store, in the folder `hobby daemon` makes before it opens
// one (cmdDaemon in packages/cli/src/cli/commands.ts).
function nodeStore() {
  mkdirSync(paths.home, { recursive: true, mode: 0o700 })
  return openStore(paths.statePath)
}
const [command, ...args] = process.argv.slice(2)

if (command === 'init') {
  const [name, host, tlsCert, tlsKey] = args
  const ctx = {
    paths,
    // The refusals that read the store and the org are unit-tested; this
    // box has neither.
    store: { listProjects: () => [] },
    identity: undefined,
    fleetSystem: { ...defaultFleetSystem('linux'), services: unitServiceManager },
  }
  try {
    // What `hobby fleet init` does in the CLI: the key pair here, only the
    // public half to initFleet.
    // As with --recovery-key-out, the file is written before the daemon is
    // told the key is in use (recoveryKeyShown), and kept only when this
    // run's key is the one the fleet took.
    const key = await generateRecoveryKey()
    writeFileSync('/work/recovery.key.new', recoveryKeyFile(key, name), { mode: 0o600 })
    let result
    try {
      result = await initFleet(ctx, { name, host, tlsCert, tlsKey, recoveryRecipient: key.recipient, recoveryKeyShown: true })
    } catch (err) {
      rmSync('/work/recovery.key.new', { force: true })
      throw err
    }
    if (result.recoveryKey.made) renameSync('/work/recovery.key.new', '/work/recovery.key')
    else rmSync('/work/recovery.key.new', { force: true })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    process.exit(0)
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ error: { code: err.code, message: err.message, hint: err.hint } })}\n`)
    process.exit(3)
  }
}

if (command === 'check') {
  const [who] = args
  const layout = fleetLayout(paths.fleetDir)
  const record = JSON.parse(readFileSync(layout.authorityRecord, 'utf8'))
  const files = certPaths(layout, who)
  const admin = openIndexAdmin({
    endpoints: [`https://${record.meshIp}:2379`],
    serverName: 'authority',
    caPem: readFileSync(join(paths.fleetCaDir, 'fleet-ca.crt'), 'utf8'),
    certPem: readFileSync(files.cert, 'utf8'),
    keyPem: readFileSync(files.key, 'utf8'),
  })
  try {
    const status = await admin.status().catch((err) => ({ error: err.message }))
    const keys = await admin.countKeys(INDEX_PREFIX)
    process.stdout.write(`${JSON.stringify({ who, status, keys })}\n`)
    process.exit(0)
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ who, error: err.message })}\n`)
    process.exit(3)
  } finally {
    admin.close()
  }
}

// The review of 2026-12-24, S7, against the real etcd: NOSPACE raised through
// etcd's own alarm API (as etcd raises it at its quota), a put refused, then
// tendIndexSpace (index-space.ts), which compacts, defragments and disarms
// with the daemon's own client, and a put taken again.
if (command === 'space') {
  const { tendIndexSpace } = await import(`${DIST}/index-space.js`)
  const { Etcd3 } = await import('/repo/node_modules/etcd3/lib/index.js')
  const layout = fleetLayout(paths.fleetDir)
  const record = JSON.parse(readFileSync(layout.authorityRecord, 'utf8'))
  const files = certPaths(layout, 'root')
  const conn = {
    endpoints: [`https://${record.meshIp}:2379`],
    serverName: 'authority',
    caPem: readFileSync(join(paths.fleetCaDir, 'fleet-ca.crt'), 'utf8'),
    certPem: readFileSync(files.cert, 'utf8'),
    keyPem: readFileSync(files.key, 'utf8'),
  }
  const admin = openIndexAdmin(conn)
  const raw = new Etcd3({
    hosts: conn.endpoints,
    credentials: { rootCertificate: Buffer.from(conn.caPem), certChain: Buffer.from(conn.certPem), privateKey: Buffer.from(conn.keyPem) },
    grpcOptions: { 'grpc.ssl_target_name_override': 'authority' },
  })
  // On a client of its own: etcd3 stops using a client for some seconds
  // after a refused call (its circuit breaker).
  const put = () => {
    const writer = openIndexAdmin(conn)
    return writer.putKey(`${INDEX_PREFIX}probe-space`, 'x').then(() => 'taken', (err) => `refused: ${err.message}`).finally(() => writer.close())
  }
  const ctx = { paths, fleetSystem: defaultFleetSystem('linux') }
  try {
    const status = await admin.status()
    const quiet = await tendIndexSpace(ctx)
    await raw.maintenance.alarm({ action: 'Activate', memberID: status.memberId, alarm: 'Nospace' })
    const raised = await admin.alarms()
    const putWhileRaised = await put()
    const tended = await tendIndexSpace(ctx)
    const after = await admin.alarms()
    const putAfter = await put()
    process.stdout.write(`${JSON.stringify({ dbSize: status.dbSize, dbSizeInUse: status.dbSizeInUse, quiet, raised, putWhileRaised, tended, after, putAfter })}\n`)
    process.exit(0)
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ error: err.message })}\n`)
    process.exit(3)
  } finally {
    admin.close()
    raw.close()
  }
}

if (command === 'document') {
  const layout = fleetLayout(paths.fleetDir)
  const record = JSON.parse(readFileSync(layout.authorityRecord, 'utf8'))
  const fleetCa = readFileSync(join(paths.fleetCaDir, 'fleet-ca.crt'), 'utf8')
  const files = certPaths(layout, 'node-client')
  const admin = openIndexAdmin({
    endpoints: [`https://${record.meshIp}:2379`],
    serverName: 'authority',
    caPem: fleetCa,
    certPem: readFileSync(files.cert, 'utf8'),
    keyPem: readFileSync(files.key, 'utf8'),
  })
  try {
    const jwt = await admin.getKey(FLEET_DOCUMENT_KEY)
    const verdict = await verifyFleetDocument(jwt ?? '', { fleetCa, fleetId: record.fleetId })
    const local = JSON.parse(readFileSync(layout.document, 'utf8')).jwt
    // A document signed by a CA of the same name that is not this fleet's.
    const stranger = await createCa('fleet', record.name)
    const forged = await verifyFleetDocument(await signFleetDocument(stranger, { ...verdict.verified.document, epoch: 99 }), { fleetCa, fleetId: record.fleetId })
    process.stdout.write(
      `${JSON.stringify({
        accepted: verdict.accepted,
        sameAsLocal: jwt === local,
        epoch: verdict.verified?.document.epoch,
        members: verdict.verified?.document.members.map((m) => `${m.id}:${m.role}:${m.meshAddress}`),
        etcdClusterId: verdict.verified?.document.etcdClusterId,
        forged: forged.accepted ? 'accepted' : forged.reason,
      })}\n`
    )
    process.exit(0)
  } finally {
    admin.close()
  }
}

if (command === 'export') {
  const [out] = args
  const ctx = { paths, fleetSystem: { ...defaultFleetSystem('linux'), services: unitServiceManager } }
  try {
    process.stdout.write(`${JSON.stringify(await exportAuthority(ctx, { out }))}\n`)
    process.exit(0)
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ error: { code: err.code, message: err.message } })}\n`)
    process.exit(3)
  }
}

if (command === 'start' || command === 'stop' || command === 'restart') {
  const [service] = args
  if (command === 'start') await unitServiceManager.start(service)
  else if (command === 'restart') await unitServiceManager.restart(service)
  else await unitServiceManager.stop(service)
  process.exit(0)
}

if (command === 'node-listener') {
  const { startNodeListenerManager } = await import(`${DIST}/listener.js`)
  const ctx = { paths, config: {}, store: nodeStore(), identity: undefined, fleetSystem: defaultFleetSystem('linux') }
  const manager = startNodeListenerManager(ctx)
  const state = await manager.refresh()
  process.stderr.write(`node listener: ${JSON.stringify(state)}\n`)
  if (!state.running) process.exit(3)
  process.on('SIGTERM', () => void manager.close().then(() => process.exit(0)))
  setInterval(() => {}, 1 << 30)
}

if (command === 'status') {
  const { fleetStatus } = await import(`${DIST}/status.js`)
  const ctx = { paths, config: {}, store: nodeStore(), identity: undefined, fleetSystem: defaultFleetSystem('linux') }
  process.stdout.write(`${JSON.stringify(await fleetStatus(ctx))}\n`)
  process.exit(0)
}

if (command === 'join') {
  const { joinFleet } = await import(`${DIST}/join.js`)
  const [tokenFile, label, resume] = args
  const ctx = {
    paths,
    config: {},
    // A fresh data node: an empty store, which the join stamps, and no
    // Organization (its refusal is unit-tested).
    store: nodeStore(),
    identity: undefined,
    fleetSystem: { ...defaultFleetSystem('linux'), services: unitServiceManager },
  }
  try {
    const input = resume === '--resume' ? { resume: true } : { token: readFileSync(tokenFile, 'utf8'), label }
    process.stdout.write(`${JSON.stringify(await joinFleet(ctx, input))}\n`)
    process.exit(0)
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ error: { code: err.code, message: err.message, hint: err.hint } })}\n`)
    process.exit(3)
  }
}

if (command === 'reuse') {
  const { decodeJoinToken } = await import(`${DIST}/token.js`)
  const { fleetRequest } = await import(`${DIST}/fleet-client.js`)
  const { createSigningRequest, generateLeafKeys } = await import(`${DIST}/ca.js`)
  const token = decodeJoinToken(readFileSync(args[0], 'utf8'))
  const requests = {
    client: await createSigningRequest(await generateLeafKeys(), 'again'),
    listener: await createSigningRequest(await generateLeafKeys(), 'again'),
  }
  try {
    const res = await fleetRequest({
      host: token.meshIp,
      port: token.port,
      method: 'POST',
      path: '/v1/fleet/join',
      caPem: token.caPem,
      expect: 'authority',
      body: { secret: token.secret, label: 'again', requests, projects: [], org: null, assertionKey: null },
    })
    process.stdout.write(`${JSON.stringify(res)}\n`)
    process.exit(0)
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ error: { message: err.message } })}\n`)
    process.exit(3)
  }
}

if (command === 'node-listener') await new Promise(() => {})

process.stderr.write('usage: drive-init.mjs init <name> <host> <cert> <key> | check <cert name> | export <out> | start|stop <service> | join <token file> <label> | reuse <token file>\n')
process.exit(2)

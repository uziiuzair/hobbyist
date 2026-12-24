// F0 items 3 and 4: etcd permissions and the create flow, through the clients
// the daemon would use, under Bun. Run by ../20-etcd-client-bun.sh inside the
// pinned Bun image; not part of the product.
//
// Env: ETCD (https://host:2379), PKI (dir with fleet-ca.crt and <id>.crt/.key),
//      NODE (this node's id), OTHER (another node's id), MODE (see bottom).

import { Etcd3, type Lease } from 'etcd3'
import { readFileSync } from 'node:fs'
import tls from 'node:tls'

const ETCD = process.env.ETCD!
const PKI = process.env.PKI!
const NODE = process.env.NODE!
const OTHER = process.env.OTHER!
const V = '/hobby/v1'

let passed = 0
let failed = 0
const pass = (m: string) => { passed++; console.log(`  PASS  ${m}`) }
const fail = (m: string) => { failed++; console.log(`  FAIL  ${m}`) }
const note = (m: string) => console.log(`  NOTE  ${m}`)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const short = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0].slice(0, 140)

async function ok(label: string, f: () => Promise<unknown>) {
  try { await f(); pass(label) } catch (e) { fail(`${label} :: ${short(e)}`) }
}
// Refused means refused by etcd's permission check, not any error: a
// connection failure must not count as a pass.
async function refused(label: string, f: () => Promise<unknown>) {
  try { await f(); fail(`${label} (was allowed)`) } catch (e) {
    if (/permission denied/i.test(short(e))) pass(`${label} :: ${short(e)}`)
    else fail(`${label} :: failed for another reason: ${short(e)}`)
  }
}

function client(id: string) {
  return new Etcd3({
    hosts: ETCD,
    credentials: {
      rootCertificate: readFileSync(`${PKI}/fleet-ca.crt`),
      certChain: readFileSync(`${PKI}/${id}.crt`),
      privateKey: readFileSync(`${PKI}/${id}.key`),
    },
  })
}

// --- gRPC (etcd3 + @grpc/grpc-js) -------------------------------------------

async function grpcChecks() {
  console.log(`\n== gRPC client (etcd3) as ${NODE}`)
  const c = client(NODE)
  await ok('range /hobby/v1/', () => c.getAll().prefix(`${V}/`).strings())
  await ok('put own live key', () => c.put(`${V}/nodes/${NODE}/live`).value('{"v":1}').exec())
  await ok('put names/', () => c.put(`${V}/names/g1`).value('{}').exec())
  await refused('put another node\'s prefix', () => c.put(`${V}/nodes/${OTHER}/projects/x`).value('{}').exec())
  await refused('put fleet', () => c.put(`${V}/fleet`).value('{"epoch":99}').exec())
  await refused('delete fleet', () => c.delete().key(`${V}/fleet`).exec())

  // Watch, through a bidirectional stream.
  await ok('watch sees a put under names/', async () => {
    const w = await c.watch().prefix(`${V}/names/`).create()
    const seen = new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error('no event in 5 s')), 5000)
      w.on('put', (kv) => { if (kv.key.toString().endsWith('/w1')) { clearTimeout(t); res() } })
    })
    await c.put(`${V}/names/w1`).value('{}').exec()
    await seen
    await w.cancel()
  })

  // Lease grant and keepalive (another bidirectional stream).
  await ok('lease grant, attach to own key, keepalive for 2 TTLs', async () => {
    const lease = c.lease(5)
    let kas = 0
    lease.on('keepaliveSucceeded', () => kas++)
    await lease.put(`${V}/nodes/${NODE}/live`).value('{"v":2}').exec()
    await sleep(11000)
    const v = await c.get(`${V}/nodes/${NODE}/live`).string()
    if (v !== '{"v":2}') throw new Error(`key gone after 11 s with keepalive (${kas} keepalives)`)
    await lease.revoke()
    const after = await c.get(`${V}/nodes/${NODE}/live`).string()
    if (after !== null) throw new Error('key still there after revoke')
    console.log(`        (${kas} keepalives in 11 s)`)
  })

  // The create flow of spec F4 "Creating a project", happy path.
  await ok('create flow: reserve under a lease, commit on revision, revoke', async () => {
    const id = crypto.randomUUID()
    const name = `shop-${id.slice(0, 6)}`
    const pk = `${V}/nodes/${NODE}/projects/${id}`
    const nk = `${V}/names/${name}`
    const lease = c.lease(60)
    const lid = await lease.grant()
    const r1 = await c.if(nk, 'Create', '==', 0)
      .then(
        c.put(nk).value(JSON.stringify({ projectId: id, node: NODE })).lease(lid),
        c.put(pk).value(JSON.stringify({ name, term: 1, state: 'creating' })).lease(lid),
      ).commit()
    if (!r1.succeeded) throw new Error('step 1 txn did not succeed')
    const rev = r1.header.revision
    const r3 = await c.if(pk, 'Mod', '==', rev)
      .then(
        c.put(nk).value(JSON.stringify({ projectId: id, node: NODE })).lease('0'),
        c.put(pk).value(JSON.stringify({ name, term: 1, state: 'ready' })).lease('0'),
      ).commit()
    if (!r3.succeeded) throw new Error('step 3 txn did not succeed')
    await lease.revoke()
    const [p, n] = await Promise.all([c.get(pk).json(), c.get(nk).json()])
    if ((p as any)?.state !== 'ready' || (n as any)?.projectId !== id) throw new Error('keys missing after revoke')
    // Second create of the same name must be refused by the txn.
    const r4 = await c.if(nk, 'Create', '==', 0).then(c.put(nk).value('{}')).commit()
    if (r4.succeeded) throw new Error('second reservation of the same name succeeded')
  })

  // A txn whose ops touch another node's prefix is refused whole.
  await refused('txn with one op in another node\'s prefix', () =>
    c.if(`${V}/names/t1`, 'Create', '==', 0)
      .then(c.put(`${V}/names/t1`).value('{}'), c.put(`${V}/nodes/${OTHER}/projects/t1`).value('{}'))
      .commit())
  const t1 = await client(NODE).get(`${V}/names/t1`).string()
  t1 === null ? pass('refused txn wrote nothing') : fail('refused txn wrote names/t1')

  c.close()
}

// Commit after the lease was lost: step 4 of the create flow.
async function lostLease(ttl: number) {
  console.log(`\n== create flow with the lease lost (TTL ${ttl} s, no keepalive)`)
  const c = client(NODE)
  const id = crypto.randomUUID()
  const name = `lost-${id.slice(0, 6)}`
  const pk = `${V}/nodes/${NODE}/projects/${id}`
  const nk = `${V}/names/${name}`
  const lease = c.lease(ttl, { autoKeepAlive: false })
  const lid = await lease.grant()
  const r1 = await c.if(nk, 'Create', '==', 0)
    .then(c.put(nk).value('{}').lease(lid), c.put(pk).value('{"state":"creating"}').lease(lid)).commit()
  const rev = r1.header.revision
  const t0 = Date.now()
  while ((await c.get(pk).string()) !== null && Date.now() - t0 < (ttl + 30) * 1000) await sleep(500)
  const gone = (Date.now() - t0) / 1000
  const nameGone = (await c.get(nk).string()) === null
  ;(await c.get(pk).string()) === null && nameGone
    ? pass(`both keys vanished ${gone.toFixed(1)} s after the reserve (TTL ${ttl})`)
    : fail('keys still present after TTL + 30 s')
  const r3 = await c.if(pk, 'Mod', '==', rev).then(c.put(pk).value('{"state":"ready"}')).commit()
  r3.succeeded ? fail('commit after lease loss succeeded') : pass('commit after lease loss fails its comparison (step 4 path)')
  c.close()
}

// Reserve under a lease, then exit hard without revoking: the "daemon dies
// after step 1" case. The parent script checks the keys vanish.
async function reserveAndDie(name: string, ttl: number) {
  const c = client(NODE)
  const lease = c.lease(ttl)
  const lid = await lease.grant()
  await c.if(`${V}/names/${name}`, 'Create', '==', 0)
    .then(c.put(`${V}/names/${name}`).value('{}').lease(lid),
          c.put(`${V}/nodes/${NODE}/projects/${name}`).value('{"state":"creating"}').lease(lid)).commit()
  console.log(`reserved ${name} under lease ${lid}`)
  process.exit(0)
}

// --- HTTP/JSON gateway with fetch ------------------------------------------

async function gatewayChecks() {
  console.log(`\n== HTTP/JSON gateway with fetch, mutual TLS as ${NODE}`)
  const tls = {
    ca: readFileSync(`${PKI}/fleet-ca.crt`, 'utf8'),
    cert: readFileSync(`${PKI}/${NODE}.crt`, 'utf8'),
    key: readFileSync(`${PKI}/${NODE}.key`, 'utf8'),
  }
  const b64 = (s: string) => Buffer.from(s).toString('base64')
  const call = async (path: string, body: unknown) => {
    const r = await fetch(`${ETCD}${path}`, { method: 'POST', body: JSON.stringify(body), tls } as any)
    const text = await r.text()
    return { status: r.status, text }
  }
  try {
    const own = await call('/v3/kv/put', { key: b64(`${V}/nodes/${NODE}/gw`), value: b64('{}') })
    const fleet = await call('/v3/kv/put', { key: b64(`${V}/fleet`), value: b64('{"epoch":7}') })
    const range = await call('/v3/kv/range', { key: b64(`${V}/fleet`) })
    console.log(`        put own key  -> ${own.status} ${own.text.slice(0, 120)}`)
    console.log(`        put fleet    -> ${fleet.status} ${fleet.text.slice(0, 120)}`)
    console.log(`        range fleet  -> ${range.status} ${range.text.slice(0, 120)}`)
    const ownOk = own.status === 200 && !/error/i.test(own.text)
    const fleetOk = fleet.status === 200 && !/error/i.test(fleet.text)
    if (ownOk && !fleetOk) note('gateway carries the client certificate CN to the permission check')
    else if (fleetOk) fail('gateway let a node certificate write fleet: the CN is NOT carried through (requests run as the gateway\'s own identity)')
    else if (/CommonName .* will be ignored/.test(own.text)) note('gateway refuses every request made with certificate auth ("CommonName ... will be ignored"): the HTTP/JSON gateway is not an option, as F0 item 3 anticipated; use gRPC')
    else fail('gateway refused the node\'s own prefix for an unexpected reason')
  } catch (e) {
    fail(`gateway call failed outright :: ${short(e)}`)
  }
}

// A bare TLS handshake to etcd's client port with ALPN h2, as grpc-js makes.
async function tlsProbe() {
  console.log(`\n== TLS handshake from Bun (node:tls, ALPN h2) as ${NODE}`)
  await ok('handshake completes and negotiates h2', () => new Promise<void>((res, rej) => {
    const u = new URL(ETCD)
    const s = tls.connect({
      host: u.hostname, port: Number(u.port), servername: u.hostname, ALPNProtocols: ['h2'],
      ca: readFileSync(`${PKI}/fleet-ca.crt`), cert: readFileSync(`${PKI}/${NODE}.crt`), key: readFileSync(`${PKI}/${NODE}.key`),
    }, () => { const a = s.alpnProtocol; s.end(); a === 'h2' ? res() : rej(new Error(`alpn ${a}`)) })
    s.on('error', rej)
    setTimeout(() => rej(new Error('timeout')), 5000)
  }))
}

// A stuck stream (watch, keepalive) must not hang the suite.
setTimeout(() => { fail('watchdog: no result in 240 s'); process.exit(1) }, 240_000).unref?.()

const mode = process.env.MODE ?? 'all'
if (mode === 'die') await reserveAndDie(process.env.NAME!, Number(process.env.TTL ?? 60))
if (mode === 'all' || mode === 'tls') await tlsProbe()
if (mode === 'all' || mode === 'grpc') await grpcChecks()
if (mode === 'all' || mode === 'gateway') await gatewayChecks()
if (mode === 'all' || mode === 'lost') await lostLease(Number(process.env.TTL ?? 60))
console.log(`\n-- bun: ${passed} passed, ${failed} failed (Bun ${Bun.version})`)
process.exit(failed ? 1 : 0)

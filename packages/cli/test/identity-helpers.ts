// Shared by the tests of accounts on the daemon's network listener. Not a
// test file itself. Everything runs against a fake runtime, an in-memory
// store and a HOBBY_HOME in the system temp directory.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeRuntime, openStore, resolvePaths, type HobbyConfig } from '@hobby.sh/core'
import { createAdmin, createIdentity, type Account } from '@hobby.sh/identity'
import { ActivityTracker } from '@hobby.sh/proxy'
import { createDefaultKindRegistry } from '../src/daemon/context.js'
import { createApp, createStudioApp, type DaemonContext } from '../src/index.js'

export const OPERATOR_PASSWORD = 'correct horse battery staple'
export const ADA = { name: 'Ada Admin', email: 'ada@acme.test', password: 'a long enough password' }

function testConfig(): HobbyConfig {
  return {
    image: 'postgres:18-alpine',
    proxyPort: 5432,
    proxyHost: '127.0.0.1',
    proxyTls: null,
    studioPort: 8443,
    apiPort: 7432,
    httpPort: 7433,
    domain: 'localhost',
    sleepAfterSeconds: 300,
    wakeTimeoutMs: 150,
    readinessPollMs: 20,
    queuePort: 0,
    caddyEnabled: false,
    caddyAdminPort: 2019,
    caddyStudioHost: null,
    project: null,
  }
}

export function buildContext(home: string = join(tmpdir(), `hobby-identity-daemon-test-${randomUUID()}`)): DaemonContext {
  mkdirSync(home, { recursive: true })
  return {
    store: openStore(':memory:'),
    runtime: createFakeRuntime(),
    paths: resolvePaths({ HOBBY_HOME: home }),
    config: testConfig(),
    activity: new ActivityTracker(),
    kinds: createDefaultKindRegistry(),
  }
}

// A context whose box has accounts, with one admin in it.
export async function buildContextWithAdmin(): Promise<{ ctx: DaemonContext; admin: Account }> {
  const ctx = buildContext()
  ctx.identity = await createIdentity({ paths: ctx.paths, baseUrl: 'http://127.0.0.1:7432' })
  const admin = await createAdmin(ctx.identity, ADA)
  return { ctx, admin }
}

async function withServer(
  handler: Parameters<typeof createServer>[1],
  ctx: DaemonContext,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  try {
    await fn(`http://127.0.0.1:${address.port}`)
  } finally {
    // See auth.test.ts's withStudioServer for why closeAllConnections.
    const closed = new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    server.closeAllConnections()
    await closed
    ctx.identity?.close()
    ctx.store.close()
  }
}

// The listener the network reaches.
export function withNetworkListener(
  ctx: DaemonContext,
  fn: (baseUrl: string) => Promise<void>,
  opts: { frontDoorSecret?: string } = {}
): Promise<void> {
  return withServer(createStudioApp(ctx, createApp(ctx), opts), ctx, fn)
}

// What the unix socket serves: the bare control-plane app, no gate, no Studio.
export function withSocketApp(ctx: DaemonContext, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  return withServer(createApp(ctx), ctx, fn)
}

// A real daemon app on a real unix socket in its own HOBBY_HOME, for tests
// that drive the CLI end to end. `env` is what to hand the CLI.
export async function withSocketDaemon(fn: (env: NodeJS.ProcessEnv, ctx: DaemonContext) => Promise<void>): Promise<void> {
  // Short, because a unix socket path has a small length limit.
  const home = mkdtempSync(join(tmpdir(), 'hb-'))
  const ctx = buildContext(home)
  const server = createServer(createApp(ctx))
  await new Promise<void>((resolve) => server.listen(ctx.paths.socketPath, () => resolve()))
  try {
    await fn({ HOBBY_HOME: home }, ctx)
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    server.closeAllConnections()
    await closed
    ctx.identity?.close()
    ctx.store.close()
  }
}

export interface JsonResponse {
  status: number
  body: unknown
  setCookies: string[]
}

// Sends the path exactly as written. fetch would tidy "/./" and "//" away
// before a byte left, which is the one thing these tests must not rely on.
export function send(
  baseUrl: string,
  method: string,
  path: string,
  opts: { body?: unknown; rawBody?: string; cookie?: string; headers?: Record<string, string> } = {}
): Promise<JsonResponse> {
  const url = new URL(baseUrl)
  const headers: Record<string, string> = { ...opts.headers }
  let payload: string | undefined
  if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body)
    headers['content-type'] ??= 'application/json'
  } else if (opts.rawBody !== undefined) {
    payload = opts.rawBody
  }
  if (payload !== undefined) headers['content-length'] = String(Buffer.byteLength(payload))
  if (opts.cookie !== undefined && opts.cookie !== '') headers['cookie'] = opts.cookie
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: url.hostname, port: url.port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body: unknown = text
        try {
          body = JSON.parse(text)
        } catch {
          // Not JSON (the Studio bundle answers in HTML): keep the text.
        }
        resolve({ status: res.statusCode ?? 0, body, setCookies: res.headers['set-cookie'] ?? [] })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(payload)
  })
}

// The Cookie header a browser would send back after this response.
export function cookieFrom(res: JsonResponse): string {
  assert.ok(res.setCookies.length > 0, 'expected a Set-Cookie header')
  return res.setCookies.map((value) => value.split(';')[0] ?? '').join('; ')
}

// --- an org box (Phase C) ----------------------------------------------------

import { addPerson, createOrg, redeemLink, setCliAccess } from '@hobby.sh/identity'

export const SAM = { name: 'Sam Okoro', email: 'sam@acme.test', password: 'sams long password' }
export const DANA = { name: 'Dana Reyes', email: 'dana@acme.test', password: 'danas long password' }

export interface OrgBox {
  ctx: DaemonContext
  admin: Account
  // CLI access on.
  developer: Account
  // No CLI access.
  member: Account
}

// A box with an org called Acme and one person of each kind, each with a
// password set.
export async function buildOrgBox(): Promise<OrgBox> {
  const { ctx, admin } = await buildContextWithAdmin()
  const identity = ctx.identity!
  await createOrg(identity, { name: 'Acme' })
  const make = async (who: { name: string; email: string; password: string }): Promise<Account> => {
    const { account, link } = await addPerson(identity, { name: who.name, email: who.email })
    await redeemLink(identity, new URL(link.url).hash.slice('#/set-password/'.length), who.password)
    return account
  }
  const developer = await make(SAM)
  await setCliAccess(identity, developer.id, true)
  const member = await make(DANA)
  return { ctx, admin, developer, member }
}

// Signs in and returns the Cookie header a browser would then send.
export async function signInAs(baseUrl: string, who: { email: string; password: string }): Promise<string> {
  const res = await send(baseUrl, 'POST', '/identity/sign-in/email', { body: { email: who.email, password: who.password } })
  assert.equal(res.status, 200, `sign-in as ${who.email}`)
  return cookieFrom(res)
    .split('; ')
    .filter((pair) => !pair.endsWith('='))
    .join('; ')
}

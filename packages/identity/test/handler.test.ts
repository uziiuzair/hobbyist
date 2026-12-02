// The allowlist in front of Better Auth. The library ships far more routes
// than Hobbyist uses, and an upgrade can add one. Nothing reaches the library
// unless it is named here.

import assert from 'node:assert/strict'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import {
  ALLOWED_ENDPOINTS,
  createAdmin,
  createIdentity,
  createIdentityHandler,
  isAllowedEndpoint,
  listLibraryEndpoints,
  REFUSED_ENDPOINTS,
  type Identity,
} from '../src/index.js'
import { freshPaths, GOOD_PASSWORD, TEST_BASE_URL } from './helpers.js'

async function fresh(): Promise<Identity> {
  return createIdentity({ paths: freshPaths(), baseUrl: TEST_BASE_URL })
}

test('every endpoint the library ships is either allowed or refused, by name', async () => {
  const identity = await fresh()
  const known = new Set([...ALLOWED_ENDPOINTS, ...REFUSED_ENDPOINTS])
  const unknown = listLibraryEndpoints(identity).filter((endpoint) => !known.has(endpoint))
  assert.deepEqual(unknown, [], 'a library endpoint is on neither list: decide, then add it to endpoints.ts')
  identity.close()
})

test('every endpoint named on a list is one the library really has', async () => {
  const identity = await fresh()
  const real = new Set(listLibraryEndpoints(identity))
  const stale = [...ALLOWED_ENDPOINTS, ...REFUSED_ENDPOINTS].filter((endpoint) => !real.has(endpoint))
  assert.deepEqual(stale, [], 'a listed endpoint no longer exists in the library: remove it')
  identity.close()
})

test('no endpoint is on both lists', () => {
  const refused = new Set(REFUSED_ENDPOINTS)
  assert.deepEqual(ALLOWED_ENDPOINTS.filter((endpoint) => refused.has(endpoint)), [])
})

test('the allowed list is exactly the four Phase B needs', () => {
  assert.deepEqual([...ALLOWED_ENDPOINTS].sort(), [
    'GET /get-session',
    'POST /change-password',
    'POST /sign-in/email',
    'POST /sign-out',
  ])
})

test('isAllowedEndpoint matches method and whole path, never a prefix', () => {
  assert.equal(isAllowedEndpoint('POST', ['sign-in', 'email']), true)
  assert.equal(isAllowedEndpoint('GET', ['sign-in', 'email']), false)
  assert.equal(isAllowedEndpoint('POST', ['sign-in']), false)
  assert.equal(isAllowedEndpoint('POST', ['sign-in', 'email', 'extra']), false)
  assert.equal(isAllowedEndpoint('POST', ['sign-up', 'email']), false)
  assert.equal(isAllowedEndpoint('POST', ['get-session']), false)
  assert.equal(isAllowedEndpoint('POST', []), false)
})

// A real listener, because the handler works on node's own request and
// response objects and rewrites the URL it hands to the library.
async function serve(identity: Identity): Promise<{ origin: string; server: Server }> {
  const handler = createIdentityHandler(identity)
  const server = createServer((req, res) => {
    const segments = new URL(req.url ?? '/', 'http://localhost').pathname.split('/').filter((s) => s.length > 0)
    void handler(req, res, segments.slice(1)).then((handled) => {
      if (!handled) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('refused by the caller')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server }
}

function post(origin: string, path: string, body: unknown): Promise<Response> {
  return fetch(origin + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: TEST_BASE_URL },
    body: JSON.stringify(body),
  })
}

// fetch tidies a path before sending it, so "/./" never reaches the server.
// An attacker's client does no such thing. This sends the path as written.
function rawPost(origin: string, path: string, body: unknown): Promise<number> {
  const target = new URL(origin)
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        method: 'POST',
        path,
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), origin: TEST_BASE_URL },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      }
    )
    req.on('error', reject)
    req.end(payload)
  })
}

test('sign-up is not served, and the caller is the one who answers', async () => {
  const identity = await fresh()
  const { origin, server } = await serve(identity)
  const response = await post(origin, '/identity/sign-up/email', { name: 'M', email: 'm@acme.test', password: GOOD_PASSWORD })
  try {
    assert.equal(response.status, 404)
    assert.equal(await response.text(), 'refused by the caller')
  } finally {
    server.close()
    identity.close()
  }
})

test('a path with empty segments is treated exactly like the plain one', async () => {
  const identity = await fresh()
  const { origin, server } = await serve(identity)
  // The shape of the bypass pathSegments was written to close: a leading
  // "/./" keeps the URL parser from reading the first segment as a host.
  try {
    assert.equal(await rawPost(origin, '/.//identity//sign-up//email', {}), 404)
    assert.equal(await rawPost(origin, '/.//identity//sign-in//email', { email: 'nobody@acme.test', password: 'wrong wrong wrong' }), 401)
  } finally {
    server.close()
    identity.close()
  }
})

test('an allowed endpoint reaches the library, and a good sign-in sets a session cookie', async () => {
  const identity = await fresh()
  await createAdmin(identity, { name: 'Ada', email: 'ada@acme.test', password: GOOD_PASSWORD })
  const { origin, server } = await serve(identity)
  try {
    const wrong = await post(origin, '/identity/sign-in/email', { email: 'ada@acme.test', password: 'wrong wrong wrong' })
    assert.equal(wrong.status, 401)
    const right = await post(origin, '/identity/sign-in/email', { email: 'ada@acme.test', password: GOOD_PASSWORD })
    assert.equal(right.status, 200)
    const cookie = right.headers.getSetCookie().join('\n')
    assert.match(cookie, /__Secure-hobby\.session_token=/)
    assert.match(cookie, /Secure/)
    assert.match(cookie, /HttpOnly/i)
    assert.match(cookie, /SameSite=Strict/i)
  } finally {
    server.close()
    identity.close()
  }
})

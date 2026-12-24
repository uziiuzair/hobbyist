// Shared by the identity tests. Every test gets its own HOBBY_HOME in the
// system temp directory, so nothing here touches a real install.

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePaths, type Paths } from '@hobby.sh/core'

export function freshPaths(): Paths {
  return resolvePaths({ HOBBY_HOME: mkdtempSync(join(tmpdir(), 'hobby-identity-test-')) })
}

// Plain http on loopback, the one base URL createIdentity allows without
// secure cookies. Tests talk to the handler directly, with no listener.
export const TEST_BASE_URL = 'http://127.0.0.1:4599'

import type { Identity } from '../src/index.js'

export interface TestResponse {
  status: number
  body: unknown
  // The value to send back as a Cookie header, or '' when none was set.
  cookie: string
}

// Calls the library the way the daemon will: one web Request in, one
// Response out, no listener. The Origin header is the box's own, as a browser
// on Studio's page would send.
export async function call(
  identity: Identity,
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string } = {}
): Promise<TestResponse> {
  const headers = new Headers({ origin: identity.baseUrl })
  if (opts.body !== undefined) headers.set('content-type', 'application/json')
  if (opts.cookie !== undefined && opts.cookie !== '') headers.set('cookie', opts.cookie)
  const response = await identity.auth.handler(
    new Request(`${identity.baseUrl}/identity${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    })
  )
  const text = await response.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // Not JSON: keep the text.
  }
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0] ?? '')
    .filter((pair) => !pair.endsWith('='))
    .join('; ')
  return { status: response.status, body, cookie }
}

export const GOOD_PASSWORD = 'correct horse battery'

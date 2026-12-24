// The join token (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F2 "Inviting" step 3): what `hobby fleet invite` prints once and `hobby
// fleet join --token-file` reads. It carries the authority's DNS name, its
// mesh IP and fleet listener port, the fleet CA's SHA-256 fingerprint and
// the CA certificate itself, the Headscale pre-auth key and the invite
// secret.
//
// The form is `hobby-join-1.` and the base64url of one JSON object. It is
// not signed, and does not need to be: it is a bearer secret moved by file,
// and every field is checked where it is used. The CA certificate must hash
// to the fingerprint; the authority's listener must chain to that CA, name
// the mesh IP and be `authority` (fleet-client.ts); the pre-auth key works
// once, in Headscale; the secret is checked against its hash on the
// authority. A JWT was considered: the only key that could sign it is the
// fleet CA's, which the node cannot check before it trusts the CA the token
// names, so a signature would add bytes and no check. The CA certificate is
// in the token so the node can verify the listener with OpenSSL against it
// before it sends the secret, which the fingerprint alone cannot do (the
// spec's amendment of 2026-12-15).

import { createHash, X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import { HobbyError, normalizeHostname } from '@hobby.sh/core'

export const TOKEN_PREFIX = 'hobby-join-1.'

export interface JoinToken {
  // The fleet's name, for messages only.
  fleet: string
  // The authority's DNS name: Headscale's server, https://<host>.
  host: string
  // The authority's mesh IP and fleet listener port.
  meshIp: string
  port: number
  // SHA-256 of the fleet CA certificate's DER, lowercase hex.
  caSha256: string
  // The fleet CA certificate, PEM.
  caPem: string
  // The single-use Headscale pre-auth key.
  authKey: string
  // The invite secret, base64url.
  secret: string
}

const FINGERPRINT = /^[0-9a-f]{64}$/
const SECRET = /^[A-Za-z0-9_-]{43}$/

function bad(message: string): never {
  throw new HobbyError('usage', `that is not a join token: ${message}`, 'use the token `hobby fleet invite` printed or wrote, unchanged')
}

function derOf(pem: string): Buffer {
  return Buffer.from(new X509Certificate(pem).raw)
}

export function encodeJoinToken(token: JoinToken): string {
  const body = {
    v: 1,
    fleet: token.fleet,
    host: token.host,
    meshIp: token.meshIp,
    port: token.port,
    caSha256: token.caSha256,
    ca: derOf(token.caPem).toString('base64'),
    authKey: token.authKey,
    secret: token.secret,
  }
  return `${TOKEN_PREFIX}${Buffer.from(JSON.stringify(body)).toString('base64url')}`
}

// The token, checked field by field. The CA certificate must hash to the
// fingerprint the token carries: an edited CA or fingerprint is refused
// here, before anything is sent anywhere.
export function decodeJoinToken(text: string): JoinToken {
  const trimmed = text.trim()
  if (!trimmed.startsWith(TOKEN_PREFIX)) bad(`it does not start with ${TOKEN_PREFIX}`)
  let body: Record<string, unknown>
  try {
    const parsed = JSON.parse(Buffer.from(trimmed.slice(TOKEN_PREFIX.length), 'base64url').toString('utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) bad('it does not hold an object')
    body = parsed as Record<string, unknown>
  } catch (err) {
    if (err instanceof HobbyError) throw err
    bad('it is not base64url JSON')
  }
  if (body['v'] !== 1) bad(`its version is ${String(body['v'])}, and this build reads 1`)
  const str = (name: string): string => {
    const value = body[name]
    if (typeof value !== 'string' || value === '') bad(`${name} is missing`)
    return value
  }
  let host: string
  try {
    host = normalizeHostname(str('host'))
  } catch {
    bad('host is not a DNS name')
  }
  const meshIp = str('meshIp')
  if (isIP(meshIp) === 0) bad('meshIp is not an IP address')
  const port = body['port']
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) bad('port is not a port')
  const caSha256 = str('caSha256')
  if (!FINGERPRINT.test(caSha256)) bad('caSha256 is not a SHA-256 fingerprint')
  const der = Buffer.from(str('ca'), 'base64')
  let caPem: string
  try {
    caPem = new X509Certificate(der).toString()
  } catch {
    bad('ca is not a certificate')
  }
  if (createHash('sha256').update(der).digest('hex') !== caSha256) {
    throw new HobbyError('conflict', 'the fleet CA in the join token does not match its fingerprint, so the token was changed', 'ask for a new invite, and move it by file')
  }
  const secret = str('secret')
  if (!SECRET.test(secret)) bad('secret is not 32 bytes of base64url')
  return { fleet: str('fleet'), host, meshIp, port, caSha256, caPem, authKey: str('authKey'), secret }
}

// SHA-256 of a secret, lowercase hex: what invites.json keeps.
export function secretHash(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex')
}

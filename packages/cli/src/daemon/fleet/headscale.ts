// Headscale on the authority (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F1 "Creating a fleet" step 2): the config file the daemon writes to
// /etc/headscale/config.yaml, and the few things the daemon asks of Headscale,
// through Headscale's own CLI, which talks to the server over its unix socket.
//
// The config starts from the one the F0 run used against v0.29.7
// (scripts/fleet-f0/50-headscale.sh) and the keys of the .deb's own
// config-example.yaml, with the spec's choices: TCP 443, Headscale's embedded
// relay on, Tailscale's public relays off (`fleet.publicDerp: false`, an empty
// `derp.urls`), no MagicDNS, state where the package puts it.

import { HobbyError } from '@hobby.sh/core'
import { execCommand, type CommandRunner } from './services.js'

export const HEADSCALE_CONFIG_PATH = '/etc/headscale/config.yaml'
// Operator-provided certificate and key are copied here, readable by the
// headscale group, since the vendor unit runs Headscale as its own user with
// ProtectHome=true and could not read them from a home directory.
export const HEADSCALE_TLS_DIR = '/etc/headscale/tls'
export const HEADSCALE_STATE_DIR = '/var/lib/headscale'
// The Headscale user every fleet node's mesh node belongs to.
export const FLEET_HEADSCALE_USER = 'fleet'

// How Headscale gets its certificate for TCP 443. `acme` is its built-in
// Let's Encrypt client with the TLS-ALPN-01 challenge, which answers on 443
// itself and needs `--host` to be a public name pointing here (F0 item 7,
// not yet run on a real box). `files` is the operator's certificate and key
// (`--tls-cert`, `--tls-key`), copied to HEADSCALE_TLS_DIR.
export type HeadscaleTls = { mode: 'acme'; email?: string } | { mode: 'files'; certFile: string; keyFile: string }

export interface HeadscaleConfigOptions {
  host: string
  tls: HeadscaleTls
  stateDir?: string
  // Tailscale's public relays (fleet.publicDerp, F7). Off by default.
  publicDerp?: boolean
}

function quoted(value: string): string {
  // A JSON string is a valid YAML double-quoted scalar.
  return JSON.stringify(value)
}

export function renderHeadscaleConfig(opts: HeadscaleConfigOptions): string {
  const state = opts.stateDir ?? HEADSCALE_STATE_DIR
  const tls =
    opts.tls.mode === 'acme'
      ? [
          'acme_url: https://acme-v02.api.letsencrypt.org/directory',
          `acme_email: ${quoted(opts.tls.email ?? '')}`,
          `tls_letsencrypt_hostname: ${quoted(opts.host)}`,
          `tls_letsencrypt_cache_dir: ${quoted(`${state}/cache`)}`,
          // Answered on 443 itself, so the authority opens no port 80.
          'tls_letsencrypt_challenge_type: TLS-ALPN-01',
          'tls_cert_path: ""',
          'tls_key_path: ""',
        ]
      : ['tls_letsencrypt_hostname: ""', `tls_cert_path: ${quoted(opts.tls.certFile)}`, `tls_key_path: ${quoted(opts.tls.keyFile)}`]
  const derpUrls = opts.publicDerp === true ? ['  urls:', '    - https://controlplane.tailscale.com/derpmap/default'] : ['  urls: []']
  return [
    '# Written by the Hobbyist daemon (hobby fleet init). Rewritten by it, so',
    '# changes made by hand here do not last.',
    `server_url: ${quoted(`https://${opts.host}`)}`,
    'listen_addr: 0.0.0.0:443',
    'metrics_listen_addr: 127.0.0.1:9090',
    'grpc_listen_addr: 127.0.0.1:50443',
    'grpc_allow_insecure: false',
    'noise:',
    `  private_key_path: ${quoted(`${state}/noise_private.key`)}`,
    'prefixes:',
    '  v4: 100.64.0.0/10',
    '  v6: fd7a:115c:a1e0::/48',
    '  allocation: sequential',
    'derp:',
    '  server:',
    '    enabled: true',
    '    region_id: 999',
    '    region_code: hobby',
    '    region_name: Hobby relay',
    '    verify_clients: true',
    '    stun_listen_addr: 0.0.0.0:3478',
    `    private_key_path: ${quoted(`${state}/derp_server_private.key`)}`,
    '    automatically_add_embedded_derp_region: true',
    ...derpUrls,
    '  paths: []',
    '  auto_update_enabled: false',
    'disable_check_updates: true',
    'database:',
    '  type: sqlite',
    '  sqlite:',
    `    path: ${quoted(`${state}/db.sqlite`)}`,
    '    write_ahead_log: true',
    ...tls,
    'log:',
    '  level: info',
    '  format: text',
    'dns:',
    '  magic_dns: false',
    '  override_local_dns: false',
    'unix_socket: /var/run/headscale/headscale.sock',
    'unix_socket_permission: "0770"',
    'logtail:',
    '  enabled: false',
    '',
  ].join('\n')
}

export interface HeadscaleUser {
  id: string
  name: string
}

export interface HeadscaleNode {
  id: string
  name: string
  givenName: string
  ipAddresses: string[]
  user: string
  // The id of the pre-auth key the node joined with, which Headscale keeps
  // for every node (`pre_auth_key.id`). How the authority ties a box on the
  // mesh to the invite whose key it used (F2 "Joining" step 4). Null for a
  // node that joined another way.
  preAuthKeyId: string | null
}

// A pre-auth key as `preauthkeys create -o json` returns it. The id is kept
// with an invite; the key itself only ever goes into the join token.
export interface PreAuthKey {
  id: string
  key: string
}

// What fleet init and invites (invites.ts) need from Headscale. headscaleCli is the real one; tests
// pass a fake.
export interface HeadscaleClient {
  // Resolves once the server answers on its socket.
  ping(): Promise<void>
  listUsers(): Promise<HeadscaleUser[]>
  createUser(name: string): Promise<void>
  // A single-use key, the default for `preauthkeys create`.
  createPreAuthKey(userId: string, expiration: string): Promise<PreAuthKey>
  listNodes(): Promise<HeadscaleNode[]>
  // `nodes delete --force`: takes a box off the mesh (F2, a refused or
  // abandoned join).
  deleteNode(id: string): Promise<void>
}

function parseJson(what: string, stdout: string): unknown {
  try {
    return JSON.parse(stdout)
  } catch {
    throw new HobbyError('runtime_unavailable', `Headscale's answer to ${what} was not JSON: ${stdout.slice(0, 200)}`)
  }
}

function asRecords(what: string, value: unknown): Record<string, unknown>[] {
  // `headscale ... list -o json` prints null, not [], when the list is empty.
  if (value === null) return []
  if (!Array.isArray(value)) throw new HobbyError('runtime_unavailable', `Headscale's answer to ${what} was not a list`)
  return value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
}

export function parseUsers(stdout: string): HeadscaleUser[] {
  return asRecords('users list', parseJson('users list', stdout)).map((u) => ({ id: String(u['id']), name: String(u['name']) }))
}

export function parseNodes(stdout: string): HeadscaleNode[] {
  return asRecords('nodes list', parseJson('nodes list', stdout)).map((n) => {
    const user = n['user']
    const key = n['pre_auth_key']
    const keyId = typeof key === 'object' && key !== null ? (key as Record<string, unknown>)['id'] : undefined
    return {
      id: String(n['id']),
      name: String(n['name'] ?? ''),
      givenName: String(n['given_name'] ?? ''),
      ipAddresses: Array.isArray(n['ip_addresses']) ? n['ip_addresses'].map(String) : [],
      user: typeof user === 'object' && user !== null ? String((user as Record<string, unknown>)['name'] ?? '') : '',
      preAuthKeyId: keyId === undefined || keyId === null || keyId === '' ? null : String(keyId),
    }
  })
}

export function parsePreAuthKey(stdout: string): PreAuthKey {
  const value = parseJson('preauthkeys create', stdout)
  const record = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  const key = record['key']
  const id = record['id']
  if (typeof key !== 'string' || key === '') {
    throw new HobbyError('runtime_unavailable', 'Headscale made a pre-auth key but its answer did not carry one')
  }
  if ((typeof id !== 'string' && typeof id !== 'number') || String(id) === '') {
    throw new HobbyError('runtime_unavailable', 'Headscale made a pre-auth key but its answer did not carry its id')
  }
  return { id: String(id), key }
}

export function headscaleCli(run: CommandRunner = execCommand, bin = 'headscale'): HeadscaleClient {
  const cli = async (args: string[]): Promise<string> => {
    try {
      return (await run(bin, args, { timeoutMs: 15_000 })).stdout
    } catch (err) {
      throw new HobbyError('runtime_unavailable', `headscale ${args[0] ?? ''} ${args[1] ?? ''} failed: ${err instanceof Error ? err.message : String(err)}`, 'journalctl -u headscale says why')
    }
  }
  return {
    async ping() {
      await cli(['users', 'list', '-o', 'json'])
    },
    async listUsers() {
      return parseUsers(await cli(['users', 'list', '-o', 'json']))
    },
    async createUser(name) {
      await cli(['users', 'create', name])
    },
    async createPreAuthKey(userId, expiration) {
      return parsePreAuthKey(await cli(['preauthkeys', 'create', '--user', userId, '--expiration', expiration, '-o', 'json']))
    },
    async listNodes() {
      return parseNodes(await cli(['nodes', 'list', '-o', 'json']))
    },
    async deleteNode(id) {
      await cli(['nodes', 'delete', '--identifier', id, '--force'])
    },
  }
}

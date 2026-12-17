// The DNS check of `hobby fleet init` (docs/fleet/specs/2026-11-23-mesh-and-membership-design.md,
// F1 "Creating a fleet" step 1, and the spec's amendment of 2026-12-15).
//
// The spec asked init to refuse unless --host resolves to this box's public
// address. That cannot be decided reliably from the box itself: on most
// providers the public address is NATed and never appears on an interface,
// and whether a connection to it comes back depends on the provider's
// firewall and hairpin NAT. A refusal built on it would turn away correct
// boxes. So the check says what it can know, as a warning, and never
// refuses:
//
//   here          the name resolves to an address bound on this box, or a
//                 short connection to a resolved address reached a one-off
//                 listener this box opened for the purpose
//   not-confirmed the name resolves, but to nothing this box could show is
//                 itself; with provider NAT that can still be right
//   unresolved    the name does not resolve at all, so no node will find the
//                 authority until it does
//
// Every probe goes through DnsProbe, so the decision is tested with fakes.

import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import net from 'node:net'
import { networkInterfaces } from 'node:os'

export interface DnsProbe {
  // Every address the name resolves to, IPv4 and IPv6. Empty when it does
  // not resolve.
  resolve(host: string): Promise<string[]>
  // The addresses bound on this box's interfaces.
  localAddresses(): string[]
  // Whether a connection to `address` reaches this box: true only when it
  // lands on a listener this box opened for the purpose, recognised by a
  // one-off token. False on any refusal, timeout or other token.
  reachesThisBox(address: string): Promise<boolean>
}

export type DnsVerdict = 'here' | 'not-confirmed' | 'unresolved'

export interface DnsCheck {
  host: string
  resolved: string[]
  verdict: DnsVerdict
  // Which address showed it is this box, and how.
  confirmedBy: { address: string; how: 'bound' | 'reached-back' } | null
  // A warning to show the operator, or null when the verdict is `here`.
  warning: string | null
}

function unmapped(address: string): string {
  return address.startsWith('::ffff:') ? address.slice(7) : address
}

export async function checkDns(host: string, probe: DnsProbe): Promise<DnsCheck> {
  let resolved: string[] = []
  try {
    resolved = [...new Set((await probe.resolve(host)).map(unmapped))]
  } catch {
    resolved = []
  }
  if (resolved.length === 0) {
    return {
      host,
      resolved,
      verdict: 'unresolved',
      confirmedBy: null,
      warning: `${host} does not resolve. Nodes find the authority by that name, so none can join until it points at this box.`,
    }
  }
  const local = new Set(probe.localAddresses().map(unmapped))
  const bound = resolved.find((address) => local.has(address))
  if (bound !== undefined) {
    return { host, resolved, verdict: 'here', confirmedBy: { address: bound, how: 'bound' }, warning: null }
  }
  for (const address of resolved) {
    if (await probe.reachesThisBox(address)) {
      return { host, resolved, verdict: 'here', confirmedBy: { address, how: 'reached-back' }, warning: null }
    }
  }
  return {
    host,
    resolved,
    verdict: 'not-confirmed',
    confirmedBy: null,
    warning:
      `${host} resolves to ${resolved.join(', ')}, which I could not confirm is this box: ` +
      'it is not on any of its interfaces and a connection to it did not come back here. ' +
      'Behind a provider\'s NAT or firewall that can still be right. If it is not, point the name here before inviting a node.',
  }
}

const REACH_BACK_TIMEOUT_MS = 2000

// The real probe. The reach-back opens a listener on every interface on a
// random port, connects to the resolved address on that port, and reads a
// token of 16 random bytes. Only this listener knows the token, so another
// box answering on that port cannot pass for this one.
export function defaultDnsProbe(): DnsProbe {
  return {
    async resolve(host) {
      return (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address)
    },
    localAddresses() {
      return Object.values(networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .map((entry) => entry.address)
    },
    async reachesThisBox(address) {
      const token = randomBytes(16).toString('hex')
      const server = net.createServer((socket) => {
        socket.on('error', () => {})
        socket.end(token)
      })
      server.on('error', () => {})
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, net.isIPv6(address) ? '::' : '0.0.0.0', () => resolve())
        })
      } catch {
        return false
      }
      const port = (server.address() as net.AddressInfo).port
      try {
        return await new Promise<boolean>((resolve) => {
          let got = ''
          const socket = net.createConnection({ host: address, port })
          const done = (result: boolean): void => {
            socket.destroy()
            resolve(result)
          }
          socket.setTimeout(REACH_BACK_TIMEOUT_MS, () => done(false))
          socket.on('error', () => done(false))
          socket.on('data', (chunk) => {
            got += chunk.toString('utf8')
            if (got.length >= token.length) done(got.slice(0, token.length) === token)
          })
          socket.on('end', () => done(got === token))
        })
      } finally {
        server.close()
      }
    },
  }
}

---
title: TLS and custom domains
description: Caddy as a managed container, why it is off by default, and the two things it does not do yet.
sidebar:
  order: 8
---

<p class="state state--starting">works, off by default</p>

[Caddy](https://caddyserver.com) is the HTTP front door: TLS, certificates, and
routing a hostname to an [app](/docs/guides/apps/) or
[worker](/docs/guides/workers/). It runs as a container Hobbyist manages, driven
through Caddy's admin API rather than a config file.
[ADR 0009](/docs/decisions/0009-caddy-as-http-front-door/).

## It is off by default

`caddyEnabled` is `false` in the default configuration. A box that runs
databases for one person over [Tailscale](/docs/guides/tailscale-and-tunnels/)
never needs a public front door, and shipping one that is on by default would
mean every install opens ports it was never asked to open.

Turn it on in a `hobby.json`, in the directory you start the daemon from:

:::caution
Config is read by walking up from the **current working directory**, not from
`~/.hobby/`. A `hobby.json` in `~/.hobby/` is not read by anything, so putting
these settings there turns nothing on and reports no error. Start the daemon
from the directory holding the file.
:::


```json
{
  "caddyEnabled": true,
  "domain": "example.com",
  "caddyStudioHost": "studio.example.com"
}
```

`caddyStudioHost` may be left `null`, which publishes no Studio route and serves
only the catch-all. That is the correct setting for a box that runs apps and
does not want its control plane on the network.

## Requirements

**Host networking.** Caddy binds 80 and 443 on the host, so the container runs
with `network: host`.

| Platform | State |
|---|---|
| Linux | Measured, works |
| macOS with OrbStack | Measured 2026-08-14, works in both directions |
| macOS with Docker Desktop | **Unmeasured.** Host networking is expected to be absent. `hobby init` detects it and warns rather than failing later |

**Ports 80 and 443 reachable.** Certificate issuance needs them.

## Where certificates live

Caddy's certificate store is `$HOBBY_HOME/caddy/data` on the host, mounted
into the container at `/data`. Removing or replacing the `hobby-caddy`
container keeps every certificate, so it does not count against Let's
Encrypt's rate limits again. A `hobby-caddy` container created by a daemon
older than this mount keeps its own store until it is next replaced; that one
replacement issues afresh, and none after it do.

## Worth knowing

On-demand TLS is asked for rather than assumed, so a hostname Hobbyist does
not recognise does not get a certificate issued on its behalf.

## The alternative

For a private box, skip all of this.
[Tailscale or a Cloudflare Tunnel](/docs/guides/tailscale-and-tunnels/) gives you
a working name and working TLS with no inbound ports at all, which is both less
setup and less surface.

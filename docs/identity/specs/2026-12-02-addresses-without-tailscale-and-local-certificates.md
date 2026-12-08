# Addresses without Tailscale, and local names with a local certificate

Status: RATIFIED (the two decisions). The mechanism is PROPOSED and partly unverified, marked below.
Date:   2026-12-02

Amends sections 11.5 and 11.6 of
`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`.
Where the two differ, this document wins. Nothing here is built.

## Why this exists

The identity gate (`docs/identity/research/2026-12-01-better-auth-gate.md`,
"What changes the design", item 1) found that the login provider refuses a
redirect address that is plain `http` or on a loopback host. The design's
third addressing choice, local names such as `mail.localhost`, therefore does
not work as written.

## Decided by Uzair, 2026-12-02

1. **Tailscale is never required.** A tailnet is the first thing the wizard
   offers when one is present, and that is all "preferred" means. An
   Organization must be fully usable on a box with no Tailscale and no public
   domain.
2. **Local names stay, with a local certificate.** Not dropped, and not
   allowed over plain `http`. His reason: better to be covered than to find
   out later.

## What follows from that

There are three address adapters, not two, and all three must work alone:

| | Tailnet | Domain | Local |
|---|---|---|---|
| Offered when | A tailnet is present and signed in | Always | Always, last |
| Box hostname | The machine's tailnet name | What the person types | `hobby.localhost` |
| Product hostname | A tailnet name (design 11.5) | Suggested from the product, editable | `<product>.localhost` |
| Certificate from | The tailnet client | A public authority, on demand, as today | A certificate authority that lives on the box |
| Reachable from | The tailnet | Wherever DNS points | This machine only |

The local adapter is the only new machinery.

## The local adapter (Claude's calls, for Uzair to correct)

- **The front door issues the certificates.** The managed Caddy
  (`packages/cli/src/daemon/caddy.ts`) already terminates TLS. For
  `*.localhost` names the daemon tells it to use its internal issuer in place
  of a public authority. Caddy then creates a root certificate on first use
  and keeps it in its own data directory. No second tool is installed.
- **The root certificate has to be trusted by the machine, once.** Until it
  is, every browser shows a warning. `hobby setup` does this as an explicit,
  named step: it says what it is about to do and why, shows the certificate's
  fingerprint, and asks. On macOS that means adding the root to the keychain,
  and on Linux to the system certificate store. Both need the person's
  password. Hobby never asks for it itself: the operating system's own prompt
  does. Declining leaves the box working with browser warnings, and the
  wizard says so.
- **The root's private key never leaves the box and is never shown.** Anyone
  holding it can impersonate any site to this machine, so it is treated like
  the install secret: mode 0600, never in `hobby eject`, never in a snapshot,
  and named in the docs as a file to protect.
- **The root is limited to local names.** Its name constraints permit
  `.localhost` only, so a stolen key cannot be used to impersonate a real
  site. Unverified: whether Caddy's internal issuer can be given name
  constraints. If it cannot, the daemon generates the root itself and hands
  it to Caddy.
- **Containers have to trust it too.** A product calls the login address from
  inside its container. The daemon mounts the root certificate (the public
  half only) into every product container and sets the environment variables
  common runtimes read. Software that ignores those needs a line in its
  catalogue entry. This is the failure mode this adapter adds, and it is
  per product.
- **`hobby setup` can remove the trust again**, and says so when it adds it.
- **Firefox keeps its own certificate store** on some platforms and may still
  warn. Documented, not solved.

## Not verified, and owed before the local adapter is built

These go to the gate at the start of Phase D of the plan
(`docs/superpowers/plans/2026-12-02-phases-b-to-e-accounts-org-provider-and-cli-sign-in.md`):

1. Whether the login provider accepts `https://mail.localhost/...` as a
   redirect address. The refusal message reads "web clients require https
   redirect URIs on non-loopback hosts", which may refuse a loopback host
   even over `https`. If it does, `*.localhost` origins over `https` are opted
   in by the provider's `allowInsecureRedirectUri` function, and nothing else
   ever is.
2. Whether Caddy's internal issuer accepts name constraints, and whether the
   root certificate can be read from the admin interface.
3. Whether Safari treats `https://*.localhost` with a trusted local root as an
   ordinary secure origin, cookies with the `__Host-` prefix included.
4. Whether a container reaches `hobby.localhost` through the front door alias
   and verifies the certificate with the mounted root. `localhost` names
   resolve to the container itself by default, so this depends on the alias
   winning.

## What this does not change

- The choice is still made once, at `hobby setup`, and recorded.
- The login address is still one exact string, stored, never derived from a
  request.
- Products still live on their own origin.
- A box with no Organization is untouched by all of this.

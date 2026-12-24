# The identity gate: can Better Auth do what the design needs

Status: NOTES
Date:   2026-12-01

The gate from section 7 (and 17.9, 11.5) of
`docs/superpowers/specs/2026-11-30-orgs-identity-and-cli-phasing-design.md`,
run before any identity code. A throwaway spike: none of its code is in the
repository. Every `yes` below was produced by running code and reading the
output, unless the row says "documentation" or "read-only".

**Result: no `no` on anything the design cannot live without.** Checks 1, 2,
3, 4, 5, 8, 12, 13 and 15 all pass. Three things came out differently from
what the design assumed and change the next plan: see "What changes the
design".

A first pass at this gate was delegated to a helper agent and discarded. It
reported that Better Auth cannot use `node:sqlite` without Prisma or Drizzle.
That is false: check 1 below passes a `DatabaseSync` handle directly. Nothing
from that pass is used here.

## Hardware and versions

| | This machine (library checks) | Bench, `arlo-workshop` (checks 18 to 20) |
|---|---|---|
| Machine | Apple M5 Pro, macOS 26.3.2 | Apple silicon, 18 GB, macOS 27.2.1 |
| Node | 24.19.0 | 26.14.0 |
| Bun | 1.3.14 | installed, not used |
| Container runtime | not used | none installed |
| Tailscale | not used | 1.104.7, running, MagicDNS on |

Packages, exact: `better-auth` 1.7.29, `@better-auth/oauth-provider` 1.7.29,
`argon2` 0.45.x (the range already in `packages/cli/package.json`).

## Results

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Runs in a plain `node:http` server on a `node:sqlite` handle | yes | `new DatabaseSync(file)` passed as `database`. `POST /identity/sign-in/email` returned 200 |
| 2 | Same under a Bun compiled binary on `bun:sqlite` | yes | `bun build --compile` (662 modules), binary run: 15 tables migrated, sign-in 200, discovery 200. On this machine, not the bench |
| 3 | Schema created and upgraded programmatically | yes | `getMigrations(auth.options)` from `better-auth/db/migration`, then `runMigrations()`. First run created 16 tables. Second run: 0 to create, 0 to add |
| 4 | Password hashing replaced with argon2id | yes | `emailAndPassword.password.hash` and `verify` overridden. Stored hash begins `$argon2id$v=19$m=65536,t=3,p=4` |
| 5 | Signup off | yes | `disableSignUp: true`. `POST /identity/sign-up/email` returned 400 `EMAIL_PASSWORD_SIGN_UP_DISABLED`, and no row was written |
| 6 | Unknown email still costs a hash | yes | Median of 7: known email with wrong password 21.3 ms, unknown email 20.9 ms. Same status (401) and byte-identical body |
| 7 | Library rate limiter can be turned off | yes | `rateLimit: { enabled: false }`. 30 rapid bad sign-ins all returned 401, none 429 |
| 8 | Endpoints can be listed, and an allowlist in front blocks the rest | yes | 93 endpoints read from `auth.api` (list below). With an allowlist on method plus normalized path: sign-in 200, sign-up 404, list-sessions 404, `//sign-up` 404 |
| 9 | Org creation by users and dynamic client registration can be off | yes | `allowUserToCreateOrganization: false`: 403. `allowDynamicClientRegistration: false`: 403 "Client registration is disabled". Invitations: not exercised, block by allowlist |
| 10 | Cookie name, attributes, cache | partly | `Set-Cookie: hobby.session_token=...; Max-Age=43200; Path=/; HttpOnly; SameSite=Lax`. Prefix and lifetime are configurable and cookie caching is off. `SameSite=Strict`, `Secure` and a `__Host-` prefix were not exercised (the spike ran on plain http) |
| 11 | GET endpoints that change state, and form bodies | listed | See "Endpoints worth care" below |
| 12 | Organization and OAuth provider plugins together, full code flow with PKCE, client on another origin | yes | Code delivered to `http://localhost:4611/callback` with `state` and an `iss` parameter. Token endpoint 200. `id_token` `iss` is the configured issuer, `sub` is the user. Userinfo 200. Refresh token issued. A wrong PKCE verifier is refused with 400 |
| 13 | Issuer fixed by configuration | yes | Discovery issuer and `id_token` `iss` are both `http://127.0.0.1:4610/identity`. With forged `Host`, `X-Forwarded-Host` and `Forwarded` headers no response mentions the forged name |
| 14 | Exact redirect matching | yes | A trailing slash, an extra path segment, an added query and `127.0.0.1` in place of `localhost` were all refused. No code issued |
| 15 | Per-person, per-app refusal at authorize, token and refresh | yes, with work on our side | A check in front of `/oauth2/authorize` refused the person without the grant (403) and let the other through. Removing a grant does **not** stop an existing refresh token by itself: it kept working (200). Deleting that person's rows in `oauthRefreshToken` for that client made refresh fail (400) and the access token fail at userinfo (401) |
| 16 | How secrets are stored, and a missing secret | found | Client secrets are stored hashed (not equal to the plaintext). The signing key's private half is stored encrypted, not as a readable key. **The library does not fail when the secret is different or absent:** it constructs and serves `/jwks` normally |
| 17 | Device authorization flow | yes | The `deviceAuthorization` plugin exists in 1.7.29. `POST /identity/device/code` returned an 8 character user code, 1800 second expiry, 5 second polling interval. Attempt limiting and a "password again" hook at approval: not exercised |
| 18 | Daemon starts with no container runtime | yes | Bench, public `main` at `0a099ab`. `hobby daemon`: socket up, Studio port answered 200, `/v1/health` returned `{"status":"ok","proxy":"up"}`. `hobby init` exits 1 with "the container runtime is not reachable", as designed |
| 19 | Two named services on one tailnet machine, each with a certificate | not tested | Read-only by rule. The bench client has `tailscale serve --service`, so the client supports Services. One certificate domain is present. Proving it needs a service defined in the tailnet admin console, which is Uzair's to switch on |
| 20 | `*.localhost` | partly | Bench: `studio.localhost` resolves to `::1` through the system resolver. Browser treatment as a secure origin not exercised, and Safari is the one to check |
| 21 | Container reaches the login address through a front door alias | not tested | No container runtime on the bench. Owed on a Linux box before Phase D |

## What changes the design

1. **A redirect address must be https and must not be loopback.** The provider
   refuses `http://localhost:...` and `http://127.0.0.1:...` for a web client:
   "web clients require https redirect URIs on non-loopback hosts". The escape
   is `allowInsecureRedirectUri`, a function that has to opt each origin in.
   So **local-only names (`mail.localhost`, section 11.6) do not work as
   designed** without either a certificate for those names or opting them in
   by that function. This is the main finding.
2. **Removing app access needs us to revoke tokens.** A grant check in front
   of authorize is not enough (check 15). Removing a grant must delete that
   person's refresh tokens for that app. The design said this (17.4). The
   gate shows it is required, and that it works.
3. **The library will run with a wrong or missing secret.** The design's rule
   in 17.6 ("if `identity.db` exists and the secret is missing, refuse to
   start") has to be our own check. The library will not make it for us.

Smaller, for the next plan:

- Creating a client is a server-side call (`adminCreateOAuthClient`) that
  still needs a signed-in session in its headers. `hobby add` runs on the unix
  socket with no session, so it needs a different way in, or an internal
  session. Not solved here.
- The authorize endpoint answers a non-browser request with 200 and a JSON
  body `{ "redirect": true, "url": ... }` instead of a 302.
- The session cookie defaults to `SameSite=Lax`. The design wants `Strict`.
- The provider supports a back-channel logout address per client
  (`backchannel_logout_uri` in the registration schema). The design assumed
  none existed (17.4). Worth using.
- Discovery is at `/identity/.well-known/openid-configuration`. The form with
  the path after `.well-known` returns 404 for OpenID and 200 for the OAuth
  metadata document.
- The plugin the design calls the OAuth provider is `@better-auth/oauth-provider`
  and needs the `jwt` plugin beside it.

## Endpoints worth care

GET endpoints that are not plain reads, from the list below:
`/callback/:id`, `/delete-user/callback`, `/verify-email`,
`/reset-password/:token`, `/oauth2/authorize`, `/oauth2/end-session`,
`/device`. None of the first four is needed by the design and all should stay
off the allowlist.

Endpoints that take form-encoded bodies, which the existing JSON-only rule in
`refuseCrossOrigin` (`packages/cli/src/daemon/studio/routes.ts`) would refuse:
`/oauth2/token`, `/oauth2/revoke`, `/oauth2/introspect`, `/device/code`,
`/device/token`. The spike posted form bodies to `/oauth2/token` and
`/device/code` successfully.

## Configuration that worked

```js
betterAuth({
  database: new DatabaseSync(path),          // node:sqlite. Under Bun: new Database(path) from bun:sqlite
  baseURL: 'http://127.0.0.1:4610',
  basePath: '/identity',
  secret,
  trustedOrigins: ['http://127.0.0.1:4610'],
  logger: { disabled: true },
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    password: {
      hash: (p) => argon2.hash(p, { type: argon2.argon2id }),
      verify: ({ hash, password }) => argon2.verify(hash, password),
    },
  },
  rateLimit: { enabled: false },
  session: { cookieCache: { enabled: false }, expiresIn: 60 * 60 * 12 },
  advanced: { cookiePrefix: 'hobby', useSecureCookies: false },
  plugins: [
    organization({ allowUserToCreateOrganization: false }),
    jwt(),
    oauthProvider({
      loginPage: '/login',
      consentPage: '/consent',
      allowDynamicClientRegistration: false,
      scopes: ['openid', 'profile', 'email', 'offline_access'],
      // test only: lets the spike's http relying party register
      allowInsecureRedirectUri: (u) => u.origin === 'http://localhost:4611',
    }),
    deviceAuthorization({}),
  ],
})
```

Accounts were created with no signup route, the way a command on the box
would: `ctx.internalAdapter.createUser(...)` then
`ctx.internalAdapter.linkAccount({ providerId: 'credential', password: await ctx.password.hash(pw), ... })`,
with `ctx = await auth.$context`. That is an internal interface and may move
between versions, which is one more reason for the exact version pin.

The server was `createServer` from `node:http` with `toNodeHandler(auth)` from
`better-auth/node` behind a function that checks an allowlist first.

On first start the library logs warnings that array-typed columns are `TEXT`
in sqlite ("Expected string[] but got TEXT"). The flows still worked.

## Not verified

- Anything about SAML sign-in or SCIM. Out of this project's scope.
- `__Host-` cookie prefix, `SameSite=Strict`, behaviour over https.
- Device flow attempt limiting and re-asking for the password at approval.
- Invitations switched off (the allowlist blocks them regardless).
- Everything a real browser does: the spike drove the flows with `fetch`.
- Checks 19 and 21, and the browser half of 20, as the table says.

## The 93 endpoints

With the organization, jwt, OAuth provider and device authorization plugins
loaded, read from `auth.api`. Paths are relative to `/identity`.

```
GET /.well-known/oauth-authorization-server
GET /.well-known/openid-configuration
GET /account-info
POST /admin/oauth2/create-client
POST /admin/oauth2/resources
GET /admin/oauth2/resources
GET /admin/oauth2/resources/:identifier
PATCH /admin/oauth2/resources/:identifier
DELETE /admin/oauth2/resources/:identifier
POST /admin/oauth2/resources/:identifier/clients/:client_id
DELETE /admin/oauth2/resources/:identifier/clients/:client_id
PATCH /admin/oauth2/update-client
GET|POST /callback/:id
POST /change-email
POST /change-password
POST /delete-user
GET /delete-user/callback
GET /device
POST /device/approve
POST /device/code
POST /device/deny
POST /device/token
GET /error
POST /get-access-token
GET|POST /get-session
GET /jwks
POST /link-social
GET /list-accounts
GET /list-sessions
GET|POST /oauth2/authorize
POST /oauth2/client/rotate-keys
POST /oauth2/client/rotate-secret
POST /oauth2/consent
POST /oauth2/continue
POST /oauth2/create-client
POST /oauth2/delete-client
POST /oauth2/delete-consent
GET|POST /oauth2/end-session
POST /oauth2/end-session/confirm
GET /oauth2/get-client
GET /oauth2/get-clients
GET /oauth2/get-consent
GET /oauth2/get-consents
POST /oauth2/introspect
GET /oauth2/public-client
POST /oauth2/public-client-prelogin
POST /oauth2/register
POST /oauth2/revoke
POST /oauth2/token
POST /oauth2/update-client
POST /oauth2/update-consent
GET|POST /oauth2/userinfo
GET /ok
POST /organization/accept-invitation
POST /organization/cancel-invitation
POST /organization/check-slug
POST /organization/create
POST /organization/delete
GET /organization/get-active-member
GET /organization/get-active-member-role
GET /organization/get-full-organization
GET /organization/get-invitation
GET /organization/get-organization
POST /organization/has-permission
POST /organization/invite-member
POST /organization/leave
GET /organization/list
GET /organization/list-invitations
GET /organization/list-members
GET /organization/list-user-invitations
POST /organization/reject-invitation
POST /organization/remove-member
POST /organization/set-active
POST /organization/update
POST /organization/update-member-role
POST /refresh-token
POST /request-password-reset
POST /reset-password
GET /reset-password/:token
POST /revoke-other-sessions
POST /revoke-session
POST /revoke-sessions
POST /send-verification-email
POST /sign-in/email
POST /sign-in/social
POST /sign-out
POST /sign-up/email
GET /token
POST /unlink-account
POST /update-session
POST /update-user
GET /verify-email
POST /verify-password
```

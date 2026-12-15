# identity-bridge

A stateless identity broker for Clerk and Casdoor. Clients exchange an identity provider's (IdP's) JWT for a
short-lived bridge access token through [RFC 8693](https://www.rfc-editor.org/rfc/rfc8693). Product backends
verify bridge tokens against its JWKS and receive user lifecycle webhooks as signed security event tokens.

```text
                    1 sign in
  client ─────────────────────────────→ IdP (Clerk, Casdoor)
    │
    │ 2 POST /token with the IdP token          verified with the IdP's JWKS
    ├─────────────────────────────→ identity-bridge
    │ ←── bridge access token
    │
    │ 3 API call with the bridge token          verified with the bridge's JWKS
    └─────────────────────────────→ product backend

  IdP ── 4 user webhook ──→ identity-bridge ── 5 signed event ──→ product backend
```

## Guarantees

- **Stateless.** No database, key-value store or queue. Replicas need the same configuration and keys; each
  caches IdP public keys independently.
- **Bounded revocation.** If the IdP stops issuing tokens to a banned user or ended session, existing tokens
  allow access for at most about 32 minutes with the defaults ([calculation](docs/api.md#processing)).
- **Stable user ids.** Tokens and events default to a UUIDv5 derived from the IdP issuer and subject.
  A valid [administrator-set UUID](docs/api.md#user-ids) of any version takes precedence, preserving
  the user's id across IdP migrations.
- **Access tokens.** The bridge issues the same [token format](docs/api.md#access-token) for both IdPs.
  It signs with ES256, ES384 or the post-quantum ML-DSA-65, as the deployment's key decides, and includes
  email and phone claims only for verified values.
- **Privacy.** Invalid IdP tokens receive the same error. Bridge logs record the reason as a code and omit
  tokens, email addresses, phone numbers and payloads.

IdPs handle sign-in, sessions and refresh tokens. Products manage their own directories, account linking
and authorization by bridge user id. The bridge is not an OpenID Provider.

## Documentation

- [API](docs/api.md): the endpoints, the access token, user ids, webhooks and event tokens.
- [Configuration](docs/configuration.md): the configuration document, secrets, key rotation and logs.
- IdP setup: [Clerk](docs/idp-clerk.md), [Casdoor](docs/idp-casdoor.md), WeChat mini programs included.
- [Choosing a runtime](#choosing-a-runtime) links to each deployment guide.
- [Integrating a product](docs/integrate.md): clients, backends, Go and Python, events and data rules.

## Packages

| Package | For |
|---|---|
| [`@rankcc/identity-bridge-client`](packages/client/README.md) ([npm](https://www.npmjs.com/package/@rankcc/identity-bridge-client)) | Browsers, Node.js and WeChat mini programs: token exchange, caching and refresh on demand |
| [`@rankcc/identity-bridge-server`](packages/server/README.md) ([npm](https://www.npmjs.com/package/@rankcc/identity-bridge-server)) | Product backends: access token and event verification |

For other backend languages, see the [Go and Python examples](docs/integrate.md#other-languages).

## Choosing a runtime

One deployment is one issuer, one key set and one configuration. A product can use separate deployments for
Clerk outside mainland China and Casdoor inside it.

| Runtime | Where | Notes |
|---|---|---|
| [Cloudflare Workers](docs/deploy-workers.md) | Outside mainland China | Check the plan's request and CPU limits |
| [Alibaba Cloud ESA](docs/deploy-esa.md) | Mainland China, on an ICP-filed domain | The plan's fetch limit caps webhook fan-out |
| [Alibaba Cloud Function Compute](docs/deploy-fc.md) | Mainland China, on an ICP-filed domain | Runs the Node bundle; account for cold starts and variable size limits |
| [Node](docs/deploy-node.md) | Any host | The Node bundle or the container image, on a host you run |

## Releases

Pin a published `vX.Y.Z` tag for deployment. See the [changelog](CHANGELOG.md) for release notes.

- [GitHub Releases](https://github.com/rankcc/identity-bridge/releases) provides the Node (`server.mjs`) and
  ESA (`esa.js`) bundles with SHA-256 checksums. Workers builds use the tagged source.
- `ghcr.io/rankcc/identity-bridge:X.Y.Z` supports `linux/amd64` and `linux/arm64`. The highest stable
  release also gets `X.Y` and `latest`.
- Both npm packages use version `X.Y.Z`.

## Smoke test

Run the smoke test after each deployment with Node 24 or later. It needs no installed dependencies or IdP token.

```sh
node scripts/smoke.ts https://id.acme.example acme
```

It checks health, public keys, token exchange errors and unknown paths. It exits with `1` on a mismatch.
Successful exchanges and webhook delivery require separate checks. Use `--header 'name: value'` for each
extra header, such as an [ESA cookie](docs/deploy-esa.md#default-domain-and-staging). The script sends
these headers on every request. Failure output can include response bodies, so protect the logs if
a server or proxy could echo credentials.

## Development

Requires Node 24 or later. The service is TypeScript on Web-standard APIs, with [jose](https://github.com/panva/jose)
as its only runtime dependency. Runtime entries are in `src/runtimes`.

```sh
npm ci
npm test            # Vitest, in the Workers runtime and in plain Node
npm run typecheck   # wrangler types, then tsc over the service, tests, scripts and packages
npm run build       # the Workers bundle (dry run), server.mjs, esa.js and the packages
npm run test:node --workspaces --if-present   # the packages' plain-Node checks, after the build
npm run dev         # a local Worker, reading .dev.vars
```

`node scripts/dev-env.ts` prints throwaway values on `*.example` hosts for local runs; see
[deploy-node.md](docs/deploy-node.md#trying-it-locally).

Run `npm run build:node` before the IdP integration checks. Both scripts accept `E2E_SIGNING_KEY=P-256`,
`P-384` (default) or `ML-DSA-65`. The last requires ML-DSA support in Node's WebCrypto. CI runs each
check with both P-384 and ML-DSA-65.

- `node scripts/e2e-casdoor.ts [image]` checks token exchange, webhook delivery and user write permissions
  in a throwaway Casdoor container. It needs Docker and `openssl`. The test uses a cross-organization
  webhook to exercise filtering. Follow the [setup guide](docs/idp-casdoor.md) for production.
  CI uses the pinned image on relevant pull requests and adds `latest` on weekly and manual runs.
- `node scripts/e2e-clerk.ts` checks token exchange on a dedicated [Clerk development instance](docs/idp-clerk.md).
  Set `CLERK_SECRET_KEY` and either `CLERK_ISSUER` (the Frontend API URL) or `CLERK_PUBLISHABLE_KEY`.
  It creates and deletes test users and skips webhooks. CI runs weekly, manually and on relevant pull
  requests, excluding forks and Dependabot.

## Security

See [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE).

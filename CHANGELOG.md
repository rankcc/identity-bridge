# Changelog

The service and both npm packages share one version, following [Semantic Versioning](https://semver.org). A
breaking change to the [wire contract](docs/api.md) is a new major version of all three.

Until 1.0.0, releases are numbered 0.0.x. Each holds the unreleased section below as it stood at its tag, so
the version a guide names for a change, such as "0.0.8 or later", is the first of them with that change.

## 1.0.0 (unreleased)

### Service

- `POST /token`: [RFC 8693](https://www.rfc-editor.org/rfc/rfc8693) token exchange of a Clerk or Casdoor JWT
  for a bridge access token, with an IdP binding per product, an algorithm allowlist, a maximum IdP token age,
  required claim values, client binding, claim mapping and CORS. One error for every rejected subject token,
  with the precise reason as a log code.
- Phone numbers an IdP stores as a national number and a region, as Casdoor does, joined into E.164: in access
  tokens through the `phoneRegion` claim mapping, in `user-created` events from the record's own fields.
- Access tokens following [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068), signed with ES256, ES384 or
  ML-DSA-65.
- **Breaking for verifiers:** the signing key decides the algorithm. `SIGNING_KEYS` takes keys on P-256, which
  sign ES256 as before, and on P-384, which sign ES384; `active` and `retired` may be on different curves, and
  the JWKS publishes each key with its own `alg`. A deployment changes algorithm by rotating to a key on the
  other curve. Nothing changes for a deployment until it does, but every verifier of its tokens and events
  must accept ES384 first, and must require the header's `alg` to be that of the key `kid` names
  ([signing algorithm](docs/api.md#signing-algorithm)).
- **Breaking for verifiers:** a signing key may be an ML-DSA-65 key (`kty` `AKP`), which signs ML-DSA-65, a
  post-quantum signature; `active` and `retired` may be of different kinds. On Cloudflare Workers this needs
  the `webcrypto_modern_algorithms` compatibility flag, which `wrangler.jsonc` now sets. Nothing changes for a
  deployment until it makes such a key active, but every verifier of its tokens and events must accept
  ML-DSA-65 first, in a runtime that has it, and every hop to a product must take an `Authorization` header
  of about 5 KB ([signing algorithm](docs/api.md#signing-algorithm)).
- User ids derived as UUIDv5 of the IdP issuer and subject, or taken from an administrator-set override.
- `GET /.well-known/jwks.json`, with retired keys for rotation.
- `GET /healthz`, with a WebCrypto self-test.
- `POST /webhooks/{source}`: Clerk (Svix-signed) and Casdoor (bearer secret) user lifecycle webhooks relayed
  to products as [RFC 8417](https://www.rfc-editor.org/rfc/rfc8417) security event tokens, pushed as in
  [RFC 8935](https://www.rfc-editor.org/rfc/rfc8935), with deterministic event ids. Casdoor webhooks relay
  only new users and organization admins' deletions, and need Casdoor 4.28 or later.
- One JSON configuration document, checked at load, and a failure mode that keeps answering `/healthz` with
  `503` when the configuration, the keys or a webhook secret cannot be loaded.
- One JSON log line per request, without tokens or personal data.
- `updated_at` in access tokens and in `user-created` / `user-updated` event profiles, when the IdP maps the new
  `updatedAt` claim: when the IdP's state of the profile was current, in whole seconds, so products keep the
  newest profile whatever the order tokens and events arrive in. Clerk takes it from the session token claim
  `{{user.updated_at}}` and the webhook's `data.updated_at`, Casdoor from its token's `iat` and the record's
  `createdTime`. Only an IdP whose products bind no other IdP may map it. The log line reports a token or event
  that should carry one but does not.

### Runtimes and artifacts

- Entries for Cloudflare Workers, Node 24 and Alibaba Cloud ESA Functions and Pages.
- `server.mjs`, a single-file Node bundle, and `esa.js`, a single-file ESA bundle, attached to each GitHub
  release with their SHA-256.
- A `Dockerfile` and a multi-architecture image on GitHub Container Registry.
- Workers Logs turned on by the repository's `wrangler.jsonc`, for the bridge's own log lines only.
- `scripts/dev-env.ts` and the end-to-end scripts give their local bridge a P-384 signing key, so it signs
  ES384. `E2E_SIGNING_KEY=ML-DSA-65` gives an end-to-end script's bridge an ML-DSA-65 key, which needs a Node
  whose WebCrypto has ML-DSA; CI runs each script with both.
- `scripts/smoke.ts`, a post-deploy smoke test; `scripts/deploy-esa.ts`, an ESA deploy through its OpenAPI;
  `scripts/dev-env.ts`, throwaway values for local runs.
- `scripts/e2e-casdoor.ts`, the bridge against a real Casdoor: the pinned version on changes to the service,
  and weekly both it and Casdoor's newest release.
- `scripts/e2e-clerk.ts`, the bridge against a real Clerk instance, run on changes to the service and weekly,
  except for fork and Dependabot pull requests.

### Packages

- `@rankcc/identity-bridge-client`: exchange, in-memory cache, refresh and retries, with a WeChat mini program
  entry point for Casdoor's mini program login.
- `@rankcc/identity-bridge-server`: verification of access tokens and events, every check fixed, with each
  profile's `updatedAt`. It accepts ES256, ES384 and ML-DSA-65, whichever the deployment's key says, so a
  product on it needs only the upgrade before its deployment changes algorithm, and for ML-DSA-65 a runtime
  that has it.
- Both published as `@therank/identity-bridge-client` and `@therank/identity-bridge-server` up to 0.0.6; those
  names are deprecated.

### Documentation

- API reference, configuration, setup guides for Clerk and Casdoor, deployment guides for Workers, Function
  Compute, ESA and Node, and a product integration guide with Go and Python examples.

# @rankcc/identity-bridge-server

Use this SDK in your backend to verify [identity-bridge](https://github.com/rankcc/identity-bridge) access
tokens and user lifecycle events. Clients can obtain access tokens with
[`@rankcc/identity-bridge-client`](https://www.npmjs.com/package/@rankcc/identity-bridge-client).

Web APIs only, with [jose](https://github.com/panva/jose) as its one dependency. Runs on Node.js 22.12 or newer,
Cloudflare Workers, Deno and Bun. The package is an ES module only; see [Module format](#module-format).

## Install

```sh
npm install @rankcc/identity-bridge-server
```

## Usage

Create one verifier and reuse it, so the bridge's keys stay cached between requests:

```ts
import { BridgeTokenError, createVerifier } from '@rankcc/identity-bridge-server'

const verifier = createVerifier({
    issuer: 'https://id.acme.example',
    audience: 'acme', // your product's id in the bridge configuration
})
```

### Access tokens

```ts
async function me(request: Request): Promise<Response> {
    let user
    try {
        user = await verifier.verifyRequest(request) // reads Authorization: Bearer <token>
    } catch (error) {
        if (!(error instanceof BridgeTokenError)) throw error
        if (error.reason === 'jwks_unavailable') return new Response(null, { status: 503 })
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } })
    }
    return Response.json({ id: user.userId, email: user.email })
}
```

`verifyAccessToken(token)` does the same for a token you already hold.

Key your data by `userId`, which is stable across clients and events. Your product manages roles and
permissions. The SDK omits the token's `idp` claim so authorization stays independent of the provider.

### Events

Pass the entire POST body to `verifyEvent`.

```ts
async function events(request: Request): Promise<Response> {
    let event
    try {
        event = await verifier.verifyEvent(await request.text())
    } catch (error) {
        if (!(error instanceof BridgeTokenError)) throw error
        return new Response(null, { status: error.reason === 'jwks_unavailable' ? 503 : 400 })
    }
    await applyOnce(event)
    return new Response(null, { status: 202 })
}
```

Implement `applyOnce` to record `jti` and apply the change in one transaction. Any `2xx` counts as
success. Otherwise the bridge reports failure to the IdP, which may redeliver the whole webhook.
See the
[event handling example](https://github.com/rankcc/identity-bridge/blob/main/docs/integrate.md#consuming-events)
for deduplication, ordering, deletion handling and the RFC 8935 error body a refusal should carry.

## API

### `createVerifier(options)`

| Option | Type | Description |
|---|---|---|
| `issuer` | `string` | Required, not empty. The bridge's issuer URL, without a trailing slash. The keys are fetched from `${issuer}/.well-known/jwks.json`. |
| `audience` | `string` | Required, not empty. Your product's id in the bridge configuration. |
| `clockToleranceSeconds` | `number` | Leeway for `exp` and `nbf`, from `0` to `60`. Default `60`. |
| `fetch` | `typeof fetch` | Used to fetch the keys. Default: the global `fetch`. |

Invalid options fail at startup: `TypeError` if `issuer` or `audience` is not a non-empty string, the JWKS URL
cannot be parsed, or the tolerance is not a number; `RangeError` for a tolerance outside `0` to `60` or `NaN`.

The verifier caches keys for 10 minutes. An unknown key triggers a refresh only if the last successful
fetch was at least 30 seconds ago. Each fetch times out after 5 seconds.

Returns a verifier with:

- `verifyAccessToken(token: string): Promise<BridgeUser>`
- `verifyRequest(request: Request): Promise<BridgeUser>`: verifies the bearer token of the `Authorization`
  header.
- `verifyEvent(body: string): Promise<BridgeEvent>`: verifies the body of an event delivery.

Both token types require a valid bridge signature (ES256, ES384 or ML-DSA-65 matching the key), the
configured issuer and audience, `iat` and `sub`. The `typ` check keeps events from granting API access.
Both values below also accept the `application/` prefix.

| Token | `typ` | Additional requirements |
|---|---|---|
| Access | `at+jwt` | `exp` within the configured clock tolerance or in the future |
| Event | `secevent+jwt` | Non-empty `jti` and exactly one known event. The bridge omits `exp` |

### `BridgeUser`

| Property | Type | Description |
|---|---|---|
| `userId` | `string` | The user's id: a lowercase UUID. |
| `email` | `string?` | Present only when the identity provider verified it. |
| `phoneNumber` | `string?` | E.164, present only when the identity provider verified it. |
| `name` | `string?` | Display name. |
| `picture` | `string?` | Avatar URL. |
| `updatedAt` | `number?` | Profile time in whole Unix seconds. Omitted if the mapping or a valid source time is missing. Use it to [order profiles](https://github.com/rankcc/identity-bridge/blob/main/docs/integrate.md#data-rules) across tokens and events. |
| `region` | `string?` | The bridge deployment's region label, such as `us`, when it has one. |
| `expiresAt` | `number` | When the token expires, in seconds since the epoch. |

### `BridgeEvent`

| Property | Type | Description |
|---|---|---|
| `jti` | `string` | The event's id, the same on every delivery of the event. |
| `type` | `'user-created' \| 'user-updated' \| 'user-deleted'` | What happened. |
| `userId` | `string` | The user's id, as in `BridgeUser`. |
| `profile` | `BridgeProfile` | The event's snapshot of `email`, `phoneNumber`, `name`, `picture` and `updatedAt`. All fields are optional. Empty for `user-deleted`. |
| `issuedAt` | `number` | When the bridge signed the event, in seconds since the epoch. |

### `BridgeTokenError`

Recognized verification failures reject with a `BridgeTokenError`. Its message is
`bridge token rejected: <reason>`, with no `cause`, token or claims, so it is safe to log.

Unclassified runtime errors, such as a missing `AbortSignal.timeout`, pass through unchanged; the examples
above rethrow them.

| `reason` | Meaning |
|---|---|
| `missing` | No token: an empty token, or no `Authorization: Bearer` header. |
| `malformed` | Malformed token or non-numeric `iat`, `exp` or `nbf`. |
| `wrong_algorithm` | Not signed with ES256, ES384 or ML-DSA-65. |
| `unknown_key` | No single key of the bridge matches the token's `kid` and `alg`. |
| `bad_signature` | The signature does not verify. |
| `expired` | The token expired, beyond the clock tolerance. |
| `wrong_type` | The wrong kind of token, such as an event given to `verifyAccessToken`. |
| `wrong_issuer` | Issued by another bridge, or no issuer. |
| `wrong_audience` | Issued for another product, or no audience. |
| `invalid_claims` | Missing or invalid claims (including a non-numeric `updated_at`), a token that is not yet valid, or an invalid event structure. |
| `jwks_unavailable` | The verifier could not fetch or use the keys. Check runtime support for [ML-DSA-65](#ml-dsa-65). |

## ML-DSA-65

To verify ML-DSA-65 signatures, use a runtime with ML-DSA support in WebCrypto. On Cloudflare Workers,
enable `webcrypto_modern_algorithms` in `compatibility_flags`. This opt-in API may change.

If the runtime cannot import the key, the verifier reports `jwks_unavailable`. Return `503` so clients
keep users signed in. Check that your proxies accept `Authorization` headers large enough for these
access tokens (about 5 KB).

## Module format

`import` the package. From CommonJS:

- **Node.js**: `require('@rankcc/identity-bridge-server')` works on Node.js 22.12 or newer, through Node's
  support for `require()` of ES modules.
- **TypeScript compiled to CommonJS**: set `module` and `moduleResolution` to `nodenext` and write `import`
  statements; TypeScript 5.8 or newer turns them into `require()` calls. With `module` set to `node16`,
  TypeScript refuses to load an ES module from CommonJS. When a bundler builds your code, `moduleResolution`
  `bundler` works too.

## License

[Apache-2.0](LICENSE)

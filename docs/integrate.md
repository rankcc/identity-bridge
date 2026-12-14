# Integrating a product

A product integrates the bridge in three places: its clients exchange IdP tokens for bridge access tokens, its
backend verifies those tokens, and, if it wants lifecycle events, its backend receives them. The TypeScript
SDKs cover the first two in a few lines; other languages use a standard JWT library and the rules in
[api.md](api.md).

| Package | For | Reference |
|---|---|---|
| [`@rankcc/identity-bridge-client`](https://www.npmjs.com/package/@rankcc/identity-bridge-client) | Browsers, Node.js 22 or later, JavaScript apps, WeChat mini programs | [README](../packages/client/README.md) |
| [`@rankcc/identity-bridge-server`](https://www.npmjs.com/package/@rankcc/identity-bridge-server) | Backends on Node.js 22.12 or later, Workers, Deno, Bun | [README](../packages/server/README.md) |

## Clients

A client signs the user in with the IdP, then asks the bridge for an access token before calling its backend.
The bridge refuses an IdP token older than `maxTokenAgeSeconds`, 15 minutes by default, so the client gets a
fresh IdP token for every exchange ([why](api.md#processing)).

`createBridgeClient` keeps the bridge token in memory, and `getToken()` answers from it until the token nears
expiry, then exchanges again; there is no background refresh
([details](../packages/client/README.md#how-it-works)). Supply a function that returns a fresh IdP token:

```ts
import { createBridgeClient } from '@rankcc/identity-bridge-client'

const bridge = createBridgeClient({
    url: 'https://id.acme.example', // the bridge's issuer
    audience: 'acme', // the product's id in the bridge configuration
    getIdpToken, // a fresh IdP token on every call, below
})

const response = await fetch('https://api.acme.example/me', {
    headers: { authorization: `Bearer ${await bridge.getToken()}` },
})

// On sign-out
bridge.clear()
```

Call `getToken()` before each request to the backend. It throws a `BridgeError` when an exchange fails without
a usable fallback ([errors](../packages/client/README.md#bridgeerror)). `400 invalid_request` can mean an
unacceptable IdP token or a malformed request: sign in again if the session ended; otherwise check the bridge
logs.

### Clerk

Clerk's session tokens last 60 seconds, and `getToken()` returns a valid one, from its cache or newly minted
([Clerk](https://clerk.com/docs/js-frontend/reference/objects/session#gettoken)):

```ts
async function getIdpToken(): Promise<string> {
    const token = await clerk.session?.getToken()
    if (!token) throw new Error('not signed in')
    return token
}
```

`clerk` is the loaded Clerk instance; with a framework SDK, use its own `getToken`. The session token must carry
the claims [idp-clerk.md](idp-clerk.md#session-token) adds.

After the user changes their own email or phone, call `bridge.clear()` and get the next session token with
`getToken({ skipCache: true })`, which Clerk mints from its own store
([Clerk](https://clerk.com/docs/guides/sessions/force-token-refresh)). Otherwise the change can reach the
backend only by webhook or once Clerk next mints from its store, since Clerk can mint a token by copying the
claims of the previous one ([idp-clerk.md](idp-clerk.md#session-token)).

### Casdoor on the web and in apps

The client signs in with the OIDC authorization code flow with PKCE, through any OIDC library, against the
application of that client, and keeps the refresh token. Before each exchange it refreshes, which also lets
Casdoor refuse a user who was deleted or forbidden meanwhile
([idp-casdoor.md](idp-casdoor.md#refresh-tokens)):

```ts
let refreshToken = '<the refresh token from the sign-in>'

async function getIdpToken(): Promise<string> {
    const response = await fetch('https://casdoor.example/api/login/oauth/access_token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: '<web client id>' }),
    })
    const body: { access_token?: string; refresh_token?: string } = await response.json()
    if (!response.ok || !body.access_token) throw new Error('sign in again')
    refreshToken = body.refresh_token ?? refreshToken // Casdoor rotates refresh tokens
    return body.access_token
}
```

A client that got its token through PKCE refreshes without a client secret
([source](https://github.com/casdoor/casdoor/blob/3d81f45bc98be0fe379b3a21973c783060066af5/object/token_oauth_util.go#L800-L804)),
and Casdoor answers with a new refresh token, since it rotates them by default
([Casdoor](https://casdoor.ai/docs/how-to-connect/oauth/)). Casdoor's documentation shows the refresh at
`/api/login/oauth/refresh_token`; the token endpoint above takes the same grant
([source](https://github.com/casdoor/casdoor/blob/3d81f45bc98be0fe379b3a21973c783060066af5/object/token_oauth.go#L148-L153)).
Store the refresh token as the platform's secure storage allows; never in the bridge client, which keeps
nothing outside memory.

### WeChat mini programs

Mini programs have no `fetch`. The `wechat` entry point sends requests with `wx.request` and signs the user in
through Casdoor's mini program code login ([idp-casdoor.md](idp-casdoor.md#wechat-mini-programs)), without any
client secret:

```js
const { createBridgeClient } = require('@rankcc/identity-bridge-client')
const { casdoorMiniProgramIdpToken, wxRequestTransport } = require('@rankcc/identity-bridge-client/wechat')

const bridge = createBridgeClient({
    url: 'https://id.cn.acme.example',
    audience: 'acme',
    getIdpToken: casdoorMiniProgramIdpToken({ casdoorUrl: 'https://casdoor.example', clientId: '<mini program client id>' }),
    transport: wxRequestTransport,
})
```

Each exchange gets a new [`wx.login`](https://developers.weixin.qq.com/miniprogram/dev/api/open-api/login/wx.login.html)
code. Add the bridge's and Casdoor's domains to the mini program's server domains; both need ICP filing
([WeChat](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html)). The
[client README](../packages/client/README.md#wechat-mini-programs) lists the other constraints.

### Without the SDK

Any HTTP client can exchange a token ([request](api.md#request)):

```sh
curl -sS https://id.acme.example/token \
    --data-urlencode 'grant_type=urn:ietf:params:oauth:grant-type:token-exchange' \
    --data-urlencode "subject_token=$IDP_TOKEN" \
    --data-urlencode 'subject_token_type=urn:ietf:params:oauth:token-type:jwt' \
    --data-urlencode 'audience=acme'
```

```json
{"access_token":"eyJhbGciOiJFUzI1NiIs...","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":900}
```

Keep the access token in memory and clear it on sign-out. Count its lifetime from receipt using `expires_in`.
For refresh timing, concurrent calls and retries, follow the [client SDK's exchange rules](../packages/client/README.md#how-it-works).

## Backends

Every request from a client carries `Authorization: Bearer <access token>`. The backend verifies it against
the bridge's JWKS and takes the user from it.

### With the server SDK

```ts
import { BridgeTokenError, createVerifier } from '@rankcc/identity-bridge-server'

// One verifier, reused, so the bridge's keys stay cached
const verifier = createVerifier({ issuer: 'https://id.acme.example', audience: 'acme' })

export async function me(request: Request): Promise<Response> {
    let user
    try {
        user = await verifier.verifyRequest(request)
    } catch (error) {
        if (!(error instanceof BridgeTokenError)) throw error
        if (error.reason === 'jwks_unavailable') return new Response(null, { status: 503 })
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } })
    }
    return Response.json({ id: user.userId, email: user.email, name: user.name })
}
```

`createVerifier` fixes every check of [api.md](api.md#access-token), the `typ` check included, and throws at
start-up when `issuer` or `audience` is missing. The [server README](../packages/server/README.md) has the
full API.

### Other languages

Use a JWT library that supports ES256, ES384, ML-DSA-65 and a JWKS, and check, for an access token
([rules](api.md#access-token)):

- the signature verifies with the JWKS key whose `kid` the header names;
- `alg` is `ES256`, `ES384` or `ML-DSA-65`, and is the `alg` of that key. A deployment signs with one of the
  three and may change to another, so a verifier that lacks one stops working on that day
  ([signing algorithm](api.md#signing-algorithm));
- `typ` is `at+jwt` or `application/at+jwt`;
- `iss` is the bridge's issuer and `aud` the product's id;
- `exp` is present and in the future, allowing at most 60 seconds of clock skew;
- `sub` is a user id: a lowercase UUID ([user ids](api.md#user-ids)).

Configure or implement the `typ` check explicitly. A verifier that also fails to require `exp` could accept
an event as an access token that never expires ([why](api.md#access-token)).

ML-DSA-65 is a post-quantum signature, and not every JWT library has it yet. A verifier without it works
for a deployment that signs with ES256 or ES384, and rejects every token once the deployment signs with
ML-DSA-65, so the operator of the deployment has to know before
[changing the algorithm](configuration.md#changing-the-algorithm). A token signed with ML-DSA-65 is about
5 KB: whatever stands in front of the backend must take an `Authorization` header of that size.

#### Go

With the standard library only. Go 1.27 or later, for `crypto/mldsa`:

```go
package bridge

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/mldsa"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

var userID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// A key decides its algorithm: the curve of an EC key, the alg of an AKP key. A deployment signs with one
// and may change to another.
type signingKey struct {
	alg    string
	verify func(input, signature []byte) bool
}

var curves = map[string]struct {
	alg    string
	curve  elliptic.Curve
	size   int // bytes of a coordinate, and of each half of a signature
	digest func([]byte) []byte
}{
	"P-256": {"ES256", elliptic.P256(), 32, func(b []byte) []byte { d := sha256.Sum256(b); return d[:] }},
	"P-384": {"ES384", elliptic.P384(), 48, func(b []byte) []byte { d := sha512.Sum384(b); return d[:] }},
}

func ecKey(crv, alg, x64, y64 string) (signingKey, bool) {
	spec, known := curves[crv]
	x, errX := base64.RawURLEncoding.DecodeString(x64)
	y, errY := base64.RawURLEncoding.DecodeString(y64)
	if !known || alg != spec.alg || errX != nil || errY != nil || len(x) != spec.size || len(y) != spec.size {
		return signingKey{}, false
	}
	public, err := ecdsa.ParseUncompressedPublicKey(spec.curve, append(append([]byte{4}, x...), y...))
	if err != nil {
		return signingKey{}, false
	}
	return signingKey{spec.alg, func(input, signature []byte) bool {
		if len(signature) != 2*spec.size {
			return false
		}
		r, s := new(big.Int).SetBytes(signature[:spec.size]), new(big.Int).SetBytes(signature[spec.size:])
		return ecdsa.Verify(public, spec.digest(input), r, s)
	}}, true
}

// An ML-DSA-65 key signs the input itself, with an empty context
func mlDSAKey(alg, pub64 string) (signingKey, bool) {
	pub, err := base64.RawURLEncoding.DecodeString(pub64)
	if alg != "ML-DSA-65" || err != nil {
		return signingKey{}, false
	}
	public, err := mldsa.NewPublicKey(mldsa.MLDSA65(), pub)
	if err != nil {
		return signingKey{}, false
	}
	return signingKey{alg, func(input, signature []byte) bool {
		return mldsa.Verify(public, input, signature, nil) == nil
	}}, true
}

// Verifier checks the bridge's access tokens and event tokens for one product.
type Verifier struct {
	Issuer   string // the bridge's issuer, such as https://id.acme.example
	Audience string // the product's id
	JWKSURL  string // default: Issuer + "/.well-known/jwks.json"

	mu      sync.Mutex
	keys    map[string]signingKey
	fetched time.Time
}

type Claims struct {
	Iss       string                     `json:"iss"`
	Sub       string                     `json:"sub"`
	Aud       string                     `json:"aud"`
	Exp       *int64                     `json:"exp"`
	Iat       *int64                     `json:"iat"`
	Jti       string                     `json:"jti"`
	Email     string                     `json:"email"`
	Name      string                     `json:"name"`
	UpdatedAt *int64                     `json:"updated_at"`
	Events    map[string]json.RawMessage `json:"events"`
}

// VerifyAccessToken returns the claims of a valid access token.
func (v *Verifier) VerifyAccessToken(token string) (*Claims, error) {
	claims, err := v.verify(token, "at+jwt")
	if err != nil {
		return nil, err
	}
	if claims.Exp == nil || *claims.Exp <= time.Now().Unix()-60 {
		return nil, errors.New("expired")
	}
	return claims, nil
}

// VerifyEvent returns the claims of a valid event token. Events have no exp.
func (v *Verifier) VerifyEvent(body string) (*Claims, error) {
	claims, err := v.verify(strings.TrimSpace(body), "secevent+jwt")
	if err != nil {
		return nil, err
	}
	if claims.Jti == "" || claims.Iat == nil || len(claims.Events) != 1 {
		return nil, errors.New("not a bridge event")
	}
	return claims, nil
}

func (v *Verifier) verify(token, typ string) (*Claims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, errors.New("malformed")
	}
	var header struct{ Alg, Typ, Kid string }
	if err := decodeSegment(parts[0], &header); err != nil {
		return nil, err
	}
	// Both kinds are signed with the same key: typ keeps an event from passing as an access token
	if strings.TrimPrefix(strings.ToLower(header.Typ), "application/") != typ {
		return nil, errors.New("wrong type")
	}
	key, err := v.key(header.Kid)
	if err != nil {
		return nil, err
	}
	// The algorithm is the key's. A header may not choose another one for it.
	if header.Alg != key.alg {
		return nil, errors.New("wrong algorithm")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, errors.New("malformed signature")
	}
	if !key.verify([]byte(parts[0]+"."+parts[1]), signature) {
		return nil, errors.New("bad signature")
	}
	var claims Claims
	if err := decodeSegment(parts[1], &claims); err != nil {
		return nil, err
	}
	if claims.Iss != v.Issuer || claims.Aud != v.Audience || !userID.MatchString(claims.Sub) {
		return nil, errors.New("wrong issuer, audience or subject")
	}
	return &claims, nil
}

// Refresh known keys after five minutes so the verifier picks up removals during rotation.
func (v *Verifier) key(kid string) (signingKey, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	age := time.Since(v.fetched)
	if key, ok := v.keys[kid]; ok && age < 5*time.Minute {
		return key, nil
	}
	if age < 30*time.Second {
		return signingKey{}, errors.New("unknown key")
	}
	url := v.JWKSURL
	if url == "" {
		url = v.Issuer + "/.well-known/jwks.json"
	}
	client := http.Client{Timeout: 5 * time.Second}
	response, err := client.Get(url)
	if err != nil {
		return signingKey{}, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return signingKey{}, fmt.Errorf("JWKS answered %d", response.StatusCode)
	}
	var set struct {
		Keys []struct{ Kty, Crv, X, Y, Kid, Alg, Pub string }
	}
	if err := json.NewDecoder(response.Body).Decode(&set); err != nil {
		return signingKey{}, err
	}
	keys := map[string]signingKey{}
	for _, jwk := range set.Keys {
		var key signingKey
		var usable bool
		switch jwk.Kty {
		case "EC":
			key, usable = ecKey(jwk.Crv, jwk.Alg, jwk.X, jwk.Y)
		case "AKP":
			key, usable = mlDSAKey(jwk.Alg, jwk.Pub)
		}
		if usable {
			keys[jwk.Kid] = key
		}
	}
	v.keys, v.fetched = keys, time.Now()
	if key, ok := keys[kid]; ok {
		return key, nil
	}
	return signingKey{}, errors.New("unknown key")
}

func decodeSegment(segment string, into any) error {
	data, err := base64.RawURLEncoding.DecodeString(segment)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, into)
}
```

Use it from a handler:

```go
var verifier = &bridge.Verifier{Issuer: "https://id.acme.example", Audience: "acme"}

func me(w http.ResponseWriter, r *http.Request) {
	scheme, token, found := strings.Cut(r.Header.Get("Authorization"), " ")
	if !found || !strings.EqualFold(scheme, "Bearer") {
		unauthorized(w)
		return
	}
	claims, err := verifier.VerifyAccessToken(strings.TrimSpace(token))
	if err != nil {
		unauthorized(w)
		return
	}
	fmt.Fprintf(w, "hello %s\n", claims.Sub)
}

func unauthorized(w http.ResponseWriter) {
	w.Header().Set("WWW-Authenticate", "Bearer")
	http.Error(w, "", http.StatusUnauthorized)
}
```

#### Python

Install [PyJWT with its cryptography dependency](https://pyjwt.readthedocs.io/en/stable/installation.html)
with `pip install "PyJWT[crypto]>=2.9"`. The code below was run with PyJWT 2.9.0 and 2.15.1.

PyJWT has no ML-DSA as of 2.15.1, so this verifier is for a deployment that signs with ES256 or ES384. It
rejects every token of a deployment that signs with ML-DSA-65: `PyJWKClient` finds no key it can use.

```python
import re

import jwt

ISSUER = "https://id.acme.example"
AUDIENCE = "acme"
USER_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

# Reuse the client and refresh its key set after five minutes so retired keys age out.
jwks = jwt.PyJWKClient(f"{ISSUER}/.well-known/jwks.json", lifespan=300, timeout=5)


def _verify(token: str, typ: str, required: list[str]) -> dict:
    # Both kinds are signed with the same key: typ keeps an event from passing as an access token
    header_typ = str(jwt.get_unverified_header(token).get("typ", "")).lower()
    if header_typ.removeprefix("application/") != typ:
        raise jwt.InvalidTokenError("wrong token type")
    key = jwks.get_signing_key_from_jwt(token)
    # The algorithm is the key's: the bridge publishes it with each key, and a header may not choose another
    if key.algorithm_name not in ("ES256", "ES384"):
        raise jwt.InvalidTokenError("not a bridge signing key")
    claims = jwt.decode(
        token,
        key,
        algorithms=[key.algorithm_name],
        issuer=ISSUER,
        audience=AUDIENCE,
        leeway=60,
        options={"require": required},
    )
    if not isinstance(claims["sub"], str) or not USER_ID.fullmatch(claims["sub"]):
        raise jwt.InvalidTokenError("not a bridge user id")
    return claims


def verify_access_token(token: str) -> dict:
    return _verify(token, "at+jwt", ["exp", "iat", "sub"])


def verify_event(body: str) -> dict:
    claims = _verify(body.strip(), "secevent+jwt", ["iat", "jti", "sub"])
    if not isinstance(claims.get("events"), dict) or len(claims["events"]) != 1:
        raise jwt.InvalidTokenError("not a bridge event")
    return claims
```

`verify_access_token` raises a subclass of `jwt.InvalidTokenError` for an invalid token, and
`jwt.PyJWKClientError` when the keys cannot be fetched or no key matches.

## Consuming events

A product that sets `events.url` in the bridge configuration receives a POST for each user event of the
webhook sources that list it ([fan-out](api.md#fan-out)). The body is the event token itself, with
`Content-Type: application/secevent+jwt`.

1. **Verify it** like an access token, but with `typ` `secevent+jwt` and without requiring `exp`: events have
   none ([rules](api.md#event-token)). `verifyEvent` of the server SDK does this.
2. **Process each `jti` once.** The same event arrives again whenever the IdP redelivers a webhook, which it
   does after any product's delivery fails. Record the `jti` in the same transaction as the change it causes,
   so a crash between the two cannot apply an event twice or lose it.
3. **Keep deleted users deleted.** Events arrive in no fixed order: an event an IdP redelivers can arrive after
   a later one, as Clerk warns ([Clerk](https://clerk.com/docs/guides/development/webhooks/overview)). Profiles
   carry an `updated_at` to order them by ([data rules](#data-rules)); deletions need more. A late
   `user-created` or `user-updated` has its own `jti`, so it passes the check above; on a `user-deleted`, keep
   a tombstone for the id, and skip upserts for ids that have one. Take a lock on the user id first: two events
   for one user can arrive at once, and without it an upsert that found no tombstone can commit after the
   deletion that wrote one.
4. **Answer `202`** once the transaction has committed. Any `2xx` counts as delivered; any other answer, a
   redirect included, makes the bridge answer the IdP with `502`, allowing the IdP to retry. The
   bridge waits 5 seconds for an answer. Refuse an event that does not verify with `400` and the error body of
   [RFC 8935 §2.3](https://www.rfc-editor.org/rfc/rfc8935#section-2.3), as the [API](api.md#event-token) asks.

```ts
import { BridgeTokenError, createVerifier, type BridgeEvent } from '@rankcc/identity-bridge-server'

const verifier = createVerifier({ issuer: 'https://id.acme.example', audience: 'acme' })

// RFC 8935 error codes for the verifier's reasons; invalid_request for the rest
const SET_ERRORS: Record<string, string> = { wrong_issuer: 'invalid_issuer', wrong_audience: 'invalid_audience', unknown_key: 'invalid_key' }

export async function identityEvents(request: Request): Promise<Response> {
    let event: BridgeEvent
    try {
        event = await verifier.verifyEvent(await request.text())
    } catch (error) {
        if (!(error instanceof BridgeTokenError)) throw error
        if (error.reason === 'jwks_unavailable') return new Response(null, { status: 503 })
        const body = { err: SET_ERRORS[error.reason] ?? 'invalid_request', description: `The event was rejected: ${error.reason}.` }
        return Response.json(body, { status: 400, headers: { 'content-language': 'en' } })
    }
    await db.transaction(async (tx) => {
        // Held until commit, so events for one user apply one at a time
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [event.userId])
        // jti is the primary key, so a repeat inserts nothing
        const { rowCount } = await tx.query('INSERT INTO identity_events (jti) VALUES ($1) ON CONFLICT DO NOTHING', [event.jti])
        if (rowCount === 0) return
        if (event.type === 'user-deleted') {
            await tx.query('DELETE FROM users WHERE id = $1', [event.userId])
            // The tombstone keeps a late event from bringing the user back
            await tx.query('INSERT INTO deleted_users (id, deleted_at) VALUES ($1, now()) ON CONFLICT (id) DO UPDATE SET deleted_at = now()', [event.userId])
            return
        }
        const { rowCount: deleted } = await tx.query('SELECT 1 FROM deleted_users WHERE id = $1', [event.userId])
        if (deleted > 0) return
        // Keep the newest profile (data rules, below): an older one changes nothing
        const updatedAt = event.profile.updatedAt === undefined ? null : new Date(event.profile.updatedAt * 1000)
        await tx.query(
            `INSERT INTO users (id, email, name, idp_updated_at) VALUES ($1, $2, $3, $4)
             ON CONFLICT (id) DO UPDATE SET email = $2, name = $3, idp_updated_at = $4
             WHERE users.idp_updated_at IS NULL OR users.idp_updated_at <= $4`,
            [event.userId, event.profile.email ?? null, event.profile.name ?? null, updatedAt],
        )
    })
    return new Response(null, { status: 202 })
}
```

`db` stands for the product's database client, and the SQL is PostgreSQL's. Another database needs its own lock
on the user id, held until the transaction ends. A `user-created` can also arrive after the user's first
request, which is why users are created on first sight, below.

## Data rules

- **Key users by `sub`**, the bridge's user id. It is the same whichever client the user signs in from, and in
  every event. Do not key by email, which can change or be absent, and do not branch on the `idp` claim.
- **Create users on first sight**, from whichever comes first: an access token or a `user-created` event, unless
  the id has a tombstone (below), checking it under the same lock on the user id as events. Some users produce
  no `user-created` at all.
- **Refresh profiles from token claims, keeping the newest.** Tokens include available email, phone, name and
  picture fields; email and phone appear only when verified. For Casdoor users this is the only way profile
  changes arrive. Tokens from several devices and events in any order all carry profiles, so apply one only if
  it is at least as recent as the stored profile. Keep the IdP's [`updated_at`](api.md#profile-time) in a
  dedicated column so unrelated database writes cannot advance it.

  ```sql
  UPDATE users SET email = $2, phone = $3, idp_updated_at = $4
   WHERE id = $1 AND (idp_updated_at IS NULL OR idp_updated_at <= $4)
  ```

  An incoming profile with no timestamp (`$4` is null) can update only a row with no stored timestamp.
  Equal timestamps are accepted because two changes can fall in the same second. In that case the last
  arrival wins, even if it carries the older value. Before removing the `updatedAt` mapping, clear the stored
  timestamps so future profiles can still update those rows. See [claim mapping](configuration.md#claim-mapping).
- **Keep authorization in the product**, keyed by `sub`. The bridge carries no roles or permissions.
- **After `user-deleted`**, keep the tombstone: later events for the id change nothing. The bridge does not
  know about the deletion: it still exchanges an IdP token issued before it until that token expires or is too
  old, and each access token it issues lives `tokenTtlSeconds`. So refuse tokens for a tombstoned id until the
  [revocation bound](api.md#processing) has passed since the deletion, about 32 minutes with the defaults. A
  token for the id after that means the IdP signed the user in again, as when a Casdoor user signs up again
  through the same OAuth account, which gives the same id ([idp-casdoor.md](idp-casdoor.md#sign-in-providers)):
  create the user anew and drop the tombstone.

## Casdoor events products do not receive

Use access tokens to discover Casdoor users created outside sign-up and to refresh their profiles. For a
deletion that produces no event, access ends within the [revocation bound](api.md#processing) once the IdP
stops issuing tokens. See [which Casdoor actions are relayed](idp-casdoor.md#what-is-not-relayed).

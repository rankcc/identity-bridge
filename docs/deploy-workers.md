# Deploying on Cloudflare Workers

The bridge as a Cloudflare Worker, for deployments outside mainland China. Cloudflare's global network has no
data centers in mainland China; its China Network, which does, needs an Enterprise plan and an ICP filing for
each domain ([Cloudflare][cf-china], [China Network][cf-china-network]). For mainland China, see
[Choosing a runtime](../README.md#choosing-a-runtime).

## Pinning a release

Choose a [published release](https://github.com/rankcc/identity-bridge/releases) and build from its tag.

```sh
TAG=vX.Y.Z  # Replace with the chosen release tag.
git clone --depth 1 --branch "$TAG" https://github.com/rankcc/identity-bridge.git
cd identity-bridge
npm ci
```

The repository's `wrangler.jsonc` names the entry, `src/runtimes/workers.ts`, and the compatibility date, turns
[Workers Logs](#logs) on, and holds nothing deployment-specific: no routes, and `workers_dev` and preview URLs
off ([configuration][cf-wrangler-config]). It also sets the compatibility flag `webcrypto_modern_algorithms`,
which Workers needs for an [ML-DSA-65 signing key](configuration.md#signing-keys); a deployment with an EC
key does not use it. A custom Wrangler configuration needs the flag before such a key is deployed. Every `wrangler deploy` and `wrangler secret`
command below passes the Worker's name with `--name`.

## Configuration and secrets

`BRIDGE_CONFIG` is a variable; `SIGNING_KEYS` and the webhook secrets are secrets.

```sh
npx wrangler deploy --name identity-bridge-acme --var "BRIDGE_CONFIG:$(cat bridge-config.json)"
npx wrangler secret put SIGNING_KEYS --name identity-bridge-acme < signing-keys.json
npx wrangler secret put WEBHOOK_SECRET_CLERK_ACME --name identity-bridge-acme < webhook-secret-clerk-acme
```

- `--var` takes `key:value` pairs and passes the value to the Worker as a string
  ([`wrangler deploy`][cf-wrangler-deploy]). wrangler splits a pair at its first colon
  ([source][wrangler-var-source]), so the JSON passes as it is.
- A deploy replaces variables set elsewhere, such as in the dashboard, unless `--keep-vars` is given, and never
  deletes secrets ([`wrangler deploy`][cf-wrangler-deploy]). Pass `BRIDGE_CONFIG` on every deploy.
- Each `wrangler secret put` creates a new version of the Worker and deploys it at once
  ([`wrangler secret`][cf-wrangler-secret]). It reads the value from standard input when that is not a
  terminal, and drops trailing whitespace ([source][wrangler-secret-source]), so a file's final newline does no
  harm.
- Until the secrets are in, the first deploy answers in [failure mode](api.md#failure-mode): `/healthz` is
  `503`, and a `runtime_load_failed` line names the missing secret. `wrangler deploy --secrets-file` uploads
  secrets with the code instead ([secrets][cf-secrets]).

Instead of `--var`, `BRIDGE_CONFIG` can live in a wrangler configuration of your own, under `vars`, as a
string or as a JSON object ([environment variables][cf-vars]); the Worker accepts both. Keep that file with
your deployment, with `main` pointing at `src/runtimes/workers.ts` of the checkout, and pass it with
`--config`.

## Domain

Attach the issuer's host name to the Worker as a Custom Domain, in the dashboard or through `routes` with
`custom_domain` in a wrangler configuration of your own ([custom domains][cf-custom-domains]). The issuer's host
is where the SDKs reach the bridge ([issuer](api.md#issuer)).

## Limits and abuse

- On the Workers Free plan an account gets 100,000 requests a day and a request 10 milliseconds of CPU time
  ([limits][cf-limits]). An exchange verifies the IdP's signature and signs a token; measure its CPU time, and
  move to the Paid plan if it comes close to the limit.
- `/token` is public. Limit request rates on the zone with a rate limiting rule ([rate limiting][cf-rate-limit]).
- Each variable is limited to 5 KB ([limits][cf-limits]); check the serialized `BRIDGE_CONFIG` and `SIGNING_KEYS`,
  including retired keys during rotation.

## Logs

The repository's `wrangler.jsonc` enables [Workers Logs][cf-logs] for the bridge's
[`console.log` output](configuration.md#logs) and disables Cloudflare's separate per-request invocation logs.
Use the same settings in a custom Wrangler configuration:

```jsonc
"observability": { "enabled": true, "logs": { "invocation_logs": false } }
```

On Free, Workers Logs shares the account's daily 0.5 GB ingestion allowance with other Observability products.
Stored data is queryable for seven days. If the account reaches its allowance, ingestion resumes at 00:00 UTC.
See [Observability pricing][cf-observability-pricing]. To follow this Worker live, run
`npx wrangler tail identity-bridge-acme` ([Wrangler tail][cf-tail]).

## Smoke test

After every deploy:

```sh
node scripts/smoke.ts https://id.acme.example acme
```

[What it checks](../README.md#smoke-test).

## Key rotation

Follow [key rotation](configuration.md#rotating-the-signing-key), applying each `SIGNING_KEYS` update with
`wrangler secret put SIGNING_KEYS --name identity-bridge-acme`. Each update deploys a new Worker version.

## Upgrading

Set `TAG` to the new release tag, reinstall dependencies, then deploy with the same `--name` and `--var`.

```sh
git fetch --depth 1 origin tag "$TAG"
git checkout "$TAG"
npm ci
```

## Trying it locally

`wrangler dev` reads `.dev.vars`, which `scripts/dev-env.ts` can write with throwaway values on `*.example`
hosts:

```sh
node scripts/dev-env.ts > .dev.vars
npm run dev
```

Once Wrangler reports that it is ready, run the smoke test in a second terminal.

```sh
node scripts/smoke.ts http://localhost:8787 acme
```

`.dev.vars` is ignored by git.

[cf-china]: https://developers.cloudflare.com/support/troubleshooting/general-troubleshooting/geographic-traffic-routing/#why-are-visitors-in-mainland-china-served-from-data-centers-outside-china
[cf-china-network]: https://developers.cloudflare.com/china-network/#availability
[cf-wrangler-config]: https://developers.cloudflare.com/workers/wrangler/configuration/#inheritable-keys
[cf-wrangler-deploy]: https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy
[cf-wrangler-secret]: https://developers.cloudflare.com/workers/wrangler/commands/workers/#secret-put
[cf-secrets]: https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code
[cf-vars]: https://developers.cloudflare.com/workers/configuration/environment-variables/#add-environment-variables-via-wrangler
[cf-custom-domains]: https://developers.cloudflare.com/workers/configuration/routing/custom-domains/
[cf-limits]: https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits
[cf-rate-limit]: https://developers.cloudflare.com/waf/rate-limiting-rules/
[cf-logs]: https://developers.cloudflare.com/workers/observability/logs/workers-logs/
[cf-observability-pricing]: https://developers.cloudflare.com/observability/pricing/
[cf-tail]: https://developers.cloudflare.com/workers/wrangler/commands/workers/#tail
[wrangler-var-source]: https://github.com/cloudflare/workers-sdk/blob/cc238b23844081895df4145172512bb34e9be87a/packages/wrangler/src/utils/collectKeyValues.ts#L18-L39
[wrangler-secret-source]: https://github.com/cloudflare/workers-sdk/blob/cc238b23844081895df4145172512bb34e9be87a/packages/wrangler/src/secret/index.ts#L174-L179

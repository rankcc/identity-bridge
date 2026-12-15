# Deploying on Alibaba Cloud ESA

Run the bridge as an ESA Functions and Pages routine. The [fetch limit](#fetch-limit-and-fan-out) caps webhook
fan-out; [Choosing a runtime](../README.md#choosing-a-runtime) compares alternatives. Observations below are
from the free plan in 2026-11.

## Activating

Activate a Compute and AI plan for Functions and Pages. Observed: creating a routine before activation returns
`ServiceNotOpen`. The Free plan includes 100 Credits per month and stops serving when they run out. The quotas
below apply to the current plans. Accounts still on a legacy plan keep its quotas until migration. See
[ESA billing][esa-billing].

## Deploying

Choose a [published release](https://github.com/rankcc/identity-bridge/releases) and use its tag for both
`esa.js` and the deploy script.

```sh
TAG=vX.Y.Z  # Replace with the chosen release tag.
git clone --depth 1 --branch "$TAG" https://github.com/rankcc/identity-bridge.git
cd identity-bridge
curl -fsSLO "https://github.com/rankcc/identity-bridge/releases/download/$TAG/esa.js"
curl -fsSLO "https://github.com/rankcc/identity-bridge/releases/download/$TAG/esa.js.sha256"
sha256sum -c esa.js.sha256

export ALIBABA_CLOUD_ACCESS_KEY_ID='your-access-key-id'
read -rs ALIBABA_CLOUD_ACCESS_KEY_SECRET && export ALIBABA_CLOUD_ACCESS_KEY_SECRET
node scripts/deploy-esa.ts --name identity-bridge-acme --bundle esa.js --vars bridge.env
```

The script needs Node 24 or later and nothing installed. `read -rs`, in bash or zsh, takes the AccessKey secret
without showing it or keeping it in the shell's history; in a pipeline, take it from the CI system's secret store
or a credentials file instead. Never type the secret into a command line.

| Option | Meaning |
|---|---|
| `--name <routine>` | The routine: lowercase letters, digits and `-`, starting with a letter, at least 2 characters |
| `--bundle <file>` | The `esa.js` to deploy |
| `--vars <file>` | The [variables file](#variables) |
| `--env staging\|production` | The environment, `production` by default |
| `--endpoint <host>` | The ESA OpenAPI endpoint, `esa.cn-hangzhou.aliyuncs.com` by default |
| `--print-access-token` | Also print the access token of the [default domain](#default-domain-and-staging), a credential: see there |

The script creates the routine if needed and updates the selected environment's variables. It stores
`BRIDGE_CONFIG` as plain text and the rest as secrets. It warns about bridge variables missing from the
file and keeps them. Once the uploaded version is available, it directs all requests in that environment
to it and prints the default domain. For staging it also looks up the staging addresses.

```text
routine identity-bridge-acme: exists
production variables set: BRIDGE_CONFIG (plain_text), SIGNING_KEYS (secret_text), WEBHOOK_SECRET_CASDOOR_ACME (secret_text)
code version 1794600000000000000: uploaded
code version 1794600000000000000: available
production: code version 1794600000000000000 deployed to 100 percent of requests
default domain: https://identity-bridge-acme-<account id>.debug.er.aliyun-esa.net
```

Exit status `0` means success, `2` means invalid arguments or missing AccessKey credentials, and `1`
means a step failed. A requested token lookup can fail **after** deployment. Staging address lookup
failures only produce a warning. The script omits variable values and AccessKeys from logs and reports
only the API error code when setting variables.

### The AccessKey

The script calls the ESA OpenAPI, version 2024-09-10, with the AccessKey of a RAM user. Give that user a policy of
its own that allows only the actions the script calls: `esa:GetRoutine`, `esa:CreateRoutine`,
`esa:SetRoutineEnvironmentVariables`, `esa:ListRoutineEnvironmentVariables`,
`esa:CreateRoutineWithAssetsCodeVersion`, `esa:GetRoutineCodeVersionInfo`, `esa:CreateRoutineCodeDeployment`,
`esa:GetRoutineStagingEnvIp` and, for `--print-access-token`, `esa:GetRoutineAccessToken`. The system policy
`AliyunESAFullAccess` ([policies][esa-ram-policies]) also covers them, but grants every other ESA action too
(`esa:*`, [`AliyunESAFullAccess`][esa-full-access]). Some of these actions have no page in ESA's API reference
([API overview][esa-api-overview]); ESA's SDK has them ([SDK][esa-sdk]).

### Why not ESA's CLI

ESA's own CLI is not used, for two observed reasons:

- It refuses a variable value over 200 characters ([source][esa-cli-limit]), which the configuration and a
  rotation's `SIGNING_KEYS` exceed. ESA itself accepts them: the check runs only in the CLI.
- A code version reaches the environment's variables only when it is created bound to that environment,
  through `CreateRoutineWithAssetsCodeVersion` with `DeployEnv`. A version created another way, such as through
  `CommitRoutineStagingCode`, runs without the variables and says nothing; the bridge would then answer in
  failure mode. ESA's documentation says only that variables take effect once a new version is generated and
  released ([variables][esa-variables]).

## Variables

The variables file holds one `NAME=value` per line, as `node scripts/dev-env.ts` prints them:

```text
BRIDGE_CONFIG={"issuer":"https://id.cn.acme.example",...}
SIGNING_KEYS={"active":{"kty":"EC","crv":"P-384","x":"...","y":"...","d":"..."}}
WEBHOOK_SECRET_CASDOOR_ACME=...
```

A P-384 key has not been tried on ESA's own runtime yet. If the load fails with a reason that ends with
`this runtime cannot use P-384 keys`, use a [P-256 key](configuration.md#signing-keys). An ML-DSA-65 key
has not been tried there either, and needs ML-DSA in the runtime's WebCrypto.

- Only `BRIDGE_CONFIG`, `SIGNING_KEYS` and `WEBHOOK_SECRET_*` names are accepted, each once and not empty.
- The value is everything after the first `=`, quotes included. Blank lines and lines starting with `#` are
  skipped.
- An error names the line by its number, never by its text, which may be a stray secret.
- Keep the file out of version control. Write it under `umask 077`, so only you can read it, and delete it
  once deployed.

ESA stores secret variables encrypted and passes all variables to the routine ([variables][esa-variables]).

**Capacity.** ESA lists 16 KB of function variables on Free and 64 KB on Advanced. Observed: 16,384 characters
across names and values are accepted, and a larger total returns `400019`. See [ESA quotas][esa-billing] and
[what to count](configuration.md#sizes).

## Fetch limit and fan-out

Each webhook delivery uses one `fetch` per product. Limit each source's `products` to 10 on Free, 100 on
Advanced, or the contracted per-request fetch quota on Enterprise. Observed: an eleventh delivery fails on
every retry. See [ESA quotas][esa-billing].

## Default domain and staging

- **Default domain.** The [test domain][esa-test-domain] serves production and requires an `esa_er_token`
  cookie. In testing, requests without it returned `401` and the token lasted 60 minutes.
  `--print-access-token` prints the credential separately from the example command. This Bash or Zsh
  example captures the output in a subshell and returns the deployment or smoke test failure status.

  ```bash
  (
    set +x
    output=$(node scripts/deploy-esa.ts --name identity-bridge-acme --bundle esa.js \
      --vars bridge.env --print-access-token) || exit $?
    domain= token=
    while IFS= read -r line; do
      case "$line" in
        "default domain: "*) domain=${line#default domain: } ;;
        "access token: "*) token=${line#access token: } ;;
      esac
    done <<< "$output"
    if [ -z "$domain" ] || [ -z "$token" ]; then
      echo "Missing ESA default domain or access token" >&2
      exit 1
    fi
    node scripts/smoke.ts "$domain" acme --header "cookie: esa_er_token=$token"
  )
  ```

  Keep the token out of CI logs and shell history. [Smoke test failures](../README.md#smoke-test)
  can print response bodies that echo the cookie.

- **Staging.** Observed: the default domain serves production. Staging answers only on ESA's staging addresses
  ([overview][esa-overview]), which the script prints for `--env staging`. Reach them with `curl --resolve`, or
  with a hosts-file line for the smoke test. An environment with no deployment answers ESA's own HTML page with
  status 582, "Version retrieval failed".

## Production domain

Production serves an ICP-filed domain added to ESA as a site, bound to the routine through a custom domain or a
route ([triggers][esa-triggers], [ICP filing][esa-icp]). Then run the smoke test against that domain, without
the cookie:

```sh
node scripts/smoke.ts https://id.cn.acme.example acme
```

Not yet verified with this release: the binding to a site, the smoke test through it, and where ESA shows a
routine's log lines. [What the smoke test checks](../README.md#smoke-test).

## Other limits

- **CPU.** ESA allows 100 milliseconds of CPU time per request ([quotas][esa-billing]). Warm requests
  measured from Hangzhou took 8 to 12 milliseconds end to end.
- **Code size.** 4 MB ([overview][esa-overview]); the build fails when `esa.js` exceeds it.
- **Web APIs.** ESA's list of runtime APIs ([runtime APIs][esa-runtime-api]) leaves out `AbortController` and
  `AbortSignal.timeout`, which the bridge uses. Observed: both work, and `AbortSignal.timeout` rejects with an
  error named `Error` rather than `TimeoutError`. JWKS fetches and webhook deliveries have independent
  5-second timers, so their deadlines do not depend on the runtime's abort error name or signal handling.
  `URL.parse` and `performance` are missing, and the bridge uses neither.
- **`Vary`.** Observed: ESA adds `Accept-Encoding` to the bridge's `Vary: Origin`, which does no harm.

## Key rotation

Follow [key rotation](configuration.md#rotating-the-signing-key), updating `SIGNING_KEYS` in the variables
file and rerunning the deploy script at each step.

## Upgrading

Set `TAG` to the new release tag in the existing checkout.

```sh
git fetch --depth 1 origin tag "$TAG"
git checkout "$TAG"
```

Repeat the bundle download, checksum verification and deployment in [Deploying](#deploying).

[esa-billing]: https://help.aliyun.com/en/edge-security-acceleration/esa/user-guide/functions-and-pages-billing
[esa-overview]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/what-is-functions-and-pages/
[esa-variables]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/function-variable
[esa-ram-policies]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/security-and-compliance/edge-security-acceleration-system-permission-policy-reference
[esa-full-access]: https://www.alibabacloud.com/help/en/ram/developer-reference/aliyunesafullaccess
[esa-api-overview]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/api-esa-2024-09-10-overview
[esa-sdk]: https://unpkg.com/@alicloud/esa20240910@3.16.1/dist/client.d.ts
[esa-cli-limit]: https://github.com/aliyun/alibabacloud-esa-cli/blob/a65770fef847f09f54847da3f3b4ee9e58bea060/src/commands/env/utils.ts#L104-L106
[esa-test-domain]: https://www.alibabacloud.com/en/notice/product_changechange_announcement_for_esa_functions_and_pages_6cf
[esa-triggers]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/trigger
[esa-icp]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/getting-started/add-your-website-to-esa
[esa-runtime-api]: https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/runtimeapi-manual

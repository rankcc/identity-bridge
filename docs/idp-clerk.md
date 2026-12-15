# Clerk

How to set up [Clerk][clerk-docs] for the bridge. The matching bridge configuration is the
[Clerk example](configuration.md#a-clerk-deployment).

[`scripts/e2e-clerk.ts`](../scripts/e2e-clerk.ts) checks token exchange on a development instance.
See [Development](../README.md#development) for prerequisites and CI coverage.

## Applications

Use one Clerk application per product. Each instance has its own [session token issuer][clerk-session-tokens],
so the binding needs no `clientIds`. Add the following entry to the bridge's `idps` object.

```json
{
  "clerk-acme": {
    "issuer": "https://clerk.acme.example",
    "jwksUri": "https://clerk.acme.example/.well-known/jwks.json",
    "algorithms": ["RS256"],
    "claims": { "uid": "uid", "email": "email", "emailVerified": true, "name": "name", "picture": "picture", "updatedAt": "updated_at" }
  }
}
```

- Set `issuer` to the Frontend API URL exactly as it appears in `iss`. Append `/.well-known/jwks.json`
  for `jwksUri`. Clerk uses [RS256][clerk-jwks].
- Development and production instances have different issuers. Give each its own IdP record, usually in
  separate deployments.
- Leave out `authorizedParties`. Clerk sets a session token's `azp` from the `Origin` header of the request,
  and leaves it out when `Origin` is empty or missing ([session tokens][clerk-session-tokens]). Browsers send
  `Origin` ([MDN][mdn-origin]); native apps usually do not, so their tokens have no `azp`, and
  `authorizedParties` would reject them, as it does in Clerk's own backend SDK ([changelog][clerk-azp-change]).
  The product's browser origins go in `allowedOrigins` instead, which only controls [CORS](api.md#cors).

## Session token

Clerk's default session token carries no email ([default claims][clerk-default-claims]). Add the claims the
bridge maps in the Clerk Dashboard, on the **Sessions** page, under **Customize session token**
([customizing][clerk-customize]), with Clerk's shortcodes ([shortcodes][clerk-shortcodes]):

```json
{
  "email": "{{user.primary_email_address}}",
  "name": "{{user.full_name}}",
  "picture": "{{user.image_url}}",
  "updated_at": "{{user.updated_at}}",
  "uid": "{{user.external_id}}"
}
```

- Leave out `uid` when you do not use the [user id override](#user-id-override). A shortcode whose value is
  not set renders as `null` ([shortcodes][clerk-shortcodes]), which the bridge reads as no value: no override,
  no name.
- Clerk stores session tokens in a cookie and recommends keeping custom claims under about 1.2 KB
  ([customizing][clerk-customize]). Check the size with representative user data.
- Add `updated_at` before enabling the bridge's [mapping](configuration.md#claim-mapping). It gives the
  user's last update in Unix seconds ([shortcodes][clerk-shortcodes]). Clerk can issue a fresh `iat`
  while [copying older claims][clerk-minter], including `updated_at`. That keeps the [profile time](api.md#profile-time)
  consistent with those claims. For older tokens without the claim, the bridge logs `"updatedAt": "missing"`
  and continues the exchange.
- Allow at least 60 seconds for `maxTokenAgeSeconds` to cover the [session token lifetime](integrate.md#clerk).
  The default is 900.

## Email verification

The mapping sets `"emailVerified": true`: it trusts that a session token's email is verified, because Clerk
has no shortcode for the primary address's verification. `{{user.email_verified}}` says whether the user has
any verified address ([shortcodes][clerk-shortcodes]), which is not the same.

Make the trust hold by keeping **Verify at sign-up** on for email addresses, on the **User & authentication**
page of the Clerk Dashboard. It is on by default ([verification][clerk-email-verify]). Without it, a user could
sign up with someone else's address, and products would receive it as verified.

## User id override

Clerk users have a derived bridge user id ([user ids](api.md#user-ids)) unless an override is set. To keep the
ids users had before a migration to Clerk, write each user's previous bridge user id into the user's
`external_id`:

- Set it from a backend, when creating or updating the user ([create][clerk-create-user],
  [update][clerk-update-user]). Clerk's Frontend API does not accept it ([Frontend API][clerk-fapi-me]), so
  users cannot change it themselves.
- It must be a canonical UUID, other than all zeros or all `f`. Clerk requires only that it be unique
  ([update][clerk-update-user]), but the bridge fails every exchange of a user whose `external_id` is anything
  else (`bad_uid`), and relays none of their events.
- Map it as the session token's `uid` claim, as above, set `"uid": "uid"` in the IdP's claims and
  `"uidField": "external_id"` on the webhook source.

The override lives in `external_id` rather than in metadata because it must reach the bridge in every user
event, deletions included. Clerk's `user.created` and `user.updated` events carry the whole user
([webhooks][clerk-webhooks]), with `external_id` ([source][clerk-user-json]), but `user.deleted` carries only
the user's id and, if one is set, `external_id` ([source][clerk-deleted-json]). An override kept in
`public_metadata` would be missing from the deletion, which would then carry the wrong user id.

During the migration the product binds both IdPs, so neither may map `updatedAt`
([user ids](api.md#user-ids)).

## Webhooks

On the **Webhooks** page of the Clerk Dashboard, select **Add Endpoint** ([setting up][clerk-webhook-setup]):

- URL `https://<bridge>/webhooks/<source>`, such as `https://id.acme.example/webhooks/clerk-acme`;
- events `user.created`, `user.updated` and `user.deleted`. The bridge ignores other events, so subscribing
  to them only adds requests.

Store the endpoint's `whsec_...` signing secret as the source's [webhook secret](configuration.md#webhook-secrets).

Clerk uses Svix to [sign webhooks][svix-verify] and [retry non-2xx deliveries][svix-retries] for more
than a day. A failure at any product triggers a `502` from the bridge. Retries reuse `svix-id`, so
[deduplicate by `jti`](integrate.md#consuming-events). [Delivery order is unspecified][clerk-webhooks].

## Clients

Clients pass a fresh session token to the bridge: [integrate.md](integrate.md#clerk).

[clerk-docs]: https://clerk.com/docs
[clerk-minter]: https://github.com/clerk/javascript/pull/8097
[clerk-session-tokens]: https://clerk.com/docs/guides/sessions/session-tokens
[clerk-default-claims]: https://clerk.com/docs/guides/sessions/session-tokens#default-claims
[clerk-jwks]: https://clerk.com/docs/guides/sessions/manual-jwt-verification#get-your-instances-public-key
[clerk-customize]: https://clerk.com/docs/guides/sessions/customize-session-tokens
[clerk-shortcodes]: https://clerk.com/docs/guides/sessions/jwt-templates#available-shortcodes
[clerk-azp-change]: https://github.com/clerk/javascript/blob/c9bdae3b0aef91699a73824fecc6726959196ab4/packages/backend/CHANGELOG.md#L489-L493
[clerk-email-verify]: https://clerk.com/docs/guides/configure/auth-strategies/social-connections/account-linking#email-address-is-unverified-in-clerk
[clerk-create-user]: https://clerk.com/docs/reference/backend/user/create-user#createuserparams
[clerk-update-user]: https://clerk.com/docs/reference/backend/user/update-user#parameters
[clerk-fapi-me]: https://clerk.com/docs/reference/frontend-api/2026-08-20/tag/user/PATCH/v1/me
[clerk-webhooks]: https://clerk.com/docs/guides/development/webhooks/overview
[clerk-webhook-setup]: https://clerk.com/docs/guides/development/webhooks/syncing#set-up-a-webhook-endpoint
[svix-verify]: https://docs.svix.com/receiving/verifying-payloads/how-manual
[svix-retries]: https://docs.svix.com/retries
[mdn-origin]: https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Origin
[clerk-user-json]: https://github.com/clerk/javascript/blob/c9bdae3b0aef91699a73824fecc6726959196ab4/packages/backend/src/api/resources/JSON.ts#L695
[clerk-deleted-json]: https://github.com/clerk/javascript/blob/c9bdae3b0aef91699a73824fecc6726959196ab4/packages/backend/src/api/resources/JSON.ts#L747-L764

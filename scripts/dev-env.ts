// Throwaway credentials for local runs and CI. Load the output as an env file.
// Sourcing it in a shell strips the quotes inside the JSON values.

const config = {
    issuer: 'https://id.dev.example',
    idps: {
        'dev-idp': {
            issuer: 'https://idp.dev.example',
            jwksUri: 'https://idp.dev.example/.well-known/jwks.json',
        },
    },
    products: {
        acme: {
            idps: [{ idp: 'dev-idp' }],
            allowedOrigins: ['https://acme.example'],
            events: { url: 'https://api.acme.example/identity/events' },
        },
    },
    webhookSources: {
        'dev-clerk': { type: 'clerk', idp: 'dev-idp', products: ['acme'] },
    },
}

const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', pair.privateKey)

const values = {
    BRIDGE_CONFIG: JSON.stringify(config),
    SIGNING_KEYS: JSON.stringify({ active: { kty, crv, x, y, d } }),
    WEBHOOK_SECRET_DEV_CLERK: `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64')}`,
}

for (const [name, value] of Object.entries(values)) process.stdout.write(`${name}=${value}\n`)

import { calculateJwkThumbprint, importJWK, type JWK } from 'jose'
import type { PublicJwk, SigningAlgorithm, SigningCurve, SigningKeys } from './types'

const SECRET = 'SIGNING_KEYS'
const ACTIVE = `${SECRET}.active`

// The curve of a key decides its algorithm; nothing else selects one. A further algorithm is a row here.
const CURVES: Record<SigningCurve, { alg: SigningAlgorithm; hash: string }> = {
    'P-256': { alg: 'ES256', hash: 'SHA-256' },
    'P-384': { alg: 'ES384', hash: 'SHA-384' },
}

const KEY_CHECK = new TextEncoder().encode('identity-bridge signing key check')

// Load errors reach logs; never forward parser or jose messages that may contain private key material.
export class KeyError extends Error {
    override name = 'KeyError'

    constructor(member: string, reason: string) {
        super(`${member}: ${reason}`)
    }
}

interface CheckedKey {
    jwk: PublicJwk
    publicKey: CryptoKey
    secret: { d?: string }
}

export async function importSigningKeys(json: string): Promise<SigningKeys> {
    let document: unknown
    try {
        document = JSON.parse(json)
    } catch {
        throw new KeyError(SECRET, 'invalid JSON')
    }
    if (!isObject(document)) throw new KeyError(SECRET, 'must be an object')
    // A misspelled retired would drop the keys that verify tokens signed before a rotation
    if (Object.keys(document).some((key) => key !== 'active' && key !== 'retired')) {
        throw new KeyError(SECRET, 'only active and retired are allowed')
    }
    if (document.active === undefined) throw new KeyError(ACTIVE, 'required')
    const retired = document.retired === undefined ? [] : document.retired
    if (!Array.isArray(retired)) throw new KeyError(`${SECRET}.retired`, 'must be an array')

    const active = await readKey(document.active, ACTIVE, true)
    const privateKey = await importPrivateKey(active, ACTIVE)
    const published = [active.jwk]
    for (const [index, item] of retired.entries()) {
        const member = `${SECRET}.retired[${index}]`
        const { jwk } = await readKey(item, member, false)
        if (published.some((earlier) => earlier.kid === jwk.kid)) throw new KeyError(member, 'repeats an earlier key')
        published.push(jwk)
    }

    const keys: SigningKeys = { kid: active.jwk.kid, alg: active.jwk.alg, privateKey, jwks: { keys: published } }
    for (const jwk of published) Object.freeze(jwk)
    Object.freeze(published)
    Object.freeze(keys.jwks)
    return Object.freeze(keys)
}

async function readKey(value: unknown, member: string, isPrivate: boolean): Promise<CheckedKey> {
    if (!isObject(value)) throw new KeyError(member, 'must be a JWK object')
    const { kty, crv, x, y, d, kid, alg, use } = value
    if (kty !== 'EC') throw new KeyError(member, 'must be an EC key')
    if (!isSigningCurve(crv)) throw new KeyError(member, 'must use curve P-256 or P-384')
    const expected = CURVES[crv].alg
    if (!isNonEmptyString(x) || !isNonEmptyString(y)) throw new KeyError(member, 'x and y required')
    let secret: { d?: string } = {}
    if (isPrivate) {
        if (!isNonEmptyString(d)) throw new KeyError(member, 'private key required')
        secret = { d }
    } else if (d !== undefined) {
        throw new KeyError(member, 'private key not allowed')
    }
    if (alg !== undefined && alg !== expected) throw new KeyError(member, `alg must be ${expected} for curve ${crv}`)
    if (use !== undefined && use !== 'sig') throw new KeyError(member, 'use must be sig')

    // Thumbprint the JWK before import: the private CryptoKey is non-extractable.
    const thumbprint = await calculateJwkThumbprint({ kty, crv, x, y }).catch(() => undefined)
    if (thumbprint === undefined) throw new KeyError(member, `not a valid ${crv} key`)
    if (kid !== undefined && kid !== thumbprint) throw new KeyError(member, 'kid must equal the key thumbprint')

    // Retired keys are imported too, so that a broken one fails the load rather than being published
    const publicKey = await importKey({ kty, crv, x, y }, expected)
    if (publicKey === UNSUPPORTED) throw new KeyError(member, unsupported(crv))
    if (publicKey === undefined) throw new KeyError(member, `not a valid ${crv} key`)
    return { jwk: { kty, crv, x, y, kid: thumbprint, alg: expected, use: 'sig' }, publicKey, secret }
}

// Only the key members are imported, so ext and key_ops in the secret cannot make the key exportable or take
// away its sign usage. The round trip rejects a d that does not belong to x and y, which not every runtime does.
async function importPrivateKey({ jwk, publicKey, secret }: CheckedKey, member: string): Promise<CryptoKey> {
    const { kty, crv, x, y, alg } = jwk
    const privateKey = await importKey({ kty, crv, x, y, ...secret }, alg)
    if (privateKey === UNSUPPORTED) throw new KeyError(member, unsupported(crv))
    if (privateKey === undefined) throw new KeyError(member, `not a valid ${crv} key`)
    const matches = await roundTrip(privateKey, publicKey, CURVES[crv].hash)
    if (matches === undefined) throw new KeyError(member, unsupported(crv))
    if (!matches) throw new KeyError(member, 'private key does not match x and y')
    return privateKey
}

// undefined when the runtime cannot sign or verify with the keys at all: both imported, so the keys are sound
// and it is the runtime that lacks the curve or its hash. This is what proves a deployment's own algorithm:
// the health self-test only covers ES256.
async function roundTrip(privateKey: CryptoKey, publicKey: CryptoKey, hash: string): Promise<boolean | undefined> {
    const ecdsa = { name: 'ECDSA', hash }
    try {
        const signature = await crypto.subtle.sign(ecdsa, privateKey, KEY_CHECK)
        return await crypto.subtle.verify(ecdsa, publicKey, signature, KEY_CHECK)
    } catch {
        return undefined
    }
}

const UNSUPPORTED = Symbol('unsupported')

// Said apart from "not a valid key": an operator told the key is bad would only generate another one
function unsupported(crv: SigningCurve): string {
    return `this runtime cannot use ${crv} keys`
}

// The error, whose text may quote the key, is dropped. Only its name is read, which WebCrypto fixes:
// NotSupportedError is the runtime lacking the algorithm or the curve, anything else is the key's fault.
async function importKey(jwk: JWK, alg: SigningAlgorithm): Promise<CryptoKey | typeof UNSUPPORTED | undefined> {
    try {
        const key = await importJWK(jwk, alg)
        return key instanceof CryptoKey ? key : undefined
    } catch (error) {
        return error instanceof Error && error.name === 'NotSupportedError' ? UNSUPPORTED : undefined
    }
}

// Own keys only: "constructor" and "__proto__" are not curves
function isSigningCurve(value: unknown): value is SigningCurve {
    return typeof value === 'string' && Object.hasOwn(CURVES, value)
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value !== ''
}

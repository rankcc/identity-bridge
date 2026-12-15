import { calculateJwkThumbprint, importJWK, type JWK } from 'jose'
import type { PublicJwk, SigningAlgorithm, SigningCurve, SigningKeys } from './types'

const SECRET = 'SIGNING_KEYS'
const ACTIVE = `${SECRET}.active`

// The EC curve or AKP alg determines the signing algorithm.
interface Kind {
    alg: SigningAlgorithm
    name: string
    signing: { name: string; hash?: string }
}

const CURVES: Record<SigningCurve, Kind> = {
    'P-256': { alg: 'ES256', name: 'P-256', signing: { name: 'ECDSA', hash: 'SHA-256' } },
    'P-384': { alg: 'ES384', name: 'P-384', signing: { name: 'ECDSA', hash: 'SHA-384' } },
}

const ML_DSA_65: Kind = { alg: 'ML-DSA-65', name: 'ML-DSA-65', signing: { name: 'ML-DSA-65' } }

const KEY_CHECK = new TextEncoder().encode('identity-bridge signing key check')

// Load errors reach logs; never forward parser or jose messages that may contain private key material.
export class KeyError extends Error {
    override name = 'KeyError'

    constructor(member: string, reason: string) {
        super(`${member}: ${reason}`)
    }
}

interface CheckedKey {
    kind: Kind
    jwk: PublicJwk
    // Only these members contribute to the thumbprint.
    material: JWK
    // Empty for retired keys.
    secret: JWK
    // Public member names for mismatch diagnostics.
    matches: string
    publicKey: CryptoKey
}

type ParsedKey = Pick<CheckedKey, 'kind' | 'material' | 'secret' | 'matches'> & { publish(kid: string): PublicJwk }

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
    // Reject private material even if it belongs to the other key type.
    if (!isPrivate && (value.d !== undefined || value.priv !== undefined)) throw new KeyError(member, 'private key not allowed')
    const parsed = value.kty === 'EC' ? readEc(value, member, isPrivate) : value.kty === 'AKP' ? readAkp(value, member, isPrivate) : undefined
    if (parsed === undefined) throw new KeyError(member, 'must be an EC or AKP key')
    const { kind, material } = parsed
    const { kid, use } = value
    if (use !== undefined && use !== 'sig') throw new KeyError(member, 'use must be sig')

    const thumbprint = await calculateJwkThumbprint(material).catch(() => undefined)
    if (thumbprint === undefined) throw new KeyError(member, invalid(kind))
    if (kid !== undefined && kid !== thumbprint) throw new KeyError(member, 'kid must equal the key thumbprint')

    // Validate retired keys before publishing them.
    const publicKey = await importKey(material, kind.alg)
    if (publicKey === UNSUPPORTED) throw new KeyError(member, unsupported(kind))
    if (publicKey === undefined) throw new KeyError(member, invalid(kind))
    return { kind, jwk: parsed.publish(thumbprint), material, secret: parsed.secret, matches: parsed.matches, publicKey }
}

function readEc(value: Record<string, unknown>, member: string, isPrivate: boolean): ParsedKey {
    const { crv, x, y, d, alg } = value
    if (value.pub !== undefined || value.priv !== undefined) throw new KeyError(member, 'pub and priv are not allowed in an EC key')
    if (!isSigningCurve(crv)) throw new KeyError(member, 'must use curve P-256 or P-384')
    const kind = CURVES[crv]
    if (!isNonEmptyString(x) || !isNonEmptyString(y)) throw new KeyError(member, 'x and y required')
    if (isPrivate && !isNonEmptyString(d)) throw new KeyError(member, 'private key required')
    if (alg !== undefined && alg !== kind.alg) throw new KeyError(member, `alg must be ${kind.alg} for curve ${crv}`)
    const ecAlg = kind.alg as 'ES256' | 'ES384'
    return {
        kind,
        material: { kty: 'EC', crv, x, y },
        secret: isPrivate ? { d: d as string } : {},
        matches: 'x and y',
        publish: (kid) => ({ kty: 'EC', crv, x, y, kid, alg: ecAlg, use: 'sig' }),
    }
}

function readAkp(value: Record<string, unknown>, member: string, isPrivate: boolean): ParsedKey {
    const { pub, priv } = value
    if (['crv', 'x', 'y', 'd'].some((name) => value[name] !== undefined)) throw new KeyError(member, 'crv, x, y and d are not allowed in an AKP key')
    if (value.alg !== ML_DSA_65.alg) throw new KeyError(member, `alg must be ${ML_DSA_65.alg} for an AKP key`)
    const alg = 'ML-DSA-65'
    if (!isNonEmptyString(pub)) throw new KeyError(member, 'pub required')
    if (isPrivate && !isNonEmptyString(priv)) throw new KeyError(member, 'private key required')
    return {
        kind: ML_DSA_65,
        material: { kty: 'AKP', alg, pub },
        secret: isPrivate ? { priv: priv as string } : {},
        matches: 'pub',
        publish: (kid) => ({ kty: 'AKP', alg, pub, kid, use: 'sig' }),
    }
}

// Ignore ext and key_ops so the secret cannot override key usage or extractability.
// Some runtimes import mismatched key pairs, so verify a signature before serving requests.
async function importPrivateKey({ kind, material, secret, matches, publicKey }: CheckedKey, member: string): Promise<CryptoKey> {
    const privateKey = await importKey({ ...material, ...secret }, kind.alg)
    if (privateKey === UNSUPPORTED) throw new KeyError(member, unsupported(kind))
    if (privateKey === undefined) throw new KeyError(member, invalid(kind))
    const signs = await roundTrip(privateKey, publicKey, kind)
    if (signs === undefined) throw new KeyError(member, unsupported(kind))
    if (!signs) throw new KeyError(member, `private key does not match ${matches}`)
    return privateKey
}

// Health checks only sign with ES256. Test the deployed algorithm here and distinguish a failed
// verification (false) from a runtime error (undefined).
async function roundTrip(privateKey: CryptoKey, publicKey: CryptoKey, kind: Kind): Promise<boolean | undefined> {
    try {
        const signature = await crypto.subtle.sign(kind.signing, privateKey, KEY_CHECK)
        return await crypto.subtle.verify(kind.signing, publicKey, signature, KEY_CHECK)
    } catch {
        return undefined
    }
}

const UNSUPPORTED = Symbol('unsupported')

function unsupported(kind: Kind): string {
    return `this runtime cannot use ${kind.name} keys`
}

function invalid(kind: Kind): string {
    return `not a valid ${kind.name} key`
}

// WebCrypto error messages can contain key material. Classify unsupported algorithms by name alone.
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

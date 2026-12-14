import { calculateJwkThumbprint, createLocalJWKSet, jwtVerify, SignJWT } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { importSigningKeys, KeyError } from '../src/keys'
import { bridgeSigningKeys, type BridgeJwk } from './helpers/keys'

// Cases edit the secret into any shape, invalid ones included
type Doc = Record<string, any>

const MEMBERS = ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']
const AKP_MEMBERS = ['alg', 'kid', 'kty', 'pub', 'use']

function publicPart(jwk: BridgeJwk): BridgeJwk {
    if (jwk.kty === 'AKP') return { kty: jwk.kty, alg: jwk.alg!, pub: jwk.pub! }
    return { kty: jwk.kty!, crv: jwk.crv!, x: jwk.x!, y: jwk.y! }
}

async function rejection(json: string): Promise<KeyError> {
    const error = await importSigningKeys(json).then(
        () => undefined,
        (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(KeyError)
    return error as KeyError
}

// Shorter runs could occur by chance in fixed English text; a run of six would mean the value was quoted
function runsOf(value: string, length = 6): string[] {
    return Array.from({ length: Math.max(value.length - length + 1, 0) }, (_, index) => value.slice(index, index + length))
}

function privateValues(doc: unknown): string[] {
    if (typeof doc !== 'object' || doc === null) return []
    const own = [('d' in doc && doc.d) || undefined, ('priv' in doc && doc.priv) || undefined].filter((value) => typeof value === 'string')
    return [...own, ...Object.values(doc).flatMap(privateValues)]
}

async function privateJwk(namedCurve: string): Promise<JsonWebKey> {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve }, true, ['sign', 'verify'])) as CryptoKeyPair
    const { kty, crv, x, y, d } = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey
    return { kty: kty!, crv: crv!, x: x!, y: y!, d: d! }
}

async function mlDsaJwk(name = 'ML-DSA-65'): Promise<BridgeJwk> {
    const pair = (await crypto.subtle.generateKey({ name }, true, ['sign', 'verify'])) as CryptoKeyPair
    const { kty, alg, pub, priv } = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as BridgeJwk
    return { kty: kty!, alg: alg!, pub: pub!, priv: priv! }
}

// The size of a JWS signature shows what signed: r || s of a curve, or an ML-DSA-65 signature
function signatureBytes(token: string): number {
    const signature = token.split('.')[2]!.replace(/-/g, '+').replace(/_/g, '/')
    return atob(signature).length
}

describe('importSigningKeys', () => {
    it('imports the active key and publishes it first, then the retired keys', async () => {
        const secret = await bridgeSigningKeys(2)
        const keys = await importSigningKeys(secret.json)
        const thumbprints = await Promise.all([secret.active, ...secret.retired].map((jwk) => calculateJwkThumbprint(publicPart(jwk))))
        expect(keys.kid).toBe(thumbprints[0])
        expect(keys.jwks).toStrictEqual({
            keys: [secret.active, ...secret.retired].map((jwk, index) => ({
                kty: 'EC',
                crv: 'P-256',
                x: jwk.x,
                y: jwk.y,
                kid: thumbprints[index],
                alg: 'ES256',
                use: 'sig',
            })),
        })
    })

    // Computed here without jose: SHA-256 of the required members in lexical order, no whitespace
    it('uses the RFC 7638 SHA-256 thumbprint as each kid', async () => {
        const secret = await bridgeSigningKeys(2)
        const keys = await importSigningKeys(secret.json)
        for (const [index, jwk] of [secret.active, ...secret.retired].entries()) {
            const input = `{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)))
            const kid = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
            expect(kid).toMatch(/^[A-Za-z0-9_-]{43}$/)
            expect(keys.jwks.keys[index]!.kid).toBe(kid)
        }
        expect(keys.kid).toBe(keys.jwks.keys[0]!.kid)
    })

    it('publishes exactly the public members', async () => {
        const secret = await bridgeSigningKeys(1)
        const kid = await calculateJwkThumbprint(publicPart(secret.active))
        const jwk = { ...secret.active, kid, alg: 'ES256', use: 'sig', ext: true, key_ops: ['sign'] }
        const keys = await importSigningKeys(JSON.stringify({ active: jwk, retired: secret.retired }))
        for (const key of keys.jwks.keys) {
            expect(Object.keys(key).sort()).toEqual(MEMBERS)
            expect(key).not.toHaveProperty('d')
        }
        expect(JSON.stringify(keys.jwks)).not.toContain(secret.active.d)
    })

    it('gives a private ES256 signing key that cannot be exported', async () => {
        const secret = await bridgeSigningKeys()
        const { privateKey } = await importSigningKeys(JSON.stringify({ active: { ...secret.active, ext: true } }))
        expect(privateKey).toBeInstanceOf(CryptoKey)
        expect(privateKey.type).toBe('private')
        expect(privateKey.extractable).toBe(false)
        expect(privateKey.algorithm).toMatchObject({ name: 'ECDSA', namedCurve: 'P-256' })
        expect(privateKey.usages).toEqual(['sign'])
    })

    it('ignores ext and key_ops in the secret', async () => {
        const secret = await bridgeSigningKeys()
        const keys = await importSigningKeys(JSON.stringify({ active: { ...secret.active, ext: true, key_ops: ['verify'] } }))
        expect(keys.privateKey.extractable).toBe(false)
        expect(keys.privateKey.usages).toEqual(['sign'])
        await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'ES256', kid: keys.kid }).sign(keys.privateKey)
    })

    it('signs tokens that verify against its own JWKS', async () => {
        const keys = await importSigningKeys((await bridgeSigningKeys(1)).json)
        const token = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'ES256', kid: keys.kid }).sign(keys.privateKey)
        const { protectedHeader } = await jwtVerify(token, createLocalJWKSet(keys.jwks), { algorithms: ['ES256'] })
        expect(protectedHeader.kid).toBe(keys.kid)
    })

    it('keeps tokens signed before a rotation verifiable through the retired keys', async () => {
        const [before, next] = await Promise.all([bridgeSigningKeys(), bridgeSigningKeys()])
        const old = await importSigningKeys(before.json)
        const token = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'ES256', kid: old.kid }).sign(old.privateKey)
        const rotated = await importSigningKeys(JSON.stringify({ active: next.active, retired: [publicPart(before.active)] }))
        expect(rotated.kid).not.toBe(old.kid)
        expect(rotated.jwks.keys[1]!.kid).toBe(old.kid)
        await jwtVerify(token, createLocalJWKSet(rotated.jwks), { algorithms: ['ES256'] })
    })

    it('accepts a secret without retired keys', async () => {
        const secret = await bridgeSigningKeys()
        const keys = await importSigningKeys(JSON.stringify({ active: secret.active }))
        expect(keys.jwks.keys).toHaveLength(1)
        expect(keys.jwks.keys[0]!.kid).toBe(keys.kid)
        expect((await importSigningKeys(JSON.stringify({ active: secret.active, retired: [] }))).jwks).toEqual(keys.jwks)
    })

    it('accepts keys whose kid, alg and use agree with the published ones', async () => {
        const secret = await bridgeSigningKeys(1)
        const retired = secret.retired[0]!
        const keys = await importSigningKeys(
            JSON.stringify({
                active: { ...secret.active, kid: await calculateJwkThumbprint(publicPart(secret.active)), alg: 'ES256', use: 'sig' },
                retired: [{ ...retired, kid: await calculateJwkThumbprint(publicPart(retired)), alg: 'ES256', use: 'sig' }],
            }),
        )
        expect(keys.jwks.keys).toHaveLength(2)
    })

    it('takes a P-384 key and signs ES384 with it', async () => {
        const secret = await bridgeSigningKeys(1, 'P-384')
        const keys = await importSigningKeys(secret.json)
        expect(keys.alg).toBe('ES384')
        expect(keys.privateKey.algorithm).toMatchObject({ name: 'ECDSA', namedCurve: 'P-384' })
        expect(keys.privateKey.extractable).toBe(false)
        expect(keys.jwks.keys).toHaveLength(2)
        for (const key of keys.jwks.keys) {
            expect(Object.keys(key).sort()).toEqual(MEMBERS)
            expect(key).toMatchObject({ kty: 'EC', crv: 'P-384', alg: 'ES384', use: 'sig' })
        }
        expect(keys.kid).toBe(await calculateJwkThumbprint(publicPart(secret.active)))

        const token = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: keys.alg, kid: keys.kid }).sign(keys.privateKey)
        expect(signatureBytes(token)).toBe(96)
        await jwtVerify(token, createLocalJWKSet(keys.jwks), { algorithms: ['ES384'] })
    })

    it('says ES256 for a P-256 key', async () => {
        const keys = await importSigningKeys((await bridgeSigningKeys()).json)
        expect(keys.alg).toBe('ES256')
        const token = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: keys.alg, kid: keys.kid }).sign(keys.privateKey)
        expect(signatureBytes(token)).toBe(64)
    })

    // The state in the middle of a change of algorithm, and its rollback
    it.each([
        ['a P-384 active key and P-256 retired keys', 'P-384', 'ES384', 'P-256', 'ES256'],
        ['a P-256 active key and P-384 retired keys', 'P-256', 'ES256', 'P-384', 'ES384'],
    ] as const)('takes %s, each published with its own algorithm', async (_, curve, alg, retiredCurve, retiredAlg) => {
        const keys = await importSigningKeys((await bridgeSigningKeys(2, curve, retiredCurve)).json)
        expect(keys.alg).toBe(alg)
        expect(keys.jwks.keys.map((key) => ({ crv: key.kty === 'EC' ? key.crv : undefined, alg: key.alg }))).toEqual([
            { crv: curve, alg },
            { crv: retiredCurve, alg: retiredAlg },
            { crv: retiredCurve, alg: retiredAlg },
        ])
    })

    it('keeps tokens of a P-256 key verifiable after a P-384 key replaced it', async () => {
        const [before, next] = await Promise.all([bridgeSigningKeys(), bridgeSigningKeys(0, 'P-384')])
        const old = await importSigningKeys(before.json)
        const token = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: old.alg, kid: old.kid }).sign(old.privateKey)
        const rotated = await importSigningKeys(JSON.stringify({ active: next.active, retired: [publicPart(before.active)] }))
        expect(rotated.alg).toBe('ES384')
        const jwks = createLocalJWKSet(rotated.jwks)
        await jwtVerify(token, jwks, { algorithms: ['ES256', 'ES384'] })
        const fresh = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: rotated.alg, kid: rotated.kid }).sign(rotated.privateKey)
        await jwtVerify(fresh, jwks, { algorithms: ['ES256', 'ES384'] })
    })

    it('accepts a P-384 key whose alg says ES384', async () => {
        const secret = await bridgeSigningKeys(1, 'P-384')
        const doc = { active: { ...secret.active, alg: 'ES384' }, retired: [{ ...secret.retired[0]!, alg: 'ES384' }] }
        expect((await importSigningKeys(JSON.stringify(doc))).jwks.keys).toHaveLength(2)
    })

    it('takes an ML-DSA-65 key and signs ML-DSA-65 with it', async () => {
        const secret = await bridgeSigningKeys(1, 'ML-DSA-65')
        const keys = await importSigningKeys(secret.json)
        expect(keys.alg).toBe('ML-DSA-65')
        expect(keys.privateKey.type).toBe('private')
        expect(keys.privateKey.extractable).toBe(false)
        expect(keys.privateKey.usages).toEqual(['sign'])
        expect(keys.privateKey.algorithm).toMatchObject({ name: 'ML-DSA-65' })
        expect(keys.jwks).toStrictEqual({
            keys: await Promise.all(
                [secret.active, ...secret.retired].map(async (jwk) => ({
                    kty: 'AKP',
                    alg: 'ML-DSA-65',
                    pub: jwk.pub,
                    kid: await calculateJwkThumbprint(publicPart(jwk)),
                    use: 'sig',
                })),
            ),
        })
        for (const key of keys.jwks.keys) expect(Object.keys(key).sort()).toEqual(AKP_MEMBERS)
        expect(JSON.stringify(keys.jwks)).not.toContain(secret.active.priv)
        expect(keys.kid).toBe(keys.jwks.keys[0]!.kid)

        const token = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: keys.alg, kid: keys.kid }).sign(keys.privateKey)
        expect(signatureBytes(token)).toBe(3309)
        await jwtVerify(token, createLocalJWKSet(keys.jwks), { algorithms: ['ML-DSA-65'] })
    })

    // Computed here without jose: for an AKP key the required members are alg, kty and pub
    it('uses the RFC 7638 thumbprint over alg, kty and pub as the kid of an ML-DSA-65 key', async () => {
        const secret = await bridgeSigningKeys(0, 'ML-DSA-65')
        const keys = await importSigningKeys(secret.json)
        const input = `{"alg":"ML-DSA-65","kty":"AKP","pub":"${secret.active.pub}"}`
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)))
        const kid = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        expect(keys.kid).toBe(kid)
    })

    it('accepts an ML-DSA-65 key whose kid and use agree with the published ones', async () => {
        const secret = await bridgeSigningKeys(1, 'ML-DSA-65')
        const retired = secret.retired[0]!
        const doc = {
            active: { ...secret.active, kid: await calculateJwkThumbprint(publicPart(secret.active)), use: 'sig', ext: true, key_ops: ['verify'] },
            retired: [{ ...retired, kid: await calculateJwkThumbprint(publicPart(retired)), use: 'sig' }],
        }
        const keys = await importSigningKeys(JSON.stringify(doc))
        expect(keys.jwks.keys).toHaveLength(2)
        expect(keys.privateKey.extractable).toBe(false)
        expect(keys.privateKey.usages).toEqual(['sign'])
    })

    // The state in the middle of a move to ML-DSA-65, and the way back
    it.each([
        ['an ML-DSA-65 active key and P-384 retired keys', 'ML-DSA-65', 'ML-DSA-65', 'P-384', 'ES384'],
        ['a P-384 active key and ML-DSA-65 retired keys', 'P-384', 'ES384', 'ML-DSA-65', 'ML-DSA-65'],
        ['an ML-DSA-65 active key and P-256 retired keys', 'ML-DSA-65', 'ML-DSA-65', 'P-256', 'ES256'],
    ] as const)('takes %s, each published with its own algorithm', async (_, kind, alg, retiredKind, retiredAlg) => {
        const keys = await importSigningKeys((await bridgeSigningKeys(2, kind, retiredKind)).json)
        expect(keys.alg).toBe(alg)
        expect(keys.jwks.keys.map((key) => key.alg)).toEqual([alg, retiredAlg, retiredAlg])
        expect(keys.jwks.keys.map((key) => key.kty)).toEqual([kind, retiredKind, retiredKind].map((each) => (each === 'ML-DSA-65' ? 'AKP' : 'EC')))
    })

    it.each([
        ['a P-384 key', 'an ML-DSA-65 key', 'P-384', 'ML-DSA-65'],
        ['an ML-DSA-65 key', 'a P-384 key', 'ML-DSA-65', 'P-384'],
    ] as const)('keeps tokens of %s verifiable after %s replaced it', async (_, __, kind, nextKind) => {
        const [before, next] = await Promise.all([bridgeSigningKeys(0, kind), bridgeSigningKeys(0, nextKind)])
        const old = await importSigningKeys(before.json)
        const token = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: old.alg, kid: old.kid }).sign(old.privateKey)
        const rotated = await importSigningKeys(JSON.stringify({ active: next.active, retired: [publicPart(before.active)] }))
        expect(rotated.alg).not.toBe(old.alg)
        const jwks = createLocalJWKSet(rotated.jwks)
        const algorithms = ['ES256', 'ES384', 'ML-DSA-65']
        expect((await jwtVerify(token, jwks, { algorithms })).protectedHeader.alg).toBe(old.alg)
        const fresh = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: rotated.alg, kid: rotated.kid }).sign(rotated.privateKey)
        expect((await jwtVerify(fresh, jwks, { algorithms })).protectedHeader.alg).toBe(rotated.alg)
    })

    it('freezes the published JWKS', async () => {
        const keys = await importSigningKeys((await bridgeSigningKeys(1)).json)
        expect(Object.isFrozen(keys)).toBe(true)
        expect(Object.isFrozen(keys.jwks)).toBe(true)
        expect(Object.isFrozen(keys.jwks.keys)).toBe(true)
        for (const key of keys.jwks.keys) expect(Object.isFrozen(key)).toBe(true)
    })
})

describe('importSigningKeys rejections', () => {
    // Members set to undefined are left out when the secret is serialized
    const active = (doc: Doc, members: Doc) => ({ ...doc, active: { ...doc.active, ...members } })
    const retired = (doc: Doc, ...keys: unknown[]) => ({ ...doc, retired: keys })
    const another = async () => (await bridgeSigningKeys()).active

    const CASES: [name: string, edit: (doc: Doc) => Promise<unknown> | unknown, message: string][] = [
        ['a document that is null', () => null, 'SIGNING_KEYS: must be an object'],
        ['a document that is an array', (doc) => [doc], 'SIGNING_KEYS: must be an object'],
        ['a document that is a string', (doc) => JSON.stringify(doc), 'SIGNING_KEYS: must be an object'],
        ['an unknown member', (doc) => ({ ...doc, retierd: [] }), 'SIGNING_KEYS: only active and retired are allowed'],
        ['a missing active key', (doc) => ({ retired: doc.retired }), 'SIGNING_KEYS.active: required'],
        ['an active key that is null', (doc) => ({ ...doc, active: null }), 'SIGNING_KEYS.active: must be a JWK object'],
        ['an active key that is an array', (doc) => ({ ...doc, active: [doc.active] }), 'SIGNING_KEYS.active: must be a JWK object'],
        ['an active key that is a string', (doc) => ({ ...doc, active: JSON.stringify(doc.active) }), 'SIGNING_KEYS.active: must be a JWK object'],
        ['an active RSA key', (doc) => active(doc, { kty: 'RSA' }), 'SIGNING_KEYS.active: must be an EC or AKP key'],
        ['an active key without kty', (doc) => active(doc, { kty: undefined }), 'SIGNING_KEYS.active: must be an EC or AKP key'],
        ['an active key on curve secp256k1', (doc) => active(doc, { crv: 'secp256k1' }), 'SIGNING_KEYS.active: must use curve P-256 or P-384'],
        ['an active P-521 key', async (doc) => ({ ...doc, active: await privateJwk('P-521') }), 'SIGNING_KEYS.active: must use curve P-256 or P-384'],
        ['an active key without crv', (doc) => active(doc, { crv: undefined }), 'SIGNING_KEYS.active: must use curve P-256 or P-384'],
        // Names every object has, which a lookup in a plain table would find
        ['an active key on curve __proto__', (doc) => active(doc, { crv: '__proto__' }), 'SIGNING_KEYS.active: must use curve P-256 or P-384'],
        ['an active key on curve constructor', (doc) => active(doc, { crv: 'constructor' }), 'SIGNING_KEYS.active: must use curve P-256 or P-384'],
        ['an active key on curve toString', (doc) => active(doc, { crv: 'toString' }), 'SIGNING_KEYS.active: must use curve P-256 or P-384'],
        ['an active key without x', (doc) => active(doc, { x: undefined }), 'SIGNING_KEYS.active: x and y required'],
        ['an active key with a numeric y', (doc) => active(doc, { y: 1 }), 'SIGNING_KEYS.active: x and y required'],
        ['an active key without d', (doc) => ({ ...doc, active: publicPart(doc.active) }), 'SIGNING_KEYS.active: private key required'],
        ['an active key with an empty d', (doc) => active(doc, { d: '' }), 'SIGNING_KEYS.active: private key required'],
        ['an active key with a numeric d', (doc) => active(doc, { d: 7 }), 'SIGNING_KEYS.active: private key required'],
        ['an active P-256 key for ES384', (doc) => active(doc, { alg: 'ES384' }), 'SIGNING_KEYS.active: alg must be ES256 for curve P-256'],
        ['an active P-256 key for ES512', (doc) => active(doc, { alg: 'ES512' }), 'SIGNING_KEYS.active: alg must be ES256 for curve P-256'],
        [
            'an active P-384 key for ES256',
            async (doc) => ({ ...doc, active: { ...(await privateJwk('P-384')), alg: 'ES256' } }),
            'SIGNING_KEYS.active: alg must be ES384 for curve P-384',
        ],
        ['an active key for encryption', (doc) => active(doc, { use: 'enc' }), 'SIGNING_KEYS.active: use must be sig'],
        ['an active kid that is not the thumbprint', (doc) => active(doc, { kid: 'k1' }), 'SIGNING_KEYS.active: kid must equal the key thumbprint'],
        [
            "an active kid that is a retired key's thumbprint",
            async (doc) => active(doc, { kid: await calculateJwkThumbprint(doc.retired[0]) }),
            'SIGNING_KEYS.active: kid must equal the key thumbprint',
        ],
        ['an active key with a point off the curve', (doc) => active(doc, { x: doc.active.y }), 'SIGNING_KEYS.active: not a valid P-256 key'],
        ['an active key with a short x', (doc) => active(doc, { x: 'AAAA' }), 'SIGNING_KEYS.active: not a valid P-256 key'],
        // workerd refuses this at import; runtimes that do not are covered by the faults below
        ['an active d of another key', async (doc) => active(doc, { d: (await another()).d }), 'SIGNING_KEYS.active: not a valid P-256 key'],
        ['an active d that is not base64url', (doc) => active(doc, { d: `${doc.active.d.slice(1)}*` }), 'SIGNING_KEYS.active: not a valid P-256 key'],
        // The point of a P-256 key is not on P-384, and its coordinates are too short for it
        ['an active P-256 key labelled P-384', (doc) => active(doc, { crv: 'P-384' }), 'SIGNING_KEYS.active: not a valid P-384 key'],
        [
            'an active P-384 key labelled P-256',
            async (doc) => ({ ...doc, active: { ...(await privateJwk('P-384')), crv: 'P-256' } }),
            'SIGNING_KEYS.active: not a valid P-256 key',
        ],
        [
            'an active P-384 key with a point off the curve',
            async (doc) => {
                const key = await privateJwk('P-384')
                return { ...doc, active: { ...key, x: key.y } }
            },
            'SIGNING_KEYS.active: not a valid P-384 key',
        ],
        [
            'an active P-384 d of another key',
            async (doc) => ({ ...doc, active: { ...(await privateJwk('P-384')), d: (await privateJwk('P-384')).d } }),
            'SIGNING_KEYS.active: not a valid P-384 key',
        ],
        ['an active key of an unknown type', (doc) => active(doc, { kty: 'OKP' }), 'SIGNING_KEYS.active: must be an EC or AKP key'],
        ['an active EC key with a pub member', (doc) => active(doc, { pub: 'AAAA' }), 'SIGNING_KEYS.active: pub and priv are not allowed in an EC key'],
        [
            'an active EC key that also holds the seed of an ML-DSA key',
            async (doc) => active(doc, { priv: (await mlDsaJwk()).priv }),
            'SIGNING_KEYS.active: pub and priv are not allowed in an EC key',
        ],
        ['an active AKP key without alg', async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), alg: undefined } }), 'SIGNING_KEYS.active: alg must be ML-DSA-65 for an AKP key'],
        ['an active ML-DSA-44 key', async (doc) => ({ ...doc, active: await mlDsaJwk('ML-DSA-44') }), 'SIGNING_KEYS.active: alg must be ML-DSA-65 for an AKP key'],
        ['an active ML-DSA-87 key', async (doc) => ({ ...doc, active: await mlDsaJwk('ML-DSA-87') }), 'SIGNING_KEYS.active: alg must be ML-DSA-65 for an AKP key'],
        ['an active AKP key for ES384', async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), alg: 'ES384' } }), 'SIGNING_KEYS.active: alg must be ML-DSA-65 for an AKP key'],
        ['an active AKP key whose alg is __proto__', async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), alg: '__proto__' } }), 'SIGNING_KEYS.active: alg must be ML-DSA-65 for an AKP key'],
        ['an active ML-DSA-65 key without pub', async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), pub: undefined } }), 'SIGNING_KEYS.active: pub required'],
        ['an active ML-DSA-65 key with a numeric pub', async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), pub: 1 } }), 'SIGNING_KEYS.active: pub required'],
        ['an active ML-DSA-65 key without priv', async (doc) => ({ ...doc, active: publicPart(await mlDsaJwk()) }), 'SIGNING_KEYS.active: private key required'],
        ['an active ML-DSA-65 key with an empty priv', async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), priv: '' } }), 'SIGNING_KEYS.active: private key required'],
        [
            'an active ML-DSA-65 key with a curve',
            async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), crv: 'P-384' } }),
            'SIGNING_KEYS.active: crv, x, y and d are not allowed in an AKP key',
        ],
        [
            'an active ML-DSA-65 key that also holds the d of an EC key',
            async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), d: doc.active.d } }),
            'SIGNING_KEYS.active: crv, x, y and d are not allowed in an AKP key',
        ],
        ['an active ML-DSA-65 key for encryption', async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), use: 'enc' } }), 'SIGNING_KEYS.active: use must be sig'],
        [
            'an active ML-DSA-65 kid that is not the thumbprint',
            async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), kid: 'k1' } }),
            'SIGNING_KEYS.active: kid must equal the key thumbprint',
        ],
        ['an active ML-DSA-65 key with a short pub', async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), pub: 'AAAA' } }), 'SIGNING_KEYS.active: not a valid ML-DSA-65 key'],
        [
            'an active ML-DSA-65 key with the pub of an ML-DSA-44 key',
            async (doc) => ({ ...doc, active: { ...(await mlDsaJwk()), pub: (await mlDsaJwk('ML-DSA-44')).pub } }),
            'SIGNING_KEYS.active: not a valid ML-DSA-65 key',
        ],
        [
            'an active ML-DSA-65 priv that is not base64url',
            async (doc) => {
                const key = await mlDsaJwk()
                return { ...doc, active: { ...key, priv: `${key.priv!.slice(1)}*` } }
            },
            'SIGNING_KEYS.active: not a valid ML-DSA-65 key',
        ],
        [
            'a private ML-DSA-65 key in retired',
            async (doc) => retired(doc, await mlDsaJwk()),
            'SIGNING_KEYS.retired[0]: private key not allowed',
        ],
        ['a retired ML-DSA-44 key', async (doc) => retired(doc, publicPart(await mlDsaJwk('ML-DSA-44'))), 'SIGNING_KEYS.retired[0]: alg must be ML-DSA-65 for an AKP key'],
        ['a retired ML-DSA-65 key with a short pub', async (doc) => retired(doc, { ...publicPart(await mlDsaJwk()), pub: 'AAAA' }), 'SIGNING_KEYS.retired[0]: not a valid ML-DSA-65 key'],
        [
            'a retired EC key with the seed of an ML-DSA key',
            async (doc) => retired(doc, { ...doc.retired[0], priv: (await mlDsaJwk()).priv }),
            'SIGNING_KEYS.retired[0]: private key not allowed',
        ],
        [
            'a retired ML-DSA-65 key with the d of an EC key',
            async (doc) => retired(doc, { ...publicPart(await mlDsaJwk()), d: doc.active.d }),
            'SIGNING_KEYS.retired[0]: private key not allowed',
        ],
        [
            'an ML-DSA-65 key listed twice in retired',
            async (doc) => {
                const key = publicPart(await mlDsaJwk())
                return retired(doc, key, key)
            },
            'SIGNING_KEYS.retired[1]: repeats an earlier key',
        ],
        ['retired keys that are not an array', (doc) => ({ ...doc, retired: doc.retired[0] }), 'SIGNING_KEYS.retired: must be an array'],
        ['retired keys that are null', (doc) => ({ ...doc, retired: null }), 'SIGNING_KEYS.retired: must be an array'],
        ['a retired key that is null', (doc) => retired(doc, doc.retired[0], null), 'SIGNING_KEYS.retired[1]: must be a JWK object'],
        [
            'a private key in retired',
            async (doc) => retired(doc, doc.retired[0], await another()),
            'SIGNING_KEYS.retired[1]: private key not allowed',
        ],
        ['the active private key in retired', (doc) => retired(doc, doc.active), 'SIGNING_KEYS.retired[0]: private key not allowed'],
        ['a retired key with a null d', (doc) => retired(doc, { ...doc.retired[0], d: null }), 'SIGNING_KEYS.retired[0]: private key not allowed'],
        ['a retired P-521 key', async (doc) => retired(doc, publicPart(await privateJwk('P-521'))), 'SIGNING_KEYS.retired[0]: must use curve P-256 or P-384'],
        [
            'a private P-384 key in retired',
            async (doc) => retired(doc, await privateJwk('P-384')),
            'SIGNING_KEYS.retired[0]: private key not allowed',
        ],
        ['a retired RSA key', (doc) => retired(doc, { kty: 'RSA', n: 'AQAB', e: 'AQAB' }), 'SIGNING_KEYS.retired[0]: must be an EC or AKP key'],
        [
            'a retired kid that is not the thumbprint',
            (doc) => retired(doc, { ...doc.retired[0], kid: 'old' }),
            'SIGNING_KEYS.retired[0]: kid must equal the key thumbprint',
        ],
        [
            'a retired P-256 key for ES512',
            (doc) => retired(doc, { ...doc.retired[0], alg: 'ES512' }),
            'SIGNING_KEYS.retired[0]: alg must be ES256 for curve P-256',
        ],
        [
            'a retired P-384 key for ES256',
            async (doc) => retired(doc, { ...publicPart(await privateJwk('P-384')), alg: 'ES256' }),
            'SIGNING_KEYS.retired[0]: alg must be ES384 for curve P-384',
        ],
        [
            'a retired P-384 key with a point off the curve',
            async (doc) => {
                const key = publicPart(await privateJwk('P-384'))
                return retired(doc, { ...key, y: key.x })
            },
            'SIGNING_KEYS.retired[0]: not a valid P-384 key',
        ],
        [
            'a retired key with a point off the curve',
            (doc) => retired(doc, { ...doc.retired[0], y: doc.retired[0].x }),
            'SIGNING_KEYS.retired[0]: not a valid P-256 key',
        ],
        ['the active key repeated in retired', (doc) => retired(doc, publicPart(doc.active)), 'SIGNING_KEYS.retired[0]: repeats an earlier key'],
        ['a retired key listed twice', (doc) => retired(doc, doc.retired[0], doc.retired[0]), 'SIGNING_KEYS.retired[1]: repeats an earlier key'],
    ]

    it.each(CASES)('refuses %s', async (_, edit, message) => {
        const secret = await bridgeSigningKeys(1)
        const doc = await edit({ active: secret.active, retired: secret.retired })
        const error = await rejection(JSON.stringify(doc))
        expect(error.name).toBe('KeyError')
        expect(error.message).toBe(message)
        expect(error.cause).toBeUndefined()
        for (const d of privateValues(doc)) for (const run of runsOf(d)) expect(error.message).not.toContain(run)
    })

    it('refuses invalid JSON without quoting it, although JSON.parse would', async () => {
        const { active } = await bridgeSigningKeys()
        const json = `{"active": {"kty": "EC", "crv": "P-256", "x": "${active.x}", "y": "${active.y}", "d": x${active.d}}}`
        const native = (() => {
            try {
                JSON.parse(json)
            } catch (caught) {
                return (caught as Error).message
            }
        })()
        expect(native).toContain(active.d!.slice(0, 6))
        const error = await rejection(json)
        expect(error.message).toBe('SIGNING_KEYS: invalid JSON')
        expect(error.cause).toBeUndefined()
        for (const run of runsOf(active.d!)) expect(error.message).not.toContain(run)
    })

    it('refuses a __proto__ member, which JSON.parse makes an own key', async () => {
        const { active } = await bridgeSigningKeys()
        const error = await rejection(`{"active": ${JSON.stringify(active)}, "__proto__": {"retired": []}}`)
        expect(error.message).toBe('SIGNING_KEYS: only active and retired are allowed')
    })

    it.each(['', '{', 'undefined', '{"active": {}', `{"active": 'x'}`])('refuses %j as invalid JSON', async (json) => {
        expect((await rejection(json)).message).toBe('SIGNING_KEYS: invalid JSON')
    })

    it('refuses a truncated secret without quoting it', async () => {
        const { json, active } = await bridgeSigningKeys(1)
        for (const cut of [json.length - 1, json.indexOf(active.d!) + 10]) {
            const error = await rejection(json.slice(0, cut))
            expect(error.message).toBe('SIGNING_KEYS: invalid JSON')
            for (const run of runsOf(active.d!)) expect(error.message).not.toContain(run)
        }
    })
})

// Faults inside WebCrypto and jose, whose error text may quote the key
describe('importSigningKeys faults', () => {
    const subtle = crypto.subtle
    const digest = subtle.digest.bind(subtle)

    afterEach(() => {
        vi.restoreAllMocks()
    })

    // Unlike workerd, a runtime that imports a private JWK without checking d against x and y
    function acceptMismatchedImports(owner: JsonWebKey) {
        const importKey = subtle.importKey.bind(subtle)
        vi.spyOn(subtle, 'importKey').mockImplementation(((format: any, keyData: any, ...rest: any[]) => {
            const own = format === 'jwk' && keyData.d === owner.d ? { ...keyData, x: owner.x, y: owner.y } : keyData
            return (importKey as any)(format, own, ...rest)
        }) as typeof subtle.importKey)
    }

    it('refuses an active d of another key even where the import does not check it', async () => {
        const [secret, owner] = await Promise.all([bridgeSigningKeys(1), bridgeSigningKeys()])
        acceptMismatchedImports(owner.active)
        const json = JSON.stringify({ active: { ...secret.active, d: owner.active.d }, retired: secret.retired })
        const error = await rejection(json)
        expect(error.message).toBe('SIGNING_KEYS.active: private key does not match x and y')
        for (const run of runsOf(owner.active.d!)) expect(error.message).not.toContain(run)
    })

    it('still accepts a matching key where the import does not check it', async () => {
        const secret = await bridgeSigningKeys(1)
        acceptMismatchedImports(secret.active)
        expect((await importSigningKeys(secret.json)).jwks.keys).toHaveLength(2)
    })

    it('checks a key with the hash of its curve, and an ML-DSA-65 key with its own algorithm', async () => {
        const sign = vi.spyOn(subtle, 'sign')
        await importSigningKeys((await bridgeSigningKeys()).json)
        await importSigningKeys((await bridgeSigningKeys(0, 'P-384')).json)
        await importSigningKeys((await bridgeSigningKeys(0, 'ML-DSA-65')).json)
        expect(sign.mock.calls.map(([algorithm]) => algorithm)).toEqual([{ name: 'ECDSA', hash: 'SHA-256' }, { name: 'ECDSA', hash: 'SHA-384' }, { name: 'ML-DSA-65' }])
    })

    // Unlike a runtime that checks the seed against pub at import
    it('refuses an ML-DSA-65 seed of another key', async () => {
        const [secret, owner] = await Promise.all([bridgeSigningKeys(0, 'ML-DSA-65'), bridgeSigningKeys(0, 'ML-DSA-65')])
        const error = await rejection(JSON.stringify({ active: { ...secret.active, priv: owner.active.priv } }))
        expect(['SIGNING_KEYS.active: private key does not match pub', 'SIGNING_KEYS.active: not a valid ML-DSA-65 key']).toContain(error.message)
        for (const run of runsOf(owner.active.priv!)) expect(error.message).not.toContain(run)
    })

    it('says that an ML-DSA-65 seed does not match pub where the import does not check it', async () => {
        const [secret, owner] = await Promise.all([bridgeSigningKeys(0, 'ML-DSA-65'), bridgeSigningKeys(0, 'ML-DSA-65')])
        const importKey = subtle.importKey.bind(subtle)
        vi.spyOn(subtle, 'importKey').mockImplementation(((format: any, keyData: any, ...rest: any[]) => {
            const own = format === 'jwk' && keyData.priv === owner.active.priv ? { ...keyData, pub: owner.active.pub } : keyData
            return (importKey as any)(format, own, ...rest)
        }) as typeof subtle.importKey)
        const error = await rejection(JSON.stringify({ active: { ...secret.active, priv: owner.active.priv } }))
        expect(error.message).toBe('SIGNING_KEYS.active: private key does not match pub')
        for (const run of runsOf(owner.active.priv!)) expect(error.message).not.toContain(run)
    })

    // A runtime without a curve or without ML-DSA is not a bad key: an operator told "not a valid key" would
    // generate another one, and another, to no effect. For ML-DSA-65 it is what a Worker without the
    // compatibility flag answers.
    describe.each(['P-256', 'P-384', 'ML-DSA-65'] as const)('on a runtime that cannot use %s', (kind) => {
        const other = kind === 'P-256' ? 'P-384' : 'P-256'
        const privatePart = (jwk: BridgeJwk) => (jwk.d ?? jwk.priv)!
        const isOfKind = (keyData: any) => (kind === 'ML-DSA-65' ? keyData.kty === 'AKP' : keyData.crv === kind)
        const unsupported = (secret: { active: BridgeJwk }) => new DOMException(`no ${kind} here, key ${privatePart(secret.active)}`, 'NotSupportedError')

        it('says so when the import of the key is not supported', async () => {
            const secret = await bridgeSigningKeys(1, kind)
            vi.spyOn(subtle, 'importKey').mockRejectedValue(unsupported(secret))
            const error = await rejection(secret.json)
            expect(error.message).toBe(`SIGNING_KEYS.active: this runtime cannot use ${kind} keys`)
            expect(error.cause).toBeUndefined()
            for (const run of runsOf(privatePart(secret.active))) expect(error.message).not.toContain(run)
        })

        it('says so for a retired key too', async () => {
            const secret = await bridgeSigningKeys(1, other, kind)
            const importKey = subtle.importKey.bind(subtle)
            vi.spyOn(subtle, 'importKey').mockImplementation(((format: any, keyData: any, ...rest: any[]) =>
                isOfKind(keyData) ? Promise.reject(unsupported(secret)) : (importKey as any)(format, keyData, ...rest)) as typeof subtle.importKey)
            expect((await rejection(secret.json)).message).toBe(`SIGNING_KEYS.retired[0]: this runtime cannot use ${kind} keys`)
        })

        it('says so when the key imports but cannot sign', async () => {
            const secret = await bridgeSigningKeys(0, kind)
            vi.spyOn(subtle, 'sign').mockRejectedValue(new Error(`cannot sign with ${privatePart(secret.active)}`))
            const error = await rejection(secret.json)
            expect(error.message).toBe(`SIGNING_KEYS.active: this runtime cannot use ${kind} keys`)
            for (const run of runsOf(privatePart(secret.active))) expect(error.message).not.toContain(run)
        })

        it('says so when the key signs but its signature cannot be verified at all', async () => {
            const secret = await bridgeSigningKeys(0, kind)
            vi.spyOn(subtle, 'verify').mockRejectedValue(new Error('no verify'))
            expect((await rejection(secret.json)).message).toBe(`SIGNING_KEYS.active: this runtime cannot use ${kind} keys`)
        })
    })

    // Any other import failure is the key's: its error is dropped, since it may quote the key
    it('still calls a key the runtime refuses for another reason not valid', async () => {
        const secret = await bridgeSigningKeys()
        vi.spyOn(subtle, 'importKey').mockRejectedValue(new DOMException(`bad key ${secret.active.d}`, 'DataError'))
        const error = await rejection(secret.json)
        expect(error.message).toBe('SIGNING_KEYS.active: not a valid P-256 key')
        for (const run of runsOf(secret.active.d!)) expect(error.message).not.toContain(run)
    })

    it.each([
        ['active', 0, 'SIGNING_KEYS.active: not a valid P-256 key'],
        ['retired', 1, 'SIGNING_KEYS.retired[0]: not a valid P-256 key'],
    ])('turns a thumbprint failure of the %s key into a fixed KeyError', async (_, passing, message) => {
        const secret = await bridgeSigningKeys(1)
        const spy = vi.spyOn(subtle, 'digest')
        for (let call = 0; call < passing; call++) spy.mockImplementationOnce(digest)
        spy.mockRejectedValueOnce(new Error(`digest failed for ${secret.active.d}`))
        const error = await rejection(secret.json)
        expect(error.message).toBe(message)
        expect(error.cause).toBeUndefined()
        for (const run of runsOf(secret.active.d!)) expect(error.message).not.toContain(run)
    })
})

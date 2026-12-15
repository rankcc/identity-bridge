import { decodeProtectedHeader } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { START_MS } from '../../../test/helpers/deps'
import type { BridgeKeyKind } from '../../../test/helpers/keys'
import { BridgeTokenError, createVerifier, type BridgeTokenErrorReason } from '../src/index'
import { ADA, bridge, generateKeys, ISSUER, rejection, resign } from './bridge'

// A deployment's signing key decides the algorithm, ES256, ES384 or ML-DSA-65, and its JWKS may hold keys of more
// than one while it changes. The verifier takes whichever the key named by kid says.

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(START_MS)
})

afterEach(() => {
    vi.useRealTimers()
})

async function setup(curve: BridgeKeyKind, retiredCurve: BridgeKeyKind = curve) {
    const keys = await generateKeys(curve, retiredCurve)
    const real = bridge(keys)
    return { keys, real, verifier: createVerifier({ issuer: ISSUER, audience: 'acme', fetch: real.fetch }) }
}

async function reason(pending: Promise<unknown>): Promise<BridgeTokenErrorReason> {
    const error = await rejection(pending)
    expect(error).toBeInstanceOf(BridgeTokenError)
    return (error as BridgeTokenError).reason
}

describe.each([
    ['a P-384 key', 'P-384', 'P-384', 'ES384'],
    ['a P-384 key beside a retired P-256 key', 'P-384', 'P-256', 'ES384'],
    ['a P-256 key beside a retired P-384 key', 'P-256', 'P-384', 'ES256'],
    ['an ML-DSA-65 key', 'ML-DSA-65', 'ML-DSA-65', 'ML-DSA-65'],
    ['an ML-DSA-65 key beside a retired P-384 key', 'ML-DSA-65', 'P-384', 'ML-DSA-65'],
    ['a P-384 key beside a retired ML-DSA-65 key', 'P-384', 'ML-DSA-65', 'ES384'],
] as const)('a bridge that signs with %s', (_, curve, retiredCurve, alg) => {
    it(`verifies its ${alg} access tokens`, async () => {
        const { real, verifier } = await setup(curve, retiredCurve)
        const token = await real.accessToken()
        expect(decodeProtectedHeader(token).alg).toBe(alg)
        expect(await verifier.verifyAccessToken(token)).toMatchObject({ email: ADA.email, phoneNumber: ADA.phoneNumber })
    })

    it(`verifies its ${alg} events`, async () => {
        const { real, verifier } = await setup(curve, retiredCurve)
        const token = await real.eventToken('user.updated')
        expect(decodeProtectedHeader(token).alg).toBe(alg)
        expect(await verifier.verifyEvent(token)).toMatchObject({ type: 'user-updated' })
    })

    it('still refuses a signature that does not verify', async () => {
        const { real, verifier } = await setup(curve, retiredCurve)
        const [header, payload] = (await real.accessToken()).split('.')
        const otherSignature = (await real.accessToken({ name: 'Grace Hopper' })).split('.')[2]
        expect(await reason(verifier.verifyAccessToken(`${header}.${payload}.${otherSignature}`))).toBe('bad_signature')
    })
})

// The header must name the algorithm of the key that kid names. Each token here carries a signature its key
// really made, between the two curves over the hash the header asks for, so only the mismatch can refuse it.
describe('a header whose alg is not the algorithm of its key', () => {
    it('refuses ES384 on a P-256 key', async () => {
        const { keys, real, verifier } = await setup('P-256', 'P-384')
        const token = await resign(keys, await real.accessToken(), { header: { alg: 'ES384' }, hash: 'SHA-384' })
        expect(await reason(verifier.verifyAccessToken(token))).toBe('unknown_key')
    })

    it('refuses ES256 on a P-384 key', async () => {
        const { keys, real, verifier } = await setup('P-384', 'P-256')
        const token = await resign(keys, await real.accessToken(), { header: { alg: 'ES256' }, hash: 'SHA-256' })
        expect(await reason(verifier.verifyAccessToken(token))).toBe('unknown_key')
    })

    it('refuses the same for an event', async () => {
        const { keys, real, verifier } = await setup('P-256', 'P-384')
        const token = await resign(keys, await real.eventToken('user.created'), { header: { alg: 'ES384' }, hash: 'SHA-384' })
        expect(await reason(verifier.verifyEvent(token))).toBe('unknown_key')
    })

    it('refuses ML-DSA-65 on a P-384 key', async () => {
        const { keys, real, verifier } = await setup('P-384', 'ML-DSA-65')
        const token = await resign(keys, await real.accessToken(), { header: { alg: 'ML-DSA-65' } })
        expect(await reason(verifier.verifyAccessToken(token))).toBe('unknown_key')
    })

    it('refuses ES384 on an ML-DSA-65 key', async () => {
        const { keys, real, verifier } = await setup('ML-DSA-65', 'P-384')
        const token = await resign(keys, await real.accessToken(), { header: { alg: 'ES384' } })
        expect(await reason(verifier.verifyAccessToken(token))).toBe('unknown_key')
    })

    it('refuses the same for an event of an ML-DSA-65 key', async () => {
        const { keys, real, verifier } = await setup('ML-DSA-65', 'P-384')
        const token = await resign(keys, await real.eventToken('user.created'), { header: { alg: 'ES384' } })
        expect(await reason(verifier.verifyEvent(token))).toBe('unknown_key')
    })
})

// The verifier runs in the product's runtime, which needs ML-DSA of its own: a Worker without the
// webcrypto_modern_algorithms flag, or an older Node, has none. That is the product's deployment, not a bad
// token: a product told "invalid" would answer 401 and sign its users out.
describe('a runtime without ML-DSA', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    function withoutMlDsa() {
        const subtle = crypto.subtle
        const importKey = subtle.importKey.bind(subtle)
        vi.spyOn(subtle, 'importKey').mockImplementation(((format: any, keyData: any, algorithm: any, ...rest: any[]) =>
            (typeof algorithm === 'string' ? algorithm : algorithm?.name) === 'ML-DSA-65'
                ? Promise.reject(new DOMException('Unrecognized or unimplemented algorithm name', 'NotSupportedError'))
                : (importKey as any)(format, keyData, algorithm, ...rest)) as typeof subtle.importKey)
    }

    it('reports the keys as unusable, not the token as invalid', async () => {
        const { real, verifier } = await setup('ML-DSA-65', 'P-384')
        const [access, event] = [await real.accessToken(), await real.eventToken('user.updated')]
        withoutMlDsa()
        expect(await reason(verifier.verifyAccessToken(access))).toBe('jwks_unavailable')
        expect(await reason(verifier.verifyEvent(event))).toBe('jwks_unavailable')
    })

    it('still verifies the tokens of an EC key in the same key set', async () => {
        const { real, verifier } = await setup('P-384', 'ML-DSA-65')
        const access = await real.accessToken()
        withoutMlDsa()
        expect(await verifier.verifyAccessToken(access)).toMatchObject({ email: ADA.email })
    })
})

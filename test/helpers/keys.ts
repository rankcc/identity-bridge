// Keys are generated per run, so no key material is ever committed

// A JWK as the secret holds it: an EC key, or an AKP key, whose members TypeScript's JsonWebKey lacks
export type BridgeJwk = JsonWebKey & { pub?: string; priv?: string }

export interface BridgeKeys {
    json: string
    active: BridgeJwk
    retired: BridgeJwk[]
}

export type RsaAlgorithm = 'RS256' | 'RS384' | 'RS512' | 'PS256'
export type EcAlgorithm = 'ES256' | 'ES384'

export interface IdpKeyPair {
    alg: RsaAlgorithm | EcAlgorithm
    kid: string
    privateKey: CryptoKey
    publicJwk: JsonWebKey & { kid: string; alg: string; use: 'sig' }
}

const EC_PUBLIC = ['kty', 'crv', 'x', 'y'] as const
const EC_PRIVATE = [...EC_PUBLIC, 'd'] as const
const RSA_PUBLIC = ['kty', 'n', 'e'] as const

const RSA: Record<RsaAlgorithm, { name: string; hash: string }> = {
    RS256: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    RS384: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' },
    RS512: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' },
    PS256: { name: 'RSA-PSS', hash: 'SHA-256' },
}

const CURVES: Record<EcAlgorithm, string> = { ES256: 'P-256', ES384: 'P-384' }

export type BridgeCurve = 'P-256' | 'P-384'
// What a bridge signing key may be: an EC key on one of two curves, or an ML-DSA-65 key
export type BridgeKeyKind = BridgeCurve | 'ML-DSA-65'

const AKP_PUBLIC = ['kty', 'alg', 'pub'] as const
const AKP_PRIVATE = [...AKP_PUBLIC, 'priv'] as const

// An active private JWK and `retired` public ones, members limited to what the secret holds. The retired keys
// may be of another kind than the active one, as they are while a deployment changes its algorithm.
export async function bridgeSigningKeys(retired = 0, kind: BridgeKeyKind = 'P-256', retiredKind: BridgeKeyKind = kind): Promise<BridgeKeys> {
    const active = await bridgeJwk(kind, true)
    const old = await Promise.all(Array.from({ length: retired }, () => bridgeJwk(retiredKind, false)))
    return { json: JSON.stringify({ active, retired: old }), active, retired: old }
}

async function bridgeJwk(kind: BridgeKeyKind, isPrivate: boolean): Promise<BridgeJwk> {
    const [algorithm, publicMembers, privateMembers] =
        kind === 'ML-DSA-65' ? ([{ name: kind }, AKP_PUBLIC, AKP_PRIVATE] as const) : ([{ name: 'ECDSA', namedCurve: kind }, EC_PUBLIC, EC_PRIVATE] as const)
    const pair = await generate(algorithm, isPrivate)
    return isPrivate ? exportJwk(pair.privateKey, privateMembers) : exportJwk(pair.publicKey, publicMembers)
}

// modulusLength below 2048 makes a key the bridge must refuse
export async function rsaKeyPair(options: { alg?: RsaAlgorithm; kid?: string; modulusLength?: number } = {}): Promise<IdpKeyPair> {
    const { alg = 'RS256', kid = crypto.randomUUID(), modulusLength = 2048 } = options
    const pair = await generate({ ...RSA[alg], modulusLength, publicExponent: new Uint8Array([1, 0, 1]) }, false)
    return idpKeyPair(pair, alg, kid, RSA_PUBLIC)
}

export async function ecKeyPair(options: { alg?: EcAlgorithm; kid?: string } = {}): Promise<IdpKeyPair> {
    const { alg = 'ES256', kid = crypto.randomUUID() } = options
    const pair = await generate({ name: 'ECDSA', namedCurve: CURVES[alg] }, false)
    return idpKeyPair(pair, alg, kid, EC_PUBLIC)
}

export function idpJwks(...pairs: IdpKeyPair[]): { keys: IdpKeyPair['publicJwk'][] } {
    return { keys: pairs.map((pair) => pair.publicJwk) }
}

async function idpKeyPair(
    pair: CryptoKeyPair,
    alg: IdpKeyPair['alg'],
    kid: string,
    members: readonly (keyof BridgeJwk)[],
): Promise<IdpKeyPair> {
    const publicJwk = { ...(await exportJwk(pair.publicKey, members)), kid, alg, use: 'sig' as const }
    return { alg, kid, privateKey: pair.privateKey, publicJwk }
}

async function generate(algorithm: SubtleCryptoGenerateKeyAlgorithm, extractable: boolean): Promise<CryptoKeyPair> {
    return (await crypto.subtle.generateKey(algorithm, extractable, ['sign', 'verify'])) as CryptoKeyPair
}

async function exportJwk(key: CryptoKey, members: readonly (keyof BridgeJwk)[]): Promise<BridgeJwk> {
    const jwk = (await crypto.subtle.exportKey('jwk', key)) as BridgeJwk
    return Object.fromEntries(members.map((member) => [member, jwk[member]])) as unknown as BridgeJwk
}

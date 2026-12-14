import { json } from '../http'
import type { PublicJwk, RouteHandler } from '../types'

export const jwksRoute: RouteHandler = async (_request, runtime) =>
    json(200, { keys: runtime.keys.jwks.keys.map(publicMembers) }, { 'cache-control': 'public, max-age=300' })

// Members are copied one by one, so nothing else a key object holds can ever be published
function publicMembers(key: PublicJwk): PublicJwk {
    if (key.kty === 'AKP') {
        const { kty, alg, pub, kid, use } = key
        return { kty, alg, pub, kid, use }
    }
    const { kty, crv, x, y, kid, alg, use } = key
    return { kty, crv, x, y, kid, alg, use }
}

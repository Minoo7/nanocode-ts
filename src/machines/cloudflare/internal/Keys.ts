import { device, type Holder, keys, type VerifyBody } from '../../internal/AccountLite.ts'
import * as Env from '../Env.ts'

const addressPattern = /^0x[0-9a-fA-F]{40}$/

export type Account<E> = (
  request: Request,
  env: E,
) => Promise<string | null | undefined> | string | null | undefined

export function handlers<E extends Env.Env>(account?: Account<E>) {
  return keys<E>({
    holder: (owner, env) => Env.wallet(env, { account: owner }) as unknown as Holder,
    rpc: (env) => env.TEMPO_RPC,
    extra: async (owner, env) => ({
      secrets: await Env.wallet(env, { account: owner }).secretNames(),
    }),
    verify: async (body: VerifyBody, env: E) => {
      const owner =
        typeof body?.address === 'string' && addressPattern.test(body.address)
          ? body.address
          : 'verify'
      const result = await Env.wallet(env, { account: owner }).verifyKey(body)
      if (result.ok) return result.value
      return new Response(result.body, {
        headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
        status: result.status,
      })
    },
    ...(account ? { account } : {}),
  })
}

export type Handlers<E extends Env.Env> = ReturnType<typeof handlers<E>>

export async function routes<E extends Env.Env>(
  keys: Handlers<E>,
  request: Request,
  env: E,
  pathname: string,
): Promise<Response | undefined> {
  if (pathname === '/v1/keys' && request.method === 'POST') return keys.register(request, env)
  if (pathname === '/v1/keys' && request.method === 'DELETE') return keys.logout(request, env)
  if ((pathname === '/v1/me' || pathname === '/v1/keys') && request.method === 'GET')
    return keys.me(request, env)
  return undefined
}

export function relay(request: Request, pathname: string): Promise<Response> | undefined {
  if (
    request.method !== 'POST' ||
    (pathname !== '/api/device/code' && pathname !== '/api/device/token')
  )
    return undefined
  return device(request, pathname.slice('/api/device/'.length))
}

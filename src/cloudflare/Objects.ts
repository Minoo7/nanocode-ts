import type { DurableObject } from 'cloudflare:workers'
import * as App from './App.ts'
import type * as AppRunner from './internal/AppRunner.ts'

export { PlanVault, RelayContainer } from './Plans.ts'
export { HandRelay } from './Relay.ts'

export type Call = {
  account: string
  descriptor: App.SessionDescriptor
  name: string
  object: string
  scope: string
}

export type Runner = {
  cancel(call: Call, requestId: string): Promise<Response>
  events(call: Call, request: Request): Promise<Response>
  evict(account: string, name: string, options?: { deferActive?: boolean }): Promise<void>
  files(call: Call, request: Request, rest: string): Promise<Response>
  readTurn(call: Call, requestId: string): Promise<Response>
  resume(call: Call): Promise<'busy' | 'done' | 'failed'>
  sideQuestion(call: Call, request: Request): Promise<Response>
  subagents(call: Call, request: Request, item?: string, action?: string): Promise<Response>
  turn(call: Call, request: Request): Promise<Response>
  warm(call: Call, request: Request): Promise<Response>
  warmCount(): Promise<number>
}

export type Options<E = App.Env> = {
  active?(account: string, grant: unknown, env: E): Promise<boolean> | boolean
  activeCacheMs?: number
  chaos?: boolean
  hands?: 'always' | 'attached'
  runner(env: E): Runner
  valueLimit?: number
}

export type SessionObject<E = App.Env> = DurableObject<E> & {
  alarm(): Promise<void>
}

export type SessionObjectConstructor<E = App.Env> = new (
  ctx: DurableObjectState,
  env: E,
) => SessionObject<E>

export type ReturnType<E = App.Env> = {
  AgentSession: SessionObjectConstructor<E>
}

export function create<E = App.Env>(options: Options<E>): ReturnType<E> {
  const { AgentSession } = App.compose(
    options as unknown as App.create.Options<App.Env>,
    () => remote(options.runner as unknown as (env: App.Env) => Runner),
    { remoteRunner: true },
  )
  return { AgentSession: AgentSession as unknown as SessionObjectConstructor<E> }
}

function remote<E extends App.Env>(runner: (env: E) => Runner): AppRunner.create.ReturnType<E> {
  let lastEnv: E | undefined
  const envs = new Map<string, E>()
  const keyOf = (account: string, name: string) => account + '\0' + name
  const resolve = (env: E): Runner => {
    lastEnv = env
    return runner(env)
  }
  return {
    evict: async (account, name, options) => {
      const key = keyOf(account, name)
      const env = envs.get(key) ?? lastEnv
      envs.delete(key)
      if (env === undefined) return
      await runner(env).evict(account, name, options)
    },
    handleCancel: (requestId, env, params) => resolve(env).cancel(call(params), requestId),
    handleEvents: (request, env, params) => resolve(env).events(call(params), request),
    handleFiles: (request, env, params, rest) => resolve(env).files(call(params), request, rest),
    handleReadTurn: (requestId, env, _ctx, params) =>
      resolve(env).readTurn(call(params), requestId),
    handleSideQuestion: (request, env, params) => resolve(env).sideQuestion(call(params), request),
    handleSubagents: (request, env, _ctx, params, item, action) =>
      resolve(env).subagents(call(params), request, item, action),
    handleTurn: (request, env, _ctx, params) => resolve(env).turn(call(params), request),
    handleWarm: (request, env, params) => resolve(env).warm(call(params), request),
    plans: undefined,
    resumeSession: async (env, params) => {
      lastEnv = env
      const key = keyOf(params.account, params.name)
      envs.set(key, env)
      try {
        const state = await runner(env).resume(call(params))
        if (state === 'busy') envs.delete(key)
        return state
      } catch (error) {
        envs.delete(key)
        throw error
      }
    },
    warmCount: () => 0,
  }
}

function call(params: AppRunner.SessionParams): Call {
  const object = (params.stub as unknown as { ctx: DurableObjectState }).ctx.id.toString()
  return {
    account: params.account,
    descriptor: params.descriptor,
    name: params.name,
    object,
    scope: params.scope,
  }
}

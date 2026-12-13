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
  runner(env: E, call: Call): Runner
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
    () => remote(options.runner as unknown as (env: App.Env, call: Call) => Runner),
    { remoteRunner: true },
  )
  return { AgentSession: AgentSession as unknown as SessionObjectConstructor<E> }
}

function remote<E extends App.Env>(
  runner: (env: E, call: Call) => Runner,
): AppRunner.create.ReturnType<E> {
  const entries = new Map<string, { call: Call; env: E }>()
  const keyOf = (account: string, name: string) => account + '\0' + name
  const resolve = (env: E, target: Call): Runner => {
    entries.set(keyOf(target.account, target.name), { call: target, env })
    return runner(env, target)
  }
  return {
    evict: async (account, name, options) => {
      const key = keyOf(account, name)
      const entry = entries.get(key)
      entries.delete(key)
      if (!entry) return
      await runner(entry.env, entry.call).evict(account, name, options)
    },
    handleCancel: (requestId, env, params) => {
      const target = call(params)
      return resolve(env, target).cancel(target, requestId)
    },
    handleEvents: (request, env, params) => {
      const target = call(params)
      return resolve(env, target).events(target, request)
    },
    handleFiles: (request, env, params, rest) => {
      const target = call(params)
      return resolve(env, target).files(target, request, rest)
    },
    handleReadTurn: (requestId, env, _ctx, params) => {
      const target = call(params)
      return resolve(env, target).readTurn(target, requestId)
    },
    handleSideQuestion: (request, env, params) => {
      const target = call(params)
      return resolve(env, target).sideQuestion(target, request)
    },
    handleSubagents: (request, env, _ctx, params, item, action) => {
      const target = call(params)
      return resolve(env, target).subagents(target, request, item, action)
    },
    handleTurn: (request, env, _ctx, params) => {
      const target = call(params)
      return resolve(env, target).turn(target, request)
    },
    handleWarm: (request, env, params) => {
      const target = call(params)
      return resolve(env, target).warm(target, request)
    },
    plans: undefined,
    resumeSession: async (env, params) => {
      const target = call(params)
      const key = keyOf(params.account, params.name)
      entries.set(key, { call: target, env })
      try {
        const state = await runner(env, target).resume(target)
        if (state === 'busy') entries.delete(key)
        return state
      } catch (error) {
        entries.delete(key)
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

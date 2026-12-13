import { WorkerEntrypoint } from 'cloudflare:workers'
import resume from 'nanocode-ts/nanocode_resume.wasm'
import front from 'nanocode-ts/nanocode_wasm_front.wasm'
import * as App from '../App.ts'
import type * as Objects from '../Objects.ts'
import * as AppRunner from './AppRunner.ts'
import * as IsolateMemory from './IsolateMemory.ts'

export * from '../App.ts'

export function create<E extends App.Env>(options: create.Options<E>): create.ReturnType<E> {
  const resolved: App.create.Options<E> = {
    ...options,
    module: options.module ?? front,
    resumeModule: options.resumeModule ?? resume,
  }
  let runner!: AppRunner.create.ReturnType<E>
  const composed = App.compose(
    resolved,
    (inner) => (runner = AppRunner.create<E>({ ...inner, app: resolved })),
  )

  class SessionRunner extends WorkerEntrypoint<E> implements Objects.Runner {
    cancel(call: Objects.Call, requestId: string): Promise<Response> {
      return runner.handleCancel(requestId, this.env, params(this.env, call))
    }

    async resume(call: Objects.Call): Promise<'busy' | 'done' | 'failed'> {
      let state: 'busy' | 'done' | 'failed' = 'done'
      try {
        state = await runner.resumeSession(
          this.env,
          params(this.env, call),
          {},
          { maxDurationMs: resolved.recoverSliceMs ?? 20_000 },
        )
      } catch (error) {
        if (error instanceof IsolateMemory.CapacityError) {
          state = 'busy'
          return state
        }
        throw error
      } finally {
        if (state !== 'busy') await runner.evict(call.account, call.name)
      }
      return state
    }

    turn(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleTurn(request, this.env, undefined, params(this.env, call))
    }

    warm(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleWarm(request, this.env, params(this.env, call))
    }
  }

  return { ...composed, SessionRunner }
}

function params(env: App.Env, call: Objects.Call): AppRunner.SessionParams {
  const stub = env.SESSIONS.get(
    env.SESSIONS.idFromString(call.object),
    {},
  ) as unknown as AppRunner.AgentSessionStub
  return {
    account: call.account,
    descriptor: call.descriptor,
    name: call.name,
    scope: call.scope,
    stub,
  }
}

export declare namespace create {
  type Limits = App.create.Limits
  type Options<E extends App.Env> = App.create.Options<E>
  type ReturnType<E extends App.Env> = App.create.ReturnType<E> & {
    SessionRunner: new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E> & Objects.Runner
  }
  type Session = App.create.Session
}

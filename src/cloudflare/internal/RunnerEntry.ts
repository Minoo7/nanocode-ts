import { WorkerEntrypoint } from 'cloudflare:workers'
import * as App from '../App.ts'
import type * as Objects from '../Objects.ts'
import * as AppRunner from './AppRunner.ts'
import * as IsolateMemory from './IsolateMemory.ts'
import type * as LocalWorkspace from './LocalWorkspace.ts'

export type EntryOptions<E extends App.Env> = App.create.Options<E> & {
  locationHint?: DurableObjectLocationHint | undefined
}

export type EntryReturnType<E extends App.Env> = App.create.ReturnType<E> & {
  SessionRunner: new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E> & Objects.Runner
}

export function composeEntry<E extends App.Env>(
  options: EntryOptions<E>,
  defaults: {
    localWorkspace?: typeof LocalWorkspace.create | undefined
    module: WebAssembly.Module
    resumeModule: WebAssembly.Module
  },
): EntryReturnType<E> {
  const locationHint = options.locationHint
  const resolved: App.create.Options<E> = {
    ...options,
    module: options.module ?? defaults.module,
    resumeModule: options.resumeModule ?? defaults.resumeModule,
  }
  let runner!: AppRunner.create.ReturnType<E>
  const composed = App.compose(
    resolved,
    (inner) =>
      (runner = AppRunner.create<E>({
        ...inner,
        app: resolved,
        ...(defaults.localWorkspace ? { localWorkspace: defaults.localWorkspace } : {}),
      })),
  )

  class SessionRunner extends WorkerEntrypoint<E> implements Objects.Runner {
    cancel(call: Objects.Call, requestId: string): Promise<Response> {
      return runner.handleCancel(
        requestId,
        withLocationHint(this.env, locationHint),
        params(this.env, call, locationHint),
      )
    }

    events(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleEvents(
        request,
        withLocationHint(this.env, locationHint),
        params(this.env, call, locationHint),
      )
    }

    evict(account: string, name: string, evictOptions?: { deferActive?: boolean }): Promise<void> {
      return runner.evict(account, name, evictOptions)
    }

    files(call: Objects.Call, request: Request, rest: string): Promise<Response> {
      return runner.handleFiles(
        request,
        withLocationHint(this.env, locationHint),
        params(this.env, call, locationHint),
        rest,
      )
    }

    readTurn(call: Objects.Call, requestId: string): Promise<Response> {
      return runner.handleReadTurn(
        requestId,
        withLocationHint(this.env, locationHint),
        this.ctx,
        params(this.env, call, locationHint),
      )
    }

    async resume(call: Objects.Call): Promise<'busy' | 'done' | 'failed'> {
      let state: 'busy' | 'done' | 'failed' = 'done'
      try {
        state = await runner.resumeSession(
          withLocationHint(this.env, locationHint),
          params(this.env, call, locationHint),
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

    sideQuestion(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleSideQuestion(
        request,
        withLocationHint(this.env, locationHint),
        params(this.env, call, locationHint),
      )
    }

    subagents(
      call: Objects.Call,
      request: Request,
      item?: string,
      action?: string,
    ): Promise<Response> {
      return runner.handleSubagents(
        request,
        withLocationHint(this.env, locationHint),
        this.ctx,
        params(this.env, call, locationHint),
        item,
        action,
      )
    }

    turn(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleTurn(
        request,
        withLocationHint(this.env, locationHint),
        undefined,
        params(this.env, call, locationHint),
      )
    }

    warm(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleWarm(
        request,
        withLocationHint(this.env, locationHint),
        params(this.env, call, locationHint),
      )
    }

    async warmCount(): Promise<number> {
      return runner.warmCount()
    }
  }

  return {
    ...composed,
    deleteSession: (env, target) =>
      composed.deleteSession(withLocationHint(env, locationHint), target),
    fetch: (request, env, ctx) => composed.fetch(request, withLocationHint(env, locationHint), ctx),
    SessionRunner,
  }
}

function withLocationHint<E extends App.Env>(
  env: E,
  locationHint: DurableObjectLocationHint | undefined,
): E {
  if (!locationHint) return env
  const sessions = new Proxy(env.SESSIONS, {
    get(target, prop) {
      if (prop === 'get') {
        return (id: DurableObjectId, getOptions?: DurableObjectNamespaceGetDurableObjectOptions) =>
          target.get(id, getOptions?.locationHint ? getOptions : { ...getOptions, locationHint })
      }
      if (prop === 'getByName') {
        return (name: string, getOptions?: DurableObjectNamespaceGetDurableObjectOptions) =>
          target.getByName(
            name,
            getOptions?.locationHint ? getOptions : { ...getOptions, locationHint },
          )
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return Object.create(env, {
    SESSIONS: {
      configurable: true,
      enumerable: true,
      value: sessions,
      writable: true,
    },
  }) as E
}

function params(
  env: App.Env,
  call: Objects.Call,
  locationHint: DurableObjectLocationHint | undefined,
): AppRunner.SessionParams {
  const stub = env.SESSIONS.get(
    env.SESSIONS.idFromString(call.object),
    locationHint ? { locationHint } : {},
  ) as unknown as AppRunner.AgentSessionStub
  return {
    account: call.account,
    descriptor: call.descriptor,
    name: call.name,
    scope: call.scope,
    stub,
  }
}

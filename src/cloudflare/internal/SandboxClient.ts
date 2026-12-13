import type * as Bash from '../../bash/Bash.ts'
import * as FileSystem from '../../bash/FileSystem.ts'
import { instructions } from '../../bash/Instructions.ts'
import type * as Contracts from '../../Contracts.ts'

type ShellRun = Parameters<Contracts.WorkspaceHost['run']>[0]
type ShellRunResult = Awaited<ReturnType<Contracts.WorkspaceHost['run']>>
type WasmRun = Parameters<NonNullable<Contracts.WorkspaceHost['wasm']>>[0]
type WasmRunResult = Awaited<ReturnType<NonNullable<Contracts.WorkspaceHost['wasm']>>>

export type Call = {
  account: string
  cwd?: string | undefined
  env?: Record<string, string> | undefined
  epoch: number
  maxFileBytes?: number | undefined
  object: string
  runId?: string | undefined
  scope: string
  valueLimit?: number | undefined
  workspaceEmpty?: boolean | undefined
}

export type Service = {
  cancel?(runId: string): Promise<void>
  invalidate(call: Pick<Call, 'object' | 'scope'>): Promise<void>
  read(call: Call, path: string): Promise<string | null>
  readBytes(call: Call, path: string): Promise<Uint8Array>
  remove(call: Call, path: string): Promise<void>
  run(call: Call, request: ShellRun): Promise<ShellRunResult>
  wasm(call: Call, request: WasmRun): Promise<WasmRunResult>
  write(call: Call, path: string, contents: string): Promise<void>
  writeBytes(call: Call, path: string, data: Uint8Array, append?: boolean): Promise<void>
}

function abortable<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  onCancel?: () => void,
): Promise<T> {
  if (!signal) return pending
  if (signal.aborted) {
    onCancel?.()
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      onCancel?.()
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function workspace(
  service: Service | (() => Service),
  call: Call,
  options?: { knownReads?: Map<string, string | null> | undefined },
): Pick<Bash.Bash, 'cwd' | 'workspace'> {
  const current = typeof service === 'function' ? service : () => service
  const cwd = call.cwd ?? '/workspace'
  const stateCall: Call = { ...call }
  let runSeq = 0
  const knownReads = options?.knownReads
  const nextCall = (withRunId: boolean): Call =>
    withRunId
      ? {
          ...stateCall,
          runId: stateCall.object + ':' + stateCall.epoch + ':' + ++runSeq,
        }
      : { ...stateCall }
  const host: Contracts.WorkspaceHost = {
    instructions,
    read: (path) => {
      if (knownReads && knownReads.size > 0) {
        const resolved = FileSystem.resolvePath(cwd, path)
        if (knownReads.has(resolved)) return Promise.resolve(knownReads.get(resolved) ?? null)
      }
      return current().read(nextCall(false), path)
    },
    readBytes: (path) => current().readBytes(nextCall(false), path),
    remove: (path) => {
      knownReads?.clear()
      stateCall.workspaceEmpty = false
      return current().remove(nextCall(false), path)
    },
    run: (request, signal) => {
      knownReads?.clear()
      const callWithId = nextCall(Boolean(signal))
      stateCall.workspaceEmpty = false
      return abortable(current().run(callWithId, request), signal, () => {
        if (callWithId.runId)
          void current()
            .cancel?.(callWithId.runId)
            ?.catch(() => undefined)
      })
    },
    wasm: (request, signal) => {
      knownReads?.clear()
      const callWithId = nextCall(Boolean(signal))
      stateCall.workspaceEmpty = false
      return abortable(current().wasm(callWithId, request), signal, () => {
        if (callWithId.runId)
          void current()
            .cancel?.(callWithId.runId)
            ?.catch(() => undefined)
      })
    },
    write: (path, contents) => {
      knownReads?.clear()
      stateCall.workspaceEmpty = false
      return current().write(nextCall(false), path, contents)
    },
    writeBytes: (path, data, append) => {
      knownReads?.clear()
      stateCall.workspaceEmpty = false
      return current().writeBytes(nextCall(false), path, data, append)
    },
  }
  return {
    cwd,
    workspace: () => host,
  }
}

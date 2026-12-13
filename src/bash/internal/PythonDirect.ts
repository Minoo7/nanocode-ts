import { resolvePath } from '../FileSystem.ts'
import type { Data, SciRequest, SciResult, Spawn, Vfs } from '../Python.ts'
import { pythonCommands } from './commands/python.ts'
import {
  CommandError,
  Input,
  LimitError,
  Output,
  type CommandContext,
  type Limits,
} from './Context.ts'
import * as Fs from './Fs.ts'
import { diffDirty, forward, pack, prepareWorkspace, unbase64, unpack } from './PythonBridge.ts'

const safeGlobalFetch: typeof fetch = (input, init) => globalThis.fetch(input, init)

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function run(
  request: SciRequest,
  options: {
    data: Data
    maxConcurrency?: number | undefined
    maxMemoryBytes?: number | undefined
    maxRetainBytes?: number | undefined
    module: WebAssembly.Module | (() => Promise<WebAssembly.Module>)
    spawn?: Spawn | undefined
    vfs?: Vfs | undefined
  },
  signal?: AbortSignal,
): Promise<SciResult> {
  const prepared = prepareWorkspace(request, options)
  const limits: Limits = {
    maxBufferLength: 16_000_000,
    maxCallDepth: 1000,
    maxCommands: 1_000_000,
    maxFileOperations: 1_000_000,
    maxLoopIterations: 1_000_000,
    maxMemoryBytes: prepared.memoryLimit,
    maxOutputLength: 1_000_000,
    timeoutMs: request.timeMs,
  }
  const subprocess =
    options.spawn && prepared.seen && prepared.subLog
      ? forward(
          options.spawn,
          prepared.mute,
          prepared.seen,
          prepared.given,
          prepared.subLog,
          prepared.unfetched,
        )
      : undefined
  const handlers = pythonCommands(
    {
      ...(request.cpuMs === undefined ? {} : { cpuMs: request.cpuMs }),
      data: options.data,
      maxConcurrency: options.maxConcurrency ?? 1,
      maxRetainBytes: options.maxRetainBytes ?? 40 * 1024 * 1024,
      module: options.module,
      ...(request.stepsPerMs === undefined ? {} : { stepsPerMs: request.stepsPerMs }),
      ...(subprocess ? { subprocess } : {}),
    },
    undefined,
    subprocess ? { has: () => true, run: subprocess } : undefined,
  )
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) controller.abort(signal.reason)
  else signal?.addEventListener('abort', onAbort, { once: true })
  const timer =
    request.timeMs > 0
      ? setTimeout(() => controller.abort('execution timed out'), request.timeMs)
      : undefined
  const env: Record<string, string> = {
    HOME: '/home/user',
    LANG: 'C.UTF-8',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    SHELL: '/bin/bash',
    TMPDIR: '/tmp',
    USER: 'user',
    ...request.env,
  }
  const stdout = new Output(limits.maxOutputLength, false)
  const stderr = new Output(limits.maxOutputLength, false)
  const stdin = new Input(Fs.decode(request.stdin))
  const ctx: CommandContext = {
    args: [...request.argv],
    cwd: request.cwd,
    env,
    exec: async (script, input) => {
      if (!subprocess) return { status: 127, stdout: '' }
      const ran = await subprocess({
        cwd: request.cwd,
        env,
        fs: prepared.runtimeFs,
        script,
        signal: controller.signal,
        stdin: Fs.encode(input ?? ''),
      })
      return { status: ran.status, stdout: Fs.decode(ran.stdout) }
    },
    fetch: safeGlobalFetch,
    fs: prepared.runtimeFs,
    limits,
    name: 'python3',
    resolve: (path) => resolvePath(request.cwd, path),
    run: async () => 127,
    signal: controller.signal,
    sleep: (ms) => abortableSleep(ms, controller.signal),
    stderr,
    stdin,
    stdout,
    umask: 0o022,
  }
  let status = 0
  try {
    const code = await handlers.python3!(ctx)
    status = typeof code === 'number' ? code : 0
  } catch (error) {
    if (error instanceof CommandError || error instanceof LimitError) {
      stderr.write(error.message + '\n')
      status = error.status
    } else if (controller.signal.aborted) {
      const reason = controller.signal.reason
      stderr.write(
        (reason instanceof Error
          ? reason.message
          : typeof reason === 'string'
            ? reason
            : 'execution aborted') + '\n',
      )
      status = 124
    } else {
      throw error
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  const { deleted, ...changed } = diffDirty(prepared.fs, prepared.given, prepared.runLog, false)
  return {
    kind: 'exited',
    status,
    stdout: stdout.text(),
    stderr: stderr.text(),
    truncated: stdout.truncated || stderr.truncated,
    ...changed,
    deleted,
  }
}

export async function serve(
  request: Request,
  options: {
    data: Data
    maxConcurrency?: number | undefined
    maxMemoryBytes?: number | undefined
    maxRetainBytes?: number | undefined
    module: WebAssembly.Module | (() => Promise<WebAssembly.Module>)
  },
): Promise<Response> {
  if (request.method !== 'POST') return new Response('POST a python-sci request', { status: 405 })
  const { files, header, stdin } = unpack<Omit<SciRequest, 'files' | 'stdin'> & { stdin?: string }>(
    new Uint8Array(await request.arrayBuffer()),
  )
  const ran = await run(
    { ...header, files, stdin: stdin ?? unbase64(header.stdin ?? '') },
    options,
    request.signal,
  )
  const { files: written, ...rest } = ran
  return new Response(pack(rest, written) as BodyInit, {
    headers: { 'content-type': 'application/octet-stream' },
  })
}

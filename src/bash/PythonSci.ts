import * as Bash from './Bash.ts'
import * as Fs from './internal/Fs.ts'
import {
  diffDirty,
  forward,
  pack,
  prepareWorkspace,
  unbase64,
  unpack,
} from './internal/PythonBridge.ts'
import * as Node from './Node.ts'
import type { Data, Sci, SciRequest, SciResult, Spawn, Vfs } from './Python.ts'

export { pack, unpack }

type Fetcher = { fetch(input: string, init?: RequestInit): Promise<Response> }

const safeGlobalFetch: typeof fetch = (input, init) => globalThis.fetch(input, init)

export function remote(target: Fetcher, options: { url?: string } = {}): Sci {
  return {
    async run(request, signal) {
      const { files, stdin, ...rest } = request
      const response = await target.fetch(options.url ?? 'https://python-sci/run', {
        method: 'POST',
        body: pack(rest, files, stdin) as BodyInit,
        headers: { 'content-type': 'application/octet-stream' },
        signal,
      })
      if (!response.ok)
        throw new Error(
          'python-sci answered ' + response.status + ': ' + (await response.text()).slice(0, 200),
        )
      const { header, files: written } = unpack<Omit<SciResult, 'files'>>(
        new Uint8Array(await response.arrayBuffer()),
      )
      return { ...header, files: written }
    },
  }
}

export type Service = {
  cancel?(runId: string): Promise<void>
  run(request: SciRequest, spawn?: Spawn, vfs?: Vfs): Promise<SciResult>
}

let rpcRunSeq = 0

export function rpc(target: Service, options?: { demandPaged?: boolean | undefined }): Sci {
  const demandPaged = options?.demandPaged ?? target.run.length >= 3
  return {
    ...(demandPaged ? { demandPaged: true } : {}),
    run(request, signal, spawn, vfs) {
      const runId = signal ? 'py-' + ++rpcRunSeq : undefined
      const payload = runId ? { ...request, runId } : request
      const ran = target.run(payload, spawn, vfs)
      if (!signal) return ran
      return new Promise<SciResult>((resolve, reject) => {
        const abort = () => {
          if (runId) void target.cancel?.(runId)?.catch(() => undefined)
          reject(signal.reason ?? new Error('python-sci: cancelled'))
        }
        if (signal.aborted) return abort()
        signal.addEventListener('abort', abort, { once: true })
        ran.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      })
    },
  }
}

function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'"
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
  const shell = await Bash.create({
    commands: Node.commands({ fetch: safeGlobalFetch }),
    fs: prepared.runtimeFs,
    cwd: request.cwd,
    env: request.env,
    fetch: safeGlobalFetch,
    limits: { timeoutMs: request.timeMs, maxMemoryBytes: prepared.memoryLimit },
    python: {
      ...(request.cpuMs === undefined ? {} : { cpuMs: request.cpuMs }),
      data: options.data,
      maxConcurrency: options.maxConcurrency ?? 1,
      maxRetainBytes: options.maxRetainBytes ?? 40 * 1024 * 1024,
      module: options.module,
      ...(request.stepsPerMs === undefined ? {} : { stepsPerMs: request.stepsPerMs }),
      ...(options.spawn && prepared.seen && prepared.subLog
        ? {
            subprocess: forward(
              options.spawn,
              prepared.mute,
              prepared.seen,
              prepared.given,
              prepared.subLog,
              prepared.unfetched,
            ),
          }
        : {}),
    },
  })
  const result = await shell.exec(['python3', ...request.argv].map(quote).join(' '), {
    cwd: request.cwd,
    env: request.env,
    stdin: Fs.decode(request.stdin),
    timeoutMs: request.timeMs,
    ...(signal ? { signal } : {}),
  })
  const { deleted, ...changed } = diffDirty(prepared.fs, prepared.given, prepared.runLog, false)
  return {
    kind: 'exited',
    status: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: result.truncated,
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

export function assets(
  binding: Fetcher,
  names: readonly string[] = ['python.data.0', 'python.data.1'],
): () => Promise<Uint8Array> {
  let pending: Promise<Uint8Array> | undefined
  return () =>
    (pending ??= Promise.all(
      names.map(async (name) => {
        const response = await binding.fetch('https://assets.invalid/' + name)
        if (!response.ok) throw new Error('ASSETS answered ' + response.status + ' for ' + name)
        return new Uint8Array(await response.arrayBuffer())
      }),
    )
      .then((parts) => {
        if (parts.length === 1) return parts[0]!
        let total = 0
        for (const part of parts) total += part.length
        const joined = new Uint8Array(total)
        let at = 0
        for (const part of parts) {
          joined.set(part, at)
          at += part.length
        }
        return joined
      })
      .catch((error: unknown) => {
        pending = undefined
        throw error
      }))
}

export function local(paths: { module?: string | URL; data?: string | URL } = {}): {
  module: () => Promise<WebAssembly.Module>
  data: () => Promise<Uint8Array>
} {
  const node = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
  const fs = node?.getBuiltinModule?.('node:fs') as
    | { promises: { readFile(path: string | URL): Promise<Uint8Array> } }
    | undefined
  const meta = import.meta as { resolve?: (specifier: string) => string; url?: string }
  const packaged = (name: string): URL =>
    meta.resolve
      ? new URL(meta.resolve('nanocode-ts-polars/' + name))
      : new URL('../polars/' + name, meta.url ?? 'file:///')
  const read = (path: string | URL) => {
    if (!fs)
      throw new Error('PythonSci.local needs node:fs; pass Python sci module and data instead')
    return fs.promises.readFile(path)
  }
  let module: Promise<WebAssembly.Module> | undefined
  let data: Promise<Uint8Array> | undefined
  return {
    data: () =>
      (data ??= read(paths.data ?? packaged('python.data')).catch((error: unknown) => {
        data = undefined
        throw error
      })),
    module: () =>
      (module ??= read(paths.module ?? packaged('python.wasm'))
        .then((bytes) =>
          (
            WebAssembly as unknown as { compile(bytes: Uint8Array): Promise<WebAssembly.Module> }
          ).compile(bytes),
        )
        .catch((error: unknown) => {
          module = undefined
          throw error
        })),
  }
}

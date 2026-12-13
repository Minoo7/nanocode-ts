import { RpcTarget } from 'cloudflare:workers'
import type * as HostCells from '../HostCells.ts'

export type Bridge = {
  alias(name: string, args: readonly unknown[]): Promise<RpcResult>
  bash(command: string, settings: Record<string, unknown>): Promise<RpcResult>
  bashAppendFile(name: unknown, content: unknown): Promise<RpcResult>
  bashReadFile(name: unknown, encoding?: string | null): Promise<RpcResult>
  bashWriteFile(name: unknown, content: unknown): Promise<RpcResult>
  copy(from: unknown, to: unknown): Promise<RpcResult>
  fetch(url: string, init?: SerializedFetchInit): Promise<Response>
  image(value: unknown, detail?: string): Promise<void>
  load(key: string): Promise<string | undefined>
  notify(value: string): Promise<void>
  store(key: string, encoded: string): Promise<void>
  text(line: string): Promise<void>
  tool(name: string, input: unknown): Promise<RpcResult>
  yieldControl(): Promise<void>
}

export type CellEntrypoint = {
  run(bridge: Bridge, meta: CellMeta): Promise<CellOutcome>
}

export type CellMeta = {
  allTools: readonly ToolSummary[]
  aliases: readonly string[]
  store: readonly (readonly [string, string])[]
  toolNames: readonly string[]
}

export type CellOutcome =
  | { error: SerializedError; exited: false; ok: false }
  | { exited: boolean; ok: true }

export type Env = {
  LOADER: WorkerLoader
}

export type RpcResult = { error: SerializedError; ok: false } | { ok: true; value: unknown }

export type SerializedError = {
  extra: Record<string, unknown>
  message: string
  name: string
  stack?: string | undefined
}

export type SerializedFetchInit = {
  body?: ArrayBuffer | string | null | undefined
  headers?: readonly (readonly [string, string])[] | undefined
  method?: string | undefined
  redirect?: RequestInit['redirect'] | undefined
}

export type ToolSummary = {
  description: string
  name: string
}

type BashGlobal = ((command: unknown, settings?: Record<string, unknown>) => Promise<unknown>) & {
  appendFile(name: unknown, content: unknown): Promise<unknown>
  readFile(name: unknown, encoding?: string | null): Promise<unknown>
  writeFile(name: unknown, content: unknown): Promise<unknown>
}

const defaultCompatibilityDate = '2026-10-16'

const entryModuleName = 'entry.js'

const cellModuleName = 'cell.js'

const standardGlobals = new Set([
  'ALL_TOOLS',
  'bash',
  'clearTimeout',
  'console',
  'copy',
  'exit',
  'fetch',
  'image',
  'load',
  'notify',
  'require',
  'setTimeout',
  'store',
  'text',
  'tools',
  'yield_control',
])

const orderedParameters = [
  'ALL_TOOLS',
  'bash',
  'clearTimeout',
  'console',
  'copy',
  'exit',
  'fetch',
  'image',
  'load',
  'notify',
  'require',
  'setTimeout',
  'store',
  'text',
  'tools',
  'yield_control',
] as const

const entryModuleSource = [
  "import { WorkerEntrypoint } from 'cloudflare:workers'",
  "import cell from './" + cellModuleName + "'",
  '',
  'const exitSentinel = Symbol("exit")',
  '',
  'function isError(value) {',
  '  return value instanceof Error || Object.prototype.toString.call(value) === "[object Error]"',
  '}',
  '',
  'function stringify(value) {',
  '  if (typeof value === "string") return value',
  '  if (value === null || typeof value !== "object") return String(value)',
  '  if (isError(value)) return String(value)',
  '  if (typeof value.output === "string" && typeof value.exit_code === "number")',
  '    return "exit_code: " + value.exit_code + (value.output ? "\\n" + value.output : "")',
  '  try {',
  '    return JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item + "n" : item)) ?? String(value)',
  '  } catch {',
  '    return String(value)',
  '  }',
  '}',
  '',
  'function quote(value) {',
  '  const text = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : (JSON.stringify(value) ?? "")',
  '  return /^[\\w@%+=:,./-]+$/.test(text) ? text : "\'" + text.replace(/\'/g, "\'\\\\\'\'") + "\'"',
  '}',
  '',
  'function serializeError(error) {',
  '  if (isError(error)) {',
  '    const extra = {}',
  '    for (const key of Object.keys(error)) {',
  '      if (key === "message" || key === "name" || key === "stack") continue',
  '      try { extra[key] = structuredClone(error[key]) } catch {}',
  '    }',
  '    return { extra, message: error.message, name: error.name || "Error", stack: typeof error.stack === "string" ? error.stack : undefined }',
  '  }',
  '  return { extra: {}, message: stringify(error), name: "Error", stack: undefined }',
  '}',
  '',
  'function restoreError(payload) {',
  '  const error = new Error(payload.message)',
  '  if (payload.name) error.name = payload.name',
  '  if (typeof payload.stack === "string") error.stack = payload.stack',
  '  if (payload.extra && typeof payload.extra === "object") Object.assign(error, payload.extra)',
  '  return error',
  '}',
  '',
  'async function unwrap(promise) {',
  '  const result = await promise',
  '  if (result.ok) return result.value',
  '  throw restoreError(result.error)',
  '}',
  '',
  'async function serializeFetch(input, init) {',
  '  const isReq = input instanceof Request',
  '  const url = isReq ? input.url : String(input)',
  '  const method = init?.method ?? (isReq ? input.method : undefined)',
  '  const redirect = init?.redirect ?? (isReq ? input.redirect : undefined)',
  '  const rawHeaders = init?.headers ?? (isReq ? input.headers : undefined)',
  '  const headers = rawHeaders ? [...new Headers(rawHeaders).entries()] : undefined',
  '  const body = await (async () => {',
  '    if (init && "body" in init) {',
  '      const value = init.body',
  '      if (value === null || value === undefined || typeof value === "string") return value',
  '      if (value instanceof ArrayBuffer) return value',
  '      if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)',
  '      return new Response(value).arrayBuffer()',
  '    }',
  '    if (isReq && input.body !== null) return input.arrayBuffer()',
  '    return undefined',
  '  })()',
  '  return { init: { ...(body !== undefined ? { body } : {}), ...(headers !== undefined ? { headers } : {}), ...(method !== undefined ? { method } : {}), ...(redirect !== undefined ? { redirect } : {}) }, url }',
  '}',
  '',
  'export default class CellWorker extends WorkerEntrypoint {',
  '  async run(bridge, meta) {',
  '    const timers = new Set()',
  '    const localStore = new Map(meta.store)',
  '    const declared = new Set(meta.toolNames)',
  '    let chain = Promise.resolve()',
  '    let chainError = null',
  '    const enqueue = (task) => {',
  '      chain = chain.then(task).catch((error) => {',
  '        if (chainError === null) chainError = error',
  '      })',
  '    }',
  '    const flush = async () => {',
  '      await chain',
  '      if (chainError !== null) {',
  '        const error = chainError',
  '        chainError = null',
  '        throw error',
  '      }',
  '    }',
  '    const text = (value) => {',
  '      const line = stringify(value)',
  '      enqueue(() => bridge.text(line))',
  '    }',
  '    const tools = new Proxy(Object.create(null), {',
  '      get(target, name) {',
  '        if (typeof name !== "string" || name === "then") return undefined',
  '        if (name in target) return target[name]',
  '        const fn = (input) => unwrap(bridge.tool(name, input === undefined ? {} : input))',
  '        target[name] = fn',
  '        return fn',
  '      },',
  '      getOwnPropertyDescriptor(_, name) {',
  '        if (typeof name !== "string" || !declared.has(name)) return undefined',
  '        return { configurable: true, enumerable: true, value: tools[name] }',
  '      },',
  '      has(_, name) {',
  '        return typeof name === "string" && declared.has(name)',
  '      },',
  '      ownKeys() {',
  '        return [...meta.toolNames]',
  '      },',
  '    })',
  '    const bash = (script, ...values) => {',
  '      if (Array.isArray(script) && Array.isArray(script.raw)) {',
  '        const command = script.raw.reduce((out, part, index) => out + part + (index < values.length ? (Array.isArray(values[index]) ? values[index].map(quote).join(" ") : quote(values[index])) : ""), "")',
  '        return unwrap(bridge.bash(command, {}))',
  '      }',
  '      if (typeof script === "string") return unwrap(bridge.bash(script, values[0] ?? {}))',
  '      const settings = script ?? {}',
  '      const command = settings.command ?? settings.cmd ?? settings.script',
  '      if (typeof command !== "string") throw new TypeError("bash expects a command string, a tagged template or { command, cwd?, stdin?, env?, timeout? }")',
  '      return unwrap(bridge.bash(command, settings))',
  '    }',
  '    bash.appendFile = (name, content) => unwrap(bridge.bashAppendFile(name, content))',
  '    bash.readFile = (name, encoding) => unwrap(bridge.bashReadFile(name, encoding))',
  '    bash.writeFile = (name, content) => unwrap(bridge.bashWriteFile(name, content))',
  '    const allTools = Object.freeze(meta.allTools.map((tool) => Object.freeze({ description: tool.description, name: tool.name })))',
  '    const clearTimer = (timer) => {',
  '      timers.delete(timer)',
  '      globalThis.clearTimeout(timer)',
  '    }',
  '    const consoleBridge = {',
  '      error: (...values) => text(values.map(stringify).join(" ")),',
  '      info: (...values) => text(values.map(stringify).join(" ")),',
  '      log: (...values) => text(values.map(stringify).join(" ")),',
  '      warn: (...values) => text(values.map(stringify).join(" ")),',
  '    }',
  '    const copy = (from, to) => unwrap(bridge.copy(from, to))',
  '    const exit = () => { throw exitSentinel }',
  '    const fetchBridge = async (input, init) => {',
  '      const req = await serializeFetch(input, init)',
  '      return bridge.fetch(req.url, req.init)',
  '    }',
  '    const image = (value, detail) => {',
  '      enqueue(() => bridge.image(value, detail))',
  '    }',
  '    const load = (key) => {',
  '      const encoded = localStore.get(String(key))',
  '      return encoded === undefined ? undefined : JSON.parse(encoded)',
  '    }',
  '    const notify = (value) => {',
  '      const notification = stringify(value)',
  '      if (!notification.trim()) throw new TypeError("notify expects non-empty text")',
  '      enqueue(() => bridge.notify(notification))',
  '    }',
  '    const requireBridge = (name) => {',
  '      throw new Error("require(" + JSON.stringify(name) + ") is not available: cells cannot load modules")',
  '    }',
  '    const setTimer = (callback, delay, ...args) => {',
  '      if (typeof callback !== "function") throw new TypeError("setTimeout expects a function callback")',
  '      const timer = globalThis.setTimeout(() => {',
  '        timers.delete(timer)',
  '        callback(...args)',
  '      }, delay)',
  '      timers.add(timer)',
  '      return timer',
  '    }',
  '    const store = (key, value) => {',
  '      const encoded = JSON.stringify(value)',
  '      if (encoded === undefined) throw new TypeError("Unable to store " + JSON.stringify(String(key)) + ". Only plain serializable objects can be stored.")',
  '      const name = String(key)',
  '      localStore.set(name, encoded)',
  '      enqueue(() => bridge.store(name, encoded))',
  '    }',
  '    const yieldControl = () => {',
  '      enqueue(() => bridge.yieldControl())',
  '    }',
  '    const aliasArgs = meta.aliases.map((name) => (...args) => unwrap(bridge.alias(name, args)))',
  '    try {',
  '      await cell(',
  '        allTools,',
  '        bash,',
  '        clearTimer,',
  '        consoleBridge,',
  '        copy,',
  '        exit,',
  '        fetchBridge,',
  '        image,',
  '        load,',
  '        notify,',
  '        requireBridge,',
  '        setTimer,',
  '        store,',
  '        text,',
  '        tools,',
  '        yieldControl,',
  '        ...aliasArgs,',
  '      )',
  '      await flush()',
  '      return { exited: false, ok: true }',
  '    } catch (error) {',
  '      if (error === exitSentinel) {',
  '        await flush()',
  '        return { exited: true, ok: true }',
  '      }',
  '      await chain',
  '      return { error: serializeError(error), exited: false, ok: false }',
  '    } finally {',
  '      for (const timer of timers) globalThis.clearTimeout(timer)',
  '      timers.clear()',
  '    }',
  '  }',
  '}',
].join('\n')

class HostBridge extends RpcTarget implements Bridge {
  readonly #globals: Readonly<Record<string, unknown>>
  readonly #knownKeys: Set<string>

  constructor(globals: Readonly<Record<string, unknown>>, knownKeys: Set<string>) {
    super()
    this.#globals = globals
    this.#knownKeys = knownKeys
  }

  async alias(name: string, args: readonly unknown[]): Promise<RpcResult> {
    const fn = this.#globals[name]
    if (typeof fn !== 'function')
      return { error: serializeError(new Error('unknown alias: ' + name)), ok: false }

    return settle(() => (fn as (...values: unknown[]) => unknown)(...args))
  }

  async bash(command: string, settings: Record<string, unknown>): Promise<RpcResult> {
    const bash = this.#globals.bash as BashGlobal | undefined
    if (typeof bash !== 'function')
      return { error: serializeError(new Error('bash needs a workspace on this host')), ok: false }

    return settle(() => bash(command, settings))
  }

  async bashAppendFile(name: unknown, content: unknown): Promise<RpcResult> {
    const bash = this.#globals.bash as BashGlobal | undefined
    if (!bash)
      return { error: serializeError(new Error('bash needs a workspace on this host')), ok: false }

    return settle(() => bash.appendFile(name, content))
  }

  async bashReadFile(name: unknown, encoding?: string | null): Promise<RpcResult> {
    const bash = this.#globals.bash as BashGlobal | undefined
    if (!bash)
      return { error: serializeError(new Error('bash needs a workspace on this host')), ok: false }

    return settle(() => bash.readFile(name, encoding))
  }

  async bashWriteFile(name: unknown, content: unknown): Promise<RpcResult> {
    const bash = this.#globals.bash as BashGlobal | undefined
    if (!bash)
      return { error: serializeError(new Error('bash needs a workspace on this host')), ok: false }

    return settle(() => bash.writeFile(name, content))
  }

  async copy(from: unknown, to: unknown): Promise<RpcResult> {
    const fn = this.#globals.copy
    if (typeof fn !== 'function')
      return { error: serializeError(new Error('copy is not available on this host')), ok: false }

    return settle(() => (fn as (source: unknown, destination: unknown) => unknown)(from, to))
  }

  async fetch(url: string, init?: SerializedFetchInit): Promise<Response> {
    const fn = this.#globals.fetch
    const requestInit: RequestInit = {
      ...(init?.body !== undefined ? { body: init.body } : {}),
      ...(init?.headers !== undefined
        ? { headers: init.headers.map((entry) => [entry[0], entry[1]] as [string, string]) }
        : {}),
      ...(init?.method !== undefined ? { method: init.method } : {}),
      ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
    }
    if (typeof fn === 'function')
      return (fn as (input: string, init?: RequestInit) => Promise<Response>)(url, requestInit)

    return globalThis.fetch(url, requestInit)
  }

  async image(value: unknown, detail?: string): Promise<void> {
    const fn = this.#globals.image
    if (typeof fn === 'function') (fn as (item: unknown, mode?: string) => void)(value, detail)
  }

  async load(key: string): Promise<string | undefined> {
    const fn = this.#globals.load
    if (typeof fn !== 'function') return undefined

    const value = (fn as (name: string) => unknown)(key)
    return value === undefined ? undefined : JSON.stringify(value)
  }

  async notify(value: string): Promise<void> {
    const fn = this.#globals.notify
    if (typeof fn === 'function') (fn as (message: string) => void)(value)
  }

  async store(key: string, encoded: string): Promise<void> {
    const fn = this.#globals.store
    this.#knownKeys.add(key)
    if (typeof fn === 'function')
      (fn as (name: string, value: unknown) => void)(key, JSON.parse(encoded))
  }

  async text(line: string): Promise<void> {
    const fn = this.#globals.text
    if (typeof fn === 'function') (fn as (value: string) => void)(line)
  }

  async tool(name: string, input: unknown): Promise<RpcResult> {
    const tools = this.#globals.tools as Record<string, unknown> | undefined
    const fn = tools?.[name]
    if (typeof fn !== 'function')
      return { error: serializeError(new Error('tool not available: ' + name)), ok: false }

    return settle(() => (fn as (argument: unknown) => unknown)(input))
  }

  async yieldControl(): Promise<void> {
    const fn = this.#globals.yield_control
    if (typeof fn === 'function') (fn as () => void)()
  }
}

export function create(options: create.Options): HostCells.Evaluate {
  const compatibilityDate = options.compatibilityDate ?? defaultCompatibilityDate
  const compatibilityFlags = options.compatibilityFlags
    ? [...options.compatibilityFlags]
    : undefined
  const knownKeys = new Set<string>()
  const limits = options.limits
  const loader = options.loader

  return async (source, globals) => {
    const aliases = Object.keys(globals)
      .filter((name) => !standardGlobals.has(name) && typeof globals[name] === 'function')
      .sort()
    const allTools = Array.isArray(globals.ALL_TOOLS)
      ? (globals.ALL_TOOLS as readonly ToolSummary[]).map((tool) => ({
          description: tool.description,
          name: tool.name,
        }))
      : []
    const toolNames =
      globals.tools !== null && typeof globals.tools === 'object'
        ? Object.keys(globals.tools as Record<string, unknown>)
        : []
    const loadFn =
      typeof globals.load === 'function' ? (globals.load as (key: string) => unknown) : undefined
    const initialStore: [string, string][] = []
    if (loadFn) {
      for (const key of knownKeys) {
        const value = loadFn(key)
        if (value === undefined) continue

        const encoded = JSON.stringify(value)
        if (encoded !== undefined) initialStore.push([key, encoded])
      }
    }

    const id = options.id ? options.id(source) : 'nanocode-cell-' + crypto.randomUUID()
    const cellSource = buildCellModule(source, aliases)
    const stub = loader.get(id, () => ({
      compatibilityDate,
      ...(compatibilityFlags !== undefined ? { compatibilityFlags } : {}),
      globalOutbound: null,
      ...(limits !== undefined ? { limits } : {}),
      mainModule: entryModuleName,
      modules: {
        [cellModuleName]: cellSource,
        [entryModuleName]: entryModuleSource,
      },
    }))
    const entrypoint = stub.getEntrypoint() as unknown as CellEntrypoint
    const bridge = new HostBridge(globals, knownKeys)
    const outcome = await entrypoint.run(bridge, {
      aliases,
      allTools,
      store: initialStore,
      toolNames,
    })

    if (!outcome.ok) throw restoreError(outcome.error)
    return undefined
  }
}

export declare namespace create {
  type Options = {
    compatibilityDate?: string | undefined
    compatibilityFlags?: readonly string[] | undefined
    id?: ((source: string) => string) | undefined
    limits?: WorkerLoaderWorkerCode['limits'] | undefined
    loader: WorkerLoader
  }
}

function buildCellModule(source: string, aliases: readonly string[]): string {
  const parameters = [...orderedParameters, ...aliases].join(', ')
  return 'export default async function (' + parameters + ') {\n"use strict";\n' + source + '\n}\n'
}

function restoreError(payload: SerializedError): Error {
  const error = new Error(payload.message)
  if (payload.name) error.name = payload.name
  if (typeof payload.stack === 'string') error.stack = payload.stack
  for (const key of Object.keys(payload.extra)) Object.assign(error, { [key]: payload.extra[key] })
  return error
}

function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    const extra: Record<string, unknown> = {}
    for (const key of Object.keys(error)) {
      if (key === 'message' || key === 'name' || key === 'stack') continue

      try {
        extra[key] = structuredClone((error as unknown as Record<string, unknown>)[key])
      } catch {}
    }
    return {
      extra,
      message: error.message,
      name: error.name || 'Error',
      ...(typeof error.stack === 'string' ? { stack: error.stack } : {}),
    }
  }
  return {
    extra: {},
    message: typeof error === 'string' ? error : String(error),
    name: 'Error',
  }
}

async function settle(fn: () => unknown): Promise<RpcResult> {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { error: serializeError(error), ok: false }
  }
}

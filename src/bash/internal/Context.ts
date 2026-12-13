import type { FileSystem } from '../FileSystem.ts'
import { rejoin } from './Fs.ts'

export type Limits = {
  maxBufferLength: number
  maxCallDepth: number
  maxCommands: number
  maxFileOperations: number
  maxLoopIterations: number
  maxMemoryBytes: number
  maxOutputLength: number
  timeoutMs: number
}

export class LimitError extends Error {
  readonly status: number
  constructor(message: string, status = 126) {
    super(message)
    this.status = status
  }
}

export class MachineError extends LimitError {
  constructor(message: string) {
    super(message, 127)
  }
}

export function unanswered(what: string): string {
  return what + ": (this simulated shell has no answer for this machine's " + what + ')'
}

export function megabytes(bytes: number): string {
  return (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0) + ' MB'
}

export function budget(limits: Limits, bytes: number, what: string) {
  if (bytes > limits.maxMemoryBytes)
    throw new LimitError(
      what +
        ' needs about ' +
        megabytes(bytes) +
        ", which exceeds this host's memory budget of " +
        megabytes(limits.maxMemoryBytes),
    )
}

export function flatten(text: string): string {
  if (text.length > 256) text.charCodeAt(text.length >> 1)
  return text
}

export class CommandError extends Error {
  override readonly name = 'Command.CommandError'
  readonly status: number
  constructor(message: string, status = 1) {
    super(message)
    this.status = status
  }
}

export class PipeError extends Error {
  override readonly name = 'Command.PipeError'
  constructor() {
    super('Broken pipe')
  }
}

const PIPE_HIGH = 1 << 20
const SPILL = 1 << 20
const PIPE_TAKE = 1 << 16
const WHOLE_INPUT = 16
const PIPE_SLICE = 1 << 20

export class Pipe {
  #chunks: string[] = []
  size = 0
  ended = false
  closed = false
  readonly limit: number
  readonly memory: number
  readonly signal: AbortSignal | undefined
  #pull: (() => Promise<void>) | undefined
  #reader: (() => void) | undefined
  #writer: (() => void) | undefined

  constructor(limit: number, signal?: AbortSignal, memory = Infinity, pull?: () => Promise<void>) {
    this.limit = limit
    this.memory = memory
    this.signal = signal
    this.#pull = pull
    signal?.addEventListener('abort', () => this.#wake(), { once: true })
  }

  #wake() {
    const reader = this.#reader
    const writer = this.#writer
    this.#reader = this.#writer = undefined
    reader?.()
    writer?.()
  }

  #abort() {
    if (this.signal?.aborted)
      throw new LimitError(
        typeof this.signal.reason === 'string' ? this.signal.reason : 'execution aborted',
        124,
      )
  }

  push(text: string) {
    if (this.closed) throw new PipeError()
    flatten(text)
    if (this.size > 0 && this.size + text.length > this.limit)
      throw new LimitError('pipe buffer exceeded ' + this.limit + ' characters')
    this.#chunks.push(text)
    this.size += text.length
    const reader = this.#reader
    this.#reader = undefined
    reader?.()
  }

  async take(): Promise<string | null> {
    while (!this.#chunks.length) {
      if (this.ended || this.closed) return null
      this.#abort()
      if (this.#pull) await this.#pull()
      else await new Promise<void>((resolve) => (this.#reader = resolve))
    }
    const chunks = this.#chunks
    const head = chunks[0]!
    if (head.length > PIPE_SLICE) {
      let cut = PIPE_SLICE
      const code = head.charCodeAt(cut - 1)
      if (code >= 0xd800 && code <= 0xdbff) cut++
      chunks[0] = head.slice(cut)
      this.size -= cut
      if (this.size <= PIPE_HIGH) {
        const writer = this.#writer
        this.#writer = undefined
        writer?.()
      }
      return head.slice(0, cut)
    }
    let end = 0
    let length = 0
    while (end < chunks.length && length < PIPE_TAKE) length += chunks[end++]!.length
    const text = end === 1 ? chunks[0]! : chunks.slice(0, end).join('')
    if (end === chunks.length) this.#chunks = []
    else this.#chunks = chunks.slice(end)
    this.size -= length
    if (this.size <= PIPE_HIGH) {
      const writer = this.#writer
      this.#writer = undefined
      writer?.()
    }
    return text
  }

  async wait(strict: boolean) {
    while (this.size > PIPE_HIGH && !this.closed) {
      this.#abort()
      await new Promise<void>((resolve) => (this.#writer = resolve))
    }
    if (strict && this.closed) throw new PipeError()
  }

  end() {
    this.ended = true
    this.#wake()
  }

  close() {
    this.closed = true
    this.#chunks = []
    this.size = 0
    this.#wake()
  }
}

export class Output {
  #chunks: string[] = []
  length = 0
  truncated = false
  readonly limit: number
  readonly strict: boolean
  readonly discard: boolean
  #pipe: Pipe | undefined
  #spill: ((text: string) => Promise<void>) | undefined
  #pending: Promise<void> | undefined
  #peer: Output | undefined
  #failure: unknown
  #piped = false
  #broken = false

  constructor(limit: number, strict = true, discard = false) {
    this.limit = limit
    this.strict = strict
    this.discard = discard
  }

  static pipe(pipe: Pipe): Output {
    const out = new Output(pipe.limit)
    out.#pipe = pipe
    return out
  }

  static spill(limit: number, spill: (text: string) => Promise<void>, piped = false): Output {
    const out = new Output(limit)
    out.#spill = spill
    out.#piped = piped
    return out
  }

  static pair(stdout: Output, stderr: Output) {
    stdout.#peer = stderr
    stderr.#peer = stdout
  }

  get piped(): boolean {
    return this.#pipe !== undefined || this.#piped
  }

  get closed(): boolean {
    return this.#pipe?.closed ?? this.#broken
  }

  get bounded(): boolean {
    return !this.#pipe && !this.#spill && !this.discard
  }

  get backlog(): boolean {
    return this.#pipe ? this.#pipe.size > PIPE_HIGH : this.#pending !== undefined
  }

  write(text: string) {
    if (!text || this.discard) return
    if (this.#pipe) {
      this.#pipe.push(text)
      return
    }
    if (this.length + text.length > this.limit) {
      if (this.strict) throw new LimitError('output exceeded ' + this.limit + ' characters')
      text = text.slice(0, this.limit - this.length)
      this.truncated = true
      if (!text) return
    }
    if (this.#peer?.length) this.#peer.#flush(true)
    this.#chunks.push(flatten(text))
    this.length += text.length
    if (this.#spill && this.length >= SPILL) this.#flush(false)
  }

  #flush(all: boolean) {
    let text = this.#chunks.length === 1 ? this.#chunks[0]! : this.#chunks.join('')
    let keep = ''
    const last = text.charCodeAt(text.length - 1)
    if (!all && last >= 0xd800 && last <= 0xdbff) {
      keep = text.slice(-1)
      text = text.slice(0, -1)
    }
    this.#chunks = keep ? [keep] : []
    this.length = keep.length
    if (!text) return
    const spill = this.#spill!
    const before = this.#peer ? Promise.all([this.#pending, this.#peer.#pending]) : this.#pending
    const pending: Promise<void> = (before ?? Promise.resolve())
      .then(() => spill(text))
      .catch((error) => {
        if (error instanceof PipeError) this.#broken = true
        this.#failure ??= error
      })
      .then(() => {
        if (this.#pending === pending) this.#pending = undefined
      })
    this.#pending = pending
  }

  async drain() {
    if (this.#pipe) return this.#pipe.wait(true)
    await this.#settled()
  }

  async settle() {
    if (this.#pipe) return this.#pipe.wait(false)
    if (this.#spill && this.length) this.#flush(true)
    await this.#settled()
  }

  async #settled() {
    if (this.#pending) await this.#pending
    if (this.#failure === undefined) return
    const failure = this.#failure
    this.#failure = undefined
    throw failure
  }

  text(): string {
    if (this.#chunks.length > 1) this.#chunks = [this.#chunks.join('')]
    return rejoin(this.#chunks[0] ?? '')
  }
}

export class Input {
  #text: string
  #pos = 0
  #scan = 0
  #pipe: Pipe | undefined
  #done = true
  #attached: boolean

  constructor(text?: string) {
    this.#text = text ?? ''
    this.#attached = text !== undefined
  }

  static pipe(pipe: Pipe): Input {
    const input = new Input()
    input.#pipe = pipe
    input.#done = false
    input.#attached = true
    return input
  }

  static machine(): Input {
    const input = new Input()
    input.#machine = true
    return input
  }

  #machine = false

  #check() {
    if (this.#machine) throw new MachineError(unanswered('standard input'))
  }

  get ready(): boolean {
    return this.#done
  }

  get attached(): boolean {
    return this.#attached
  }

  #refuse(size: number): never {
    const pipe = this.#pipe!
    if (size > pipe.memory)
      throw new LimitError(
        'input of more than ' +
          megabytes(pipe.memory) +
          " exceeds this host's memory budget of " +
          megabytes(pipe.memory),
      )
    throw new LimitError('input exceeded ' + pipe.limit * WHOLE_INPUT + ' characters')
  }

  #pending(): never {
    throw new Error('stdin is an open pipe; read it with await stdin.text(), chunk() or readLine()')
  }

  async #more(): Promise<boolean> {
    if (this.#done) return false
    const chunk = await this.#pipe!.take()
    if (chunk === null) {
      this.#done = true
      return false
    }
    const rest = this.#text.length - this.#pos
    if (rest + chunk.length > Math.min(this.#pipe!.limit * WHOLE_INPUT, this.#pipe!.memory))
      this.#refuse(rest + chunk.length)
    this.#scan = Math.max(0, this.#scan - this.#pos)
    this.#text = rest ? this.#text.slice(this.#pos) + chunk : chunk
    this.#pos = 0
    return true
  }

  async fill() {
    this.#check()
    if (this.#done || !this.#pipe) return
    const pipe = this.#pipe
    const cap = Math.min(pipe.limit * WHOLE_INPUT, pipe.memory)
    const parts = [this.#pos ? this.#text.slice(this.#pos) : this.#text]
    let size = parts[0]!.length
    for (let chunk = await pipe.take(); chunk !== null; chunk = await pipe.take()) {
      size += chunk.length
      if (size > cap) this.#refuse(size)
      parts.push(chunk)
    }
    this.#done = true
    this.#text = rejoin(parts.join(''))
    this.#pos = this.#scan = 0
  }

  async text(): Promise<string> {
    this.#check()
    await this.fill()
    return this.read()
  }

  async chunk(): Promise<string | null> {
    this.#check()
    if (this.#pos >= this.#text.length && !(await this.#more())) return null
    const text = this.#pos ? this.#text.slice(this.#pos) : this.#text
    this.#text = ''
    this.#pos = this.#scan = 0
    return this.#pipe ? rejoin(text) : text
  }

  async readLine(delimiter = '\n'): Promise<{ text: string; complete: boolean } | null> {
    this.#check()
    const mark = delimiter === '' ? '\0' : delimiter
    for (;;) {
      const end = this.#text.indexOf(mark, Math.max(this.#pos, this.#scan))
      if (end >= 0) {
        const text = this.#text.slice(this.#pos, end)
        this.#pos = this.#scan = end + mark.length
        return { text: this.#pipe ? rejoin(text) : text, complete: true }
      }
      this.#scan = Math.max(this.#pos, this.#text.length - mark.length + 1)
      if (!(await this.#more())) break
    }
    if (this.#pos >= this.#text.length) return null
    const text = this.#text.slice(this.#pos)
    this.#text = ''
    this.#pos = this.#scan = 0
    return { text: this.#pipe ? rejoin(text) : text, complete: false }
  }

  async readChars(count: number): Promise<string> {
    this.#check()
    while (this.#text.length - this.#pos < count && (await this.#more()));
    return this.chars(count)
  }

  close() {
    this.#pipe?.close()
    if (!this.#done) {
      this.#done = true
      this.#text = ''
      this.#pos = 0
    }
  }

  read(): string {
    this.#check()
    if (!this.#done) this.#pending()
    const rest = this.#text.slice(this.#pos)
    this.#pos = this.#text.length
    return rest
  }

  line(delimiter = '\n'): { text: string; complete: boolean } | null {
    this.#check()
    if (!this.#done) this.#pending()
    if (this.#pos >= this.#text.length) return null
    const end =
      delimiter === ''
        ? this.#text.indexOf('\0', this.#pos)
        : this.#text.indexOf(delimiter, this.#pos)
    if (end < 0) return { text: this.read(), complete: false }
    const text = this.#text.slice(this.#pos, end)
    this.#pos = end + Math.max(1, delimiter.length)
    return { text, complete: true }
  }

  chars(count: number): string {
    this.#check()
    if (!this.#done && this.#text.length - this.#pos < count) this.#pending()
    const text = this.#text.slice(this.#pos, this.#pos + count)
    this.#pos += text.length
    return text
  }
}

export type Fd = { input?: Input; output?: Output; close?: () => void }

export type IO = { stdin: Input; stdout: Output; stderr: Output; fds?: Map<number, Fd> }

export type CommandContext = {
  args: string[]
  cwd: string
  env: Record<string, string>
  exec(script: string, stdin?: string): Promise<{ status: number; stdout: string }>
  fetch?: typeof fetch
  fs: FileSystem
  limits: Limits
  name: string
  resolve(path: string): string
  run(argv: string[], stdin?: string): Promise<number>
  signal: AbortSignal
  sleep(ms: number): Promise<void>
  stderr: Output
  stdin: Input
  stdout: Output
  umask: number
}

export type CommandHandler = (context: CommandContext) => Promise<number | void> | number | void

import * as Sql from '../Sql.ts'
import type * as Contracts from '../../Contracts.ts'
import * as Lease from './Lease.ts'

export type CommitOptions = {
  alarm_ms?: number | null | undefined
  bind?: Record<string, string> | undefined
  clear_cancelled?: string | undefined
  clear_pending_turn?: string | undefined
  session_id?: string | undefined
  set_metadata?: Record<string, string> | undefined
  turn_report?: { report: string; request_id: string; scope: string } | undefined
}

export type Host = Contracts.SqlHost & {
  commitNext(commit: CommitOptions): void
  readonly epoch: number
  flush(): Promise<void>
  readTemplateRows(digests: readonly Uint8Array[]): Promise<(Uint8Array | null)[]>
  readTemplateSync(digest: Uint8Array, length?: number): Uint8Array | null
  readonly sole_writer: true
  readonly templateCacheBytes: number
  readonly value_limit: number
  transaction(
    kind: Contracts.SqlKind,
    operation: string,
    statements: Contracts.Statement[],
    access?: Contracts.SqlAccess,
  ): Promise<Contracts.SqlValue[][][]>
}

export type Stub = {
  blobGet(request: Lease.get.Request): Promise<Lease.Deleted | Lease.get.ReturnType>
  blobPut(request: Lease.put.Request): Promise<Lease.Deleted | Lease.put.ReturnType>
  sqlRead?(request: Lease.read.Request): Promise<Lease.Deleted | Lease.read.ReturnType>
  sqlTransaction(
    request: Lease.transaction.Request,
  ): Promise<Lease.Deleted | Lease.transaction.ReturnType>
}

export function blobs(
  stub: Pick<Stub, 'blobGet' | 'blobPut'> | (() => Pick<Stub, 'blobGet' | 'blobPut'>),
  options: blobs.Options,
): Contracts.BlobHost {
  const current = typeof stub === 'function' ? stub : () => stub
  return {
    async get(key: string): Promise<Uint8Array | null> {
      const found = Lease.alive(await current().blobGet({ epoch: options.epoch, key }))
      if (found.kind === 'stale')
        throw new StaleLeaseError({
          current: found.epoch,
          deleted: found.deleted,
          epoch: options.epoch,
        })
      return found.bytes
    },
    async put(key: string, bytes: Uint8Array): Promise<void> {
      const stored = Lease.alive(await current().blobPut({ bytes, epoch: options.epoch, key }))
      if (stored.kind === 'stale')
        throw new StaleLeaseError({
          current: stored.epoch,
          deleted: stored.deleted,
          epoch: options.epoch,
        })
    },
  }
}

export declare namespace blobs {
  type Options = { epoch: number }
}

function rethrowSqlError(result: Lease.SqlError): never {
  if (
    result.name === 'Sql.TooLargeError' &&
    result.bytes !== undefined &&
    result.max !== undefined &&
    result.query !== undefined
  )
    throw new Sql.TooLargeError({ bytes: result.bytes, max: result.max, query: result.query })
  const error = new Error(result.message)
  error.name = result.name
  throw error
}

const hexTable = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, '0'))

function bytesHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i++) out += hexTable[bytes[i]!]!
  return out
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength)
  for (let i = 0; i < len; i++) {
    const diff = a[i]! - b[i]!
    if (diff !== 0) return diff
  }
  return a.byteLength - b.byteLength
}

function sqlBytes(value: Contracts.SqlValue | ArrayBufferView | undefined): Uint8Array | undefined {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  return undefined
}

function ownedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes as Uint8Array<ArrayBuffer>
  }
  return bytes.slice()
}

function templateSelectDigest(statement: Contracts.Statement): Uint8Array | undefined {
  if (statement.length !== 2) return undefined
  if (
    statement[0] !== 'SELECT body FROM mws_template WHERE digest = ?1' &&
    statement[0] !== 'SELECT body FROM mws_template WHERE digest = ?'
  ) {
    return undefined
  }
  return sqlBytes(statement[1])
}

function isTemplateBatchSelect(statement: Contracts.Statement): boolean {
  return (
    typeof statement[0] === 'string' &&
    statement[0].startsWith('SELECT digest, body FROM mws_template')
  )
}

type TemplateCacheEntry = {
  body: Uint8Array<ArrayBuffer>
  digest: Uint8Array<ArrayBuffer>
}

function createTemplateCache(limitBytes: number) {
  const entries = new Map<string, TemplateCacheEntry>()
  let totalBytes = 0

  const set = (digest: Uint8Array, body: Uint8Array, overwrite: boolean): void => {
    const key = bytesHex(digest)
    const existing = entries.get(key)
    if (existing && !overwrite) return
    if (body.byteLength > limitBytes) {
      if (existing) {
        entries.delete(key)
        totalBytes -= existing.body.byteLength
      }
      return
    }
    const storedBody = ownedBytes(body)
    const storedDigest = existing ? existing.digest : ownedBytes(digest)
    if (existing) {
      entries.delete(key)
      totalBytes -= existing.body.byteLength
    }
    while (entries.size > 0 && totalBytes + storedBody.byteLength > limitBytes) {
      const oldest = entries.entries().next()
      if (oldest.done) break
      entries.delete(oldest.value[0])
      totalBytes -= oldest.value[1].body.byteLength
    }
    entries.set(key, { body: storedBody, digest: storedDigest })
    totalBytes += storedBody.byteLength
  }

  const remove = (digest: Uint8Array): void => {
    const key = bytesHex(digest)
    const existing = entries.get(key)
    if (!existing) return
    entries.delete(key)
    totalBytes -= existing.body.byteLength
  }

  const removeRange = (start: Uint8Array, end: Uint8Array): void => {
    for (const [key, entry] of entries) {
      if (compareBytes(entry.digest, start) >= 0 && compareBytes(entry.digest, end) < 0) {
        entries.delete(key)
        totalBytes -= entry.body.byteLength
      }
    }
  }

  const clear = (): void => {
    entries.clear()
    totalBytes = 0
  }

  const recordRead = (
    statements: readonly Contracts.Statement[],
    rows: Contracts.SqlValue[][][],
  ): void => {
    for (let i = 0; i < statements.length; i++) {
      const statement = statements[i]!
      const digest = templateSelectDigest(statement)
      if (digest) {
        const body = sqlBytes(rows[i]?.[0]?.[0])
        if (body) set(digest, body, true)
        continue
      }
      if (isTemplateBatchSelect(statement)) {
        for (const row of rows[i] ?? []) {
          if (row.length < 2) continue
          const keyBytes = sqlBytes(row[0])
          const body = sqlBytes(row[1])
          if (keyBytes && body) set(keyBytes, body, true)
        }
      }
    }
  }

  const recordWrites = (statements: readonly Contracts.Statement[]): void => {
    for (const statement of statements) {
      const sqlText = statement[0]
      if (typeof sqlText !== 'string' || !/\bmws_template\b/i.test(sqlText)) continue
      if (
        /^INSERT\s+(?:OR\s+(?:REPLACE|IGNORE)\s+)?INTO\s+mws_template\s*\(\s*digest\s*,\s*body\s*\)\s*VALUES\s*\(\s*\?1?\s*,\s*\?2?\s*\)/i.test(
          sqlText,
        )
      ) {
        const digest = sqlBytes(statement[1])
        const body = sqlBytes(statement[2])
        if (digest && body) {
          const overwrite = /\bOR\s+REPLACE\b|\bDO\s+UPDATE\b/i.test(sqlText)
          set(digest, body, overwrite)
          continue
        }
        clear()
        return
      }
      if (/^DELETE\s+FROM\s+mws_template\s+WHERE\s+digest\s*=\s*\?1?\s*$/i.test(sqlText)) {
        const digest = sqlBytes(statement[1])
        if (digest) {
          remove(digest)
          continue
        }
        clear()
        return
      }
      if (
        /^DELETE\s+FROM\s+mws_template\s+WHERE\s+digest\s*>=\s*\?1?\s+AND\s+digest\s*<\s*\?2?\s*$/i.test(
          sqlText,
        )
      ) {
        const start = sqlBytes(statement[1])
        const end = sqlBytes(statement[2])
        if (start && end) {
          removeRange(start, end)
          continue
        }
        clear()
        return
      }
      clear()
      return
    }
  }

  const matchCachedRead = (
    statements: readonly Contracts.Statement[],
  ): Contracts.SqlValue[][][] | undefined => {
    if (statements.length === 0) return undefined
    const out: Contracts.SqlValue[][][] = []
    for (const statement of statements) {
      const digest = templateSelectDigest(statement)
      if (!digest) return undefined
      const key = bytesHex(digest)
      const found = entries.get(key)
      if (!found) return undefined
      entries.delete(key)
      entries.set(key, found)
      out.push([[found.body.buffer]])
    }
    return out
  }

  return {
    get bytes() {
      return totalBytes
    },
    clear,
    get(digest: Uint8Array, expectedLength?: number): Uint8Array<ArrayBuffer> | null {
      const key = bytesHex(digest)
      const found = entries.get(key)
      if (!found) return null
      entries.delete(key)
      entries.set(key, found)
      if (expectedLength !== undefined && found.body.byteLength !== expectedLength) return null
      return found.body
    },
    matchCachedRead,
    recordRead,
    recordWrites,
    seedReadAhead(reads: readonly Lease.ReadAhead[] | undefined): void {
      if (!reads) return
      for (const read of reads) {
        if (read.kind === 'log') recordRead(read.statements, read.rows)
      }
    },
    set,
  }
}

type CreateStub = Pick<Stub, 'sqlTransaction'> & Partial<Pick<Stub, 'sqlRead'>>

export function create(stub: CreateStub | (() => CreateStub), options: create.Options): Host {
  if (!Number.isSafeInteger(options.valueLimit) || options.valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')
  const templateLimit = options.templateCacheBytes ?? options.valueLimit
  if (!Number.isSafeInteger(templateLimit) || templateLimit <= 0)
    throw new Error('the SQL template cache limit must be a positive integer')

  const current = typeof stub === 'function' ? stub : () => stub
  let pendingCommit: CommitOptions | undefined
  const ahead = new Map<string, Lease.ReadAhead>()
  for (const read of options.readAhead ?? []) ahead.set(readKey(read.kind, read.statements), read)
  const templates = createTemplateCache(templateLimit)
  templates.seedReadAhead(options.readAhead)
  const opened = new Map<string, Lease.OpenRead>()
  let opening = options.readAhead !== undefined
  let freshGates = options.freshGates === true
  let freshFormatCreated = false
  let freshRootAdded = false
  let missed = false
  let deferredWrites: Contracts.Statement[] = []
  let deferredOpenReads: Lease.OpenRead[] | undefined

  const emptyGateReads = new Set(['mws_open_live', 'mws_records', 'mws_template'])

  async function sendTransaction(
    kind: Contracts.SqlKind,
    operation: string,
    statements: Contracts.Statement[],
    access: Contracts.SqlAccess | undefined,
    openReads: Lease.OpenRead[] | undefined,
  ): Promise<Contracts.SqlValue[][][]> {
    const writesGate =
      access !== 'read' &&
      statements.some(
        (statement) => typeof statement[0] === 'string' && statement[0].includes('INTO mws_gate'),
      )
    const attached = access !== 'read' ? pendingCommit : undefined
    const clearPending = writesGate ? attached?.clear_pending_turn : undefined
    const alarmMs =
      attached?.alarm_ms === null ? (writesGate ? null : undefined) : attached?.alarm_ms
    const result = Lease.alive(
      await current().sqlTransaction({
        ...(access === undefined ? {} : { access }),
        ...(alarmMs === undefined ? {} : { alarm_ms: alarmMs }),
        ...(attached?.bind === undefined ? {} : { bind: attached.bind }),
        ...(attached?.clear_cancelled === undefined
          ? {}
          : { clear_cancelled: attached.clear_cancelled }),
        ...(clearPending === undefined ? {} : { clear_pending_turn: clearPending }),
        ...(attached?.turn_report === undefined ? {} : { turn_report: attached.turn_report }),
        epoch: options.epoch,
        kind,
        ...(openReads === undefined ? {} : { open_reads: openReads }),
        operation,
        ...(attached?.session_id === undefined ? {} : { session_id: attached.session_id }),
        ...(attached?.set_metadata === undefined ? {} : { set_metadata: attached.set_metadata }),
        statements,
      }),
    )
    if (result.kind === 'stale')
      throw new StaleLeaseError({
        current: result.epoch,
        deleted: result.deleted,
        epoch: options.epoch,
      })
    if (result.kind === 'error') rethrowSqlError(result)
    if (attached !== undefined) {
      if (writesGate || (attached.clear_pending_turn === undefined && attached.alarm_ms !== null))
        pendingCommit = undefined
      else {
        pendingCommit = {
          ...(attached.alarm_ms === null ? { alarm_ms: null } : {}),
          ...(attached.clear_pending_turn === undefined
            ? {}
            : { clear_pending_turn: attached.clear_pending_turn }),
        }
      }
    }
    if (result.sideband !== undefined) await options.onSideband?.(result.sideband)
    return result.rows
  }

  async function flushDeferred(): Promise<void> {
    if (deferredWrites.length === 0) return
    const batch = deferredWrites
    const openReads = deferredOpenReads
    deferredWrites = []
    deferredOpenReads = undefined
    try {
      await sendTransaction('log', 'mws_put_record', batch, 'write', openReads)
    } catch (error) {
      templates.clear()
      throw error
    }
  }

  return {
    commitNext(commit: CommitOptions) {
      const alarm_ms = commit.alarm_ms !== undefined ? commit.alarm_ms : pendingCommit?.alarm_ms
      const clear_cancelled = commit.clear_cancelled ?? pendingCommit?.clear_cancelled
      const clear_pending_turn = commit.clear_pending_turn ?? pendingCommit?.clear_pending_turn
      const session_id = commit.session_id ?? pendingCommit?.session_id
      const turn_report = commit.turn_report ?? pendingCommit?.turn_report
      pendingCommit = {
        ...(alarm_ms === undefined ? {} : { alarm_ms }),
        ...(pendingCommit?.bind === undefined && commit.bind === undefined
          ? {}
          : { bind: { ...pendingCommit?.bind, ...commit.bind } }),
        ...(clear_cancelled === undefined ? {} : { clear_cancelled }),
        ...(clear_pending_turn === undefined ? {} : { clear_pending_turn }),
        ...(session_id === undefined ? {} : { session_id }),
        ...(pendingCommit?.set_metadata === undefined && commit.set_metadata === undefined
          ? {}
          : { set_metadata: { ...pendingCommit?.set_metadata, ...commit.set_metadata } }),
        ...(turn_report === undefined ? {} : { turn_report }),
      }
    },
    epoch: options.epoch,
    flush: flushDeferred,
    async readTemplateRows(digests: readonly Uint8Array[]): Promise<(Uint8Array | null)[]> {
      if (digests.length === 0) return []
      const results: (Uint8Array | null)[] = digests.map((): Uint8Array | null => null)
      const missDigests: Uint8Array[] = []
      const missSlots = new Map<string, number[]>()
      for (let i = 0; i < digests.length; i++) {
        const digest = digests[i]!
        const cached = templates.get(digest)
        if (cached) {
          results[i] = cached
          continue
        }
        const key = bytesHex(digest)
        const existing = missSlots.get(key)
        if (existing) {
          existing.push(i)
        } else {
          missSlots.set(key, [i])
          missDigests.push(digest)
        }
      }
      if (missDigests.length === 0) return results
      await flushDeferred()
      const statements: Contracts.Statement[] = missDigests.map((digest) => [
        'SELECT body FROM mws_template WHERE digest = ?1',
        ownedBytes(digest).buffer,
      ])
      const target = current()
      let rows: Contracts.SqlValue[][][]
      if (typeof target.sqlRead === 'function') {
        const raw = Lease.alive(
          await target.sqlRead({
            kind: 'log',
            operation: 'mws_template_stream',
            statements,
          }),
        )
        if (raw.kind === 'error') rethrowSqlError(raw)
        rows = raw.rows
      } else {
        rows = await sendTransaction('log', 'mws_template_stream', statements, 'read', undefined)
      }
      for (let i = 0; i < missDigests.length; i++) {
        const digest = missDigests[i]!
        const body = sqlBytes(rows[i]?.[0]?.[0])
        if (!body) continue
        const owned = ownedBytes(body)
        if (templates.bytes + owned.byteLength <= templateLimit) templates.set(digest, owned, true)
        for (const slot of missSlots.get(bytesHex(digest)) ?? []) results[slot] = owned
      }
      return results
    },
    readTemplateSync(digest: Uint8Array, length?: number): Uint8Array | null {
      return templates.get(digest, length)
    },
    sole_writer: true,
    get templateCacheBytes() {
      return templates.bytes
    },
    async transaction(kind, operation, statements, access) {
      let openReads: Lease.OpenRead[] | undefined
      if (kind === 'log') {
        if (freshGates) {
          if (access === 'read' && operation === 'format' && !freshFormatCreated) {
            throw new Error('no such table: nanocode_formats')
          }
          if (
            access === 'schema' &&
            operation === 'format' &&
            !freshFormatCreated &&
            statements.length > 0
          ) {
            freshFormatCreated = true
            deferredWrites.push(...statements)
            return statements.map((statement) =>
              typeof statement[0] === 'string' && statement[0].startsWith('SELECT json(')
                ? [['null']]
                : [],
            )
          }
          if (access === 'read' && operation === 'mws_root_column' && freshFormatCreated) {
            return [[[freshRootAdded ? '1' : '0']]]
          }
          if (
            access === 'schema' &&
            operation === 'mws_root_column' &&
            freshFormatCreated &&
            !freshRootAdded &&
            statements.length === 1 &&
            typeof statements[0]?.[0] === 'string' &&
            statements[0][0].includes('ALTER TABLE mws_gate ADD COLUMN root INTEGER')
          ) {
            freshRootAdded = true
            deferredWrites.push(...statements)
            return [[]]
          }
          if (access === 'read' && emptyGateReads.has(operation)) {
            return statements.map(() => [])
          }
          if (
            access === 'write' &&
            operation === 'mws_put_record' &&
            statements.length > 0 &&
            statements.every((s) => typeof s[0] === 'string' && /^INSERT\b/i.test(s[0]))
          ) {
            freshGates = false
            deferredWrites.push(...statements)
            templates.recordWrites(statements)
            return statements.map(() => [])
          }
          freshGates = false
        }
        if (opening && access === 'read') {
          const key = readKey(kind, statements)
          opened.set(key, { kind, statements })
          const read = ahead.get(key)
          if (read !== undefined) return read.rows
          missed = true
        } else if (opening) {
          opening = false
          ahead.clear()
          if (missed) openReads = [...opened.values()]
        } else if (access === 'read') {
          const cached = templates.matchCachedRead(statements)
          if (cached !== undefined) return cached
        }
        if (deferredWrites.length > 0) {
          if (access === 'read') {
            await flushDeferred()
          } else {
            const prefix = deferredWrites
            const mergedOpenReads = openReads ?? deferredOpenReads
            deferredWrites = []
            deferredOpenReads = undefined
            let rows: Contracts.SqlValue[][][]
            try {
              rows = await sendTransaction(
                kind,
                operation,
                [...prefix, ...statements],
                access,
                mergedOpenReads,
              )
            } catch (error) {
              templates.clear()
              throw error
            }
            if (access === 'write') templates.recordWrites(statements)
            return rows.slice(prefix.length)
          }
        }
      }
      const rows = await sendTransaction(kind, operation, statements, access, openReads)
      if (kind === 'log') {
        if (access === 'read') templates.recordRead(statements, rows)
        else if (access === 'write') templates.recordWrites(statements)
      }
      return rows
    },
    value_limit: options.valueLimit,
  }
}

export declare namespace create {
  type Options = {
    epoch: number
    freshGates?: boolean | undefined
    onSideband?: ((sideband: Lease.Sideband) => void | Promise<void>) | undefined
    readAhead?: Lease.ReadAhead[] | undefined
    templateCacheBytes?: number | undefined
    valueLimit: number
  }
}

function readKey(kind: Contracts.SqlKind, statements: readonly Contracts.Statement[]): string {
  return JSON.stringify([kind, statements.map((statement) => statement.map(Lease.packValue))])
}

/**
 * A read-only SqlHost over sqlRead. Given readOpen's read_ahead, it answers a transaction whose
 * kind, statement texts and parameters equal one read ahead from those rows instead of a sqlRead
 * (once, or every time for a shared answer); every other transaction goes over sqlRead.
 */
export function readOnly(
  stub: { sqlRead(request: Lease.read.Request): Promise<Lease.Deleted | Lease.read.ReturnType> },
  options: readOnly.Options,
): Contracts.SqlHost {
  if (!Number.isSafeInteger(options.valueLimit) || options.valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')
  const templateLimit = options.templateCacheBytes ?? options.valueLimit
  if (!Number.isSafeInteger(templateLimit) || templateLimit <= 0)
    throw new Error('the SQL template cache limit must be a positive integer')

  const ahead = new Map<string, Lease.ReadAhead>()
  for (const read of options.readAhead ?? []) ahead.set(readKey(read.kind, read.statements), read)
  const templates = createTemplateCache(templateLimit)
  templates.seedReadAhead(options.readAhead)

  return {
    async readTemplateRows(digests: readonly Uint8Array[]): Promise<(Uint8Array | null)[]> {
      if (digests.length === 0) return []
      const results: (Uint8Array | null)[] = digests.map((): Uint8Array | null => null)
      const missDigests: Uint8Array[] = []
      const missSlots = new Map<string, number[]>()
      for (let i = 0; i < digests.length; i++) {
        const digest = digests[i]!
        const cached = templates.get(digest)
        if (cached) {
          results[i] = cached
          continue
        }
        const key = bytesHex(digest)
        const existing = missSlots.get(key)
        if (existing) {
          existing.push(i)
        } else {
          missSlots.set(key, [i])
          missDigests.push(digest)
        }
      }
      if (missDigests.length === 0) return results
      const statements: Contracts.Statement[] = missDigests.map((digest) => [
        'SELECT body FROM mws_template WHERE digest = ?1',
        ownedBytes(digest).buffer,
      ])
      const result = Lease.alive(
        await stub.sqlRead({ kind: 'log', operation: 'mws_template_stream', statements }),
      )
      if (result.kind === 'error') rethrowSqlError(result)
      for (let i = 0; i < missDigests.length; i++) {
        const digest = missDigests[i]!
        const body = sqlBytes(result.rows[i]?.[0]?.[0])
        if (!body) continue
        const owned = ownedBytes(body)
        if (templates.bytes + owned.byteLength <= templateLimit) templates.set(digest, owned, true)
        for (const slot of missSlots.get(bytesHex(digest)) ?? []) results[slot] = owned
      }
      return results
    },
    readTemplateSync(digest: Uint8Array, length?: number): Uint8Array | null {
      return templates.get(digest, length)
    },
    sole_writer: true,
    get templateCacheBytes() {
      return templates.bytes
    },
    async transaction(kind, operation, statements, access) {
      if (access === 'write')
        throw new Error('a read-only RemoteSql host executes no write transactions')
      if (ahead.size > 0) {
        const key = readKey(kind, statements)
        const read = ahead.get(key)
        if (read !== undefined) {
          if (!read.shared) ahead.delete(key)
          return read.rows
        }
      }
      if (kind === 'log') {
        const cached = templates.matchCachedRead(statements)
        if (cached !== undefined) return cached
      }
      const result = Lease.alive(await stub.sqlRead({ kind, operation, statements }))
      if (result.kind === 'error') rethrowSqlError(result)
      if (kind === 'log') templates.recordRead(statements, result.rows)
      return result.rows
    },
    value_limit: options.valueLimit,
  } as Contracts.SqlHost
}

export declare namespace readOnly {
  type Options = {
    readAhead?: Lease.ReadAhead[] | undefined
    templateCacheBytes?: number | undefined
    valueLimit: number
  }
}

export class StaleLeaseError extends Error {
  readonly current: number
  readonly deleted: boolean
  readonly epoch: number

  override name = 'RemoteSql.StaleLeaseError'

  constructor(options: StaleLeaseError.Options) {
    super(
      options.deleted
        ? 'session deleted'
        : `the runner lease of epoch ${options.epoch} was taken by epoch ${options.current}; this runner writes nothing more`,
    )
    this.current = options.current
    this.deleted = options.deleted === true
    this.epoch = options.epoch
  }
}

export declare namespace StaleLeaseError {
  type Options = { current: number; deleted?: boolean | undefined; epoch: number }
}

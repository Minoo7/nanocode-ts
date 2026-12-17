import { DurableObject } from 'cloudflare:workers'
import * as Remote from '../Remote.ts'

export const tokenPattern = /^[0-9a-f]{32,128}$/

const handReplaced = 'another hand attached under this name'

const maxRelayFrameBytes = 4 * 1024 * 1024

const maxZstdBlockBytes = 128 * 1024

const zstdMagic = 0xfd2fb528

const zstdSkippableMin = 0x184d2a50

const zstdSkippableMax = 0x184d2a5f

const defaultStreamHeader = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, (17 - 10) << 3])

const textEncoder = new TextEncoder()

type Side = 'hand' | 'brain'

type SocketAttachment = {
  cataloged?: boolean
  windowDescriptor?: number
}

export type Status = {
  brains: number
  connected: boolean
  hands: (string | null)[]
  name: string | null
  runtime_id: string | null
  tools_only: (string | null)[]
}

function catalogField(catalog: string | undefined, field: 'name' | 'runtime_id'): string | null {
  if (catalog === undefined) return null
  try {
    const value = (JSON.parse(catalog) as Record<string, unknown>)[field]
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

function isToolsOnly(catalog: string | undefined): boolean {
  if (catalog === undefined) return false
  try {
    return Remote.toolsOnly(catalog)
  } catch {
    return false
  }
}

function hasZstdFramePrefix(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false
  const magic = (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0
  return magic === zstdMagic || (magic >= zstdSkippableMin && magic <= zstdSkippableMax)
}

function streamWindowDescriptor(bytes: Uint8Array): number | undefined {
  if (bytes.length < 6) return undefined
  const magic = (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0
  if (magic !== zstdMagic) return undefined
  const fhd = bytes[4]!
  if ((fhd & 0x20) !== 0) return undefined
  return bytes[5]!
}

function primeHeaderFor(windowDescriptor: number | undefined): Uint8Array {
  if (windowDescriptor === undefined) return defaultStreamHeader
  return new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, windowDescriptor & 0xff])
}

function encodeWireFrame(frames: readonly string[]): Uint8Array<ArrayBuffer> {
  let payloadLen = 0
  const encoded: Uint8Array[] = []
  for (let i = 0; i < frames.length; i++) {
    const bytes = textEncoder.encode(frames[i]!)
    encoded.push(bytes)
    payloadLen += 4 + bytes.length
  }
  const payload = new Uint8Array(payloadLen)
  let pos = 0
  for (const bytes of encoded) {
    const len = bytes.length >>> 0
    payload[pos] = len & 0xff
    payload[pos + 1] = (len >>> 8) & 0xff
    payload[pos + 2] = (len >>> 16) & 0xff
    payload[pos + 3] = (len >>> 24) & 0xff
    pos += 4
    payload.set(bytes, pos)
    pos += bytes.length
  }

  const blocks = payloadLen === 0 ? 1 : Math.ceil(payloadLen / maxZstdBlockBytes)
  const out = new Uint8Array(defaultStreamHeader.length + blocks * 3 + payloadLen)
  out.set(defaultStreamHeader, 0)
  let outPos = defaultStreamHeader.length

  if (payloadLen === 0) {
    out[outPos] = 1
    out[outPos + 1] = 0
    out[outPos + 2] = 0
    return out
  }

  let inPos = 0
  while (inPos < payloadLen) {
    const chunkLen = Math.min(maxZstdBlockBytes, payloadLen - inPos)
    const last = inPos + chunkLen >= payloadLen ? 1 : 0
    const blockHeader = ((chunkLen << 3) | last) >>> 0
    out[outPos] = blockHeader & 0xff
    out[outPos + 1] = (blockHeader >>> 8) & 0xff
    out[outPos + 2] = (blockHeader >>> 16) & 0xff
    outPos += 3
    out.set(payload.subarray(inPos, inPos + chunkLen), outPos)
    outPos += chunkLen
    inPos += chunkLen
  }
  return out
}

export class HandRelay extends DurableObject {
  #decoders = new WeakMap<WebSocket, Remote.WireDecoder>()

  #attachment(socket: WebSocket): SocketAttachment | null {
    try {
      return socket.deserializeAttachment() as SocketAttachment | null
    } catch {
      return null
    }
  }

  #saveAttachment(socket: WebSocket, next: SocketAttachment): void {
    try {
      socket.serializeAttachment(next)
    } catch {}
  }

  #isCataloged(socket: WebSocket): boolean {
    return this.#attachment(socket)?.cataloged === true
  }

  #sendEncoded(socket: WebSocket, frames: readonly string[]): boolean {
    try {
      socket.send(encodeWireFrame(frames))
      return true
    } catch {
      return false
    }
  }

  async status(): Promise<Status> {
    const hand = this.#hand()
    const catalog = hand ? await this.ctx.storage.get<string>('catalog') : undefined
    const name = catalogField(catalog, 'name')
    const runtimeId = catalogField(catalog, 'runtime_id')
    const brains = this.ctx
      .getWebSockets('brain')
      .filter((socket) => socket.readyState === WebSocket.OPEN).length
    return {
      brains,
      connected: hand !== undefined,
      hands: hand ? [name] : [],
      name,
      runtime_id: runtimeId,
      tools_only: isToolsOnly(catalog) ? [name] : [],
    }
  }

  async catalog(): Promise<string | null> {
    if (!this.#hand()) return null
    return (await this.ctx.storage.get<string>('catalog')) ?? null
  }

  async disconnectHand(reason?: string): Promise<boolean> {
    const text = (reason ?? 'the hand was disconnected').slice(0, 120)
    let closed = false
    for (const socket of this.ctx.getWebSockets('hand')) {
      if (socket.readyState === WebSocket.OPEN) closed = true
      this.#decoders.delete(socket)
      try {
        socket.close(1000, text)
      } catch {}
    }
    await this.ctx.storage.delete('catalog')
    for (const brain of this.ctx.getWebSockets('brain')) {
      this.#decoders.delete(brain)
      try {
        brain.close(Remote.handLeft, text)
      } catch {}
    }
    return closed
  }

  async disconnectBrain(reason?: string): Promise<boolean> {
    const text = (reason ?? 'the brain was disconnected').slice(0, 120)
    let closed = false
    for (const brain of this.ctx.getWebSockets('brain')) {
      if (brain.readyState === WebSocket.OPEN) closed = true
      this.#decoders.delete(brain)
      try {
        brain.close(1000, text)
      } catch {}
    }
    return closed
  }

  override async fetch(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const side: Side = query.get('role') === 'brain' ? 'brain' : 'hand'
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      const { hands, tools_only } = await this.status()
      return Response.json({ hands, tools_only }, { headers: { 'cache-control': 'no-store' } })
    }
    if (Remote.negotiateWireRequest(request) !== Remote.wireProtocol) {
      return Response.json({ error: 'hand requires nanocode-wire: zstd-stream' }, { status: 426 })
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket]
    this.ctx.acceptWebSocket(server, [side])
    this.#decoders.set(server, new Remote.WireDecoder(maxRelayFrameBytes))
    if (side === 'hand') {
      this.#sendEncoded(server, [Remote.handAccepted])
    }
    if (side === 'brain' && !query.has('wait') && !this.#hand())
      server.close(Remote.handLeft, 'no hand is attached')
    else if (side === 'brain') {
      for (const older of this.ctx.getWebSockets('brain'))
        if (older !== server) {
          try {
            older.close(Remote.brainReplaced, 'a newer brain took the hand')
          } catch {}
        }
      const catalog = await this.ctx.storage.get<string>('catalog')
      if (catalog !== undefined && this.#hand()) this.#offer(server, catalog)
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: Remote.wireAccepted(request),
    })
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === 'string') {
      try {
        socket.close(1003, 'hand wire requires zstd-stream binary frames')
      } catch {}
      return
    }
    const bytes = Remote.toBytes(message)
    const attachment = this.#attachment(socket)
    const wd = streamWindowDescriptor(bytes)
    let decoder = this.#decoders.get(socket)
    let wokeFromHibernation = false
    if (!decoder) {
      decoder = new Remote.WireDecoder(maxRelayFrameBytes)
      const alreadyStreaming =
        attachment?.windowDescriptor !== undefined || attachment?.cataloged === true
      wokeFromHibernation = alreadyStreaming && !hasZstdFramePrefix(bytes)
    }

    let decoded: string[]
    try {
      if (wokeFromHibernation) {
        const header = primeHeaderFor(attachment?.windowDescriptor)
        const primed = new Uint8Array(header.length + bytes.length)
        primed.set(header, 0)
        primed.set(bytes, header.length)
        decoded = decoder.decode(primed)
      } else {
        decoded = decoder.decode(bytes)
      }
    } catch (error) {
      this.#decoders.delete(socket)
      try {
        if (wokeFromHibernation) {
          socket.close(1012, 'hand wire stream reset after hibernation')
        } else {
          socket.close(1003, (error instanceof Error ? error.message : String(error)).slice(0, 120))
        }
      } catch {}
      return
    }

    this.#decoders.set(socket, decoder)
    if (wd !== undefined && attachment?.windowDescriptor !== wd) {
      this.#saveAttachment(socket, { ...attachment, windowDescriptor: wd })
    }
    if (decoded.length === 0) return

    if (this.ctx.getTags(socket)[0] === 'hand') {
      let start = 0
      if (!this.#isCataloged(socket)) {
        const catalog = decoded[0]!
        const previous = catalogField(await this.ctx.storage.get<string>('catalog'), 'runtime_id')
        const same = previous !== null && previous === catalogField(catalog, 'runtime_id')
        for (const other of this.ctx.getWebSockets('hand'))
          if (other !== socket) {
            try {
              other.close(same ? 1000 : 1008, same ? 'the hand reconnected' : handReplaced)
            } catch {}
          }
        const current = this.#attachment(socket)
        this.#saveAttachment(socket, { ...current, cataloged: true })
        await this.ctx.storage.put('catalog', catalog)
        for (const brain of this.ctx.getWebSockets('brain')) {
          if (!this.#isCataloged(brain)) this.#offer(brain, catalog)
          else {
            try {
              brain.close(Remote.handLeft, 'the hand reconnected')
            } catch {}
          }
        }
        start = 1
      }
      if (start < decoded.length) {
        const rest = await this.onHandFrames(decoded.slice(start))
        if (rest.length > 0) {
          for (const brain of this.ctx.getWebSockets('brain'))
            if (this.#isCataloged(brain)) {
              this.#sendEncoded(brain, rest)
            }
        }
      }
      return
    }
    if (!this.#isCataloged(socket)) return
    const forwarded = await this.onBrainFrames(decoded)
    const hand = this.#hand()
    if (hand && forwarded.length > 0) {
      this.#sendEncoded(hand, forwarded)
    }
  }

  protected onBrainFrames(frames: readonly string[]): Promise<readonly string[]> | readonly string[] {
    return frames
  }

  protected onHandFrames(frames: readonly string[]): Promise<readonly string[]> | readonly string[] {
    return frames
  }

  override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    await this.#gone(socket)
    try {
      socket.close(code, reason)
    } catch {}
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    await this.#gone(socket)
  }

  #offer(brain: WebSocket, catalog: string): void {
    if (this.#sendEncoded(brain, [catalog])) {
      this.#saveAttachment(brain, { ...this.#attachment(brain), cataloged: true })
    }
  }

  #hand(): WebSocket | undefined {
    return this.ctx
      .getWebSockets('hand')
      .find((socket) => socket.readyState === WebSocket.OPEN && this.#isCataloged(socket))
  }

  async #gone(socket: WebSocket): Promise<void> {
    this.#decoders.delete(socket)
    if (this.ctx.getTags(socket)[0] !== 'hand' || !this.#isCataloged(socket)) return
    if (
      this.ctx
        .getWebSockets('hand')
        .some(
          (other) =>
            other !== socket && other.readyState === WebSocket.OPEN && this.#isCataloged(other),
        )
    )
      return
    await this.ctx.storage.delete('catalog')
    for (const brain of this.ctx.getWebSockets('brain')) {
      try {
        brain.close(Remote.handLeft, 'the hand disconnected')
      } catch {}
    }
  }
}

export function token(request: Request): string | undefined {
  const value = Remote.bearerToken(request) ?? new URL(request.url).searchParams.get('token') ?? ''
  return tokenPattern.test(value) ? value : undefined
}

export function refuse(request: Request, options: refuse.Options): Response {
  const accepted = Remote.bearerAccepted(request)
  if (
    request.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
    !accepted['sec-websocket-protocol']
  )
    return Response.json({ error: options.reason }, { status: options.status })

  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket]
  server.accept()
  server.close(1008, options.reason.slice(0, 120))
  return new Response(null, { status: 101, webSocket: client, headers: accepted })
}

export declare namespace refuse {
  type Options = {
    reason: string
    status: number
  }
}

export function route(request: Request, options: route.Options): Response | Promise<Response> {
  const value = token(request)
  if (!value)
    return refuse(request, {
      reason:
        "hands and brains connect with the relay's token, as Authorization: Bearer, the bearer WebSocket subprotocol or ?token=",
      status: 403,
    })
  return options.namespace.get(options.namespace.idFromName(value)).fetch(request)
}

export declare namespace route {
  type Options = {
    namespace: DurableObjectNamespace<HandRelay>
  }
}

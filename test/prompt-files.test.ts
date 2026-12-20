import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Contracts } from 'nanocode-ts'
import { AgentRuntime } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'
import { MemoryFileSystem } from '../src/bash/index.ts'
import * as Files from '../src/internal/Files.ts'

const module = await WebAssembly.compile(
  readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

const pdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n')
const base64 = Buffer.from(pdf).toString('base64')
const report: Contracts.PromptFile = {
  file_data: 'data:application/pdf;base64,' + base64,
  filename: 'report.pdf',
}

function sse(events: [string, unknown][]): Response {
  const body = events.map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data))
  return new Response(body.join('\n\n') + '\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

const claudeReply = () =>
  sse([
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'm0',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ])

const antigravityReply = () =>
  new Response(
    'data: ' +
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'ok' }], role: 'model' }, finishReason: 'STOP' }],
        modelVersion: 'gemini-4-neon',
        usageMetadata: { candidatesTokenCount: 1, promptTokenCount: 1, totalTokenCount: 2 },
      }) +
      '\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )

async function requests(
  config: Record<string, unknown>,
  reply: () => Response,
  files: Contracts.PromptFile[],
): Promise<unknown[]> {
  const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
  const runtime = await AgentRuntime.instantiate(module, host, { published() {} })
  const bodies: unknown[] = []
  try {
    await runtime.open(
      {
        code_mode: false,
        hands: false,
        scope: 's',
        session_id: crypto.randomUUID(),
        subscription: false,
        tools: [],
        ...config,
      },
      {
        dispatch: async (request) => {
          bodies.push(JSON.parse(await new Response(request.body).text()))
          return reply()
        },
      },
    )
    await runtime.submit('s', { files, metadata: {}, prompt: 'Summarize it.', request_id: 't0' })
    for (;;) {
      const next = (await runtime.pending('s'))[0]
      if (!next) break
      await runtime.drive(next.report.request_id)
    }
    const report = (await runtime.turn('s', 't0'))?.report
    assert.equal(report?.status, 'completed', JSON.stringify(report))
  } finally {
    await runtime.dispose()
    host.close()
  }
  return bodies
}

function find(value: unknown, matches: (node: Record<string, unknown>) => boolean): unknown[] {
  if (Array.isArray(value)) return value.flatMap((item) => find(item, matches))
  if (!value || typeof value !== 'object') return []
  const node = value as Record<string, unknown>
  return [...(matches(node) ? [node] : []), ...Object.values(node).flatMap((v) => find(v, matches))]
}

test('a prompt file reaches Claude as a document', async () => {
  const [request] = await requests(
    {
      endpoint: 'https://api.anthropic.com/v1/messages',
      model: 'claude-haiku-5-5',
      provider: 'claude',
    },
    claudeReply,
    [report],
  )
  const documents = find(request, (node) => node.type === 'document') as Record<string, unknown>[]
  assert.deepEqual(
    documents.map(({ source, title }) => ({ source, title })),
    [
      {
        source: { type: 'base64', media_type: 'application/pdf', data: base64 },
        title: 'report.pdf',
      },
    ],
  )
})

test('a prompt file reaches Antigravity as inline data', async () => {
  const [request] = await requests(
    { endpoint: 'https://generativelanguage.googleapis.com', provider: 'antigravity' },
    antigravityReply,
    [report],
  )
  assert.deepEqual(
    find(request, (node) => 'inlineData' in node).map(
      (node) => (node as { inlineData: unknown }).inlineData,
    ),
    [{ mimeType: 'application/pdf', data: base64 }],
  )
})

test('promptMedia sends workspace images and PDFs, at most four together', async () => {
  const fs = MemoryFileSystem.create()
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  await Files.write(fs, '/workspace/uploads/chart.png', png)
  await Files.write(fs, '/workspace/uploads/Q3 report.pdf', pdf)
  await Files.write(fs, '/workspace/uploads/notes.txt', new TextEncoder().encode('notes'))
  await Files.write(fs, '/etc/secret.pdf', pdf)

  assert.deepEqual(
    await Files.promptMedia(fs, [
      '/workspace/uploads/chart.png',
      '/workspace/uploads/Q3 report.pdf',
      '/workspace/uploads/notes.txt',
      '/etc/secret.pdf',
    ]),
    {
      images: [Files.dataUrl(png)],
      files: [{ file_data: report.file_data, filename: 'Q3_report.pdf' }],
    },
  )
  assert.equal(
    (await Files.promptMedia(fs, Array(5).fill('/workspace/uploads/Q3 report.pdf'))).files.length,
    Files.maxPromptAttachments,
  )
  assert.deepEqual(
    await Files.promptMedia(fs, ['/workspace/uploads/Q3 report.pdf'], { maxBytes: pdf.length - 1 }),
    { images: [], files: [] },
  )
})

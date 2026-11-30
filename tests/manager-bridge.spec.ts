import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAntigravityAdapter } from '../src/adapter.ts'
import {
  BridgeStreamAssembler,
  streamBridge,
  toBridgeMessages,
  toBridgeTools,
  type BridgeRequest,
} from '../src/manager/bridge.ts'
import { probeBridge } from '../src/manager/probe.ts'
import { AntigravityManagerStore, normalizeBaseUrl, viewOf } from '../src/manager/store.ts'

const settings = { route: 'gateway' as const, enabled: true, baseUrl: 'http://127.0.0.1:8045/v1', apiKey: 'sk-fixture-key', agyPath: '/opt/fixture/agy', agyTitles: true, agyPromptRewrite: false, agyPromptRewrites: [], agyAccount: '' }

function msg(role: string, content: unknown[], extra: Record<string, unknown> = {}) {
  return { id: `${role}-${Math.random()}`, role, source: { kind: role }, content, ...extra }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function sse(...events: unknown[]): Response {
  const body = events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function request(): BridgeRequest {
  return { model: 'gemini-3.8-flash-low', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: true } }
}

describe('AntigravityManagerStore', () => {
  let dir: string | undefined
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = undefined })

  it('defaults to off with no key, and never ships a key in source defaults', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-mgr-'))
    const store = new AntigravityManagerStore(join(dir, 'm.json'))
    expect(await store.read()).toMatchObject({ route: 'direct', enabled: false, baseUrl: '', apiKey: '' })
  })

  it('merges patches: omitted key is kept, empty key clears, file is private', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-mgr-'))
    const file = join(dir, 'm.json')
    const store = new AntigravityManagerStore(file)
    await store.save({ apiKey: 'sk-secret-1234', baseUrl: 'http://127.0.0.1:8045/v1/' })
    expect(await store.save({ enabled: true })).toMatchObject({ route: 'gateway', enabled: true, baseUrl: 'http://127.0.0.1:8045/v1', apiKey: 'sk-secret-1234' })
    expect(await store.save({ route: 'agy' })).toMatchObject({ route: 'agy', enabled: false, apiKey: 'sk-secret-1234' })
    await store.save({ route: 'gateway' })
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await store.save({ apiKey: '' })).apiKey).toBe('')
    expect(JSON.parse(await readFile(file, 'utf8')).enabled).toBe(true)
  })

  it('sends session titles on the agy route by default, and keeps the switch across patches', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-mgr-'))
    const file = join(dir, 'm.json')
    await writeFile(file, JSON.stringify({ route: 'agy', agyPath: '/opt/agy' }))
    const store = new AntigravityManagerStore(file)
    expect((await store.read()).agyTitles).toBe(true)
    expect((await store.save({ agyTitles: false })).agyTitles).toBe(false)
    expect((await store.save({ route: 'agy' })).agyTitles).toBe(false)
    expect(viewOf(await store.read()).agyTitles).toBe(false)
  })

  it('keeps the prompt rewrite switch off by default, and keeps valid extra rules from the file', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-mgr-'))
    const file = join(dir, 'm.json')
    await writeFile(file, JSON.stringify({ route: 'agy', agyPromptRewrites: [{ find: 'x', replace: 'y' }, { find: '', replace: 'z' }, { find: 3 }, 'bad'] }))
    const store = new AntigravityManagerStore(file)
    expect(await store.read()).toMatchObject({ agyPromptRewrite: false, agyPromptRewrites: [{ find: 'x', replace: 'y' }] })
    const saved = await store.save({ agyPromptRewrite: true })
    expect(saved).toMatchObject({ agyPromptRewrite: true, agyPromptRewrites: [{ find: 'x', replace: 'y' }] })
    expect(viewOf(saved)).toMatchObject({ agyPromptRewrite: true, agyPromptRewriteRules: 1 })
  })

  it('keeps a valid agy account and refuses a name that is not a folder name', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-mgr-'))
    const file = join(dir, 'm.json')
    await writeFile(file, JSON.stringify({ route: 'agy', agyAccount: '../etc' }))
    const store = new AntigravityManagerStore(file)
    expect((await store.read()).agyAccount).toBe('')
    expect((await store.save({ agyAccount: 'work@example.com' })).agyAccount).toBe('work@example.com')
    expect((await store.save({ agyPromptRewrite: true })).agyAccount).toBe('work@example.com')
    await expect(store.save({ agyAccount: 'a/b' })).rejects.toThrow()
    expect(viewOf(await store.read()).agyAccount).toBe('work@example.com')
  })

  it('rejects unsafe gateway URLs and masks the key in the UI view', () => {
    expect(() => normalizeBaseUrl('ftp://host/v1')).toThrow()
    expect(() => normalizeBaseUrl('http://user:pw@host/v1')).toThrow()
    expect(normalizeBaseUrl('http://127.0.0.1:8045/v1//')).toBe('http://127.0.0.1:8045/v1')
    const view = viewOf({ ...settings, apiKey: 'sk-abcdefgh1234' })
    expect(view).toMatchObject({ route: 'gateway', enabled: true, baseUrl: settings.baseUrl, hasApiKey: true, apiKeyHint: '…1234' })
    expect(JSON.stringify(view)).not.toContain('abcdefgh')
  })
})

describe('toBridgeMessages', () => {
  it('maps system, tool calls and tool results into OpenAI chat messages', async () => {
    const out = await toBridgeMessages({
      system: 'one-shot system',
      messages: [
        msg('system', [{ type: 'text', text: 'loop system' }]),
        msg('user', [{ type: 'text', text: 'read it' }]),
        msg('assistant', [{ type: 'reasoning', text: 'hidden' }, { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"p":1}' }]),
        msg('tool', [{ type: 'text', text: 'file body' }], { toolCallId: 'c1' }),
        msg('assistant', [{ type: 'text', text: 'done' }]),
      ],
    } as unknown as GenerateOptions)
    expect(out).toEqual([
      { role: 'system', content: 'one-shot system\n\nloop system' },
      { role: 'user', content: 'read it' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"p":1}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'file body' },
      { role: 'assistant', content: 'done' },
    ])
  })

  it('keeps payloads legal: unique repeated ids, orphan results as text, unanswered calls filled', async () => {
    const call = { type: 'tool-call', id: 'dup', name: 't', arguments: '' }
    const out = await toBridgeMessages({
      messages: [
        msg('user', [{ type: 'text', text: 'go' }]),
        msg('tool', [{ type: 'text', text: 'stale' }], { toolCallId: 'gone' }),
        msg('assistant', [call]),
        msg('tool', [{ type: 'text', text: 'r1' }], { toolCallId: 'dup' }),
        msg('assistant', [call]),
      ],
    } as unknown as GenerateOptions)
    expect(out[1]).toEqual({ role: 'user', content: '[Tool result]\nstale' })
    const ids = out.flatMap(m => m.role === 'assistant' ? (m.tool_calls ?? []).map(c => c.id) : [])
    expect(ids).toEqual(['dup', 'dup#1'])
    expect(out.at(-1)).toEqual({ role: 'tool', tool_call_id: 'dup#1', content: '[no result recorded]' })
    expect((out[2] as { tool_calls: { function: { arguments: string } }[] }).tool_calls[0]!.function.arguments).toBe('{}')
  })

  it('drops dropped tools and passes schemas through', () => {
    expect(toBridgeTools([
      { name: 'generate_image', description: 'x', parameters: {} },
      { name: 'read_file', description: 'r', parameters: { type: 'object' } },
    ])).toEqual([{ type: 'function', function: { name: 'read_file', description: 'r', parameters: { type: 'object' } } }])
  })
})

describe('BridgeStreamAssembler', () => {
  it('assembles fragmented tool-call arguments into one closed block', () => {
    const a = new BridgeStreamAssembler()
    const chunks = [
      ...a.delta({ reasoning_content: 'think' }),
      ...a.delta({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get', arguments: '{"ci' } }] }),
      ...a.delta({ tool_calls: [{ index: 0, function: { arguments: 'ty":"P"}' } }] }),
      ...a.finish('m'),
    ]
    expect(chunks.filter(c => c.type === 'block-start').map(c => (c as { blockType: string }).blockType)).toEqual(['reasoning', 'tool-call'])
    const ends = chunks.filter(c => c.type === 'block-end').map(c => (c as { block: unknown }).block)
    expect(ends).toEqual([
      { type: 'reasoning', text: 'think' },
      { type: 'tool-call', id: 'call_1', name: 'get', arguments: '{"city":"P"}' },
    ])
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('reports length as max-tokens and an empty answer as an error finish', () => {
    const a = new BridgeStreamAssembler()
    a.finishReason = 'length'
    expect([...a.delta({ content: 'x' }), ...a.finish('m')].at(-1)).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
    const empty = [...new BridgeStreamAssembler().finish('m')].at(-1) as { reason: { kind: string, failure: { code: string } } }
    expect(empty.reason.kind).toBe('error')
    expect(empty.reason.failure.code).toBe('EMPTY_RESPONSE')
  })
})

describe('streamBridge', () => {
  it('streams text and usage, sending the bearer key to chat/completions', async () => {
    const fetchImpl = vi.fn(async () => sse(
      { choices: [{ delta: { content: 'Hel' } }] },
      { choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } },
      '[DONE]',
    ))
    const chunks = await collect(streamBridge({ settings, request: request(), signal: new AbortController().signal, onActivity() {}, fetchImpl: fetchImpl as unknown as typeof fetch }))
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://127.0.0.1:8045/v1/chat/completions')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-fixture-key')
    expect(chunks).toContainEqual({ type: 'block-end', index: 0, block: { type: 'text', text: 'Hello' } })
    expect(chunks).toContainEqual({ type: 'usage', usage: { inputTokens: 6, outputTokens: 2, cacheReadTokens: 4 } })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('retries a gateway 503 before output, then succeeds', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('capacity', { status: 503 }))
      .mockResolvedValueOnce(sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }))
    const chunks = await collect(streamBridge({ settings, request: request(), signal: new AbortController().signal, onActivity() {}, fetchImpl, retryDelaysMs: [0] }))
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('maps auth failures, in-stream errors and unreachable gateways to LlmError codes', async () => {
    const run = (fetchImpl: unknown) => collect(streamBridge({ settings, request: request(), signal: new AbortController().signal, onActivity() {}, fetchImpl: fetchImpl as typeof fetch, retryDelaysMs: [] }))
    await expect(run(async () => new Response('bad key', { status: 401 }))).rejects.toMatchObject({ code: 'AUTH' })
    await expect(run(async () => sse({ error: { code: 429, message: 'RESOURCE_EXHAUSTED' } }))).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    await expect(run(async () => { throw new TypeError('fetch failed') })).rejects.toMatchObject({ code: 'TRANSPORT' })
  })
})

describe('probeBridge', () => {
  it('reports models, latency and gateway health', async () => {
    const fetchImpl = vi.fn(async (url: string) => url.endsWith('/models')
      ? new Response(JSON.stringify({ data: [{ id: 'gemini-3.8-flash-low' }, { id: 'x' }] }))
      : url.endsWith('/health') ? new Response('{"status":"ok"}') : new Response('', { status: 401 }))
    const result = await probeBridge(settings, { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(result).toMatchObject({ ok: true, models: ['gemini-3.8-flash-low', 'x'], gatewayUp: true })
  })

  it('names a bad key without throwing, and does not probe when no URL is set', async () => {
    const fetchImpl = vi.fn(async (url: string) => url.endsWith('/models') ? new Response('', { status: 401 }) : new Response('ok'))
    const result = await probeBridge(settings, { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(result).toMatchObject({ ok: false, gatewayUp: true })
    expect(result.error).toContain('API key')
    fetchImpl.mockClear()
    expect(await probeBridge({ baseUrl: '', apiKey: '' }, { fetchImpl: fetchImpl as unknown as typeof fetch })).toMatchObject({ ok: false, gatewayUp: false, error: 'no gateway URL set' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('AntigravityAdapter bridge routing', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('refuses the gateway route without a URL, and reports a smaller context window on the agy route', async () => {
    const base = { thoughtSignatures: new Map(), getAdvancedSettings: async () => ({ modelContextWindow: 1_048_576, defaultReasoningEffort: 'medium' }) }
    const gateway = createAntigravityAdapter({ ...base, manager: { read: async () => ({ ...settings, baseUrl: '' }) } } as never, { nativeTools: true, nativeSearch: true })
    await expect(collect(gateway.stream({ provider: 'agy-google-antigravity', model: 'gemini-3.8-flash', messages: [msg('user', [{ type: 'text', text: 'hi' }])] } as unknown as GenerateOptions)))
      .rejects.toMatchObject({ code: 'TRANSPORT' })
    const agy = createAntigravityAdapter({ ...base, manager: { read: async () => ({ ...settings, route: 'agy', enabled: false }) } } as never, { nativeTools: true, nativeSearch: true })
    expect((await agy.resolveModel('agy-google-antigravity', 'gemini-3.8-flash')).context?.contextWindow).toBe(196_608)
    const direct = createAntigravityAdapter({ ...base, manager: { read: async () => ({ ...settings, route: 'direct', enabled: false }) } } as never, { nativeTools: true, nativeSearch: true })
    expect((await direct.resolveModel('agy-google-antigravity', 'gemini-3.8-flash')).context?.contextWindow).toBe(1_048_576)
  })

  it('refuses a session-title request on the agy route without starting agy when titles are off', async () => {
    const base = { thoughtSignatures: new Map(), getAdvancedSettings: async () => ({ modelContextWindow: 1_048_576, defaultReasoningEffort: 'medium' }) }
    const adapter = createAntigravityAdapter({ ...base, manager: { read: async () => ({ ...settings, route: 'agy', enabled: false, agyTitles: false }) } } as never, { nativeTools: true, nativeSearch: true })
    // The fixture binary does not exist: reaching agy would fail with MISSING_CREDENTIAL instead.
    await expect(collect(adapter.stream({ provider: 'agy-google-antigravity', model: 'gemini-3.8-flash', purpose: 'session-title', messages: [msg('user', [{ type: 'text', text: 'hi' }])] } as unknown as GenerateOptions)))
      .rejects.toMatchObject({ code: 'UNSUPPORTED' })
  })

  it('leaves DSH a compaction budget on every route and window (DSH default headroom 64K)', async () => {
    // Mirrors resolveCompactSpec in @deepseek-ai/dsh-compaction-basic with its defaults.
    const budget = (window: number, reserve: number) => {
      const pressure = window - reserve - 65_536
      const threshold = Math.floor(Math.min(window * 0.8, pressure))
      const retain = Math.floor((window - reserve) * 0.16)
      return { pressure, threshold, retain }
    }
    for (const route of ['agy', 'direct', 'gateway'] as const) {
      for (const modelContextWindow of [131_072, 262_144, 524_288, 1_048_576]) {
        const adapter = createAntigravityAdapter({
          thoughtSignatures: new Map(),
          getAdvancedSettings: async () => ({ modelContextWindow, defaultReasoningEffort: 'medium' }),
          manager: { read: async () => ({ ...settings, route, enabled: route === 'gateway' }) },
        } as never, { nativeTools: true, nativeSearch: true })
        const model = await adapter.resolveModel('agy-google-antigravity', 'gemini-3.8-flash')
        const window = model.context!.contextWindow
        const { pressure, threshold, retain } = budget(window, model.defaultMaxTokens!)
        expect(pressure, `${route} ${modelContextWindow}`).toBeGreaterThan(0)
        expect(retain, `${route} ${modelContextWindow}`).toBeLessThan(threshold)
        // Within what one agy request carries (about 185K tokens of conversation).
        if (route === 'agy') expect(threshold).toBeLessThanOrEqual(122_880)
      }
    }
  })

  it('sends requests to the gateway with the effort wire id and never acquires a direct account', async () => {
    const fetchImpl = vi.fn(async () => sse({ choices: [{ delta: { content: 'bridged' }, finish_reason: 'stop' }] }))
    vi.stubGlobal('fetch', fetchImpl)
    const acquire = vi.fn()
    const session = {
      manager: { read: async () => settings },
      acquire,
      thoughtSignatures: new Map(),
    }
    const adapter = createAntigravityAdapter(session as never, { nativeTools: true, nativeSearch: true })
    const chunks = await collect(adapter.stream({
      provider: 'agy-google-antigravity',
      model: 'gemini-3.8-flash',
      reasoningEffort: 'high',
      messages: [msg('user', [{ type: 'text', text: 'hi' }])],
      tools: [{ name: 'read_file', description: 'r', parameters: { type: 'object' } }],
    } as unknown as GenerateOptions))
    expect(acquire).not.toHaveBeenCalled()
    const body = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string) as BridgeRequest
    expect(body.model).toBe('gemini-3.8-flash-high')
    expect(body.tools?.map(tool => tool.function.name)).toEqual(['read_file'])
    expect(chunks).toContainEqual({ type: 'block-end', index: 0, block: { type: 'text', text: 'bridged' } })
  })
})

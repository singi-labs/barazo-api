import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createActorTypeaheadService,
  ACTOR_TYPEAHEAD_CACHE_TIMEOUT_MS as CACHE_TIMEOUT_MS,
  TERN_MAX_BYTES,
  TERN_TIMEOUT_MS,
  TERN_USER_AGENT,
} from '../../../src/services/actor-typeahead.js'

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never

function makeCache() {
  const store = new Map<string, string>()
  return {
    store,
    get: vi.fn((k: string) => Promise.resolve(store.get(k) ?? null)),
    set: vi.fn((k: string, v: string) => {
      store.set(k, v)
      return Promise.resolve('OK')
    }),
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('actor typeahead service', () => {
  let cache: ReturnType<typeof makeCache>
  const fetchFn = vi.fn()

  function svc() {
    return createActorTypeaheadService({ cache: cache as never, logger, fetchFn })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    cache = makeCache()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns only the contract fields and calls tern with UA, q and limit', async () => {
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [
          {
            did: 'did:plc:a',
            handle: 'alice.test',
            displayName: 'Alice',
            avatar: 'https://cdn.bsky.app/a.jpg',
            labels: [],
            createdAt: '2024-01-01T00:00:00Z',
          },
        ],
      })
    )
    const result = await svc().search('ali', 5)
    expect(result).toEqual([
      {
        did: 'did:plc:a',
        handle: 'alice.test',
        displayName: 'Alice',
        avatar: 'https://cdn.bsky.app/a.jpg',
      },
    ])
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    const u = new URL(url)
    expect(u.origin + u.pathname).toBe(
      'https://typeahead.cove.town/xrpc/app.bsky.actor.searchActorsTypeahead'
    )
    expect(u.searchParams.get('q')).toBe('ali')
    expect(u.searchParams.get('limit')).toBe('5')
    expect((init.headers as Record<string, string>)['User-Agent']).toBe(TERN_USER_AGENT)
    expect(TERN_USER_AGENT).toBe('Barazo/1.0 (+https://barazo.forum)')
    expect(init.signal).toBeDefined()
    expect(TERN_TIMEOUT_MS).toBeLessThanOrEqual(1000)
  })

  it('returns [] without calling upstream for empty or whitespace query', async () => {
    expect(await svc().search('', 8)).toEqual([])
    expect(await svc().search('   ', 8)).toEqual([])
    expect(await svc().search('@', 8)).toEqual([])
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('trims and strips a leading @', async () => {
    fetchFn.mockResolvedValue(jsonResponse({ actors: [] }))
    await svc().search('  @bob ', 8)
    const [url] = fetchFn.mock.calls[0] as [string]
    expect(new URL(url).searchParams.get('q')).toBe('bob')
  })

  it('drops labeled and invalid-handle actors and non-https avatars', async () => {
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [
          { did: 'did:plc:1', handle: 'a.test', labels: [{ val: '!no-unauthenticated' }] },
          { did: 'did:plc:2', handle: 'b.test', labels: [{ val: '!hide' }] },
          { did: 'did:plc:3', handle: 'handle.invalid' },
          {
            did: 'did:plc:4',
            handle: 'd.test',
            avatar: 'http://x/a.jpg',
            labels: [{ val: 'other' }],
          },
          { did: 'did:plc:5', handle: 'e.test', avatar: 'javascript:alert(1)' },
        ],
      })
    )
    const result = await svc().search('x', 8)
    expect(result).toEqual([
      { did: 'did:plc:4', handle: 'd.test' },
      { did: 'did:plc:5', handle: 'e.test' },
    ])
  })

  it('drops Bridgy Fed accounts but keeps handles that merely contain brid', async () => {
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [
          { did: 'did:plc:1', handle: 'alice.ap.brid.gy' },
          { did: 'did:plc:2', handle: 'site.example.web.brid.gy' },
          { did: 'did:plc:3', handle: 'Bob.AP.BRID.GY' },
          { did: 'did:plc:4', handle: 'bridget.test' },
          { did: 'did:plc:5', handle: 'brid.gy.example.com' },
        ],
      })
    )
    const result = await svc().search('x', 8)
    expect(result).toEqual([
      { did: 'did:plc:4', handle: 'bridget.test' },
      { did: 'did:plc:5', handle: 'brid.gy.example.com' },
    ])
  })

  it('caps results at the requested limit', async () => {
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [1, 2, 3].map((n) => ({
          did: `did:plc:${String(n)}`,
          handle: `h${String(n)}.test`,
        })),
      })
    )
    expect(await svc().search('h', 2)).toHaveLength(2)
  })

  it('fails open on network error, non-200 and malformed body', async () => {
    fetchFn.mockRejectedValueOnce(new Error('boom'))
    expect(await svc().search('q1', 8)).toEqual([])
    fetchFn.mockResolvedValueOnce(jsonResponse({}, 500))
    expect(await svc().search('q2', 8)).toEqual([])
    fetchFn.mockResolvedValueOnce(jsonResponse({ nope: true }))
    expect(await svc().search('q3', 8)).toEqual([])
    fetchFn.mockResolvedValueOnce(new Response('not json', { status: 200 }))
    expect(await svc().search('q4', 8)).toEqual([])
  })

  it('fails open on timeout', async () => {
    fetchFn.mockRejectedValue(new DOMException('timed out', 'TimeoutError'))
    expect(await svc().search('slow', 8)).toEqual([])
  })

  it('caches results under a hashed key without raw query text', async () => {
    fetchFn.mockResolvedValue(jsonResponse({ actors: [{ did: 'did:plc:a', handle: 'a.test' }] }))
    const s = svc()
    const first = await s.search('Secret', 8)
    const second = await s.search('  @secret', 8)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(second).toEqual(first)
    const setCall = cache.set.mock.calls[0] as unknown[]
    expect(String(setCall[0])).not.toMatch(/secret/i)
    expect(setCall[2]).toBe('EX')
    expect(setCall[3]).toBeGreaterThan(0)
    expect(setCall[3]).toBeLessThanOrEqual(120)
  })

  it('does not cache failures', async () => {
    fetchFn.mockRejectedValue(new Error('down'))
    await svc().search('abc', 8)
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('still works when the cache throws', async () => {
    cache.get.mockRejectedValue(new Error('valkey down'))
    cache.set.mockRejectedValue(new Error('valkey down'))
    fetchFn.mockResolvedValue(jsonResponse({ actors: [{ did: 'did:plc:a', handle: 'a.test' }] }))
    expect(await svc().search('abc', 8)).toHaveLength(1)
  })

  it('skips individual malformed actors instead of failing the whole response', async () => {
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [
          { did: 'did:plc:a', handle: 'a.test', displayName: null },
          { did: 'did:plc:b', handle: 'b.test', displayName: 'B' },
          'garbage',
        ],
      })
    )
    expect(await svc().search('x', 8)).toEqual([
      { did: 'did:plc:b', handle: 'b.test', displayName: 'B' },
    ])
  })

  it('skips actors with invalid DIDs or over-long handles and drops !takedown', async () => {
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [
          { did: 'not-a-did', handle: 'a.test' },
          { did: 'did:plc:<script>', handle: 'b.test' },
          { did: 'did:plc:c', handle: 'h'.repeat(254) },
          { did: 'did:plc:d', handle: 'd.test', labels: [{ val: '!takedown' }] },
          { did: 'did:web:example.com', handle: 'ok.test' },
        ],
      })
    )
    expect(await svc().search('x', 8)).toEqual([{ did: 'did:web:example.com', handle: 'ok.test' }])
  })

  it('rejects oversized responses by content-length header', async () => {
    fetchFn.mockResolvedValue(
      new Response(JSON.stringify({ actors: [] }), {
        status: 200,
        headers: { 'content-length': String(TERN_MAX_BYTES + 1) },
      })
    )
    expect(await svc().search('big1', 8)).toEqual([])
    expect(cache.set).not.toHaveBeenCalled()
  })

  it('aborts reading a body that exceeds the cap without a content-length', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(32)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1
        if (sent > 100) {
          controller.close()
          return
        }
        controller.enqueue(chunk)
      },
    })
    fetchFn.mockResolvedValue(new Response(body, { status: 200 }))
    expect(await svc().search('big2', 8)).toEqual([])
    expect(sent).toBeLessThan(10)
  })

  it('validates handle syntax case-insensitively and skips bad handles', async () => {
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [
          { did: 'did:plc:1', handle: 'nodots' },
          { did: 'did:plc:2', handle: 'bad_char.test' },
          { did: 'did:plc:3', handle: '-lead.test' },
          { did: 'did:plc:4', handle: 'Alice.Example.COM' },
          { did: 'did:plc:5', handle: 'a.1' },
        ],
      })
    )
    expect(await svc().search('x', 8)).toEqual([{ did: 'did:plc:4', handle: 'Alice.Example.COM' }])
  })

  it('sanitizes displayName: strips control and bidi chars, caps, drops empty', async () => {
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [
          { did: 'did:plc:1', handle: 'a.test', displayName: 'Al\u202Eice\u0000\u200F' },
          { did: 'did:plc:2', handle: 'b.test', displayName: '\u202E \u0007 ' },
          { did: 'did:plc:3', handle: 'c.test', displayName: 'x'.repeat(700) },
        ],
      })
    )
    const result = await svc().search('x', 8)
    expect(result[0]).toEqual({ did: 'did:plc:1', handle: 'a.test', displayName: 'Alice' })
    expect(result[1]).toEqual({ did: 'did:plc:2', handle: 'b.test' })
    expect(result[2]?.displayName).toHaveLength(640)
  })

  it('only passes avatars hosted on cdn.bsky.app over https', async () => {
    const mk = (n: number, avatar: string) => ({
      did: `did:plc:${String(n)}`,
      handle: `h${String(n)}.test`,
      avatar,
    })
    fetchFn.mockResolvedValue(
      jsonResponse({
        actors: [
          mk(1, 'https://cdn.bsky.app/img/a.jpg'),
          mk(2, 'https://evil.example/a.jpg'),
          mk(3, 'https://cdn.bsky.app.evil.example/a.jpg'),
          mk(4, 'http://cdn.bsky.app/a.jpg'),
        ],
      })
    )
    const result = await svc().search('x', 8)
    expect(result.map((a) => a.avatar)).toEqual([
      'https://cdn.bsky.app/img/a.jpg',
      undefined,
      undefined,
      undefined,
    ])
  })

  it('strips only a single leading @ after trimming', async () => {
    fetchFn.mockResolvedValue(jsonResponse({ actors: [] }))
    await svc().search(' @@bob ', 8)
    const [url] = fetchFn.mock.calls[0] as [string]
    expect(new URL(url).searchParams.get('q')).toBe('@bob')
  })

  it('treats a stalled cache read as a miss', async () => {
    cache.get.mockImplementation(() => new Promise(() => undefined))
    fetchFn.mockResolvedValue(jsonResponse({ actors: [{ did: 'did:plc:a', handle: 'a.test' }] }))
    const started = Date.now()
    expect(await svc().search('abc', 8)).toHaveLength(1)
    expect(Date.now() - started).toBeLessThan(CACHE_TIMEOUT_MS + 300)
    expect(logger.debug).toHaveBeenCalled()
  })

  it('does not wait for a stalled cache write', async () => {
    cache.set.mockImplementation(() => new Promise(() => undefined))
    fetchFn.mockResolvedValue(jsonResponse({ actors: [{ did: 'did:plc:a', handle: 'a.test' }] }))
    const started = Date.now()
    expect(await svc().search('abc', 8)).toHaveLength(1)
    expect(Date.now() - started).toBeLessThan(CACHE_TIMEOUT_MS)
  })

  it('returns [] when the response body stalls past the timeout', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"actors":['))
      },
    })
    fetchFn.mockResolvedValue(new Response(body, { status: 200 }))
    const started = Date.now()
    expect(await svc().search('stall', 8)).toEqual([])
    expect(Date.now() - started).toBeLessThan(TERN_TIMEOUT_MS + 500)
    expect(cache.set).not.toHaveBeenCalled()
  })
})

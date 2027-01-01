import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createActorTypeaheadService,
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
})

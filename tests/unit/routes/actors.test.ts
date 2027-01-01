import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import rateLimit from '@fastify/rate-limit'

const mockSearch = vi.fn()
vi.mock('../../../src/services/actor-typeahead.js', () => ({
  createActorTypeaheadService: vi.fn(() => ({ search: mockSearch })),
}))

import { actorRoutes } from '../../../src/routes/actors.js'

async function buildTestApp(max = 100): Promise<FastifyInstance> {
  const app = Fastify({ logger: false })
  app.decorate('env', { RATE_LIMIT_READ_ANON: max } as never)
  app.decorate('cache', {} as never)
  await app.register(rateLimit, { max: 1000, timeWindow: '1 minute' })
  await app.register(actorRoutes())
  await app.ready()
  return app
}

describe('GET /api/actors/typeahead', () => {
  let app: FastifyInstance
  const extraApps: FastifyInstance[] = []

  beforeEach(async () => {
    vi.clearAllMocks()
    mockSearch.mockResolvedValue([])
    app = await buildTestApp()
  })
  afterEach(async () => {
    await app.close()
    await Promise.all(extraApps.splice(0).map((a) => a.close()))
  })

  it('returns actors for a query with default limit 8', async () => {
    mockSearch.mockResolvedValue([{ did: 'did:plc:a', handle: 'a.test' }])
    const res = await app.inject({ method: 'GET', url: '/api/actors/typeahead?q=ali' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ actors: [{ did: 'did:plc:a', handle: 'a.test' }] })
    expect(mockSearch).toHaveBeenCalledWith('ali', 8)
  })

  it('passes a custom limit', async () => {
    await app.inject({ method: 'GET', url: '/api/actors/typeahead?q=ali&limit=3' })
    expect(mockSearch).toHaveBeenCalledWith('ali', 3)
  })

  it('passes the raw q to the service, which normalizes once', async () => {
    await app.inject({ method: 'GET', url: '/api/actors/typeahead?q=%40%40bob' })
    expect(mockSearch).toHaveBeenCalledWith('@@bob', 8)
  })

  it('returns empty actors for empty, missing or whitespace q', async () => {
    for (const url of [
      '/api/actors/typeahead?q=',
      '/api/actors/typeahead',
      '/api/actors/typeahead?q=%20%20',
      '/api/actors/typeahead?q=%40',
    ]) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ actors: [] })
    }
  })

  it('returns 400 for q longer than 64 characters', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/actors/typeahead?q=${'a'.repeat(65)}`,
    })
    expect(res.statusCode).toBe(400)
  })

  it('returns 400 for out-of-range limit', async () => {
    for (const l of ['0', '11', 'abc']) {
      const res = await app.inject({ method: 'GET', url: `/api/actors/typeahead?q=a&limit=${l}` })
      expect(res.statusCode).toBe(400)
    }
  })

  it('never returns 5xx when the service throws', async () => {
    mockSearch.mockRejectedValue(new Error('boom'))
    const res = await app.inject({ method: 'GET', url: '/api/actors/typeahead?q=a' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ actors: [] })
  })

  it('is rate limited per route', async () => {
    const limited = await buildTestApp(2)
    extraApps.push(limited)
    const codes: number[] = []
    for (let i = 0; i < 3; i++) {
      const res = await limited.inject({ method: 'GET', url: '/api/actors/typeahead?q=a' })
      codes.push(res.statusCode)
    }
    expect(codes).toEqual([200, 200, 429])
  })
})

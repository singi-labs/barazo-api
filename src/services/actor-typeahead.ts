import { createHash } from 'node:crypto'
import type { Cache } from '../cache/index.js'
import type { Logger } from '../lib/logger.js'
import {
  MAX_DISPLAY_NAME_LENGTH,
  normalizeActorQuery,
  ternActorSchema,
  ternEnvelopeSchema,
} from '../validation/actors.js'
import type { ActorSuggestion } from '../validation/actors.js'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const TERN_URL = 'https://typeahead.cove.town/xrpc/app.bsky.actor.searchActorsTypeahead'
export const TERN_TIMEOUT_MS = 500
export const ACTOR_TYPEAHEAD_CACHE_TIMEOUT_MS = 100
export const TERN_MAX_BYTES = 256 * 1024
export const TERN_USER_AGENT = 'Barazo/1.0 (+https://barazo.forum)'
export const ACTOR_TYPEAHEAD_CACHE_TTL = 60 // seconds
const CACHE_PREFIX = 'barazo:actor-typeahead:'
const BLOCKED_LABELS = new Set(['!no-unauthenticated', '!hide', '!takedown'])
const INVALID_HANDLE = 'handle.invalid'
// Bridgy Fed mirrors (*.ap.brid.gy, *.web.brid.gy) duplicate real accounts and cannot use OAuth
const BRIDGY_SUFFIX = '.brid.gy'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ActorTypeaheadService {
  /**
   * Search network-wide atproto accounts via tern. Never throws: any upstream
   * failure, timeout or malformed response yields an empty list.
   */
  search(query: string, limit: number): Promise<ActorSuggestion[]>
}

interface ActorTypeaheadDeps {
  cache: Pick<Cache, 'get' | 'set'>
  logger: Logger
  /** Injectable for tests; defaults to global fetch. */
  fetchFn?: typeof fetch
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cacheKey(query: string, limit: number): string {
  const hash = createHash('sha256')
    .update(`${query.toLowerCase()}\0${String(limit)}`)
    .digest('hex')
  return `${CACHE_PREFIX}${hash}`
}

const AVATAR_HOST = 'cdn.bsky.app'
// C0/C1 controls, zero-width and bidi formatting characters
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g

function isAllowedAvatar(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === AVATAR_HOST
  } catch {
    return false
  }
}

function cleanDisplayName(value: string): string {
  return value.replace(UNSAFE_TEXT, '').trim().slice(0, MAX_DISPLAY_NAME_LENGTH).trim()
}

/** Resolve after `ms` with a sentinel so a slow cache cannot block the response. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      resolve(TIMED_OUT)
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer)
  })
}

const TIMED_OUT = Symbol('timed-out')

/** Reject when the signal aborts, cancelling the reader so stalled bodies cannot hang. */
function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void reader.cancel().catch(() => undefined)
      reject(new Error('Tern typeahead body read aborted'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort)
    })
  })
}

/**
 * Read a response body as text, aborting once it exceeds `maxBytes`.
 * Returns null when the cap is exceeded.
 */
async function readBodyCapped(
  res: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined)
    return null
  }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let received = 0
  let text = ''
  for (;;) {
    const { done, value } = await raceAbort(reader.read(), signal, reader)
    if (done) break
    received += value.byteLength
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createActorTypeaheadService(deps: ActorTypeaheadDeps): ActorTypeaheadService {
  const { cache, logger } = deps
  const fetchFn = deps.fetchFn ?? fetch

  async function readCache(key: string): Promise<ActorSuggestion[] | null> {
    try {
      const raw = await withTimeout(cache.get(key), ACTOR_TYPEAHEAD_CACHE_TIMEOUT_MS)
      if (raw === TIMED_OUT) {
        logger.debug('Actor typeahead cache read timed out')
        return null
      }
      return raw ? (JSON.parse(raw) as ActorSuggestion[]) : null
    } catch (err) {
      logger.warn({ err }, 'Actor typeahead cache read failed')
      return null
    }
  }

  /** Fire-and-forget: the response never waits for the cache write. */
  function writeCache(key: string, actors: ActorSuggestion[]): void {
    void (async () => {
      try {
        await cache.set(key, JSON.stringify(actors), 'EX', ACTOR_TYPEAHEAD_CACHE_TTL)
      } catch (err) {
        logger.warn({ err }, 'Actor typeahead cache write failed')
      }
    })()
  }

  async function fetchFromTern(query: string, limit: number): Promise<ActorSuggestion[] | null> {
    const url = new URL(TERN_URL)
    url.searchParams.set('q', query)
    url.searchParams.set('limit', String(limit))

    try {
      const signal = AbortSignal.timeout(TERN_TIMEOUT_MS)
      const res = await fetchFn(url.toString(), {
        headers: { 'User-Agent': TERN_USER_AGENT, Accept: 'application/json' },
        signal,
      })
      if (!res.ok) {
        logger.warn({ status: res.status }, 'Tern typeahead returned non-OK status')
        return null
      }
      const text = await readBodyCapped(res, TERN_MAX_BYTES, signal)
      if (text === null) {
        logger.warn('Tern typeahead response exceeded size cap')
        return null
      }
      const parsed = ternEnvelopeSchema.safeParse(JSON.parse(text))
      if (!parsed.success) {
        logger.warn('Tern typeahead returned a malformed response')
        return null
      }

      const actors: ActorSuggestion[] = []
      for (const raw of parsed.data.actors) {
        const result = ternActorSchema.safeParse(raw)
        if (!result.success) continue
        const actor = result.data
        if (actor.handle === INVALID_HANDLE) continue
        if (actor.handle.toLowerCase().endsWith(BRIDGY_SUFFIX)) continue
        if (actor.labels?.some((l) => BLOCKED_LABELS.has(l.val))) continue
        const item: ActorSuggestion = { did: actor.did, handle: actor.handle }
        const displayName = actor.displayName ? cleanDisplayName(actor.displayName) : ''
        if (displayName) item.displayName = displayName
        if (actor.avatar && isAllowedAvatar(actor.avatar)) item.avatar = actor.avatar
        actors.push(item)
        if (actors.length >= limit) break
      }
      return actors
    } catch (err) {
      logger.warn({ err }, 'Tern typeahead request failed')
      return null
    }
  }

  return {
    async search(rawQuery, limit) {
      const query = normalizeActorQuery(rawQuery)
      if (query.length === 0) return []

      const key = cacheKey(query, limit)
      const cached = await readCache(key)
      if (cached) return cached

      const actors = await fetchFromTern(query, limit)
      if (actors === null) return []

      writeCache(key, actors)
      return actors
    },
  }
}

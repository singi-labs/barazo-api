import type { FastifyPluginCallback } from 'fastify'
import { badRequest, errorResponseSchema } from '../lib/api-errors.js'
import { createActorTypeaheadService } from '../services/actor-typeahead.js'
import {
  actorTypeaheadQuerySchema,
  ACTOR_TYPEAHEAD_DEFAULT_LIMIT,
  ACTOR_TYPEAHEAD_MAX_LIMIT,
  ACTOR_TYPEAHEAD_MAX_QUERY_LENGTH,
} from '../validation/actors.js'

// ---------------------------------------------------------------------------
// OpenAPI JSON Schema definitions
// ---------------------------------------------------------------------------

const actorSuggestionJsonSchema = {
  type: 'object' as const,
  required: ['did', 'handle'],
  properties: {
    did: { type: 'string' as const },
    handle: { type: 'string' as const },
    displayName: { type: 'string' as const },
    avatar: { type: 'string' as const },
  },
}

// ---------------------------------------------------------------------------
// Actor routes plugin
// ---------------------------------------------------------------------------

/**
 * Actor routes.
 *
 * - GET /api/actors/typeahead -- public atproto account suggestions, proxied
 *   server-side through tern so browsers never contact a third party.
 */
export function actorRoutes(): FastifyPluginCallback {
  return (app, _opts, done) => {
    const { env } = app
    const typeahead = createActorTypeaheadService({ cache: app.cache, logger: app.log })

    app.get(
      '/api/actors/typeahead',
      {
        config: { rateLimit: { max: env.RATE_LIMIT_READ_ANON, timeWindow: '1 minute' } },
        schema: {
          tags: ['Actors'],
          summary: 'Suggest atproto accounts for a partial handle or name',
          querystring: {
            type: 'object',
            properties: {
              q: { type: 'string', maxLength: ACTOR_TYPEAHEAD_MAX_QUERY_LENGTH },
              limit: {
                type: 'string',
                description: `1-${String(ACTOR_TYPEAHEAD_MAX_LIMIT)}, default ${String(ACTOR_TYPEAHEAD_DEFAULT_LIMIT)}`,
              },
            },
          },
          response: {
            200: {
              type: 'object',
              properties: {
                actors: { type: 'array', items: actorSuggestionJsonSchema },
              },
            },
            400: errorResponseSchema,
          },
        },
      },
      async (request) => {
        const parsed = actorTypeaheadQuerySchema.safeParse(request.query)
        if (!parsed.success) {
          throw badRequest('Invalid typeahead parameters')
        }
        const { q, limit } = parsed.data
        if (q.length === 0) return { actors: [] }

        try {
          return { actors: await typeahead.search(q, limit) }
        } catch (err) {
          request.log.warn({ err }, 'Actor typeahead failed')
          return { actors: [] }
        }
      }
    )

    done()
  }
}

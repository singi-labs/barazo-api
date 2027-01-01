import { z } from 'zod/v4'

// ---------------------------------------------------------------------------
// Query schema
// ---------------------------------------------------------------------------

export const ACTOR_TYPEAHEAD_MAX_QUERY_LENGTH = 64
export const ACTOR_TYPEAHEAD_DEFAULT_LIMIT = 8
export const ACTOR_TYPEAHEAD_MAX_LIMIT = 10

/** Normalize a typeahead query: trim, strip one leading `@`, trim again. */
export function normalizeActorQuery(raw: string): string {
  return raw.trim().replace(/^@/, '').trim()
}

/** Schema for GET /api/actors/typeahead query parameters. */
export const actorTypeaheadQuerySchema = z.object({
  q: z
    .string()
    .max(ACTOR_TYPEAHEAD_MAX_QUERY_LENGTH, 'Query must be at most 64 characters')
    .default('')
    .transform(normalizeActorQuery),
  limit: z
    .string()
    .transform((val) => Number(val))
    .pipe(z.number().int().min(1).max(ACTOR_TYPEAHEAD_MAX_LIMIT))
    .optional()
    .default(ACTOR_TYPEAHEAD_DEFAULT_LIMIT),
})

export type ActorTypeaheadQuery = z.infer<typeof actorTypeaheadQuerySchema>

// ---------------------------------------------------------------------------
// Upstream (tern) response schema
// ---------------------------------------------------------------------------

export const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/
export const MAX_HANDLE_LENGTH = 253

/** Envelope only: individual actors are validated one by one. */
export const ternEnvelopeSchema = z.object({ actors: z.array(z.unknown()) })

export const ternActorSchema = z.object({
  did: z.string().regex(DID_PATTERN),
  handle: z.string().min(1).max(MAX_HANDLE_LENGTH),
  displayName: z.string().optional(),
  avatar: z.string().optional(),
  labels: z.array(z.object({ val: z.string() }).loose()).optional(),
})

export type ActorSuggestion = {
  did: string
  handle: string
  displayName?: string
  avatar?: string
}

/**
 * `?expand=…`: related records embedded in the answer of a read.
 *
 * Stripe pattern: a single call returns invoice + customer + line items +
 * payments instead of forcing the caller to make 4 round-trips. For agents
 * passing the response into their own context, this is the difference
 * between 200 and 4000 tokens.
 *
 * Each endpoint declares what it can embed, and the schema of each embed,
 * once: the query parameter, the documented answer and the allowlist
 * parseExpand reads all come from that declaration, so a key cannot be
 * accepted and left out of the documentation. Unknown values produce a 400
 * VALIDATION_ERROR rather than being silently ignored: agents that typo
 * expansions deserve a clear error.
 *
 * Usage:
 *
 *   const EXPAND = defineExpand({ customer: Customer, items: z.array(Item) })
 *
 *   registerEndpoint({
 *     request: { query: z.object(EXPAND.query) },
 *     response: { success: dataEnvelope(Invoice.extend(EXPAND.response)) },
 *   })
 *
 *   const result = parseExpand(url, EXPAND.keys)
 *   // result.expand: Set<'customer' | 'items'>, empty if no ?expand param
 *   if (result.ok && result.expand.has('customer')) { ... }
 */

import { z } from 'zod'

/**
 * What one endpoint can embed: a schema for the answer under each key. An
 * embed's own `.describe()` text follows the sentence that says which
 * parameter it comes with.
 */
export function defineExpand<E extends Record<string, z.ZodType>>(embeds: E) {
  const keys = Object.keys(embeds) as Array<keyof E & string>
  return {
    /** The allowlist, for parseExpand. */
    keys,
    /** Spread into the endpoint's `request.query`. */
    query: {
      expand: z
        .string()
        .optional()
        .describe(
          `Comma-separated related records to embed: ${keys.join(', ')}. An unknown key returns 400 VALIDATION_ERROR.`,
        ),
    },
    /** Extends the endpoint's response record: every embed, optional. */
    response: Object.fromEntries(
      keys.map((key) => {
        const own = embeds[key].description
        return [key, embeds[key].describe(`Only with ?expand=${key}.${own ? ` ${own}` : ''}`).optional()]
      }),
    ) as { [K in keyof E]: z.ZodOptional<E[K]> },
  }
}

export interface ParseExpandResult<K extends string> {
  ok: true
  expand: Set<K>
}

export interface ParseExpandError {
  ok: false
  invalidKeys: string[]
  allowed: readonly string[]
}

/**
 * Parse `?expand=a,b,c` from a URL against a per-endpoint allowlist.
 *
 * Returns either `{ ok: true, expand: Set<K> }` for valid input (including
 * the empty case when the parameter is absent), or `{ ok: false, invalidKeys,
 * allowed }` listing the unrecognised keys so the caller can build a
 * VALIDATION_ERROR detail.
 *
 * Whitespace around comma-separated keys is trimmed. Duplicate keys collapse
 * to a single Set entry.
 */
export function parseExpand<K extends string>(
  url: URL,
  allowed: readonly K[],
): ParseExpandResult<K> | ParseExpandError {
  const raw = url.searchParams.get('expand')
  if (!raw) return { ok: true, expand: new Set<K>() }

  const requested = raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
  const allowedSet = new Set<string>(allowed)
  const expand = new Set<K>()
  const invalidKeys: string[] = []

  for (const key of requested) {
    if (allowedSet.has(key)) {
      expand.add(key as K)
    } else if (!invalidKeys.includes(key)) {
      invalidKeys.push(key)
    }
  }

  if (invalidKeys.length > 0) {
    return { ok: false, invalidKeys, allowed }
  }
  return { ok: true, expand }
}

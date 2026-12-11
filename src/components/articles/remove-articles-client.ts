import { mapWithConcurrency } from '@/lib/concurrency'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { notifySessionExpired } from '@/lib/auth/session-timeout-shared'

/** Articles removed at once: the batch actions on the transactions page run as many. */
const CONCURRENCY = 5

/** How many articles the toast names before it counts the rest. */
export const NAMED_ARTICLES = 5

/** What became of a removal of several articles. Every id asked for is in one of the three lists. */
export interface RemoveArticlesAnswer {
  /** Gone, an article somebody else removed in the meantime included. */
  removedIds: string[]
  /** Kept by the server: they stand on an invoice (ARTICLE_IN_USE). */
  inUseIds: string[]
  /** Not removed: a request failed, and those after it were not sent. */
  failedIds: string[]
  /** What the failed request answered, in the person's language. Null when none failed. */
  failure: string | null
}

type Outcome = 'removed' | 'in_use' | 'failed'

function errorCode(body: unknown): string | null {
  const error = (body as { error?: { code?: unknown } } | null)?.error
  return typeof error?.code === 'string' ? error.code : null
}

/**
 * Several articles leave the register: the article page's own Ta bort
 * (DELETE /api/articles/:id) once per article, so the rule for what may go
 * is the same one. An article on an invoice is kept and never stops the
 * rest; any other failure (signed out, the server down) ends the run. Never
 * throws.
 */
export async function removeArticles(ids: readonly string[], locale: ErrorLocale): Promise<RemoveArticlesAnswer> {
  let failure: string | null = null

  const outcomes = await mapWithConcurrency(ids, CONCURRENCY, async (id): Promise<Outcome> => {
    if (failure !== null) return 'failed'
    try {
      const res = await fetch(`/api/articles/${id}`, { method: 'DELETE' })
      if (res.ok) return 'removed'
      notifySessionExpired(res)
      const body: unknown = await res.json().catch(() => null)
      const code = errorCode(body)
      if (code === 'ARTICLE_NOT_FOUND') return 'removed'
      if (code === 'ARTICLE_IN_USE') return 'in_use'
      failure ??= getErrorMessage(body, { context: 'article', statusCode: res.status, locale })
    } catch (err) {
      failure ??= getErrorMessage(err, { context: 'article', locale })
    }
    return 'failed'
  })

  const withOutcome = (outcome: Outcome) => ids.filter((_, index) => outcomes[index] === outcome)
  return { removedIds: withOutcome('removed'), inUseIds: withOutcome('in_use'), failedIds: withOutcome('failed'), failure }
}

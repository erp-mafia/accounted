/**
 * Deactivating many articles under one approval: the operation
 * articles.deactivate (lib/operations/articles.ts), which
 * gnubok_deactivate_articles is generated from. Before it an agent cleaning
 * up an import staged one gnubok_update_article per article, and a person
 * approved each.
 *
 * Each article is set inactive through updateArticle (./article-commands.ts),
 * the write behind Inaktivera on the article and gnubok_update_article
 * (active: false),
 * so it leaves the pickers and keeps its history, and each is answered on its
 * own row:
 *   - deactivate / deactivated: active is set false;
 *   - already_inactive: nothing to do;
 *   - refused: ARTICLE_NOT_FOUND, not one of the company's articles;
 *   - failed: the database did not answer for this article (the commit
 *     only; nothing else changes).
 *
 * The dry run (the staging preview) changes nothing and names the articles
 * that will be deactivated; the staging keeps only those. When no article at
 * all would change the call is refused: ARTICLE_NOT_FOUND for a single
 * unknown id, otherwise ARTICLES_NONE_TO_DEACTIVATE with every row.
 */
import { mapWithConcurrency } from '@/lib/concurrency'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { updateArticle } from './article-commands'

/** Articles per call: the size of the other bulk tools (gnubok_bulk_book_transactions). */
export const DEACTIVATE_ARTICLES_MAX = 200

/** Articles written at once on a commit. */
const CONCURRENCY = 8

/** What became of an article: deactivate on the dry run, deactivated on the commit. */
export const ARTICLE_DEACTIVATION_OUTCOMES = ['deactivate', 'deactivated', 'already_inactive', 'refused', 'failed'] as const
export type ArticleDeactivationOutcome = (typeof ARTICLE_DEACTIVATION_OUTCOMES)[number]

export interface ArticleDeactivationRow {
  article_id: string
  name: string | null
  article_number: string | null
  outcome: ArticleDeactivationOutcome
  /** Why the article is not deactivated. Null otherwise. */
  code: string | null
}

export interface ArticlesDeactivation {
  deactivated_count: number
  skipped_count: number
  articles: ArticleDeactivationRow[]
}

interface StoredArticle {
  id: string
  name: string | null
  article_number: string | null
  active: boolean | null
}

const changes = (row: ArticleDeactivationRow) => row.outcome === 'deactivate' || row.outcome === 'deactivated'

export async function deactivateArticles(
  ctx: OperationContext,
  articleIds: readonly string[],
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<ArticlesDeactivation>> {
  const { supabase, companyId } = ctx
  const ids = [...new Set(articleIds)]

  const read = await readInSlices<StoredArticle>(ids, (slice) =>
    supabase.from('articles').select('id, name, article_number, active').eq('company_id', companyId).in('id', slice),
  )
  if (read.error) return { ok: false, code: 'UNKNOWN_ERROR', error: read.error }
  const stored = new Map(read.data.map((article) => [article.id, article]))

  const failures: unknown[] = []
  const rows = await mapWithConcurrency(ids, CONCURRENCY, async (id): Promise<ArticleDeactivationRow> => {
    const article = stored.get(id)
    const row: ArticleDeactivationRow = {
      article_id: id,
      name: article?.name ?? null,
      article_number: article?.article_number ?? null,
      outcome: 'refused',
      code: null,
    }
    if (!article) return { ...row, code: 'ARTICLE_NOT_FOUND' }
    if (article.active === false) return { ...row, outcome: 'already_inactive' }
    if (dryRun) return { ...row, outcome: 'deactivate' }

    const outcome = await updateArticle(ctx, id, { active: false }, { dryRun: false })
    if (outcome.ok) return { ...row, outcome: 'deactivated' }
    if (outcome.code === 'ARTICLE_NOT_FOUND') return { ...row, code: outcome.code }
    failures.push(outcome.error)
    return { ...row, outcome: 'failed', code: 'UNKNOWN_ERROR' }
  })

  const changed = rows.filter(changes)
  if (changed.length === 0) {
    if (failures.length > 0) return { ok: false, code: 'UNKNOWN_ERROR', error: failures[0] }
    if (ids.length === 1 && rows[0].code === 'ARTICLE_NOT_FOUND') {
      return { ok: false, code: 'ARTICLE_NOT_FOUND', details: { article_id: ids[0] } }
    }
    return { ok: false, code: 'ARTICLES_NONE_TO_DEACTIVATE', details: { articles: rows } }
  }

  const skipped = rows.length - changed.length
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        deactivate_count: changed.length,
        ...(skipped > 0 ? { skip_count: skipped } : {}),
        article_names: changed.map((row) => row.name ?? row.article_id),
        articles: rows,
      },
    }
  }
  return { ok: true, data: { deactivated_count: changed.length, skipped_count: skipped, articles: rows } }
}

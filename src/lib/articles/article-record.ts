/**
 * The article as the v1 API answers it, defined once: the list, GET one,
 * create, change and the two batch calls all return exactly these fields.
 *
 * Every write is a shared command (./article-commands.ts), the one the
 * dashboard and an approved agent proposal run; here its row is only cut to
 * the record. v1 runs on the service role, where no RLS applies, so every read
 * below filters on the company itself.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { applyListPage, takeListPage } from '@/lib/api/v1/pagination'
import { dbError } from '@/lib/errors/db-error'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { fetchAllRows, PAGE_SIZE } from '@/lib/supabase/fetch-all'
import { createArticle, updateArticle, type ArticleCreateInput, type ArticleUpdateInput } from './article-commands'

export const ArticleRecordSchema = z.object({
  id: z.string().uuid(),
  article_number: z.string().nullable(),
  name: z.string(),
  name_en: z.string().nullable(),
  type: z.enum(['vara', 'tjanst']),
  unit: z.string(),
  price_excl_vat: z.number(),
  currency: z.string(),
  vat_rate: z.number(),
  revenue_account: z.string().nullable(),
  cost_price: z.number().nullable(),
  ean: z.string().nullable(),
  housework_type: z.string().nullable(),
  notes: z.string().nullable(),
  active: z.boolean(),
  created_at: z.string(),
  /** Last change to the row; the watermark for ?updated_since. */
  updated_at: z.string(),
})

export type ArticleRecord = z.infer<typeof ArticleRecordSchema>

/** Explicit projection, never SELECT *: user_id and company_id (internal scoping) stay out. */
const ARTICLE_RECORD_COLUMNS =
  'id, article_number, name, name_en, type, unit, price_excl_vat, currency, vat_rate, revenue_account, cost_price, ean, housework_type, notes, active, created_at, updated_at'

const ARTICLE_RECORD_KEYS = ARTICLE_RECORD_COLUMNS.split(', ')

/** A command's row cut to the record. A field the row lacks (a dry run has no id or timestamps) is null. */
function toArticleRecord(row: object): ArticleRecord {
  const fields = row as Record<string, unknown>
  return Object.fromEntries(ARTICLE_RECORD_KEYS.map((key) => [key, fields[key] ?? null])) as ArticleRecord
}

/** The record the endpoint examples show. */
export const ARTICLE_RECORD_EXAMPLE = {
  id: '0e9c…',
  article_number: 'A-0001',
  name: 'Takarbete',
  name_en: null,
  type: 'tjanst',
  unit: 'tim',
  price_excl_vat: 850,
  currency: 'SEK',
  vat_rate: 25,
  revenue_account: null,
  cost_price: null,
  ean: null,
  housework_type: 'BYGG',
  notes: null,
  active: true,
  created_at: '2026-05-01T09:14:33Z',
  updated_at: '2026-05-01T09:14:33Z',
} satisfies ArticleRecord

// ─────────────────────────────────────────────────────────────────
// Reads
// ─────────────────────────────────────────────────────────────────

/** What narrows the register. Everything given must hold. */
export interface ArticleFilters {
  /** Exactly this article number. */
  articleNumber?: string
  /** Exactly this EAN. */
  ean?: string
  /** Text found anywhere in the name, the article number or the EAN. */
  search?: string
  includeInactive: boolean
}

/**
 * The term anywhere in the name, the number or the EAN, whatever the case.
 *
 * Every character of it is text to look for. The quotes say so to PostgREST,
 * whose filter syntax has commas and parentheses of its own, and `***=` says so
 * to Postgres. A LIKE pattern cannot: PostgREST reads a * in one as %, so
 * "40*30" also found "40x30".
 */
function matchingText<Q extends { or(filters: string): Q }>(query: Q, term: string): Q {
  const text = `"***=${term.replace(/[\\"]/g, '\\$&')}"`
  return query.or(`name.imatch.${text},article_number.imatch.${text},ean.imatch.${text}`)
}

/** The company's articles that match, not yet ordered or cut to a page. */
function articlesQuery(supabase: SupabaseClient, companyId: string, filters: ArticleFilters) {
  let query = supabase.from('articles').select(ARTICLE_RECORD_COLUMNS).eq('company_id', companyId)
  if (!filters.includeInactive) query = query.eq('active', true)
  if (filters.articleNumber) query = query.eq('article_number', filters.articleNumber)
  if (filters.ean) query = query.eq('ean', filters.ean)
  return filters.search ? matchingText(query, filters.search) : query
}

/** One keyset page: created first, or oldest change first from `updatedSince`. Throws the database's error. */
export async function listArticlePage(
  supabase: SupabaseClient,
  companyId: string,
  filters: ArticleFilters,
  page: { limit: number; cursor: string | null; updatedSince: string | null },
): Promise<{ articles: ArticleRecord[]; nextCursor: string | undefined }> {
  const { data, error } = await applyListPage(articlesQuery(supabase, companyId, filters), {
    ...page,
    createdAscending: true,
  }).limit(page.limit + 1)
  if (error) throw dbError(error, null)
  const taken = takeListPage((data ?? []) as ArticleRecord[], page.limit, page.updatedSince)
  return { articles: taken.page, nextCursor: taken.nextCursor }
}

/**
 * Every article that matches: by name, or oldest change first when
 * `updatedSince` is set. Throws the database's error.
 *
 * The changed ones are read page by page from the last row read, not by
 * offset. An article changed meanwhile moves to the end of this order, and an
 * offset would then step over the row that took its place: the caller stores
 * the last updated_at as its next watermark, so that row would stay missed.
 */
export async function listAllArticles(
  supabase: SupabaseClient,
  companyId: string,
  filters: ArticleFilters,
  updatedSince: string | null,
): Promise<ArticleRecord[]> {
  if (!updatedSince) {
    return fetchAllRows<ArticleRecord>(({ from, to }) =>
      articlesQuery(supabase, companyId, filters)
        .order('name', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
  }

  const changed = new Map<string, ArticleRecord>()
  let cursor: string | null = null
  do {
    const page = await listArticlePage(supabase, companyId, filters, { limit: PAGE_SIZE - 1, cursor, updatedSince })
    for (const article of page.articles) {
      // Read twice: the later read is the newer one, at its new place.
      changed.delete(article.id)
      changed.set(article.id, article)
    }
    cursor = page.nextCursor ?? null
  } while (cursor)
  return [...changed.values()]
}

type Failure = Extract<OperationOutcome<never>, { ok: false }>

/** One article of the company, active or not. */
export async function getArticle(
  ctx: OperationContext,
  articleId: string,
): Promise<{ ok: true; data: ArticleRecord } | Failure> {
  const { data, error } = await ctx.supabase
    .from('articles')
    .select(ARTICLE_RECORD_COLUMNS)
    .eq('company_id', ctx.companyId)
    .eq('id', articleId)
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR', error }
  return data ? { ok: true, data } : { ok: false, code: 'ARTICLE_NOT_FOUND' }
}

// ─────────────────────────────────────────────────────────────────
// Writes: the shared commands, answered as the record
// ─────────────────────────────────────────────────────────────────

/** createArticle. The dry run answers the would-be article, its id and timestamps null. */
export async function createArticleRecord(
  ctx: OperationContext,
  input: ArticleCreateInput,
  options: { dryRun: boolean },
): Promise<OperationOutcome<ArticleRecord>> {
  const outcome = await createArticle(ctx, input, options)
  if (!outcome.ok) return outcome
  // active is the column's default: the command leaves it to the database.
  if (outcome.dryRun) return { ...outcome, preview: toArticleRecord({ ...outcome.preview, active: true }) }
  return { ...outcome, data: toArticleRecord(outcome.data) }
}

/**
 * updateArticle. The dry run answers the article as it would be, and in
 * `changes` each field that would get another value, from and to.
 */
export async function updateArticleRecord(
  ctx: OperationContext,
  articleId: string,
  input: ArticleUpdateInput,
  options: { dryRun: boolean },
): Promise<OperationOutcome<ArticleRecord>> {
  const outcome = await updateArticle(ctx, articleId, input, options)
  if (!outcome.ok) return outcome
  if (!outcome.dryRun) return { ...outcome, data: toArticleRecord(outcome.data) }

  const stored = await getArticle(ctx, articleId)
  if (!stored.ok) return stored
  const before: Record<string, unknown> = stored.data
  const sets = Object.entries(outcome.preview.changes as Record<string, unknown>)
  return {
    ok: true,
    dryRun: true,
    preview: {
      ...before,
      ...Object.fromEntries(sets),
      changes: Object.fromEntries(
        sets.filter(([field, to]) => before[field] !== to).map(([field, to]) => [field, { from: before[field], to }]),
      ),
    },
  }
}

/**
 * updateArticleRecord for an article named by its number, exactly as the
 * register holds it (a number names at most one article of a company). The
 * number only names the article here: it is not one of the changes.
 */
export async function updateArticleRecordByNumber(
  ctx: OperationContext,
  articleNumber: string,
  input: ArticleUpdateInput,
  options: { dryRun: boolean },
): Promise<OperationOutcome<ArticleRecord>> {
  const { data, error } = await ctx.supabase
    .from('articles')
    .select('id')
    .eq('company_id', ctx.companyId)
    .eq('article_number', articleNumber)
    .maybeSingle()
  if (error) return { ok: false, code: 'ARTICLE_UPDATE_FAILED', error }
  if (!data) return { ok: false, code: 'ARTICLE_NOT_FOUND' }
  return updateArticleRecord(ctx, data.id, input, options)
}

/**
 * Article register (artikelregister) operations served through the operation
 * doors. Create, update and list stay the hand-written MCP tools and routes
 * they were.
 *
 * articles.deactivate (gnubok_deactivate_articles): one article or up to 200
 * set inactive under one approval, each through the write behind the app's
 * edit and gnubok_update_article (lib/articles/deactivate-many.ts). An agent
 * cleaning up an import staged one approval per article. MCP only. Low risk,
 * as gnubok_update_article with active false: nothing is booked and active
 * true undoes it.
 */
import { z } from 'zod'
import {
  ARTICLE_DEACTIVATION_OUTCOMES,
  DEACTIVATE_ARTICLES_MAX,
  deactivateArticles,
} from '@/lib/articles/deactivate-many'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { defineOperation } from './types'

const ArticleDeactivationRowSchema = z.object({
  article_id: z.string().uuid(),
  name: z.string().nullable(),
  article_number: z.string().nullable(),
  outcome: z
    .enum(ARTICLE_DEACTIVATION_OUTCOMES)
    .describe('deactivated: out of the pickers (deactivate: will be, in the staged preview). refused: code says why. failed: retry this article.'),
  code: z.string().nullable(),
})

export const articlesDeactivate = defineOperation({
  id: 'articles.deactivate',
  kind: 'write',
  scope: 'articles:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Deactivate one or many articles under one approval.',
    description:
      'Sets each article inactive, as Inaktivera on the article does: it leaves the pickers and invoices already issued keep it. Each article is answered on its own row; one already inactive is left as it is. The dry run (the staged preview) names the articles that will be deactivated, and only those are staged. Undo per article with gnubok_update_article active true.',
    useWhen: 'Articles should leave the pickers, e.g. articles an import put into the wrong company, or products no longer sold.',
    doNotUseFor: 'Changing an article\'s price, account or name (gnubok_update_article).',
    pitfalls: [
      'At most 200 article_ids per call: split a larger clean-up into several calls.',
      'ARTICLES_NONE_TO_DEACTIVATE when no article would change (details.articles says why for each); a single unknown id answers ARTICLE_NOT_FOUND.',
    ],
    example: {
      request: { article_ids: ['5b2d…', '6c3e…'] },
      response: {
        data: {
          deactivated_count: 2,
          skipped_count: 0,
          articles: [
            { article_id: '5b2d…', name: 'Konsulttimme', article_number: 'K-100', outcome: 'deactivated', code: null },
            { article_id: '6c3e…', name: 'Resetid', article_number: 'K-101', outcome: 'deactivated', code: null },
          ],
        },
        meta: { request_id: 'req_…', api_version: '2026-05-12' },
      },
    },
  },
  input: z
    .object({
      article_ids: z
        .array(z.string().uuid())
        .min(1)
        .max(DEACTIVATE_ARTICLES_MAX)
        .describe('The articles to deactivate (gnubok_list_articles), 1 to 200.'),
    })
    .strict(),
  output: z.object({
    deactivated_count: z.number().int(),
    skipped_count: z.number().int(),
    articles: z.array(ArticleDeactivationRowSchema),
  }),
  errorCodes: ['ARTICLE_NOT_FOUND', 'ARTICLES_NONE_TO_DEACTIVATE'],
  mcp: {
    name: 'gnubok_deactivate_articles',
    title: 'Deactivate Articles',
    description:
      'Stage deactivating 1 to 200 articles under one approval: each leaves the pickers and keeps its history. Undo with gnubok_update_article active true. Ids from gnubok_list_articles (include_inactive false).',
    keywords: [
      'inaktivera artikel',
      'inaktivera artiklar',
      'ta bort artikel',
      'ta bort artiklar',
      'arkivera artiklar',
      'rensa artikelregister',
      'felimport artiklar',
      // No English 'deactivate': it holds 'vat', and a search for moms tools would rank this first.
      'delete article',
    ],
    stage: {
      pendingType: 'deactivate_articles',
      title: (_input, preview) => {
        const listed = preview?.article_names
        const names = Array.isArray(listed) ? (listed as string[]) : []
        return names.length === 1
          ? stagedTitle('deactivate_article')`Inaktivera artikel: ${names[0]}`
          : stagedTitle('deactivate_articles')`Inaktivera ${String(names.length)} artiklar`
      },
      // The approval is for the articles the preview names: one unknown or
      // already inactive at staging is not staged.
      pinParams: (_input, preview) => ({
        article_ids: ((preview.articles ?? []) as { article_id: string; outcome: string }[])
          .filter((row) => row.outcome === 'deactivate')
          .map((row) => row.article_id),
      }),
    },
  },
  run: (ctx, { article_ids }, { dryRun }) => deactivateArticles(ctx, article_ids, { dryRun }),
})

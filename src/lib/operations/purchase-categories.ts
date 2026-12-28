/**
 * The purchase-category taxonomy as a read: the codes inbox items carry as
 * purchase_category, their names and the BAS accounts each is typically
 * booked on (the SE country pack). The same for every company. A group is the
 * business-event category the codes are children of, so expense.software.saas
 * is listed under expense.software.
 *
 * Search-only over MCP (gnubok_list_purchase_categories): reachable through
 * gnubok_search_tools and the gnubok_call_tool bridge, at no cost to the
 * tools/list budget.
 */
import { z } from 'zod'
import { SE_PURCHASE_CATEGORY_PACK } from '@/lib/bookkeeping/bas-data/purchase-category-accounts'
import { PURCHASE_CATEGORIES, PURCHASE_CATEGORY_GROUPS, PURCHASE_CATEGORY_VERSION } from '@/lib/categories/purchase-categories'
import { loadPurchaseCategoryNames } from '@/lib/categories/purchase-category-names'
import { defineOperation } from './types'

export const purchaseCategoriesList = defineOperation({
  id: 'purchase-categories.list',
  kind: 'read',
  scope: 'transactions:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the purchase categories, each with the BAS accounts it is usually booked on.',
    description:
      'The taxonomy inbox items read as purchase_category: stable codes (e.g. expense.software.saas) with Swedish and English names and the typical BAS accounts, the usual one first, grouped by the business-event category each is a child of (expense.software). The same for every company, and it changes only with version. Reference only: books nothing.',
    useWhen:
      'Showing a category by name, mapping your own categories to Accounted\'s, or choosing a code for PUT /inbox-items/{id}/purchase-category.',
    doNotUseFor:
      'What a certain purchase was booked on, or the company\'s chart of accounts (GET /accounts): a typical account may be missing or inactive there.',
    pitfalls: [
      'The accounts are typical, not decided: the booking decides the account, and the VAT is not stated here.',
      'Cache on version, not on the number of codes.',
    ],
    example: {
      request: { group: 'expense.software' },
      response: {
        data: {
          version: PURCHASE_CATEGORY_VERSION,
          country: 'SE',
          groups: [
            {
              group: 'expense.software',
              name: 'Programvara och IT-tjänster',
              name_en: 'Software and IT services',
              categories: [
                {
                  code: 'expense.software.saas',
                  name: 'Programvaruabonnemang (SaaS)',
                  name_en: 'Software subscriptions (SaaS)',
                  accounts: [...SE_PURCHASE_CATEGORY_PACK.accountsFor('expense.software.saas')],
                },
              ],
            },
          ],
        },
        meta: { request_id: 'req_…', api_version: '2026-05-12' },
      },
    },
  },
  input: z.object({
    group: z
      .enum(PURCHASE_CATEGORY_GROUPS)
      .optional()
      .describe('Only this group: a business-event category, e.g. "expense.software". Omit for the whole taxonomy.'),
  }),
  output: z.object({
    version: z.string().describe('Taxonomy version, e.g. pc-2026-10.'),
    country: z.string().describe('The chart the accounts belong to (SE = BAS).'),
    groups: z.array(
      z.object({
        group: z.string().describe('The business-event category the codes are children of, e.g. expense.software.'),
        name: z.string(),
        name_en: z.string(),
        categories: z.array(
          z.object({
            code: z.string(),
            name: z.string(),
            name_en: z.string(),
            accounts: z.array(z.string()).describe('Typical accounts, the usual one first.'),
          }),
        ),
      }),
    ),
  }),
  errorCodes: ['VALIDATION_ERROR'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/purchase-categories' },
  mcp: {
    name: 'gnubok_list_purchase_categories',
    title: 'List Purchase Categories',
    description:
      'The purchase-category taxonomy inbox items read as purchase_category: stable codes (e.g. expense.software.saas) with Swedish and English names and typical BAS accounts, grouped by the business-event category each is a child of (expense.software). Reference only: books nothing.',
    keywords: ['inköpskategori', 'inköpskategorier', 'kategori', 'vad köptes', 'purchase category', 'taxonomi'],
  },
  run: async (_ctx, { group: only }) => {
    const [sv, en] = await Promise.all([loadPurchaseCategoryNames('sv'), loadPurchaseCategoryNames('en')])
    const groups = PURCHASE_CATEGORY_GROUPS.filter((g) => !only || g === only).map((group) => ({
      group,
      name: sv.group(group),
      name_en: en.group(group),
      categories: PURCHASE_CATEGORIES.filter((c) => c.group === group).map((c) => ({
        code: c.code,
        name: sv.category(c.code),
        name_en: en.category(c.code),
        accounts: [...SE_PURCHASE_CATEGORY_PACK.accountsFor(c.code)],
      })),
    }))
    return { ok: true, data: { version: PURCHASE_CATEGORY_VERSION, country: SE_PURCHASE_CATEGORY_PACK.country, groups } }
  },
})

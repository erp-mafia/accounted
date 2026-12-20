/**
 * GET /api/v1/companies/{companyId}/transactions
 *
 * Cursor-paginated transaction list. Filters: status (booked/unbooked, the
 * definitions in lib/transactions/unbooked.ts),
 * date range, currency, cash_account_id (one bank account), search
 * (description ilike). Default sort: (date DESC, id ASC): newest first,
 * deterministic tie-break.
 */
import { z } from 'zod'
import { paginated } from '@/lib/api/v1/response'
import {
  decodeDefaultCursor,
  encodeDefaultCursor,
  parsePaginationParams,
  PaginationQueryShape,
} from '@/lib/api/v1/pagination'
import { registerEndpoint, listEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ValidationError } from '@/lib/api/v1/errors'
import { applyBookedFilter } from '@/lib/transactions/unbooked'
import { openTransactionClaims } from '@/lib/pending-operations/transaction-claims'
import { ISO_DATE_MESSAGE, ISO_DATE_RE } from '@/lib/invariants/iso-date'

const TransactionSummary = z.object({
  id: z.string().uuid(),
  date: z.string(),
  description: z.string().nullable(),
  amount: z.number(),
  currency: z.string(),
  reference: z.string().nullable(),
  merchant_name: z.string().nullable(),
  journal_entry_id: z.string().uuid().nullable(),
  invoice_id: z.string().uuid().nullable(),
  supplier_invoice_id: z.string().uuid().nullable(),
  is_business: z.boolean().nullable(),
  category: z.string().nullable(),
  import_source: z.string().nullable(),
  cash_account_id: z.string().uuid().nullable(),
  created_at: z.string(),
  pending_operation_id: z
    .string()
    .uuid()
    .nullable()
    .describe(
      'The open proposal (a staged categorize or bulk booking, awaiting approval) that already holds this row; null when none does. Approve or reject that one: staging the row again answers TRANSACTION_ALREADY_STAGED.',
    ),
})

const TransactionListResponse = listEnvelope(TransactionSummary)

// Explicit projection: no SELECT *. created_at is required for cursor
// stability (see ordering rationale in the GET handler).
const TRANSACTION_SUMMARY_COLUMNS =
  'id, date, description, amount, currency, reference, merchant_name, ' +
  'journal_entry_id, invoice_id, supplier_invoice_id, is_business, category, ' +
  'import_source, cash_account_id, created_at'

const ListFilters = z.object({
  status: z
    .enum(['booked', 'unbooked'])
    .optional()
    .describe(
      'booked: anchored to a verifikat (journal_entry_id, a bulk booking or split, or a batch allocation). unbooked: the work queue, not ignored, not private and anchored to no verifikat. Default: every row.',
    ),
  currency: z.string().min(1).max(8).optional().describe('Only transactions in this currency code (e.g. SEK).'),
  date_from: z
    .string()
    .regex(ISO_DATE_RE, ISO_DATE_MESSAGE)
    .optional()
    .describe('YYYY-MM-DD. Transactions dated on or after this date.'),
  date_to: z
    .string()
    .regex(ISO_DATE_RE, ISO_DATE_MESSAGE)
    .optional()
    .describe('YYYY-MM-DD. Transactions dated on or before this date.'),
  search: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Case-insensitive match anywhere in the description or merchant name, 1-200 characters.'),
  cash_account_id: z
    .string()
    .uuid()
    .optional()
    .describe('Only transactions on this bank account (id from GET /cash-accounts).'),
})

const ListQuery = ListFilters.extend(PaginationQueryShape)

registerEndpoint({
  operation: 'transactions.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/transactions',
  summary: 'List transactions for a company.',
  description:
    'Cursor-paginated transaction list ordered by created_at DESC, id ASC (newest-imported first; the `date` column is the transaction date and is filterable but not the sort key). Filter by ?status=booked|unbooked, ?currency, ?date_from / ?date_to, ?search (description or merchant name, case-insensitive), ?cash_account_id.',
  useWhen:
    'You need to walk a company\'s bank ledger: building a categorization queue, reconciling against external statements, or sampling for audit.',
  doNotUseFor:
    'Looking up one transaction by id (use the detail endpoint). Reconciliation status (use /reconciliation/bank/status).',
  pitfalls: [
    'Default page size is 50. Pass ?limit=100 for the maximum. Cursor pagination: pass ?cursor=<next_cursor> from the previous response.',
    'Filter on status rather than journal_entry_id: a bulk-booked, split or batch-allocated transaction is booked with journal_entry_id null. status=unbooked leaves out ignored and private rows; without status every row is listed. is_business / category live on the transaction row even before booking.',
    'reverse-charge or storno entries can leave a transaction with journal_entry_id pointing at a cancelled JE: check status on the JE separately.',
  ],
  example: {
    response: {
      data: [
        {
          id: 'a8f1…',
          date: '2026-05-12',
          description: 'ICA MAXI',
          amount: -349.5,
          currency: 'SEK',
          merchant_name: 'ICA MAXI',
          journal_entry_id: null,
          is_business: null,
          category: null,
        },
      ],
      meta: { request_id: 'req_…', api_version: '2026-05-12', next_cursor: null },
    },
  },
  scope: 'transactions:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: TransactionListResponse },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'transactions.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const { limit, cursor } = parsePaginationParams(url)
    const decoded = decodeDefaultCursor(cursor)

    const filtersResult = ListFilters.safeParse({
      status: url.searchParams.get('status') ?? undefined,
      currency: url.searchParams.get('currency') ?? undefined,
      date_from: url.searchParams.get('date_from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
      cash_account_id: url.searchParams.get('cash_account_id') ?? undefined,
    })
    if (!filtersResult.success) return v1ValidationError(ctx, filtersResult.error)
    const f = filtersResult.data

    // Sort by (created_at DESC, id ASC). created_at is the stable cursor
    // anchor: it's a real timestamp (passes ISO-8601 validation in
    // decodeDefaultCursor), unique within a company at the row insertion
    // grain, and total-orderable. Sorting by `date` directly broke the
    // cursor (date is YYYY-MM-DD only, decoder rejects it). For users
    // who care about transaction-date ordering specifically, the date
    // is still in every row and ?date_from / ?date_to filters work.
    // The open rows are public.open_bank_rows, the same definition as the MCP
    // list, the period-lock guard and the VAT close check; the booked ones are
    // the is_booked computed column. Both filter server-side, so the cursor
    // never skips a row.
    let query = ctx.supabase
      .from(f.status === 'unbooked' ? 'open_bank_rows' : 'transactions')
      .select(TRANSACTION_SUMMARY_COLUMNS)
      .eq('company_id', ctx.companyId!)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .limit(limit + 1)

    if (f.status === 'booked') query = applyBookedFilter(query)
    if (f.currency) query = query.eq('currency', f.currency)
    if (f.cash_account_id) query = query.eq('cash_account_id', f.cash_account_id)
    if (f.date_from) query = query.gte('date', f.date_from)
    if (f.date_to) query = query.lte('date', f.date_to)
    if (f.search) {
      // Two-step escape (PostgREST .or delimiters, then LIKE wildcards). Same
      // pattern as customers list.
      const term = f.search.replace(/[,()]/g, '').replace(/[%_\\]/g, '\\$&')
      query = query.or(`description.ilike.%${term}%,merchant_name.ilike.%${term}%`)
    }

    if (decoded) {
      // Cursor is on (created_at DESC, id ASC). created_at moves backward;
      // id breaks ties.
      query = query.or(
        `created_at.lt.${decoded.ts},and(created_at.eq.${decoded.ts},id.gt.${decoded.id})`,
      )
    }

    const { data, error } = await query
    if (error) {
      return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })
    }

    type Row = { id: string; created_at: string } & Record<string, unknown>
    const rows = (data ?? []) as unknown as Row[]
    const trimmed = rows.slice(0, limit)
    const hasMore = rows.length > limit
    const last = trimmed[trimmed.length - 1]
    const nextCursor =
      hasMore && last
        ? encodeDefaultCursor({ id: last.id, created_at: last.created_at })
        : null

    // crm#1264: the open proposal that already holds a row, the staging
    // check's own definition, so a client sees it before it stages the row a
    // second time. One read per page; a booked row is in no open proposal
    // that can still book it, so a booked-only page reads nothing.
    let openClaims = new Map<string, string>()
    if (f.status !== 'booked') {
      try {
        openClaims = await openTransactionClaims(ctx.supabase, ctx.companyId!, trimmed.map((row) => row.id))
      } catch (claimsError) {
        return v1ErrorResponse(claimsError, ctx.log, { requestId: ctx.requestId })
      }
    }
    const withClaims = trimmed.map((row) => ({ ...row, pending_operation_id: openClaims.get(row.id) ?? null }))

    return paginated(withClaims, {
      requestId: ctx.requestId,
      nextCursor: nextCursor ?? undefined,
    })
  },
)

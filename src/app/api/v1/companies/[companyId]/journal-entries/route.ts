/**
 * /api/v1/companies/{companyId}/journal-entries: list + create draft.
 *
 * GET   : cursor-paginated list with filters (fiscal_period_id, status, date
 *         range, the original series and number). Cursor on (created_at DESC,
 *         id ASC). ?include=lines puts each entry's lines on it, the rows
 *         GET /{id} returns.
 * POST  : create a draft verifikation. Idempotent (mandatory Idempotency-Key).
 *         Dry-runnable. The draft has no voucher number until you call
 *         /commit, so a draft that's never committed produces no löpnummer gap
 *         (BFL 5 kap 6-7 §§).
 *
 * Strict-mode v1: any engine failure aborts before any state change. The
 * `createDraftEntry` engine call is itself atomic (rollbacks the row on
 * line-insert failure); the route surface just propagates structured errors.
 */

import { z } from 'zod'
import { created, paginated } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import {
  decodeDefaultCursor,
  encodeDefaultCursor,
  parsePaginationParams,
  PaginationQueryShape,
} from '@/lib/api/v1/pagination'
import { registerEndpoint, listEnvelope, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { readV1JsonBody } from '@/lib/api/v1/body'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { withAllLines } from '@/lib/bookkeeping/entry-lines'
import { ownsFiscalPeriod } from '@/lib/api/v1/owns-fiscal-period'
import { NO_SOURCE_VOUCHER, SourceVoucherShape } from '@/lib/api/v1/source-voucher'
import { CreateApiJournalEntrySchema } from '@/lib/api/schemas'
import { validateBalance } from '@/lib/bookkeeping/engine'
import { manualVoucherBusinessEvent } from '@/lib/bookkeeping/ledger-business-events'
import { linkBasisColumns } from '@/lib/links/stamp'
import { postingPort } from '@/lib/posting/port'
import { AccountsNotInChartError, isBookkeepingError } from '@/lib/bookkeeping/errors'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import { DIM_COST_CENTER, DIM_PROJECT, normalizeLineDimensions } from '@/lib/bookkeeping/dimension-resolver'
import { chartAccountNamesLoader, chartVatTreatmentsLoader } from '@/lib/bookkeeping/chart-vat-treatments'
import { expandVoucherLineVatCodes } from '@/lib/bookkeeping/voucher-line-vat-code'
import { ISO_DATE_MESSAGE, ISO_DATE_RE } from '@/lib/invariants/iso-date'

// `dimensions` is the line's whole SIE tag bag; cost_center/project only
// mirror keys '1'/'6', so a read without the bag hid dims 2, 7-9 and 20+.
const JE_LINE_COLUMNS =
  'id, account_number, debit_amount, credit_amount, line_description, currency, amount_in_currency, exchange_rate, tax_code, dimensions, cost_center, project, sort_order'
const JE_COLUMNS =
  'id, fiscal_period_id, voucher_series, voucher_number, entry_date, description, status, source_type, source_id, notes, reverses_id, reversed_by_id, correction_of_id, created_at, updated_at'
const JE_LIST_COLUMNS = `${JE_COLUMNS}, source_voucher_series, source_voucher_number`

const JournalEntryStatus = z.enum(['draft', 'posted', 'reversed', 'cancelled'])

const JournalEntrySummary = z.object({
  id: z.string().uuid(),
  fiscal_period_id: z.string().uuid(),
  voucher_series: z.string(),
  voucher_number: z.number().int(),
  entry_date: z.string(),
  description: z.string(),
  status: JournalEntryStatus,
  source_type: z.string(),
  created_at: z.string(),
})

const JournalEntryLine = z.object({
  id: z.string().uuid(),
  account_number: z.string(),
  debit_amount: z.number(),
  credit_amount: z.number(),
  line_description: z.string().nullable(),
  currency: z.string().nullable(),
  amount_in_currency: z.number().nullable(),
  exchange_rate: z.number().nullable(),
  tax_code: z.string().nullable(),
  dimensions: z
    .record(z.string(), z.string())
    .describe('SIE dimension tags, {"<dim_no>": "<code>"}: "1" kostnadsställe, "6" projekt, 20+ custom. {} when untagged.'),
  cost_center: z.string().nullable().describe('Mirror of dimensions["1"].'),
  project: z.string().nullable().describe('Mirror of dimensions["6"].'),
})

const JournalEntryListItem = JournalEntrySummary.extend({
  ...SourceVoucherShape,
  lines: z
    .array(JournalEntryLine.extend({ sort_order: z.number().int() }))
    .optional()
    .describe('Only with ?include=lines: every line of the entry, as GET /{id} returns them, ordered by sort_order.'),
})

const JournalEntriesListResponse = listEnvelope(JournalEntryListItem)

const JournalEntryDetail = JournalEntrySummary.extend({
  notes: z.string().nullable(),
  reverses_id: z.string().uuid().nullable(),
  reversed_by_id: z.string().uuid().nullable(),
  correction_of_id: z.string().uuid().nullable(),
  lines: z.array(JournalEntryLine),
})

const ListFilters = z.object({
  fiscal_period_id: z
    .string()
    .uuid()
    .optional()
    .describe('Only entries in this fiscal period (id from GET /fiscal-periods).'),
  status: JournalEntryStatus.optional().describe(
    'draft, posted, reversed or cancelled. Default: every status except cancelled.',
  ),
  date_from: z
    .string()
    .regex(ISO_DATE_RE, ISO_DATE_MESSAGE)
    .optional()
    .describe('YYYY-MM-DD. Entries whose entry_date (verifikationsdatum) is on or after this date.'),
  date_to: z
    .string()
    .regex(ISO_DATE_RE, ISO_DATE_MESSAGE)
    .optional()
    .describe('YYYY-MM-DD. Entries whose entry_date is on or before this date.'),
  source_voucher_series: z
    .string()
    .min(1)
    .optional()
    .describe('Only entries whose original series is exactly this, as the imported file writes it (case-sensitive).'),
  source_voucher_number: z
    // Number() reads '' and ' ' as 0, a number a verifikat can have, and '0x1F' as 31: digits only.
    .preprocess((value) => (typeof value === 'string' && !/^\d+$/.test(value) ? NaN : value), z.coerce.number().int().min(0).max(2_147_483_647))
    .optional()
    .describe('Only entries with this original number. Numbers restart every fiscal year: combine with fiscal_period_id and source_voucher_series.'),
  include: z
    .enum(['lines'])
    .optional()
    .describe('lines: each entry carries its lines (account, amounts, text, currency, tax code, dimensions), the same rows GET /{id} returns. Default: the header only.'),
})

/**
 * The PostgREST filters the list needs. The constraint names the methods only:
 * checking their full signatures against a PostgrestFilterBuilder makes tsc
 * give up (TS2589), the same reason lib/deadlines/open.ts does this.
 */
interface EntryFilterQuery {
  eq(column: string, value: unknown): EntryFilterQuery
  neq(column: string, value: unknown): EntryFilterQuery
  gte(column: string, value: unknown): EntryFilterQuery
  lte(column: string, value: unknown): EntryFilterQuery
}

/** Narrows a `journal_entries` query to what the request asks for. */
function filterEntries<Q extends { [K in keyof EntryFilterQuery]: unknown }>(query: Q, filters: z.infer<typeof ListFilters>): Q {
  let q = query as unknown as EntryFilterQuery
  if (filters.fiscal_period_id) q = q.eq('fiscal_period_id', filters.fiscal_period_id)
  q = filters.status ? q.eq('status', filters.status) : q.neq('status', 'cancelled')
  if (filters.date_from) q = q.gte('entry_date', filters.date_from)
  if (filters.date_to) q = q.lte('entry_date', filters.date_to)
  if (filters.source_voucher_series !== undefined) q = q.eq('source_voucher_series', filters.source_voucher_series)
  if (filters.source_voucher_number !== undefined) q = q.eq('source_voucher_number', filters.source_voucher_number)
  return q as unknown as Q
}

const ListQuery = ListFilters.extend(PaginationQueryShape)

registerEndpoint({
  operation: 'journal-entries.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/journal-entries',
  summary: 'List journal entries (verifikationer).',
  description:
    'Cursor-paginated list of journal entries ordered by created_at DESC, id ASC (newest-booked first; the `entry_date` column is the verifikationsdatum and is filterable via ?date_from / ?date_to but is not the sort key). Filters: fiscal_period_id, status, date_from, date_to, source_voucher_series, source_voucher_number. Excludes status=cancelled by default; pass status=cancelled to inspect storno-cancelled drafts. source_voucher_series and source_voucher_number are the series and number an imported entry had in the system it came from; voucher_series and voucher_number are its own here. ?include=lines returns each entry with its lines, so a whole period reads page by page instead of one GET /{id} per verifikat.',
  useWhen:
    'You need to walk the verifikationsserie for a period (audit, SIE export, gap detection) or list recent activity for a UI. With ?include=lines: every verifikat of a period with its lines, such as an audit or a sync of a full year. After a move from another system: the original series and number of every verifikat beside its id, to check the move or link its documents.',
  doNotUseFor:
    'Reading a single verifikation with its decision receipts and links (use GET /{id}). Reading lines without the header (no separate endpoint: they ride in /{id}, or here with ?include=lines).',
  pitfalls: [
    'Cancelled drafts are hidden by default. They are NOT a löpnummer gap (no voucher_number is allocated for drafts); the filter is for noise reduction.',
    'voucher_number=0 indicates a draft that has not been committed. Posted entries always have voucher_number > 0.',
    'Ordering is by created_at (when the verifikat was booked), not entry_date. A backdated verifikat appears where it was booked: filter on ?date_from / ?date_to when you need entry_date ranges, and walk the whole cursor chain when you need a full period.',
    'Cursor pagination: pass ?cursor=<next_cursor> from the previous response. A stale or tampered cursor is ignored and the first page is returned again.',
    'To match a moved year on its original numbers, wait until its import has completed, then walk ?fiscal_period_id=<id>&limit=100 to the last page and read source_voucher_series and source_voucher_number beside id, or add both as filters to look one up in that year. Numbers restart every fiscal year, so the key is fiscal_period_id, series and number together. Compare entry_date too before you act on a match: a file can use one number for two verifikat of the same year. Never match on voucher_number: that is the number here, often the same but not always.',
    'Leave status out when you match on original numbers. A number with a posted row is that verifikat. One with only a reversed row was imported and has since been corrected, reversed or undone here: the reversed row is the imported verifikat, and its storno and rättelse carry no original number. With both, the reversed row is from an import that was undone. A whole number with no row is not in the books, unless the description of a row has it: the import leaves out a verifikat with no amounts (its finished operation counts what it left out in result.details.skippedVouchers), and an append one it takes for a duplicate.',
    `source_voucher_number ${NO_SOURCE_VOUCHER} When a file used a number twice in one series, the first verifikat has it, and the description of the other ends with it ("A5 i filen, numret upprepas"). When the import split a voucher by month, the first part has the number, and the description of the others ends with it ("A5 i filen, daterad 2026-05-31, del 2 av 2"). A number that is no whole number up to 2147483647 (31A, 2026-001) is only in the description ("A31A i filen"). source_voucher_series is null too when the file gave no series.`,
    'include takes only `lines`; any other value is 400 VALIDATION_ERROR. Without it the entries carry no `lines` key at all, which is not the same as an entry with no lines. The lines carry no decision_receipts or links: those stay on GET /{id}.',
    'With include=lines, limit counts entries, not lines. On the hosted service the platform refuses a response over its size limit before it reaches you (a plain-text error, no error envelope): when a page of entries with many lines fails that way, ask for the same cursor again with a smaller limit.',
  ],
  example: {
    response: {
      data: [
        {
          id: '0e9c…',
          fiscal_period_id: 'a8f1…',
          voucher_series: 'A',
          voucher_number: 142,
          entry_date: '2026-05-12',
          description: 'Levfaktura 2026-1234, Office Depot AB (ankomstnr 42)',
          status: 'posted',
          source_type: 'supplier_invoice_registered',
          source_voucher_series: null,
          source_voucher_number: null,
          created_at: '2026-05-13T15:00:00Z',
        },
        {
          id: '7d21…',
          fiscal_period_id: '5b0c…',
          voucher_series: 'A',
          voucher_number: 47,
          entry_date: '2025-03-04',
          description: 'Hyra mars',
          status: 'posted',
          source_type: 'import',
          source_voucher_series: 'A',
          source_voucher_number: 31,
          created_at: '2026-05-11T09:20:00Z',
        },
      ],
      meta: { request_id: 'req_…', api_version: '2026-05-12', next_cursor: null },
    },
  },
  scope: 'reports:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: ListQuery },
  response: { success: JournalEntriesListResponse },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'journal-entries.list',
  async (request, ctx) => {
    const url = new URL(request.url)
    const { limit, cursor } = parsePaginationParams(url)
    const decoded = decodeDefaultCursor(cursor)

    const fr = ListFilters.safeParse({
      fiscal_period_id: url.searchParams.get('fiscal_period_id') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
      date_from: url.searchParams.get('date_from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? undefined,
      source_voucher_series: url.searchParams.get('source_voucher_series') ?? undefined,
      source_voucher_number: url.searchParams.get('source_voucher_number') ?? undefined,
      include: url.searchParams.get('include') ?? undefined,
    })
    if (!fr.success) return v1ValidationError(ctx, fr.error)
    const filters = fr.data
    const includeLines = filters.include === 'lines'

    // Sort by (created_at DESC, id ASC). created_at is the stable cursor
    // anchor: it's a real timestamp (passes ISO-8601 validation in
    // decodeDefaultCursor), NOT NULL, and total-orderable once id breaks
    // ties. Sorting by `entry_date` directly broke the cursor: a Postgres
    // `date` serializes as YYYY-MM-DD, the decoder rejected it, the keyset
    // predicate was never applied, and an integrator syncing verifikat
    // looped on the newest page forever. entry_date is still on every row
    // and ?date_from / ?date_to filter on it. Same anchor as the
    // transactions list.
    let query = filterEntries(ctx.supabase
      .from('journal_entries')
      .select(JE_LIST_COLUMNS)
      .eq('company_id', ctx.companyId!), filters)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .limit(limit + 1)

    if (decoded) {
      // Keyset on (created_at DESC, id ASC): created_at moves backward,
      // id breaks ties within the same timestamp.
      query = query.or(
        `created_at.lt.${decoded.ts},and(created_at.eq.${decoded.ts},id.gt.${decoded.id})`,
      )
    }

    const { data, error } = await query
    if (error) return v1ErrorResponse(error, ctx.log, { requestId: ctx.requestId })

    type Row = {
      id: string
      fiscal_period_id: string
      voucher_series: string
      voucher_number: number
      entry_date: string
      description: string
      status: string
      source_type: string
      source_voucher_series: string | null
      source_voucher_number: number | null
      created_at: string
      lines?: Array<{ sort_order: number | null } & Record<string, unknown>> | null
    } & Record<string, unknown>

    const rows = ((data ?? []) as unknown) as Row[]
    let trimmed = rows.slice(0, limit)
    const hasMore = rows.length > limit
    const last = trimmed[trimmed.length - 1]
    const nextCursor = hasMore && last
      ? encodeDefaultCursor({ id: last.id, created_at: last.created_at })
      : null

    if (includeLines && trimmed.length > 0) {
      // The page is cut first, and its entries are read again with their lines.
      // Embedded in the query above, the lines of every entry it matches are
      // built before the sort and the limit: on the first page of a year, all
      // of the year's. An entry that no longer matches is left out.
      const { data: whole, error: wholeError } = await filterEntries(ctx.supabase
        .from('journal_entries')
        .select(`${JE_LIST_COLUMNS}, lines:journal_entry_lines(${JE_LINE_COLUMNS})`)
        .eq('company_id', ctx.companyId!)
        .in('id', trimmed.map((r) => r.id)), filters)
      if (wholeError) return v1ErrorResponse(wholeError, ctx.log, { requestId: ctx.requestId })
      const byId = new Map(((whole ?? []) as unknown as Row[]).map((r) => [r.id, r]))
      // The embed holds at most one PostgREST page of lines per entry; a
      // larger verifikat is read again in full, as GET /{id} does.
      try {
        trimmed = await Promise.all(
          trimmed.flatMap((r) => byId.get(r.id) ?? []).map((r) => withAllLines(ctx.supabase, r, JE_LINE_COLUMNS)))
      } catch (err) {
        return v1ErrorResponse(err, ctx.log, { requestId: ctx.requestId })
      }
    }

    return paginated(
      trimmed.map((r) => ({
        id: r.id,
        fiscal_period_id: r.fiscal_period_id,
        voucher_series: r.voucher_series,
        voucher_number: r.voucher_number,
        entry_date: r.entry_date,
        description: r.description,
        status: r.status,
        source_type: r.source_type,
        source_voucher_series: r.source_voucher_series,
        source_voucher_number: r.source_voucher_number,
        created_at: r.created_at,
        ...(includeLines
          ? { lines: [...(r.lines ?? [])].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)) }
          : {}),
      })),
      { requestId: ctx.requestId, nextCursor: nextCursor ?? undefined },
    )
  },
)

// ──────────────────────────────────────────────────────────────────
// POST: create draft verifikation
// ──────────────────────────────────────────────────────────────────

registerEndpoint({
  operation: 'journal-entries.create-draft',
  method: 'POST',
  path: '/api/v1/companies/:companyId/journal-entries',
  summary: 'Create a draft journal entry (verifikation).',
  description:
    'Creates a draft journal entry via the engine\'s createDraftEntry(). The draft has no voucher_number until /commit is called. Idempotent (mandatory Idempotency-Key). Dry-runnable: a dry-run checks the body, the balance, the period lock and the lines\' accounts against the chart without inserting any row, so it fails with ACCOUNTS_NOT_IN_CHART for the same accounts the live call would reject. A line may carry a vat_code (omvänd moms): the server adds that purchase\'s reverse-charge lines under it, as the manual verifikat form does.',
  useWhen:
    'You\'re posting an arbitrary verifikation (manual journal entries, accrual reversals, period closing adjustments) outside the invoicing / supplier-invoice / transaction flows.',
  doNotUseFor:
    'Bookkeeping flows that have a dedicated endpoint (invoices, supplier-invoices, transactions). Editing an existing posted entry: use /correct instead.',
  pitfalls: [
    'Idempotency-Key is mandatory.',
    'Lines must sum to zero (Σ debit = Σ credit). Engine rejects with JOURNAL_ENTRY_NOT_BALANCED on imbalance.',
    'entry_date must fall within fiscal_period_id\'s [period_start, period_end]; otherwise ENTRY_DATE_OUTSIDE_FISCAL_PERIOD.',
    'Every account_number must resolve in the company\'s chart of accounts: a standard BAS 2026 account that is not in the chart yet is added automatically, but a deactivated account, or a non-BAS number the chart does not contain, fails with ACCOUNTS_NOT_IN_CHART.',
    'voucher_series defaults to "A" if omitted. Must be a single uppercase letter.',
    'This creates a DRAFT only: call POST /{id}/commit to assign the voucher_number and post atomically, or DELETE /{id} to discard it. A draft left uncommitted blocks the year-end close (DRAFT_ENTRIES).',
    'source_type defaults to "manual". A business source type may label your own vouchers (e.g. "webshop_order", "invoice_created"). "bank_transaction" also needs a bank_booking_context entry naming the source_id transaction; without one the commit answers 409 BANK_BOOKING_CONTEXT_REQUIRED. "import" is refused with 400 VALIDATION_ERROR: an imported voucher needs the batch identity only the SIE import writes, so replay history from another system as a SIE4 file with POST /imports/sie, or book it as "manual". Engine-owned types exempt from the dimension rules (opening_balance, year_end, result_appropriation, currency_revaluation, storno, correction, credit_note, supplier_credit_note, system, accrual, vat_settlement, rot_rut_payout, rot_rut_reclaim, rot_rut_reclassification, expense_payout, stripe_payout, collection_settlement) are refused with 400 VALIDATION_ERROR: they belong to their own endpoints.',
    'lines[].vat_code books a reverse-charge purchase (omvänd betalningsskyldighet) on a BAS class 4-6 cost line: {"kind": "eu_goods" (ruta 20) | "eu_services" (21) | "non_eu_services" (22) | "domestic_services" (24), "rate": 0.25 | 0.12 | 0.06}, the rate a fraction, not percent. The server adds the fiktiv moms pair (2645, or 2647 for domestic_services, debit; 2614/2624/2634 credit) and the basis pair (44xx/45xx debit, 4598 credit) directly under the line, on its SEK amount: the lines the manual verifikat form books. They net to zero, so balance your own lines as usual; the dry run and the created draft show every line. A credit line with a vat_code reverses them (a credit note). Explicit only: a line without vat_code gets nothing, even on 4531.',
    'On an account that reports ruta 20-24 itself (4531, 4535, 4415, or one whose kontoplan momskod is reverse charge) vat_code must be the account\'s own kind and rate, and only the fiktiv moms is added. 400 VALIDATION_ERROR, details.issues[].field lines.N.vat_code, for a code on an account that takes none (balance sheet, revenue, class 7-8, 4598, 4512, 4545-4547), another code on an account with its own ruta, a code on a line without an amount, a code whose basis account (44xx/45xx) your kontoplan sets to another ruta or momssats than the code asks for (correct that account\'s momskod), and a code beside a line on an account it creates (e.g. 2645, 2614, 4598, or its 44xx/45xx basis account, also when that line carries a vat_code of its own): book a purchase\'s reverse charge with vat_code or by hand, never both, and put a second purchase booked directly on that basis account in a voucher of its own.',
  ],
  example: {
    request: {
      fiscal_period_id: 'a8f1…',
      entry_date: '2026-05-12',
      description: 'Bankavgift maj 2026',
      lines: [
        { account_number: '6570', debit_amount: 50, credit_amount: 0, line_description: 'Bankavgift' },
        { account_number: '1930', debit_amount: 0, credit_amount: 50, line_description: 'Företagskonto' },
      ],
    },
    response: {
      data: { id: '0e9c…', status: 'draft', voucher_series: 'A', voucher_number: 0 },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'bookkeeping:write',
  risk: 'high',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { body: CreateApiJournalEntrySchema },
  response: { success: dataEnvelope(JournalEntryDetail) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'journal-entries.create-draft',
  async (request, ctx) => {
    const rawBodyResult = await readV1JsonBody(request, ctx)
    if (!rawBodyResult.ok) return rawBodyResult.response
    const rawBody = rawBodyResult.body

    // source_type is limited to the caller-authorable labels: an engine-owned
    // one would claim its dimension-policy exemption and a false source.
    const parsed = CreateApiJournalEntrySchema.safeParse(rawBody)
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)
    const input = parsed.data

    // Ownership pre-check: the caller-supplied fiscal_period_id must belong
    // to ctx.companyId. The engine scopes by company_id internally but the
    // engine throws a Swedish error string on mismatch; the route returns
    // a structured envelope before the engine call.
    if (!(await ownsFiscalPeriod(ctx.supabase, ctx.companyId!, input.fiscal_period_id))) {
      return v1ErrorResponseFromCode('NOT_FOUND', ctx.log, {
        requestId: ctx.requestId,
        details: { resource: 'fiscal_period', field: 'fiscal_period_id' },
      })
    }

    // Balance pre-check: same logic the engine runs, but cheap to fail fast.
    const balance = validateBalance(input.lines)
    if (!balance.valid) {
      return v1ErrorResponseFromCode('JOURNAL_ENTRY_NOT_BALANCED', ctx.log, {
        requestId: ctx.requestId,
        details: { total_debit: balance.totalDebit, total_credit: balance.totalCredit },
      })
    }

    // A line's vat_code becomes the reverse-charge lines it generates, by the
    // manual verifikat form's own derivation (crm#1096), so the dry run and
    // the draft below are the verifikat that posts. Those lines net to zero:
    // the balance above holds for them too.
    const expanded = await expandVoucherLineVatCodes(
      input.lines,
      chartVatTreatmentsLoader(ctx.supabase, ctx.companyId!),
      chartAccountNamesLoader(ctx.supabase, ctx.companyId!),
    )
    if (!expanded.ok) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { issues: expanded.refusals.map(({ field, sv, en }) => ({ field, message: sv, message_en: en })) },
      })
    }
    const lines = expanded.lines

    // Period-lock pre-check: drafts CAN technically be inserted into locked
    // periods (no JE-trigger fires until commit), but rejecting up front is
    // cleaner UX and avoids leaving an undeletable draft behind.
    const lockVerdict = await checkPeriodLock(ctx.supabase, ctx.companyId!, input.entry_date)
    if (lockVerdict.locked) {
      return v1ErrorResponseFromCode('PERIOD_LOCKED', ctx.log, {
        requestId: ctx.requestId,
        details: { reason: lockVerdict.reason, fiscal_period_id: lockVerdict.fiscal_period_id },
      })
    }

    if (ctx.dryRun) {
      // Dry-run preview: report the balanced lines + would-be header. No row
      // is inserted, so the engine never resolves the lines' accounts; the
      // read-only check below reaches the same verdict the live call would.
      // A standard BAS account absent from the chart passes (the engine seeds
      // it on the live call); a deactivated or unknown number does not.
      const missingAccounts = await findUnresolvableAccounts(
        ctx.supabase,
        ctx.companyId!,
        lines.map((l) => l.account_number),
      )
      if (missingAccounts.length > 0) {
        return v1ErrorResponse(new AccountsNotInChartError(missingAccounts), ctx.log, {
          requestId: ctx.requestId,
        })
      }
      const totals = validateBalance(lines)
      return dryRunPreview(
        {
          status: 'draft' as const,
          voucher_series: input.voucher_series ?? 'A',
          voucher_number: 0,
          fiscal_period_id: input.fiscal_period_id,
          entry_date: input.entry_date,
          description: input.description,
          source_type: input.source_type ?? 'manual',
          source_id: input.source_id ?? null,
          notes: input.notes ?? null,
          lines: lines.map((l, i) => {
            // The bag the engine stores (the explicit bag wins over the
            // cost_center/project aliases), with the mirrors read from it
            // as the generated columns will be.
            const dimensions = normalizeLineDimensions(l)
            return {
              sort_order: i,
              account_number: l.account_number,
              debit_amount: l.debit_amount,
              credit_amount: l.credit_amount,
              line_description: l.line_description ?? null,
              currency: l.currency ?? null,
              amount_in_currency: l.amount_in_currency ?? null,
              exchange_rate: l.exchange_rate ?? null,
              tax_code: l.tax_code ?? null,
              dimensions,
              cost_center: dimensions[DIM_COST_CENTER] ?? null,
              project: dimensions[DIM_PROJECT] ?? null,
            }
          }),
          totals: { debit: totals.totalDebit, credit: totals.totalCredit },
        },
        { requestId: ctx.requestId, log: ctx.log },
      )
    }

    try {
      // Posting port (step 2i): the draft through the port, its event (the
      // kind its source type names, client_asserted on a key) linked to the
      // draft now; the commit at /{id}/commit records nothing.
      const entry = await postingPort.draftJournalEntry({
        supabase: ctx.supabase,
        companyId: ctx.companyId!,
        userId: ctx.userId,
        event: () =>
          manualVoucherBusinessEvent({ sourceType: input.source_type, entryDate: input.entry_date, linkBasis: linkBasisColumns('user_created') }),
        input: { ...input, lines },
      })
      // Refetch with lines to return the full detail shape.
      // read-error-ignored: the draft is already created; a failed refetch answers with the engine's row, and an error would invite a second draft
      const { data: complete } = await ctx.supabase
        .from('journal_entries')
        .select(`${JE_COLUMNS}, lines:journal_entry_lines(${JE_LINE_COLUMNS})`)
        .eq('company_id', ctx.companyId!)
        .eq('id', entry.id)
        .maybeSingle()
      return created(complete ?? entry, { requestId: ctx.requestId })
    } catch (err) {
      if (isBookkeepingError(err)) {
        return v1ErrorResponse(err, ctx.log, { requestId: ctx.requestId })
      }
      ctx.log.error('journal-entries.create-draft failed', err as Error)
      return v1ErrorResponseFromCode('BOOKKEEPING_DATABASE_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { step: 'create_draft' },
      })
    }
  },
  { requireIdempotencyKey: true },
)

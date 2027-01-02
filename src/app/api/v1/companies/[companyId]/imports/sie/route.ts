/**
 * POST submits durable SIE work and returns its operation id before ledger
 * writes; with ?dry_run=true it answers what the import would do and writes
 * nothing. GET lists the company's SIE imports.
 */
import { readSIERequestFile } from '@/lib/import/sie-intake'
import { z } from 'zod'
import { accepted, paginated } from '@/lib/api/v1/response'
import { dryRunPreview } from '@/lib/api/v1/dry-run'
import { DEFAULT_LIMIT, PaginationQueryShape, parsePaginationParams } from '@/lib/api/v1/pagination'
import { registerEndpoint, dataEnvelope, listEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponseFromCode, v1ValidationError } from '@/lib/api/v1/errors'
import { after } from 'next/server'
import {
  parseSIEFile,
  detectEncoding,
  decodeBuffer,
} from '@/lib/import/sie-parser'
import { submitSIEJob, SIEJobValidationError } from '@/lib/import/sie-jobs'
import { previewSIEJob } from '@/lib/import/sie-job-preview'
import { VOUCHER_PAGE_MAX } from '@/lib/import/sie-voucher-preview'
import { listSIEImports } from '@/lib/import/sie-import-list'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { BOOKING_DEADLINE_DAYS_AFTER_MONTH } from '@/lib/core/bookkeeping/booking-deadline'
import { loadMappings } from '@/lib/import/sie-import'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { SIEJobOptionsSchema } from '@/lib/api/schemas'
import { apiKeyArrivalActor } from '@/lib/intake/arrivals'
import { userFacingCode } from '@/lib/errors/user-facing'

const SieImportAccepted = z.object({
  operation_id: z.string().uuid(),
  type: z.literal('import.sie'),
  status: z.literal('queued'),
  poll_url: z.string(),
})

const MAX_FILE_SIZE = 50 * 1024 * 1024 // 50 MB: matches the dashboard's limit

export const maxDuration = 300 // 5 minutes: large multi-year SIE files

const SieImportItem = z.object({
  import_id: z.string().uuid().describe('The operation_id POST /imports/sie answered.'),
  filename: z.string().nullable(),
  in_place: z.boolean().describe('True when the import stands in the books: completed, and neither undone nor being undone.'),
  status: z.string().describe('pending, mapped, completed, failed, replaced or undone. An undone import can read replaced.'),
  job_state: z.string().nullable().describe(
    'queued, preparing, running, reconciling, paused, finalizing, completed, undoing, undone or failed. Null on an import from before import jobs.',
  ),
  fiscal_period_id: z.string().uuid().nullable(),
  fiscal_year_start: z.string().nullable(),
  fiscal_year_end: z.string().nullable(),
  vouchers_written: z.number().int().nullable().describe('Verifikat the import booked, its opening balance included.'),
  base_import_id: z.string().uuid().nullable().describe(
    'Set on an append (options.onExistingPeriod=append): the import of the year it adds to.',
  ),
  error_message: z.string().nullable(),
  created_at: z.string(),
  imported_at: z.string().nullable(),
  undone_at: z.string().nullable(),
})

registerEndpoint({
  operation: 'imports.sie.list',
  method: 'GET',
  path: '/api/v1/companies/:companyId/imports/sie',
  summary: 'List the company\'s SIE imports.',
  description:
    'The company\'s SIE imports, newest first, whichever way they came in (the app, the API, an agent or a migration from another system): the file name, the fiscal year, the state and whether the import stands in the books (in_place). Cursor-paginated.',
  useWhen:
    'Showing whether a company\'s books have been read in from SIE and for which fiscal years, or finding an import to undo or resume.',
  doNotUseFor:
    'Following an import you just started (GET /operations/{id} carries its progress and result), bank file imports, or the vouchers themselves (GET /journal-entries).',
  pitfalls: [
    'Read in_place, not status, to tell whether a fiscal year is imported: status stays completed while an import is being undone.',
    'An append (base_import_id set) is an import of its own beside the import of the year, so a fiscal year can be listed more than once.',
    'A company with no SIE import answers an empty list. Its books may have been entered another way.',
  ],
  example: {
    response: {
      data: [
        {
          import_id: '7ce97122-264e-49ca-a795-e01dc77425e7',
          filename: 'bokforing-2026.se',
          in_place: true,
          status: 'completed',
          job_state: 'completed',
          fiscal_period_id: '0b6f2f7e-6b7f-4f0e-9c55-0a7c9b8f1d21',
          fiscal_year_start: '2026-01-01',
          fiscal_year_end: '2026-12-31',
          vouchers_written: 412,
          base_import_id: null,
          error_message: null,
          created_at: '2026-12-01T08:00:00.000Z',
          imported_at: '2026-12-01T08:01:12.000Z',
          undone_at: null,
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
  request: { query: z.object({ ...PaginationQueryShape }) },
  response: { success: listEnvelope(SieImportItem) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'imports.sie.list',
  async (request, ctx) => {
    const page = parsePaginationParams(new URL(request.url))
    const { imports, nextCursor } = await listSIEImports(ctx.supabase, ctx.companyId!, page)
    return paginated(imports, { requestId: ctx.requestId, nextCursor: nextCursor ?? undefined })
  },
)

const ImportFilters = z.object({
  include: z
    .enum(['lines'])
    .optional()
    .describe('lines: with dry_run=true, the verifikat with the lines they would be booked with (account after the mapping, amounts, text, dimensions): a page of data.preview.vouchers on a plain import, append.vouchers on an append. Default: an append\'s vouchers without their lines, and no vouchers on a plain import.'),
})
/** The page of a plain import's preview, as parsePaginationParams reads it. */
const ImportQuery = ImportFilters.extend({
  cursor: z
    .string()
    .optional()
    .describe('With dry_run=true&include=lines on a plain import: meta.next_cursor of the previous page, sent with the same file and options. Omit for the first page.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(VOUCHER_PAGE_MAX)
    .optional()
    .describe(`With dry_run=true&include=lines on a plain import: verifikat per page, 1-${VOUCHER_PAGE_MAX} (default ${DEFAULT_LIMIT}). Larger values are clamped to ${VOUCHER_PAGE_MAX}.`),
})

registerEndpoint({
  operation: 'imports.sie',
  method: 'POST',
  path: '/api/v1/companies/:companyId/imports/sie',
  summary: 'Import a SIE4 file.',
  description:
    'Accepts a SIE4 file (CP437 / Windows-1252 / UTF-8 auto-detected, up to 50 MB) as the request body, parses it, checks for duplicate imports by file-hash, and replays every #VER + #TRANS into the company\'s bookkeeping. Returns an `operation_id` immediately: poll `GET /api/v1/operations/{id}` for status + final result. The byte-equivalent dashboard route at /api/import/sie/execute backs the same lib helper, so a SIE imported via v1 matches what the dashboard would produce.',
  useWhen:
    'Migrating bookkeeping data from another system (Fortnox, Bokio, Visma) into Accounted, restoring from a backup .se file, or recreating a period from an archive.',
  doNotUseFor:
    'Bank transaction CSV/XML imports (use POST /imports/bank). Single-voucher creation (use POST /journal-entries). Importing into a period that already has posted entries: SIE imports run on a fresh period.',
  pitfalls: [
    'Body content-type must be multipart/form-data with either a `file` field carrying the .se / .sie / .si file, or `storagePath` and `filename` fields from the signed-upload endpoint.',
    'Files up to 50 MB use POST /imports/sie/upload, then upload bytes to Storage and submit storagePath + filename. Inline multipart is limited by the hosting gateway.',
    'An identical retry returns the same execution. Deliberate replacement requires options.onExistingPeriod=replace and options.supersedesImportId naming the reviewed predecessor, and uses a new batch after storno.',
    'A fiscal year that already has a posted ingående balans booked outside an import (by hand or by a year-end close) answers 409 SIE_IMPORT_PERIOD_HAS_OPENING_BALANCE when the import would book the file\'s IB on top of it (importOpeningBalances true and no earlier bookkeeping): resend with options.importOpeningBalances=false to import the vouchers on top of the posted IB. A file with no amounts in #IB can have its opening balance as a verifikat on the first day of the year, which no option leaves out: into a year with a posted IB it answers 409 OB_PERIOD_ALREADY_HAS_BALANCES, with details.sourceVoucher and details.existingEntryId. Ask the user which of the two is right, and send a file without that verifikat. A year that already holds an import answers 409 SIE_IMPORT_PERIOD_ALREADY_IMPORTED.',
    'A year imported on top of earlier bookkeeping opens on last year\'s closing balance, never on the file\'s #IB. The dry run answers every account that differs in data.preview.opening_balance_difference, with can_book. Leave it unbooked when something was booked in last year after the old system carried its balances over: then the file\'s #IB is the side that is off. When the old system split a balance over other accounts at the turn of the year (a loan and its next instalments), the user can have the difference booked: show them the accounts, and once they approve, send options.bookOpeningBalanceDifference: an array with account and difference of every row of accounts, as the dry run gave them. The import books it as its own voucher on the year\'s first day (details.openingBalanceBooked), and an undo of the import reverses it. Never send the list without asking. A finished fiscal year is left as it is: can_book is false once the year is closed or locked, its annual report is out for signature, signed or registered, or it ended more than ' + BOOKING_DEADLINE_DAYS_AFTER_MONTH + ' days ago. It is also false when the difference is more than a new split of balances (it changes what the assets or a part of the equity add up to, or touches bank, a credit line, skattekonto, customer or supplier balances), when last year closes on other balances in the file (#UB -1) than in the books, when it does not add up to zero, when it touches VAT accounts, untaxed reserves or a decided dividend (2898), when a voucher has moved it already, when the year before is missing or the first day is locked, and when the request leaves the opening balance out (importOpeningBalances false); reason says why, and what can be done instead, in Swedish. The import reads the books again and stops before it books anything when the difference is no longer the approved list. It reads the year and the approved accounts once more when the file\'s vouchers are in: when the year has become a finished one, or something has moved the accounts since, the operation stands at progress.phase paused with the reason in error.message. Undo the import then, and send the file again. A replacement (options.onExistingPeriod=replace) reverses that voucher with the import it replaces, and books the difference again only when the list is sent with it. When the list no longer holds, it is refused while that import still stands. A replacement has no dry run: to read the current list, undo that import and dry run the file again, but not in a finished year, where the voucher cannot be booked again.',
    'A row (#TRANS) with a date of its own is booked on its voucher\'s date, also when that is in another month: validation.warnings count those vouchers, in a dry run too. Some systems count such a row in the month it is dated (a cost for May and June in one voucher), and then the months here differ from theirs. Ask the user, who can compare the balance of one account month by month, and send options.splitVouchersByMonth=true if the old system counts that way. A voucher is then booked as one verifikat per month: the first part keeps the number, and the others take the next free ones in the series and name the voucher, its date and the part in their description ("A5 i filen, daterad 2026-05-31, del 2 av 2"). One whose rows are all dated in one other month is booked there whole, with its number. The rows of a month that lies outside the fiscal year stay on the voucher\'s date, and of a voucher over several months so do those of a month that does not add up to zero by itself, or all of them when the voucher itself is off by an öre or more: a warning counts those vouchers and names the first ten. A voucher dated outside the fiscal year whose rows lie in it refuses the file without the option, and is booked with it. An append (options.onExistingPeriod=append) without the option does what the year\'s last import of such rows from the same program (#PROGRAM) did with them. Sent as true or false it decides for the vouchers that append adds, where each part takes the next free number. A voucher the year already holds is recognised whichever way it was booked, and refuses nothing by its date. All of a voucher is added or none of it. When the append or an import of the year books by month, a voucher without a number of its own that is added though some booked verifikat look like a part of it is named in the warnings.',
    'To add only the file\'s vouchers the year does not hold yet (the last weeks booked in the old system, a card provider, payroll or POS export), send options.onExistingPeriod=append: they post as their own batch beside the year\'s import, numbers continuing per series, and undo alone. A voucher with the same source series and number as a posted one, or, when none is posted, as an imported one the company has since reversed itself, is skipped when identical and refuses the whole append when changed, unless the file has no amounts on it any more and nothing of it stands in the books (409 SIE_IMPORT_APPEND_CONFLICT, details.conflicts). A year holds a source series and number once, so a voucher to add whose number a posted one from another program\'s file (#PROGRAM) has refuses it too: its conflict names that import in otherImport (importId, filename), and in voucher every verifikat the posted one is booked as (several when it was booked by month). For the file\'s voucher to go in, the user has all of them reversed and the append is sent again; an event that is missing after that is booked anew. Ask the user: only when the two are different events can the file\'s voucher be given a series of its own in the file instead (options.seriesMap does not do that). One with no matching number but the same date and lines as a posted entry, as such a reversed one or as its storno (also on the reversed one\'s date) is a possible duplicate, skipped unless options.includePossibleDuplicates=true; it is new instead when it has a number of its own and the file, from the same program, also holds every posted voucher it looks like, each under its own number with the same date and rows (two equal sales on one day). Also 409: new vouchers under an #IB unlike the year\'s (SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS; a dry-run warning instead when the year opens on the file\'s own #UB -1 with that year\'s result added, or when the only difference is what the #IB lacks to balance, booked on the result-closing account), a new voucher that is unbalanced, or moves a balance and has an unmapped account (SIE_IMPORT_APPEND_INVALID_VOUCHERS; one that moves none is left out and named in the dry run\'s warnings), nothing new (SIE_IMPORT_APPEND_NOTHING_NEW), a closed or locked period (SIE_IMPORT_PERIOD_LOCKED). options.seriesMap books a source series in another ({"K":"A"}). The year\'s import cannot be undone or replaced while an append is live (409 SIE_IMPORT_HAS_LIVE_APPEND).',
    'A file with #VER and no #IB, #UB or #RES (a card provider, payroll or POS export) is never a replacement of an imported year: 409 SIE_IMPORT_VOUCHERS_ONLY_FILE. Never undo the year\'s import for it: append it (options.onExistingPeriod=append).',
    'A file whose #ORGNR is not the company\'s organisation number answers 409 SIE_IMPORT_ORG_NUMBER_MISMATCH with both numbers in details. Check with the user, then resend with options.confirmOrgNumberMismatch=true to import it anyway. A file without #ORGNR is not checked.',
    'A file whose first voucher, or whose opening balance, would be booked on or before the company lock date answers 409 SIE_IMPORT_PERIOD_LOCKED, with the lock date and the first date in details: nothing is archived, created or queued. Unlocking is the user\'s decision. A file or year that is already imported keeps its own answer.',
    'Preview first with dry_run=true: send the same request and nothing is archived, queued or booked. 200 answers data.preview: mode (import or append), file (company, fiscal year and counts), fiscal_period_id (null when the import would create the year), org_number_match, validation (errors and warnings, in Swedish), opening_balance_difference (accounts, can_book and reason; null when nothing differs and for an append) and, for an append, append with counts (total, already_booked and possible_duplicates count the file\'s vouchers, to_add the verifikat to book, which are more when a voucher is booked by month), vouchers (at most 500, each with would_add) and series. What the import refuses when it is submitted is refused with the same code. A file or year that is already imported answers 409 SIE_IMPORT_PERIOD_ALREADY_IMPORTED (resending an identical import for real answers its operation_id again). The import decides again, since the books can change in between. onExistingPeriod=replace cannot be previewed (400).',
    'To review the accounts and dimensions before booking an append, send ?dry_run=true&include=lines: each of append.vouchers then carries lines with account_number (after the account mapping), debit_amount, credit_amount, line_description and dimensions ({"<dim_no>": "<code>"}: "1" kostnadsställe, "6" projekt), the names GET /journal-entries?include=lines gives the booked lines. The lines take at most about 3 MB of the answer: a voucher whose lines do not fit has lines null and append.lines_truncated is true. A dimension code the import refuses (over 40 characters, or with ", { or }) is named in validation.warnings. Without dry_run include changes nothing, so the import is the same request without dry_run. Any other value is 400 VALIDATION_ERROR.',
    `To see every verifikat and line a plain import would book, also for a whole fiscal year, send ?dry_run=true&include=lines&limit=${VOUCHER_PAGE_MAX} and read data.preview.vouchers page by page: pass meta.next_cursor as cursor, with the same file and options, until there is none. The file's vouchers come in file order (one that repeats a number of its series, or has one that is no whole number, can come after the others, and so do the later parts of one split by month) with source_voucher, source_voucher_series and source_voucher_number (its number in the file; null on a repeated one, on a later part and on one that is no whole number up to 2147483647, such as 31A: its description names it, "· A31A i filen"), source_type, series, date, description, amount (the sum of the debits), would_add and the same lines as above. One the import leaves out has would_add false, lines [] and skip_reason: zero_lines (no row has an amount), unmapped (an account in it has no target and every account in it nets to zero, such as Fortnox 0099 in both debit and credit; validation.warnings names these without include=lines too), or rarely single_line (all it moves is one öre) or unbalanced (more than 1 krona off once each row is rounded to whole öre; up to that it is booked, with a rounding row on 3740). The verifikat the import adds itself come last, with source_voucher null: the opening balance, the difference from it when options.bookOpeningBalanceDifference holds the approved accounts, and an adjustment to the file's closing balances where a verifikat was left out for another reason than zero_lines. voucher_counts (to_add, skipped, generated) adds up to the verifikat on all pages. They are the entries the import hands to the bookkeeping, made by the same code.`,
    'Moving several years: preview each year when the years before it are imported. An opening balance is booked only when the books hold no posted verifikat up to the end of its year, other opening balances and stornos aside (later years open on what the year before closed on), so a later year previewed against empty books lists an opening balance that its import leaves out.',
    'Each page of that preview reads the whole file again. Upload a large one once with POST /imports/sie/upload and send the same storagePath and filename with every page. A page ends before limit when the answer would be too large, and a verifikat too large for any answer has lines null. A cursor from another company, file, account mapping or options is 400 VALIDATION_ERROR (field cursor), and so is one from before the books held earlier verifikat: start again without it.',
    'The preview gives no voucher number: it is assigned when the verifikat is booked, normally the one in the file. After the import, GET /journal-entries lists each verifikat with the same source_voucher_series and source_voucher_number beside its id. One verifikat can come on top of the previewed ones: last year\'s result moved on in the new year (omföring), when the file has moved it and the books here have not. The finished operation names it in result.details.resultTransfer.',
    'A file with errors, such as a verifikat that does not balance, is refused with 400 VALIDATION_ERROR by the dry run as by the import, and the message names the lines: export it again. validation.warnings do not stop the dry run, but read them: a company lock date on or after the first verifikat (the opening balance included) stops the import, and so does a dimension code it does not take (a plain import with include=lines is refused for it here too).',
    'The operation can take 1-5 minutes for multi-year files. The HTTP response returns immediately with operation_id; poll /operations/{id} every ~2s for status.',
    'Chunks are visible while importing. Filing and export are held until completion. Undo uses batch storno and retains accounting history.',
    'options (a JSON string field) takes createFiscalPeriod, importOpeningBalances, importTransactions, updateAccountNames (each default true), voucherSeries (for vouchers the file gives no series; default B, as the dashboard), openingBalanceSeries (default: a series the file does not use), bookOpeningBalanceDifference (the approved accounts from the dry run; none by default), markImportedNoDocRequired (default false), splitVouchersByMonth (default false, for an append what the year\'s last import of such rows from the same program did; true books the rows in the month they are dated), onlyUsedAccounts (default false; true leaves out the BAS accounts with no balance and no voucher line in the file, while the file\'s own non-BAS accounts are still created and the archived file keeps everything), onExistingPeriod (block, replace or append), supersedesImportId, includePossibleDuplicates, seriesMap and confirmOrgNumberMismatch; any other key is 400.',
    'Account mappings are generated server-side from the file\'s #KONTO records (plus stored per-company overrides), by the same rules as the dashboard upload: a class 9 account carrying amounts is mapped to 2999 OBS-konto, also over a stored class 9 mapping, except one a person chose in the dashboard, which is kept when the file has no opening balance on it and the class 9 accounts chosen net to zero, or to what all of the file\'s class 9 does (choosing all of them always holds). When that leaves an amount on class 9 for the year, the warnings name it, in a dry run too. An account that gets no target (a number under 1000 or not of four digits) refuses the file, in a dry run too, when it has an opening balance or is on a verifikat where some account does not net to zero: 400 SIE_IMPORT_UNMAPPED_ACCOUNTS, with each account and its first verifikat in details.accounts_without_target. Import that file in the dashboard, where the user chooses the target; later files then use it. A verifikat where every account nets to zero is left out instead. By default the file\'s account names are carried into the chart, renaming existing accounts whose names differ: pass options.updateAccountNames=false to keep BAS default names.',
  ],
  example: {
    response: {
      data: {
        operation_id: '7ce97122-264e-49ca-a795-e01dc77425e7',
        type: 'import.sie',
        status: 'queued',
        poll_url: '/api/v1/operations/7ce97122-264e-49ca-a795-e01dc77425e7',
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'bookkeeping:write',
  risk: 'high',
  idempotent: true,
  reversible: true,
  dryRunSupported: true,
  request: { contentType: 'multipart/form-data', query: ImportQuery },
  response: { success: dataEnvelope(SieImportAccepted) },
})

export const POST = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'imports.sie',
  async (request, ctx) => {
    const url = new URL(request.url)
    const query = ImportFilters.safeParse({ include: url.searchParams.get('include') ?? undefined })
    if (!query.success) return v1ValidationError(ctx, query.error)
    const page = parsePaginationParams(url, VOUCHER_PAGE_MAX)

    // Parse multipart form
    let formData: FormData
    try {
      formData = await request.formData()
    } catch {
      // A body that cannot be read as form data is the caller's error: answered as a 400.
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'body', message: 'Expected multipart/form-data with a `file` field.' },
      })
    }

    const file = await readSIERequestFile(formData,ctx.supabase,ctx.companyId!)
    if (!(file instanceof File)) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: { field: 'file', message: 'Missing or invalid `file` field.' },
      })
    }
    if (file.size > MAX_FILE_SIZE) {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          field: 'file',
          message: `File too large (${file.size} bytes). Max ${MAX_FILE_SIZE} bytes.`,
        },
      })
    }

    // Optional execution flags: the job's own options schema, the one the
    // dashboard and the MCP tool use, so an omitted flag gets the same
    // default on every door ("import all", series-less vouchers to series B).
    // This route used to keep its own copy, with series-less vouchers to A.
    const optionsRaw = formData.get('options')
    let parsedOptions: unknown = {}
    if (typeof optionsRaw === 'string') {
      try {
        parsedOptions = JSON.parse(optionsRaw)
      } catch (err) {
        return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
          requestId: ctx.requestId,
          details: {
            field: 'options',
            message: `options must be a valid JSON string: ${err instanceof Error ? getUserErrorMessage(err) : 'parse error'}`,
          },
        })
      }
    }
    // OWASP V4.5: unknown keys are refused, so a careless edit cannot pass
    // mass-assigned fields through (zod's default is to strip them).
    const optionsParse = SIEJobOptionsSchema.strict().safeParse(parsedOptions)
    if (!optionsParse.success) return v1ValidationError(ctx, optionsParse.error)
    const options = optionsParse.data
    if (ctx.dryRun && options.onExistingPeriod === 'replace') {
      return v1ErrorResponseFromCode('VALIDATION_ERROR', ctx.log, {
        requestId: ctx.requestId,
        details: {
          field: 'options.onExistingPeriod',
          message: 'A replacement cannot be previewed: it also undoes the import it replaces. Nothing was run.',
        },
      })
    }

    // Decode + parse + hash. These are all sync / fast: done before
    // starting the operation row so a malformed file gets a 400 instead of
    // a permanently-failed operation row.
    const buffer = await file.arrayBuffer()
    const encoding = detectEncoding(buffer)
    const content = decodeBuffer(buffer, encoding)

    // OWASP V5.2: cheap content-shape check before letting the SIE parser
    // chew on arbitrary bytes. A valid SIE4 file's first 4 KiB contains at
    // least one of #FLAGGA / #PROGRAM / #FORMAT / #SIETYP at the start
    // of a line. The regex requires line-start anchoring so an HTML
    // payload with `<!-- #FLAGGA -->` in a comment can't bypass: the
    // round-3 string-contains check was tighter than no-check, but the
    // regex is tighter still.
    const headerSlice = content.slice(0, 4096)
    if (!/(^|\n)\s*#(FLAGGA|PROGRAM|FORMAT|SIETYP)\b/.test(headerSlice)) {
      return v1ErrorResponseFromCode('SIE_PARSE_FAILED', ctx.log, {
        requestId: ctx.requestId,
        details: {
          reason: 'File does not appear to be SIE4: no #FLAGGA / #PROGRAM / #FORMAT / #SIETYP header record at the start of a line in the first 4 KiB.',
        },
      })
    }

    let parsed: Awaited<ReturnType<typeof parseSIEFile>>
    try {
      parsed = parseSIEFile(content)
    } catch (err) {
      ctx.log.error('SIE parse failed', err as Error)
      return v1ErrorResponseFromCode('SIE_PARSE_FAILED', ctx.log, {
        requestId: ctx.requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }

    // Build account mappings server-side from the file's #KONTO records and
    // any stored per-company overrides, by the same decision the dashboard
    // upload makes (#3312): class 9 amounts to 2999 unless chosen by hand, unused definitions kept.
    // (This route used to pass [] as mappings, which the import's
    // mapping-coverage guard rejects for any real file.)
    // An account left without a target is the job's to judge, as for every
    // other door (sie-amounts-without-target.ts): it stops the import,
    // before anything is stored, unless every verifikat it is on moves no balance.
    const storedMappings = await loadMappings(ctx.supabase, ctx.companyId!)
    const { mappings } = suggestSIEMappings(parsed, BAS_REFERENCE, storedMappings)

    let job
    try {
      if (ctx.dryRun) {
        const { nextCursor, ...preview } = await previewSIEJob(ctx.supabase, ctx.companyId!, content, mappings,
          { filename: file.name, ...options }, { includeLines: query.data.include === 'lines', ...page })
        return dryRunPreview(preview, { requestId: ctx.requestId, log: ctx.log, nextCursor })
      }
      job = await submitSIEJob(ctx.supabase,ctx.companyId!,ctx.userId,content,mappings,{filename:file.name,...options},file,'sie_file',{
        source:'sie', via:'partner_api',
        fetchedBy:apiKeyArrivalActor(ctx),
      })
    } catch (err) {
      // Both numbers travel in details so the caller can show them; every
      // other refusal keeps the wrapper's mapping.
      if (
        err instanceof SIEJobValidationError &&
        (err.code === 'SIE_IMPORT_ORG_NUMBER_MISMATCH' || err.code === 'SIE_IMPORT_VOUCHERS_ONLY_FILE')
      ) {
        return v1ErrorResponseFromCode(err.code, ctx.log, { requestId: ctx.requestId, details: err.details })
      }
      // An append refusal (issue #108): its sentence names the vouchers, and
      // details carries the list. A cursor of another preview: details names the field.
      if (err instanceof SIEJobValidationError && (err.code !== 'VALIDATION_ERROR' || err.details) && userFacingCode(err)) {
        return v1ErrorResponseFromCode(err.code, ctx.log, { requestId: ctx.requestId, details: err.details,
          messageSv: getUserErrorMessage(err), ...(err.messageEn ? { messageEn: err.messageEn } : {}) })
      }
      throw err
    }
    after(async () => { await runSIEWorker({importId:job.id}) })
    return accepted(job.id, 'import.sie', { requestId: ctx.requestId })
  },
)

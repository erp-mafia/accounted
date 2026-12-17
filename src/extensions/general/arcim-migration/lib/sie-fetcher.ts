/**
 * Per-provider SIE-over-API fetcher.
 *
 * Providers that expose their general ledger as a SIE export over the API get
 * the "Fortnox-grade" migration experience: the wizard pulls the GL itself
 * instead of requiring a manual SIE upload. Everything downstream (parsing,
 * validation, account mapping, replace-mode import) is provider-agnostic:
 * this module's only job is to produce raw SIE file contents per fiscal year.
 *
 * Shared by /preview (the default selection: the year picker and its counts)
 * and /sie-data (the years the user ticked).
 */

import { SIE_REQUEST_LIMITS, SieRequestLimitError } from './sie-request-limits'
import { checkExecutionBudget, currentExecutionBudget, ExecutionBudgetExceeded, ResponseByteLimitExceeded, withExecutionDeadline, withResponseByteQuota } from '@/lib/http/execution-budget'
import { BokioClient, BokioApiError } from '@/lib/providers/bokio/client'
import { FortnoxClient, fortnoxErrorMessage } from '@/lib/providers/fortnox/client'
import { BrioxClient } from '@/lib/providers/briox/client'
import { BjornLundenClient } from '@/lib/providers/bjornlunden/client'
import { WintClient } from '@/lib/providers/wint/client'
import {
  buildWintSieFile,
  deriveIbByYear,
  mapWintAccountForSie,
  mapWintVoucherForSie,
  type WintSieVoucher,
  type WintSieYear,
} from '@/lib/providers/wint/sie-builder'
import type { ProviderName } from '@/lib/providers/types'
import {
  classifyProviderError,
  providerRefusalReason,
  type ClassifyProviderErrorOptions,
  type ProviderCallErrorCode,
  type ProviderRefusalReason,
} from '@/lib/providers/with-provider-call'
import { detectEncoding, decodeBuffer } from '@/lib/import/sie-parser'
import { createLogger } from '@/lib/logger'
import { todayIsoStockholm, stockholmYearMonth } from '@/lib/dates/iso'

const log = createLogger('extensions/arcim-migration/sie-fetcher')

/**
 * WINT's voucher JSON, which the SIE files are rendered from: one page at most
 * a SIE file's size, and the whole load bounded so a huge ledger still stops
 * instead of running the function out of memory.
 */
export const WINT_VOUCHER_JSON_LIMITS = { response: SIE_REQUEST_LIMITS.fileBytes, total: 4 * SIE_REQUEST_LIMITS.bytes } as const

/**
 * Why a SIE fetch failed, in the classification /sie-data answers with and
 * the migration job records (classifyProviderError, providerRefusalReason).
 * GET /preview hands it to the wizard, which then names the cause and the way
 * forward instead of asking for a SIE file the provider can serve (crm#1118).
 */
export interface SieFetchFailure {
  /**
   * The classified provider code (a timeout is PROVIDER_TIMEOUT), or
   * PROVIDER_SIE_FETCH_FAILED (the code /sie-data falls back to) when nothing
   * in the failure is provider-shaped: an empty export, an unknown error.
   */
  code: ProviderCallErrorCode | 'PROVIDER_SIE_FETCH_FAILED'
  /** PROVIDER_RESOURCE_FORBIDDEN only: a missing licence and a missing permission are fixed differently. */
  reason?: ProviderRefusalReason
  /**
   * PROVIDER_RESOURCE_FORBIDDEN only: the provider's own sentence, the one
   * part that names what was refused. Fortnox is the provider that sends it.
   */
  providerMessage?: string
}

export function classifySieFetchFailure(
  error: unknown,
  options?: ClassifyProviderErrorOptions,
): SieFetchFailure {
  const code = classifyProviderError(error, options)
  if (!code) return { code: 'PROVIDER_SIE_FETCH_FAILED' }
  if (code !== 'PROVIDER_RESOURCE_FORBIDDEN') return { code }
  const providerMessage = fortnoxErrorMessage(error)
  return { code, reason: providerRefusalReason(error), ...(providerMessage ? { providerMessage } : {}) }
}

/** The thrown error for a log line, with the provider's own sentence when it sent one. */
export function sieFailureForLog(message: string, { providerMessage }: Pick<SieFetchFailure, 'providerMessage'>): string {
  return providerMessage ? `${message}: ${providerMessage}` : message
}

/**
 * The DEFAULT selection of fiscal years: the current year and the two before
 * it, keyed on each fiscal year's start year. A default, not a cap (issue
 * #2211 / #2238): the wizard lets the user add older years, and
 * fetchProviderSieFiles takes an explicit `years` selection. The default is
 * the cost bound: every selected year is one SIE export fetched and parsed
 * inside the single /sie-data invocation (hosted function limit 300 s), so
 * an older history is the user's own wait, chosen in the preview step.
 * Derived at call time (not a module constant) so the window rolls forward
 * automatically at new year without a code change.
 */

export function getAllowedFiscalYears(now: Date = new Date()): Set<number> {
  const currentYear = stockholmYearMonth(now).year
  return new Set([currentYear - 2, currentYear - 1, currentYear])
}
/** Maximum years in one bounded request; older history remains selectable in later batches. */
export const MAX_SELECTED_FISCAL_YEARS = SIE_REQUEST_LIMITS.years

/** Requested start years must exist at the source, checked before any export. */
export class FiscalYearSelectionError extends Error {
  constructor(public readonly unknownYears: number[]) {
    super(`Fiscal years not found at the provider: ${unknownYears.join(', ')}`)
    this.name = 'FiscalYearSelectionError'
  }
}

export interface ProviderSieFile {
  fiscalYear: number
  rawContent: string
}

export interface ProviderSieFetchResult {
  /**
   * One file per selected year whose export came back, oldest first:
   * `files.map((f) => f.fiscalYear)` is what was read, and a year whose
   * export failed is in `failedYears` instead. (An `availableYears` list of
   * the attempted years used to sit beside this; /preview labelled its
   * counts with it, failed years included, crm#1037.)
   */
  availableYears?: number[]
  files: ProviderSieFile[]
  /**
   * Every fiscal year the source has, oldest first, with the provider's own
   * bounds and whether it is preselected (all years). The preview step
   * renders these as the year picker, so no year can be left out silently.
   */
  sourceYears: SourceFiscalYear[]
  /**
   * Allowed years whose export failed (or came back empty). Callers MUST
   * surface these to the user: silently importing e.g. 2024+2026 without 2025
   * breaks IB/UB continuity between the years without anyone noticing.
   * `error` is the provider's message; `code` (and `reason`) say why in the
   * shared classification, so a caller can name the cause and the remedy.
   */
  failedYears: (SieFetchFailure & { year: number; error: string })[]
  /**
   * Source fiscal years that were NOT part of this fetch (outside the
   * selection), oldest first. Until issue #2211 these were never mentioned:
   * the result step names them so nobody believes the books are complete.
   */
  omittedYears: SourceFiscalYear[]
  /**
   * Only with `stopAtByteLimit`: the exports passed the request's byte limit,
   * so the fetch stopped at the year that did not fit. `files` holds the years
   * before it, and only those are `inDefaultSelection`: the picker opens on a
   * selection one /sie-data request can take, and the person picks the rest
   * for a later batch.
   */
  byteLimited?: boolean
  /**
   * Only with `stopAtByteLimit`: the exports ran out of the preview's time
   * (the request's duration less PREVIEW_ANSWER_RESERVE_MS), so the fetch
   * stopped at the year that did not finish. Same selection rule as
   * `byteLimited`.
   */
  timeLimited?: boolean
}

/**
 * Time the preview keeps after its exports for the rest of its answer (the
 * company's import counts), so stopping at the time limit still answers with
 * the year list instead of running out of the request's budget.
 */
export const PREVIEW_ANSWER_RESERVE_MS = 20_000

/** The request's own budget is spent: nothing after the exports can run either. */
function requestBudgetSpent(): boolean {
  const budget = currentExecutionBudget()
  return !!budget && (budget.signal.aborted || Date.now() >= budget.deadline)
}

/**
 * A fiscal year as the source reports it. Bounds are the provider's own
 * (ISO yyyy-mm-dd) so a broken year can be named as "2022-09-01 till
 * 2023-12-31" rather than as a calendar year that is wrong for it; null when
 * the provider reported none. `year` (the start year) is the key the whole
 * import uses for a fiscal year, and what `fetchProviderSieFiles` selects on.
 */
export interface SourceFiscalYear {
  year: number
  fromDate: string | null
  toDate: string | null
  /** Whether this year belongs to the bounded default batch. */
  inDefaultSelection: boolean
}

// Singleton clients (they hold rate limiters)
const bokioClient = new BokioClient()
const fortnoxClient = new FortnoxClient()
const brioxClient = new BrioxClient()
const bjornLundenClient = new BjornLundenClient()
const wintClient = new WintClient()

/**
 * True when the provider's API can serve the GL as SIE (no manual upload).
 * WINT qualifies even though its v1 API has no SIE endpoint: the ledger is
 * fetched voucher-by-voucher and RENDERED as SIE on our side (Tier A; see
 * lib/providers/wint/sie-builder.ts). Downstream the file is indistinguishable
 * from a provider export and goes through the same parse/validate/import path.
 */
export function providerSupportsSie(provider: ProviderName): boolean {
  return provider === 'bokio' || provider === 'fortnox' || provider === 'briox' || provider === 'bjornlunden' || provider === 'wint'
}

interface FiscalYearRef {
  id: string | number
  year: number
  /** Period bounds: required by BL, whose export URL is date-ranged. */
  fromDate?: string
  toDate?: string
}

/**
 * Fetch SIE type-4 exports from the provider, one file per selected fiscal
 * year (oldest first). The selection is `opts.years` (start years, as the
 * preview step's picker sends them) or, when absent, the default window
 * (getAllowedFiscalYears: the newest three).
 * Years whose export fails do not block the rest of the migration, but they
 * are reported in `failedYears` so the caller can warn the user before
 * importing a gap (IB/UB continuity). Years at the source outside the
 * selection are reported in `omittedYears`; the full list is `sourceYears`.
 */
export async function fetchProviderSieFiles(
  provider: ProviderName,
  accessToken: string,
  providerCompanyId: string | undefined,
  opts?: {
    latestOnly?: boolean
    years?: number[]
    stopAtByteLimit?: boolean
    skipYears?: readonly number[]
    /**
     * The caller filters each export before it submits it, and the submit
     * holds what is left to the import's file limit (the Fortnox top-up drops
     * the vouchers already reversed here). The request's byte limit still
     * bounds every export.
     */
    fileLimitAtSubmit?: boolean
  },
): Promise<ProviderSieFetchResult> {
  checkExecutionBudget()
  if (opts?.years && new Set(opts.years).size > MAX_SELECTED_FISCAL_YEARS) throw new SieRequestLimitError('years', MAX_SELECTED_FISCAL_YEARS)
  const fetcher = getSieFetcher(provider, providerCompanyId, opts?.years)
  if (!fetcher) {
    throw new Error(`Provider ${provider} does not support SIE over API`)
  }

  const selectedFiscalYears = opts?.years ? new Set(opts.years) : null
  const byYear = (a: FiscalYearRef, b: FiscalYearRef) =>
    a.year - b.year || (a.fromDate ?? '').localeCompare(b.fromDate ?? '')
  const allYears = (await fetcher.listYears(accessToken)).sort(byYear)
  if (opts?.years) {
    // Reject an unknown year here, before the first export: the listing is
    // the only provider call made so far.
    const known = new Set(allYears.map((fy) => fy.year))
    const unknownYears = opts.years.filter((y) => !known.has(y))
    if (unknownYears.length > 0) throw new FiscalYearSelectionError(unknownYears)
  }
  checkExecutionBudget()
  // The default window is the newest three years, as before Bokio's SIE
  // exports: a longer default history only made /sie-data slower and more
  // likely to time out. `skipYears` (the preview: the years the books hold
  // already) are read last, so a byte or time limit stops on years the books
  // still need.
  const skip = new Set(opts?.skipYears ?? [])
  const defaultYears = getAllowedFiscalYears()
  const selection = selectedFiscalYears ?? defaultYears
  const allowedYears = allYears.filter(fy => selection.has(fy.year))
  // WINT renders every year from one voucher load: it loads the years chosen
  // here (and the chain to its balance anchor), not the whole source.
  fetcher.selectYears?.(allowedYears.map((fy) => fy.year))

  const availableYears = allowedYears.map(year => year.year)
  const notHeldFirst = [...allowedYears.filter((fy) => !skip.has(fy.year)), ...allowedYears.filter((fy) => skip.has(fy.year))]
  const toFetch = opts?.latestOnly ? allowedYears.slice(-1) : notHeldFirst

  // Both derived from the year list already fetched: naming every source
  // year, and the ones left out, costs no extra provider call.
  const describe = (fy: FiscalYearRef): SourceFiscalYear => ({
    year: fy.year,
    fromDate: fy.fromDate ?? null,
    toDate: fy.toDate ?? null,
    inDefaultSelection: defaultYears.has(fy.year),
  })
  let sourceYears = allYears.map(describe)
  const omittedYears = allYears.filter((fy) => !selection.has(fy.year)).map(describe)

  const files: ProviderSieFile[] = []
  const failedYears: ProviderSieFetchResult['failedYears'] = []
  const deniedBokioExports: BokioApiError[] = []
  // Counted from the request's own deadline when there is one, not from this
  // call: the request already spent time on the year list and before it.
  const requestDeadline = currentExecutionBudget()?.deadline ?? Date.now() + SIE_REQUEST_LIMITS.durationMs
  const deadline = requestDeadline - (opts?.stopAtByteLimit ? PREVIEW_ANSWER_RESERVE_MS : 0)
  let totalBytes = 0
  let byteLimited = false
  let timeLimited = false

  for (const fy of toFetch) {
    try {
      const rawContent = await withExecutionDeadline(deadline, 'provider-sie-export', () => fetcher.fetchSie(accessToken, fy))
      checkExecutionBudget()
      if (rawContent) {
        const bytes = Buffer.byteLength(rawContent, 'utf8')
        totalBytes += bytes
        if (!opts?.fileLimitAtSubmit && bytes > SIE_REQUEST_LIMITS.fileBytes) throw new SieRequestLimitError('bytes', SIE_REQUEST_LIMITS.fileBytes)
        if (totalBytes > SIE_REQUEST_LIMITS.bytes) throw new SieRequestLimitError('bytes', SIE_REQUEST_LIMITS.bytes)
        files.push({ fiscalYear: fy.year, rawContent })
      } else {
        failedYears.push({
          year: fy.year,
          error: 'Provider returned an empty SIE export',
          code: 'PROVIDER_SIE_FETCH_FAILED',
        })
      }
    } catch (err) {
      // The preview reads exports only to count them and to offer the years:
      // past the byte limit it stops there instead of refusing, so the year
      // picker still opens (with what fits ticked) and "välj färre år" can be
      // followed. /sie-data never passes stopAtByteLimit: a partial import
      // must not pass for the selection.
      const overLimit = (err instanceof SieRequestLimitError && err.field === 'bytes') || err instanceof ResponseByteLimitExceeded
      // The same for the preview's own deadline, while the request still has
      // time to answer: a slow default batch must not hide the year picker.
      if (err instanceof ExecutionBudgetExceeded && opts?.stopAtByteLimit && !requestBudgetSpent()) {
        timeLimited = true
        break
      }
      if (overLimit && opts?.stopAtByteLimit) {
        byteLimited = true
        break
      }
      if (err instanceof SieRequestLimitError || err instanceof ExecutionBudgetExceeded || err instanceof ResponseByteLimitExceeded) throw err
      const message = err instanceof Error ? err.message : String(err)
      // Classified here, where the thrown error still exists. The year list
      // just came back on this token, so the grant is proven: a 403 on the
      // export is the provider closing the ledger, not a dead connection.
      const failure = classifySieFetchFailure(err, { grantProven: true })
      if (provider === 'bokio' && err instanceof BokioApiError && err.statusCode === 403) deniedBokioExports.push(err)

      log.warn(`Failed to fetch SIE for ${provider} fiscal year ${fy.year} (id ${fy.id})`, {
        reason: sieFailureForLog(message, failure),
        code: failure.code,
      })
      failedYears.push({ year: fy.year, error: message, ...failure })
    }
  }

  // A working year listing does not imply permission to download SIE.
  // Keep partial exports usable, but do not present an all-denied run as empty.
  if (deniedBokioExports.length > 0 && deniedBokioExports.length === toFetch.length) {
    throw new BokioSieExportsDeniedError(deniedBokioExports[0])
  }

  files.sort((a, b) => a.fiscalYear - b.fiscalYear)
  if (byteLimited || timeLimited) {
    // The selection names start years: a year fits only when every period
    // that starts in it was fetched (a short year and the next can share one).
    const fetchedPeriods = new Map<number, number>()
    for (const f of files) fetchedPeriods.set(f.fiscalYear, (fetchedPeriods.get(f.fiscalYear) ?? 0) + 1)
    const fits = new Set(allowedYears.map((fy) => fy.year)
      .filter((year) => fetchedPeriods.get(year) === allowedYears.filter((fy) => fy.year === year).length))
    sourceYears = sourceYears.map((fy) => ({ ...fy, inDefaultSelection: fits.has(fy.year) }))
    return { files, availableYears, sourceYears, failedYears, omittedYears, ...(byteLimited ? { byteLimited } : { timeLimited }) }
  }
  return { files, availableYears, sourceYears, failedYears, omittedYears }
}

/**
 * Bokio refused every selected export after its year listing answered on the
 * same token: the grant is proven, so this is the scopes or the plan, not an
 * expired connection. Still a BokioApiError (403) for the /sie-data answer.
 */
export class BokioSieExportsDeniedError extends BokioApiError {
  /** Read by the preview's classification; a flag, so callers need no runtime import. */
  readonly grantProven = true as const
  constructor(first: BokioApiError) {
    super(first.message, first.statusCode, first.body)
    this.name = 'BokioSieExportsDeniedError'
  }
}

interface SieFetcher {
  listYears(accessToken: string): Promise<FiscalYearRef[]>
  fetchSie(accessToken: string, fy: FiscalYearRef): Promise<string>
  /** The years fetchProviderSieFiles chose after the listing, before the first export. */
  selectYears?(years: readonly number[]): void
}

function getSieFetcher(
  provider: ProviderName,
  providerCompanyId: string | undefined,
  selectedYears?: number[],
): SieFetcher | null {
  if (provider === 'bokio') {
    if (!providerCompanyId) throw new Error('Bokio SIE export requires a company id')
    const companyId = providerCompanyId
    return {
      async listYears(accessToken) {
        const years: FiscalYearRef[] = []
        let page = 1
        let totalPages = 1
        do {
          const result = await bokioClient.getPage<{
            id: string; startDate: string; endDate: string
          }>(accessToken, companyId, '/fiscal-years', { page, pageSize: 100 })
          for (const fy of result.items) {
            years.push({
              id: fy.id,
              year: new Date(fy.startDate).getUTCFullYear(),
              fromDate: fy.startDate,
              toDate: fy.endDate,
            })
          }
          totalPages = result.totalPages
          page += 1
        } while (page <= totalPages)
        return years
      },
      async fetchSie(accessToken, fy) {
        const { bytes } = await bokioClient.getBytes(
          accessToken, companyId, `/sie/${fy.id}/download`,
        )
        return decodeBuffer(bytes, detectEncoding(bytes))
      },
    }
  }

  if (provider === 'fortnox') {
    return {
      async listYears(accessToken) {
        const fyResponse = await fortnoxClient.get<Record<string, unknown>>(
          accessToken,
          '/financialyears',
        )
        const years = (fyResponse['FinancialYears'] as Record<string, unknown>[] | undefined) ?? []
        return years.map((fy) => ({
          id: fy['Id'] as number,
          year: new Date(fy['FromDate'] as string).getFullYear(),
          fromDate: typeof fy['FromDate'] === 'string' ? fy['FromDate'] : undefined,
          toDate: typeof fy['ToDate'] === 'string' ? fy['ToDate'] : undefined,
        }))
      },
      async fetchSie(accessToken, fy) {
        // Fortnox normally serves the SIE body as UTF-8, but endpoint variants
        // have been seen answering CP437 (the SIE spec encoding): a blind
        // response.text() would turn å/ä/ö into U+FFFD irrecoverably. Fetch
        // raw bytes and detect-decode like the Briox/BL paths.
        const buffer = await fortnoxClient.getBytes(accessToken, `/sie/4?financialyear=${fy.id}`)
        return decodeBuffer(buffer, detectEncoding(buffer))
      },
    }
  }

  if (provider === 'briox') {
    return {
      async listYears(accessToken) {
        const years = await brioxClient.listFinancialYears(accessToken)
        return years.map((fy) => ({
          id: fy.id,
          year: new Date(fy.fromdate).getFullYear(),
          fromDate: fy.fromdate,
          toDate: fy.todate,
        }))
      },
      async fetchSie(accessToken, fy) {
        // Briox serves SIE as an octet-stream whose encoding varies
        // (CP437/Windows-1252/UTF-8): fetch bytes and detect-decode.
        const buffer = await brioxClient.getBytes(accessToken, `/sie/${fy.id}/4`)
        return decodeBuffer(buffer, detectEncoding(buffer))
      },
    }
  }

  if (provider === 'wint') {
    // The SIE files are rendered from voucher data, and opening balances for
    // years before WINT's current fiscal year are derived by walking the
    // voucher deltas backward from the /api/Account Ib anchor. That walk
    // needs every year's vouchers at once, so the first fetchSie call builds
    // a shared context (this fetcher object lives for exactly one
    // fetchProviderSieFiles invocation: the closure is the right lifetime).
    // listYears reads only the year list: loading the vouchers there would
    // hit the request's byte limit before fetchProviderSieFiles can stop at
    // it, and the preview would answer an error instead of the year picker.
    interface WintSieContext {
      companyName: string
      orgNumber?: string
      accounts: ReturnType<typeof mapWintAccountForSie>[]
      /** Every year the source has, unfiltered: what listYears reports. */
      allYears: (WintSieYear & { id: number })[]
      /** The allowed subset: the years that render as SIE. */
      years: (WintSieYear & { id: number })[]
      vouchersByYear: Map<number, WintSieVoucher[]>
      ibByYear: Map<number, Map<string, number>>
      fetchErrors: Map<number, string>
    }
    interface WintYearList {
      company: Record<string, unknown>
      allYears: WintSieContext['allYears']
    }
    // The explicit years when given; replaced by fetchProviderSieFiles's
    // resolved selection (selectYears) before the first export, so a default
    // window loads only its own vouchers.
    let chosenYears: readonly number[] | undefined = selectedYears
    let yearsPromise: Promise<WintYearList> | null = null
    let contextPromise: Promise<WintSieContext> | null = null

    const loadYears = (accessToken: string): Promise<WintYearList> => {
      yearsPromise ??= (async () => {
        const company = await wintClient.get<Record<string, unknown>>(accessToken, '/api/Auth')
        const rawYears = (company['FinancialYears'] as Record<string, unknown>[] | undefined) ?? []
        const allYears = rawYears
          .map((fy) => ({
            id: Number(fy['Id']),
            year: new Date((fy['Start'] as string) ?? '').getFullYear(),
            start: ((fy['Start'] as string) ?? '').slice(0, 10),
            end: ((fy['End'] as string) ?? '').slice(0, 10),
          }))
          .sort((a, b) => a.year - b.year)
        return { company, allYears }
      })()
      return yearsPromise
    }

    const loadContext = (accessToken: string): Promise<WintSieContext> => {
      // The voucher JSON is several times the SIE rendered from it, and an
      // older year's chain runs to the anchor year: counted against the
      // request's SIE quota, a large ledger fit not even one year. The JSON
      // gets its own quota; the rendered files count against the request's
      // limit in fetchProviderSieFiles, as every provider's export does.
      contextPromise ??= withResponseByteQuota(WINT_VOUCHER_JSON_LIMITS, async () => {
        const { company, allYears } = await loadYears(accessToken)
        const allowed = chosenYears ? new Set(chosenYears) : null
        const years = allYears.filter((fy) => !allowed || allowed.has(fy.year))

        const accountsRaw = await wintClient.getPaginated<Record<string, unknown>>(
          accessToken,
          '/api/Account',
        )
        const accounts = accountsRaw.map(mapWintAccountForSie).filter((a) => a.accountNumber)

        // The Ib anchor is WINT's ACTIVE fiscal year: selected from the
        // UNFILTERED year list, so an active year outside the allowed import
        // window can never be silently swapped for the latest allowed year
        // (that would attach the anchor balances to the wrong year). When the
        // anchor lies outside the window, its vouchers are still fetched below
        // so the derivation chain stays complete; only allowed years render.
        const today = todayIsoStockholm()
        const anchor =
          allYears.find((fy) => fy.start <= today && today <= fy.end) ?? allYears[allYears.length - 1]

        const chainYears = new Map(years.map((fy) => [fy.year, fy]))
        if (anchor) {
          const lo = Math.min(anchor.year, ...years.map((fy) => fy.year))
          const hi = Math.max(anchor.year, ...years.map((fy) => fy.year))
          for (const fy of allYears) {
            if (fy.year >= lo && fy.year <= hi) chainYears.set(fy.year, fy)
          }
        }

        // A single year's fetch failure must not sink the whole migration:
        // the year is simply absent from vouchersByYear, deriveIbByYear stops
        // at the hole, and the affected years fail loudly in fetchSie while
        // the years on the anchor's side of the hole still render.
        const vouchersByYear = new Map<number, WintSieVoucher[]>()
        const fetchErrors = new Map<number, string>()
        for (const fy of [...chainYears.values()].sort((a, b) => a.year - b.year)) {
          try {
            const raw = await wintClient.getPaginated<Record<string, unknown>>(
              accessToken,
              `/api/Voucher?BookingDateStart=${fy.start}&BookingDateEnd=${fy.end}&IncludeTransactions=true`,
            )
            vouchersByYear.set(fy.year, raw.map(mapWintVoucherForSie))
          } catch (err) {
            // A request-level limit (deadline, byte quota) ends the whole fetch: recorded
            // as one year's failure it would pass for a gap in otherwise complete books.
            if (err instanceof ExecutionBudgetExceeded || err instanceof ResponseByteLimitExceeded || err instanceof SieRequestLimitError) throw err
            const reason = err instanceof Error ? err.message : String(err)
            log.warn(`WINT voucher fetch failed for fiscal year ${fy.year}`, { reason })
            fetchErrors.set(fy.year, reason)
          }
        }

        const anchorIb = new Map<string, number>()
        for (const account of accounts) {
          if (account.ib != null && account.ib !== 0) anchorIb.set(account.accountNumber, account.ib)
        }
        const ibByYear = anchor
          ? deriveIbByYear(anchor.year, anchorIb, vouchersByYear, years.map((fy) => fy.year))
          : new Map<number, Map<string, number>>()

        return {
          companyName: (company['Name'] as string) ?? 'Okänt företag',
          orgNumber: (company['Org'] as string | undefined) || undefined,
          accounts,
          allYears,
          years,
          vouchersByYear,
          ibByYear,
          fetchErrors,
        }
      })
      return contextPromise
    }

    return {
      selectYears(years) {
        chosenYears = years
      },
      async listYears(accessToken) {
        // The unfiltered list: fetchProviderSieFiles applies the window
        // itself and needs the years outside it to name what is left out.
        const { allYears } = await loadYears(accessToken)
        return allYears.map((fy) => ({
          id: fy.id,
          year: fy.year,
          fromDate: fy.start,
          toDate: fy.end,
        }))
      },
      async fetchSie(accessToken, fy) {
        const context = await loadContext(accessToken)
        const yearRef = context.years.find((y) => y.year === fy.year)
        const vouchers = context.vouchersByYear.get(fy.year)
        const ibByAccount = context.ibByYear.get(fy.year)
        if (!yearRef || !vouchers) {
          const reason = context.fetchErrors.get(fy.year)
          throw new Error(
            reason
              ? `WINT voucher fetch failed for fiscal year ${fy.year}: ${reason}`
              : `WINT returned no ledger data for fiscal year ${fy.year}`,
          )
        }
        if (!ibByAccount) {
          // A hole in the voucher chain between this year and the Ib anchor
          // year: opening balances cannot be established. Failing the year is
          // better than importing broken IB/UB continuity.
          throw new Error(
            `Opening balances for ${fy.year} could not be derived from WINT's ledger data`,
          )
        }
        const previousYear = context.years.find((y) => y.year === fy.year - 1)
        return buildWintSieFile({
          companyName: context.companyName,
          orgNumber: context.orgNumber,
          programVersion: '1.0',
          generatedDate: todayIsoStockholm(),
          year: yearRef,
          previousYear,
          accounts: context.accounts,
          vouchers,
          ibByAccount,
        })
      },
    }
  }

  if (provider === 'bjornlunden') {
    // providerCompanyId carries the per-company User-Key header value.
    const userKey = providerCompanyId
    if (!userKey) {
      throw new Error('Björn Lundén requires a company User-Key: reconnect the provider')
    }
    return {
      async listYears(accessToken) {
        const years = await bjornLundenClient.listFinancialYears(accessToken, userKey)
        return years.map((fy) => ({
          id: fy.id ?? fy.entityId,
          year: new Date(fy.fromDate).getFullYear(),
          fromDate: fy.fromDate,
          toDate: fy.toDate,
        }))
      },
      async fetchSie(accessToken, fy) {
        // BL's export is date-ranged rather than year-id based. Sandbox-
        // verified: the body is RAW SIE bytes (CP437, Content-Type
        // text/vnd.sie-gruppen.si) even though the swagger declares a base64
        // string: decodeSieBytes handles both shapes.
        const buffer = await bjornLundenClient.getBytes(
          accessToken,
          userKey,
          `/sie/export/${fy.fromDate}/${fy.toDate}`,
        )
        return decodeSieBytes(buffer)
      },
    }
  }

  return null
}

/**
 * Decode a SIE payload that may arrive either as raw SIE bytes or as a
 * base64 string (optionally JSON-quoted). BL's swagger declares base64 but
 * the live API sends raw CP437: handle both so a future API change doesn't
 * silently break the import.
 */
function decodeSieBytes(buffer: ArrayBuffer): string {
  const direct = decodeBuffer(buffer, detectEncoding(buffer))
  if (looksLikeSie(direct)) return direct

  const candidate = direct.trim().replace(/^"|"$/g, '')
  if (/^[A-Za-z0-9+/=\s]+$/.test(candidate)) {
    try {
      const bytes = Buffer.from(candidate, 'base64')
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      const decoded = decodeBuffer(ab, detectEncoding(ab))
      if (looksLikeSie(decoded)) return decoded
    } catch {
      // fall through to returning the direct decode
    }
  }

  // Neither shape matched: return the direct decode and let the SIE parser
  // produce its own diagnostics instead of failing silently here.
  return direct
}

/** SIE files start with a #-record (#FLAGGA per spec; be lenient about order). */
function looksLikeSie(text: string): boolean {
  return text.trimStart().startsWith('#')
}

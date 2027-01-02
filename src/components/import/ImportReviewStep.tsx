'use client'

import { useState, useEffect, useRef } from 'react'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { HelpPopover } from '@/components/ui/help-popover'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { formatCurrency, formatDate } from '@/lib/utils'
import {
  ArrowRightIcon,
  CalendarIcon,
  CheckCircleIcon,
  CircleStackIcon,
  DocumentTextIcon,
  ExclamationCircleIcon,
  LockClosedIcon,
  SpinnerIcon,
} from '@/components/icons'
import { useUnsavedChanges } from '@/lib/hooks/use-unsaved-changes'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { createClient } from '@/lib/supabase/client'
import { useCompany } from '@/contexts/CompanyContext'
import { AttnLine } from '@/components/ui/attn-line'
import ImportTheater from '@/components/import/ImportTheater'
import { OpeningBalanceDifferencesTable } from '@/components/import/OpeningBalanceDifferencesTable'
import { OpeningDifferenceQuestion, type OpeningDifferenceChoice } from '@/components/import/OpeningDifferenceQuestion'
import { OpeningDifferenceReason } from '@/components/import/OpeningDifferenceReason'
import { RowMonthsChoice } from '@/components/import/RowMonthsChoice'
import {
  defaultImportOpeningBalancesOn,
  defaultOpeningBalanceSeries,
  standingOpeningBalanceVoucherCount,
} from '@/lib/import/opening-balance-defaults'
import { SIE_APPEND_OPTIONS } from '@/lib/import/sie-append-options'
import type { ImportPreview, AccountMapping, OpeningBalanceContinuity } from '@/lib/import/types'
import type { ApprovedOpeningDifference } from '@/lib/import/sie-opening-difference'
import type { TheaterModel } from '@/lib/import/theater-model'
import { formatVoucher, voucherSeriesLabel } from '@/lib/bookkeeping/voucher-series-resolver'
import { stockholmYearMonth } from '@/lib/dates/iso'

const SERIES_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')

interface ImportReviewStepProps {
  preview: ImportPreview
  mappings: AccountMapping[]
  onExecute: (options: ImportExecuteOptions) => Promise<void>
  onBack: () => void
  isLoading: boolean
  /** Client-parsed graph model for the import theater; null falls back to
   *  the plain spinner takeover (parse failed, oversized file, or pending). */
  theaterModel?: TheaterModel | null
  /** Why the execute request was refused (closed admission, validation).
   *  Rendered beside the action row: the wizard stays on this step after a
   *  rejection, so a message anywhere else is never seen. */
  error?: string | null
  /** The preview step's "only the accounts the file uses" switch is on (#63). */
  onlyUsedAccounts?: boolean
  /** An append whose plan refuses it, or is still being read (issue #108): nothing to submit. */
  blocked?: boolean
  /** The import this one replaces ("Ersätt tidigare import"): its IB
   *  voucher is stornoed before this import books, so it does not count. */
  replacingImportId?: string | null
  /** The preview's comparison of the opening balance with the books is this import's. Not an append's, which
   *  leaves the opening balance alone, nor while it is read again: then no difference is told or asked about. */
  comparisonHolds?: boolean
  /** The vouchers are added to a year that is imported: the plan above this step asks about their rows and series (SIEExistingYearChoice). */
  appending?: boolean
  /** Whether the accounts where the file's opening balance differs are acknowledged, in the preview or here. */
  differencesSeen: boolean
  onDifferencesSeen: (seen: boolean) => void
}

export interface ImportExecuteOptions {
  createFiscalPeriod: boolean
  importOpeningBalances: boolean
  /** The differences from the file's #IB the user chose to have booked, as they were on screen. */
  bookOpeningBalanceDifference?: ApprovedOpeningDifference[]
  importTransactions: boolean
  /** Rows dated in another month than their voucher are booked there (sie-voucher-months.ts). */
  splitVouchersByMonth?: boolean
  updateAccountNames: boolean
  voucherSeries: string
  /** Series for the Ingående balanser voucher. Defaults to one the file's
   *  own vouchers do not use, so their numbering is never shifted (#1882). */
  openingBalanceSeries: string
  markImportedNoDocRequired: boolean
  /** The file's #ORGNR is not the company's and the user confirmed it.
   *  The server refuses such a file without it (submitSIEJob). */
  confirmOrgNumberMismatch?: boolean
}

export default function ImportReviewStep({
  preview,
  mappings,
  onExecute,
  onBack,
  isLoading,
  theaterModel = null,
  error = null,
  onlyUsedAccounts = false,
  blocked = false,
  replacingImportId = null,
  comparisonHolds = true,
  appending = false,
  differencesSeen,
  onDifferencesSeen,
}: ImportReviewStepProps) {
  const { canWrite } = useCanWrite()
  const { company } = useCompany()
  const { settings: companySettings } = useCompanySettings()
  const companyDefaultVoucherSeries = companySettings?.default_voucher_series || null
  // Company-defined series names (presets as fallback) for the two pickers.
  const seriesLabels = companySettings?.voucher_series_labels ?? null
  const t = useTranslations('import')
  const tStep = useTranslations('import.sie_review')
  const tCommon = useTranslations('common')
  const tNotice = useTranslations('import_notices')
  // importOpeningBalances is derived below: its default follows the mode.
  const [options, setOptions] = useState<Omit<ImportExecuteOptions, 'importOpeningBalances' | 'splitVouchersByMonth'>>({
    createFiscalPeriod: true,
    importTransactions: true,
    updateAccountNames: true,
    voucherSeries: 'B',
    openingBalanceSeries: defaultOpeningBalanceSeries(preview.voucherSeriesInFile ?? []),
    markImportedNoDocRequired: false,
  })
  const [defaultSeries, setDefaultSeries] = useState<string | null>(null)
  const [existingSeries, setExistingSeries] = useState<Set<string>>(new Set())
  const [seriesLoaded, setSeriesLoaded] = useState(false)
  // Posted opening-balance vouchers in the file's fiscal year, with the
  // import that booked each. Null until they have been read.
  const [ibVouchers, setIbVouchers] =
    useState<{ import_batch_id: string | null; voucher_series: string | null; voucher_number: number | null }[] | null>(null)
  // The user's own flip of the IB toggle, held for the mode it was made in:
  // switching between adding to and replacing the earlier import shows that
  // mode's default again.
  const [ibChoice, setIbChoice] = useState<{ replacingImportId: string | null; on: boolean } | null>(null)
  // The answer to the opening balance's difference, held for the rows it was
  // given to: a comparison read again asks again.
  const [differenceAnswer, setDifferenceAnswer] =
    useState<{ to: OpeningBalanceContinuity; choice: OpeningDifferenceChoice } | null>(null)
  const [rowsByMonth, setRowsByMonth] = useState(false)
  // Another organisation's file starts only after an explicit yes.
  const orgMismatch = preview.orgNumberMismatch === true
  const [orgConfirmed, setOrgConfirmed] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    if (!company?.id) return
    setSeriesLoaded(false)
    const supabase = createClient()

    let cancelled = false
    ;(async () => {
      const { data: sequencesData, error: sequencesError } = await supabase
        .from('voucher_sequences')
        .select('voucher_series')
        .eq('company_id', company.id)

      if (cancelled) return

      if (sequencesError) {
        console.error('Failed to load voucher sequences', sequencesError)
      }

      // From the session-cached settings row (lib/reference-data).
      const companyDefault = companyDefaultVoucherSeries
      const sequences = new Set<string>((sequencesData || []).map((row) => row.voucher_series))

      setDefaultSeries(companyDefault)
      setExistingSeries(sequences)

      const initial = companyDefault || (sequences.has('B') ? 'B' : Array.from(sequences).sort()[0]) || 'A'
      setOptions((prev) => ({
        ...prev,
        voucherSeries: initial,
        // Recompute with the effective transaction series excluded: file
        // vouchers WITHOUT a series land in that series at import time, so
        // the IB default must avoid it too (issue #1882). Safe to overwrite:
        // the select is disabled until seriesLoaded, so no user choice can
        // be clobbered here.
        openingBalanceSeries: defaultOpeningBalanceSeries([
          ...(preview.voucherSeriesInFile ?? []),
          initial,
        ]),
      }))
      setSeriesLoaded(true)
    })()

    return () => {
      cancelled = true
    }
  }, [company?.id, companyDefaultVoucherSeries])

  // Smart IB-toggle default (issue #1882): a posted opening-balance voucher
  // inside the file's fiscal year that still stands when this import books
  // means a re-import, and importing IB again would create a duplicate
  // "Ingående balanser" verifikat. A replace stornos the replaced import's
  // own IB voucher first, so that one does not count.
  useEffect(() => {
    if (!company?.id || !preview.fiscalYearStart || !preview.fiscalYearEnd) return
    const supabase = createClient()

    let cancelled = false
    ;(async () => {
      const { data, error } = await supabase
        .from('journal_entries')
        .select('import_batch_id, voucher_series, voucher_number')
        .eq('company_id', company.id)
        .eq('source_type', 'opening_balance')
        .eq('status', 'posted')
        .gte('entry_date', preview.fiscalYearStart)
        .lte('entry_date', preview.fiscalYearEnd)
      if (cancelled) return
      if (error) {
        console.error('Failed to check for existing opening-balance vouchers', error)
        return
      }
      setIbVouchers(data ?? [])
    })()

    return () => {
      cancelled = true
    }
  }, [company?.id, preview.fiscalYearStart, preview.fiscalYearEnd])

  const existingIbCount = standingOpeningBalanceVoucherCount(ibVouchers ?? [], replacingImportId)
  // What the import does: for a file that is added, not what was chosen for a replacement.
  const chosen = {
    ...options,
    importOpeningBalances: ibChoice && ibChoice.replacingImportId === replacingImportId
      ? ibChoice.on
      : defaultImportOpeningBalancesOn({
          hasOpeningBalances: preview.openingBalanceTotal > 0,
          existingIbEntryCount: existingIbCount,
        }),
    ...(appending ? SIE_APPEND_OPTIONS : {}),
  }
  const { importOpeningBalances } = chosen

  // Block browser close/refresh during import
  useUnsavedChanges(isLoading)

  // Elapsed time counter during import
  useEffect(() => {
    if (isLoading) {
      setElapsed(0)
      intervalRef.current = setInterval(() => setElapsed((s) => s + 1), 1000)
    } else {
      if (intervalRef.current) clearInterval(intervalRef.current)
      setElapsed(0)
    }
    return () => { if (intervalRef.current) clearInterval(intervalRef.current) }
  }, [isLoading])

  const handleExecute = () => {
    const executeOptions = {
      ...chosen,
      ...(asked && differenceChoice === 'book'
        ? { bookOpeningBalanceDifference: asked.differences.map(({ account, difference }) => ({ account, difference })) } : {}),
      ...(rowMonths?.movable && rowsByMonth ? { splitVouchersByMonth: true } : {}),
    }
    onExecute(orgMismatch ? { ...executeOptions, confirmOrgNumberMismatch: orgConfirmed } : executeOptions)
  }

  const updateOption = <K extends keyof typeof options>(
    key: K,
    value: (typeof options)[K]
  ) => {
    setOptions((prev) => ({ ...prev, [key]: value }))
  }

  // Series used by the file's own #VER records, uppercased for comparison.
  // Booking the IB voucher in one of these consumes that series' next
  // number and shifts the file's numbering by one (issue #1882).
  const seriesInFile = new Set(
    (preview.voucherSeriesInFile ?? []).map((s) => s.trim().toUpperCase())
  )

  // Calculate what will be imported
  const mappedCount = mappings.filter((m) => m.targetAccount).length
  const hasOpeningBalances = preview.openingBalanceTotal > 0
  const hasTransactions = preview.voucherCount > 0
  const rowMonths = !appending && chosen.importTransactions ? preview.voucherMonths : null
  // A year that opens on last year's closing balance books none of the
  // file's opening balance, but for the difference when asked to.
  const continuity = preview.openingBalanceContinuity
  const carriedForward = continuity?.carriedForward === true
  const asked = comparisonHolds && importOpeningBalances && hasOpeningBalances && continuity?.booking === 'offered'
    ? continuity : null
  const differenceChoice = asked && differenceAnswer?.to === asked ? differenceAnswer.choice : null
  const differenceDate = preview.fiscalYearStart ? formatDate(preview.fiscalYearStart) : '?'
  const differing = comparisonHolds ? (continuity?.differences.length ?? 0) : 0
  // Also here: the preview did not say it when the year is replaced instead of added to, or an account got another target since.
  // What the replaced import had booked goes with it, also with the file's own opening balance left out.
  const told = !asked && carriedForward && hasOpeningBalances && differing > 0
    && (importOpeningBalances || continuity.bookedByReplacedImport) ? continuity : null
  // A file that is added to a year books none of its own. The year's verifikat is named when it has one, once that is
  // known; not what the year opens on without one, since the comparison is made as if the file replaced the year's import.
  const appendedTo = ibVouchers && (ibVouchers.length > 0
    ? t('ib_review_booked', { voucher: ibVouchers.map((entry) => formatVoucher(entry)).join(', '), count: 0 })
    : t('ib_review_added'))
  const openingBalancesText = !hasOpeningBalances
    ? tStep('no_opening_balances')
    : appending
      ? appendedTo
      : !carriedForward
        ? tStep('opening_balances_hint', { amount: formatCurrency(preview.openingBalanceTotal) })
        : differenceChoice === 'book'
          ? t('ib_difference_review', { date: differenceDate })
          : continuity.bookedOpeningBalance
            ? t('ib_review_booked', { voucher: continuity.bookedOpeningBalance.voucher, count: differing })
            : t(continuity.opensOnZero ? 'ib_review_opens_on_zero' : 'ib_review_carried', { count: differing })
  const openingBalancesPoint = carriedForward || appending ? openingBalancesText : tStep('what_opening_balances')
  // An import whose fiscal year already ended in a prior calendar year is a
  // historical/migration import: the underlag live in the old system, so the
  // exemption is especially apt. Nudges (does not force) the toggle.
  const isHistoricalImport = (() => {
    if (!preview.fiscalYearEnd) return false
    const end = new Date(preview.fiscalYearEnd)
    const startOfThisYear = new Date(stockholmYearMonth().year, 0, 1)
    return !isNaN(end.getTime()) && end < startOfThisYear
  })()
  // Identity-mapped accounts whose #KONTO name differs from the BAS default:
  // mirrors the filter in syncMappedAccounts, so the count matches what the
  // import would actually rename/create with a custom name.
  const customNameCount = mappings.filter(
    (m) =>
      m.targetAccount &&
      m.sourceAccount === m.targetAccount &&
      m.sourceName?.trim() &&
      m.sourceName.trim() !== m.targetName?.trim()
  ).length

  // Full-screen loading takeover during import execution. With a client-parsed
  // model the theater plays (the graph draws itself while the server writes);
  // without one, the plain spinner takeover remains the fallback.
  if (isLoading) {
    return (
      <div className="space-y-6">
        <Card>
          <CardContent>
            {theaterModel ? (
              <div className="space-y-6">
                <ImportTheater model={theaterModel} preview={preview} elapsed={elapsed} />
                <p className="text-center text-sm text-muted-foreground">
                  {tStep('stay_on_page')}
                </p>
              </div>
            ) : (
              <div className="flex flex-col items-center text-center space-y-6">
                <SpinnerIcon className="h-5 w-5 text-muted-foreground animate-spin" />
                <div className="space-y-1">
                  <p className="font-medium text-lg">{tStep('importing')}</p>
                  <p className="text-sm text-muted-foreground">
                    {tStep('vouchers_processing', { count: preview.voucherCount })}
                  </p>
                </div>
                <div className="text-2xl font-display tabular-nums text-muted-foreground">
                  {elapsed}s
                </div>
                <p className="text-sm text-muted-foreground max-w-sm">
                  {tStep('stay_on_page')}
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Summary */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CheckCircleIcon className="h-5 w-5 text-success" />
            {tStep('ready_title')}
            {/* What the import does lives behind the "?" (convention 7)
                instead of a trailing card of numbered steps. */}
            <HelpPopover className="shrink-0">
              <div className="space-y-2">
                <p className="font-medium">{tStep('what_happens')}</p>
                <p>1. {tStep('what_fiscal_year')}</p>
                <p>2. {t(onlyUsedAccounts ? 'review_step_chart_used_only' : 'review_step_chart')}</p>
                {openingBalancesPoint && <p>3. {openingBalancesPoint}</p>}
                <p>4. {tStep('what_vouchers')}</p>
                <p>5. {tStep('what_mappings')}</p>
                <p className="pt-2">
                  {tStep('undo_note')}
                </p>
              </div>
            </HelpPopover>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 md:grid-cols-3">
            <div className="flex items-center gap-3">
              <DocumentTextIcon className="h-5 w-5 text-muted-foreground" />
              <div>
                <p className="font-medium">{preview.companyName || tStep('unknown_company')}</p>
                <p className="text-sm text-muted-foreground">{preview.orgNumber || tStep('no_org_number')}</p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <CalendarIcon className="h-5 w-5 text-muted-foreground" />
              <div>
                <p className="font-medium">{tStep('fiscal_year')}</p>
                <p className="text-sm text-muted-foreground">
                  {preview.fiscalYearStart
                    ? formatDate(preview.fiscalYearStart)
                    : '?'}{' '}
                  -{' '}
                  {preview.fiscalYearEnd
                    ? formatDate(preview.fiscalYearEnd)
                    : '?'}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <CircleStackIcon className="h-5 w-5 text-muted-foreground" />
              <div>
                <p className="font-medium">{tStep('accounts_mapped', { count: mappedCount })}</p>
                <p className="text-sm text-muted-foreground">
                  {tStep('vouchers', { count: preview.voucherCount })}
                </p>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Import options */}
      <Card>
        <CardHeader>
          <CardTitle>{tStep('settings_title')}</CardTitle>
          <CardDescription>{tStep('settings_description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Fiscal period */}
          <div className="flex items-start justify-between">
            <div className="space-y-0.5">
              <Label htmlFor="create-fiscal-period" className="font-medium">
                {tStep('create_fiscal_year')}
              </Label>
              <p className="text-sm text-muted-foreground">
                {tStep('create_fiscal_year_hint')}
              </p>
            </div>
            <Switch
              id="create-fiscal-period"
              checked={chosen.createFiscalPeriod}
              onCheckedChange={(checked) => updateOption('createFiscalPeriod', checked)}
              disabled={appending}
            />
          </div>

          {/* Opening balances */}
          <div className="flex items-start justify-between">
            <div className="space-y-0.5">
              <Label htmlFor="import-opening-balances" className="font-medium">
                {tStep('import_opening_balances')}
              </Label>
              <p className="text-sm text-muted-foreground">{openingBalancesText}</p>
              {existingIbCount > 0 && !appending && (
                <p className="text-sm text-muted-foreground">{t('ib_exists_hint')}</p>
              )}
            </div>
            <Switch
              id="import-opening-balances"
              checked={importOpeningBalances}
              onCheckedChange={(checked) => setIbChoice({ replacingImportId, on: checked })}
              disabled={!hasOpeningBalances || appending}
            />
          </div>

          {asked && (
            <OpeningDifferenceQuestion
              differences={asked.differences}
              date={differenceDate}
              choice={differenceChoice}
              onChoose={(choice) => setDifferenceAnswer({ to: asked, choice })}
            />
          )}
          {told && (
            <div className="space-y-3 text-[13px] leading-5">
              <OpeningBalanceDifferencesTable
                rows={told.differences.map((row) => ({ account: row.account, left: row.file, right: row.books, difference: row.difference }))}
                leftLabel={t('ib_continuity_col_file')}
                rightLabel={t('ib_continuity_col_books')}
              />
              <OpeningDifferenceReason continuity={told} yearStart={preview.fiscalYearStart} />
              <label className="flex items-start gap-2 cursor-pointer">
                <Checkbox
                  checked={differencesSeen}
                  onCheckedChange={(checked) => onDifferencesSeen(checked === true)}
                  className="mt-0.5"
                />
                <span className="text-muted-foreground">{t('ib_continuity_ack')}</span>
              </label>
            </div>
          )}

          {/* Voucher series for the opening-balance voucher (issue #1882), when the import books one */}
          {importOpeningBalances && hasOpeningBalances && (!carriedForward || differenceChoice === 'book') && (
            <div className="space-y-2">
              <Label htmlFor="opening-balance-series" className="font-medium">
                {t('ib_series_label')}
              </Label>
              <Select
                value={options.openingBalanceSeries}
                onValueChange={(value) => updateOption('openingBalanceSeries', value)}
                disabled={!seriesLoaded}
              >
                <SelectTrigger id="opening-balance-series" className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SERIES_LETTERS.map((letter) => {
                    // The collision that matters for the IB voucher is with
                    // the FILE's own series (issue #1882): flag those first,
                    // ahead of the company-sequence hints.
                    const isInFile = seriesInFile.has(letter)
                    const isDefault = defaultSeries === letter
                    const isExisting = existingSeries.has(letter)
                    const suffix = isInFile
                      ? `, ${t('ib_series_in_file')}`
                      : isDefault
                        ? `, ${tStep('series_default')}`
                        : isExisting
                          ? `, ${tStep('series_in_use')}`
                          : ''
                    const name = voucherSeriesLabel(letter, seriesLabels)
                    return (
                      <SelectItem key={letter} value={letter}>
                        {`${tStep('series_option', { letter })}${name ? ` ${name}` : ''}${suffix}`}
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
              {seriesInFile.has(options.openingBalanceSeries.toUpperCase()) ? (
                <AttnLine>{t('ib_series_collision')}</AttnLine>
              ) : (
                <p className="text-sm text-muted-foreground">{t('ib_series_hint')}</p>
              )}
            </div>
          )}

          {/* Transactions */}
          <div className="flex items-start justify-between">
            <div className="space-y-0.5">
              <Label htmlFor="import-transactions" className="font-medium">
                {tStep('import_vouchers')}
              </Label>
              <p className="text-sm text-muted-foreground">
                {hasTransactions
                  ? tStep('import_vouchers_hint', { vouchers: preview.voucherCount, lines: preview.transactionLineCount })
                  : tStep('no_vouchers')}
              </p>
            </div>
            <Switch
              id="import-transactions"
              checked={chosen.importTransactions}
              onCheckedChange={(checked) => updateOption('importTransactions', checked)}
              disabled={!hasTransactions || appending}
            />
          </div>

          {rowMonths && <RowMonthsChoice months={rowMonths} byMonth={rowsByMonth} onChange={setRowsByMonth} />}

          {/* Account names from file */}
          <div className="flex items-start justify-between">
            <div className="space-y-0.5">
              <Label htmlFor="update-account-names" className="font-medium">
                {tStep('use_file_names')}
              </Label>
              <p className="text-sm text-muted-foreground">
                {customNameCount > 0
                  ? tStep('custom_names', { count: customNameCount })
                  : tStep('names_follow_bas')}
              </p>
            </div>
            <Switch
              id="update-account-names"
              checked={chosen.updateAccountNames}
              onCheckedChange={(checked) => updateOption('updateAccountNames', checked)}
              disabled={appending}
            />
          </div>

          {/* Voucher series */}
          {!appending && chosen.importTransactions && hasTransactions && (
            <div className="space-y-2">
              <Label htmlFor="voucher-series" className="font-medium">
                {tStep('voucher_series_label')}
              </Label>
              <Select
                value={options.voucherSeries}
                onValueChange={(value) => updateOption('voucherSeries', value)}
                disabled={!seriesLoaded}
              >
                <SelectTrigger id="voucher-series" className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SERIES_LETTERS.map((letter) => {
                    const isDefault = defaultSeries === letter
                    const isExisting = existingSeries.has(letter)
                    const suffix = isDefault
                      ? `, ${tStep('series_default')}`
                      : isExisting
                        ? `, ${tStep('series_in_use')}`
                        : ''
                    const name = voucherSeriesLabel(letter, seriesLabels)
                    return (
                      <SelectItem key={letter} value={letter}>
                        {`${tStep('series_option', { letter })}${name ? ` ${name}` : ''}${suffix}`}
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
              <p className="text-sm text-muted-foreground">
                {tStep('voucher_series_hint')}
              </p>
            </div>
          )}

          {/* No-underlag exemption: keeps a multi-year migration from flooding
              "Att hantera: saknade underlag" with thousands of items. */}
          <div className="flex items-start justify-between border-t-hairline pt-6">
            <div className="space-y-0.5 pr-4">
              <Label htmlFor="mark-no-doc-required" className="font-medium flex items-center gap-2">
                {tStep('no_doc_required')}
                {isHistoricalImport && (
                  <span className="text-xs font-normal text-muted-foreground">
                    · {tStep('recommended_migration')}
                  </span>
                )}
              </Label>
              <p className="text-sm text-muted-foreground">
                {tStep('no_doc_required_hint')}
              </p>
            </div>
            <Switch
              id="mark-no-doc-required"
              checked={options.markImportedNoDocRequired}
              onCheckedChange={(checked) => updateOption('markImportedNoDocRequired', checked)}
              disabled={!chosen.importTransactions || !hasTransactions}
            />
          </div>
        </CardContent>
      </Card>

      {/* Warnings. What evens the file's opening balance out is booked with it, so only where the import books that. */}
      {!preview.trialBalance.isBalanced && importOpeningBalances && !carriedForward && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-warning">
              <ExclamationCircleIcon className="h-5 w-5" />
              {tStep('note_title')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">
              {tStep('imbalance_note')}
            </p>
          </CardContent>
        </Card>
      )}

      {orgMismatch && (
        <div className="space-y-2">
          <AttnLine>
            {tNotice('sie_org_mismatch', {
              fileOrg: preview.orgNumber ?? '?',
              companyOrg: preview.companyOrgNumber ?? '?',
            })}
          </AttnLine>
          <div className="flex items-start gap-2">
            <Checkbox
              id="confirm-org-number-mismatch"
              className="mt-0.5"
              checked={orgConfirmed}
              onCheckedChange={(checked) => setOrgConfirmed(checked === true)}
            />
            <Label htmlFor="confirm-org-number-mismatch" className="text-[13px] font-normal leading-5">
              {tNotice('sie_org_mismatch_confirm')}
            </Label>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="bg-destructive/8 p-4 rounded-lg flex gap-3">
          <ExclamationCircleIcon className="h-5 w-5 flex-shrink-0 mt-0.5 text-destructive" />
          <div className="space-y-1.5 min-w-0">
            <p className="font-medium text-destructive">{t('execute_rejected_title')}</p>
            <p className="whitespace-pre-line text-sm text-muted-foreground">{error}</p>
          </div>
        </div>
      )}

      {/* Actions */}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-between">
        <Button variant="outline" onClick={onBack}>
          {tCommon('back')}
        </Button>
        <Button
          onClick={handleExecute}
          disabled={!canWrite || isLoading || blocked || (orgMismatch && !orgConfirmed) || (asked !== null && !differenceChoice)
            || (told !== null && !differencesSeen)}
          title={!canWrite ? tStep('read_only') : undefined}
        >
          {!canWrite && <LockClosedIcon className="h-4 w-4" />}
          {tStep('start_import')}
          {canWrite && <ArrowRightIcon className="h-4 w-4" />}
        </Button>
      </div>
    </div>
  )
}

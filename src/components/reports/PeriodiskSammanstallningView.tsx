'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import Link from 'next/link'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableHeader,
  TableHead,
  TableRow,
  TableCell,
  TableBody,
} from '@/components/ui/table'
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  CheckCircleIcon,
  DocumentTextIcon,
  ExclamationCircleIcon,
  ExclamationTriangleIcon,
} from '@/components/icons'
import { formatCurrency, formatWholeKr, intlDateLocale } from '@/lib/utils'
import type {
  PeriodiskSammanstallningReport,
  PsPeriodType,
  PsRow,
  PsWarning,
} from '@/lib/reports/periodisk-sammanstallning'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useExportDownload } from '@/lib/hooks/use-export-download'
import { stockholmYearMonth } from '@/lib/dates/iso'
import { lastEndedCalendarPeriod } from '@/lib/vat/period-defaults'
import { EuSaleBuyerPicker } from './EuSaleBuyerPicker'

/**
 * A column the file writes: an amount, or 0 where the buyer's sales net to
 * 0 kr. `booked` is read with ?. because a response from before it existed
 * has none.
 */
function inFile(row: PsRow, column: 'services' | 'goods' | 'triangulation'): boolean {
  return row[column] !== 0 || row.booked?.[column] === true
}

/**
 * The customer cards on a row: one VAT number is one row, so cards that share
 * a number are listed together. `customers` is read with ?? because a
 * response from before it existed has only the one card.
 */
function rowCustomers(row: PsRow): Array<{ id: string; name: string | null }> {
  return row.customers ?? (row.customerId ? [{ id: row.customerId, name: row.customerName }] : [])
}

// Tjänster, Varor and Trepart (typ 3, 1 and 2) are the periodisk
// sammanställning's own categories on Skatteverket's form, so they stay
// Swedish in both languages, as the VAT return's box labels and the Ruta
// numbers do. The page chrome reads the catalogue.
function typeBadge(row: PsRow) {
  const types: string[] = []
  if (inFile(row, 'services')) types.push('Tjänster')
  if (inFile(row, 'goods')) types.push('Varor')
  if (inFile(row, 'triangulation')) types.push('Trepart')
  return types.join(' + ') || '-'
}

function deadlineLabel(end: string, locale: string): string {
  // Inlämnas digitalt senast den 25:e månaden efter perioden.
  const endDate = new Date(end)
  const deadline = new Date(endDate.getFullYear(), endDate.getMonth() + 1, 25)
  return new Intl.DateTimeFormat(intlDateLocale(locale), { day: 'numeric', month: 'long', year: 'numeric' }).format(deadline)
}

/** A month's name in the person's language, capitalised for a list ("Januari", "January"). */
function monthName(month: number, locale: string, style: 'long' | 'short' = 'long'): string {
  const name = new Intl.DateTimeFormat(intlDateLocale(locale), { month: style }).format(new Date(2000, month - 1, 1)).replace('.', '')
  return style === 'long' ? name.charAt(0).toUpperCase() + name.slice(1) : name
}

export function PeriodiskSammanstallningView() {
  const errorLocale = useLocale() as ErrorLocale
  const t = useTranslations('reports')
  const currentYear = stockholmYearMonth().year
  // Opens on the period that ended most recently: the one that is due, by
  // the 25th of the month after it (SFL 35 kap 9 §). The running period
  // cannot be filed yet.
  const initial = lastEndedCalendarPeriod('quarterly')

  const [periodType, setPeriodType] = useState<PsPeriodType>('quarterly')
  const [year, setYear] = useState(initial.year)
  const [period, setPeriod] = useState(initial.period)
  // Fetch outcome tagged with the key it was requested under: the report
  // follows the picker automatically and stale responses are discarded
  // (same pattern as the momsdeklaration view).
  const [result, setResult] = useState<{
    key: string
    data?: PeriodiskSammanstallningReport
    error?: string
  } | null>(null)
  const [retryKey, setRetryKey] = useState(0)

  const yearOptions = Array.from({ length: 5 }, (_, i) => currentYear - i)

  const periodOptions = periodType === 'monthly'
    ? [
        ...Array.from({ length: 12 }, (_, i) => ({ value: i + 1, label: monthName(i + 1, errorLocale) })),
      ]
    : [
        ...[1, 2, 3, 4].map((q) => ({
          value: q,
          label: t('ps_quarter', { n: q, from: monthName(q * 3 - 2, errorLocale, 'short'), to: monthName(q * 3, errorLocale, 'short') }),
        })),
      ]

  // Switching periodicity resets to the last ended period in the new unit
  // (year and period: in February the last month is this year's January but
  // the last quarter is last year's Q4), in the change handler so the
  // auto-fetch never sees an inconsistent pair.
  const handlePeriodTypeChange = (value: PsPeriodType) => {
    const ended = lastEndedCalendarPeriod(value)
    setPeriodType(value)
    setYear(ended.year)
    setPeriod(ended.period)
  }

  const fetchKey = `${periodType}:${year}:${period}:${retryKey}`

  useEffect(() => {
    let cancelled = false
    fetch(
      `/api/reports/periodisk-sammanstallning?periodType=${periodType}&year=${year}&period=${period}`,
    )
      .then(async (res) => {
        const json = await res.json().catch(() => null)
        if (cancelled) return
        if (!res.ok || json?.error) {
          setResult({
            key: fetchKey,
            error: getErrorMessage(json, { locale: errorLocale, fallback: t('ps_load_failed') }),
          })
        } else {
          setResult({ key: fetchKey, data: json.data })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResult({ key: fetchKey, error: t('ps_load_failed') })
        }
      })
    return () => {
      cancelled = true
    }
  }, [fetchKey, periodType, year, period, errorLocale, t])

  const upToDate = result !== null && result.key === fetchKey
  const data = result?.data ?? null
  const error = upToDate ? (result.error ?? null) : null
  const loading = !upToDate

  const csvDownload = useExportDownload()
  const downloadCsv = () =>
    void csvDownload.download(
      `/api/reports/periodisk-sammanstallning/csv?periodType=${periodType}&year=${year}&period=${period}`,
      // Only when the response names no file; letters and digits, as Skatteverket's file names take.
      'PeriodiskSammanstallning.csv',
    )

  const errors = data?.warnings.filter(w => w.level === 'error') ?? []
  const cautions = data?.warnings.filter(w => w.level === 'warning') ?? []
  const hasBlockingErrors = errors.length > 0
  // An EU sale no buyer can be named for, or a total off its momsdeklaration
  // ruta (crm#1336): blocking for goods, a warning for services, never
  // "nothing to file" either way.
  const hasUnattributedSales =
    data?.warnings.some(w => w.code === 'UNATTRIBUTED_EU_SALE' || w.code === 'RUTA_DIFFERENCE') ?? false

  return (
    <div className="space-y-8">
      {/* Period selection: the report below follows it automatically */}
      <Card>
        <CardContent>
          <div className="flex flex-wrap items-end gap-4">
            <div>
              <Label htmlFor="ps-period-type">{t('ps_periodicity')}</Label>
              <Select
                value={periodType}
                onValueChange={(value) => handlePeriodTypeChange(value as PsPeriodType)}
              >
                <SelectTrigger id="ps-period-type" className="mt-1 w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="monthly">{t('ps_monthly')}</SelectItem>
                  <SelectItem value="quarterly">{t('ps_quarterly')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="ps-year">{t('ps_year')}</Label>
              <Select value={String(year)} onValueChange={(value) => setYear(parseInt(value))}>
                <SelectTrigger id="ps-year" className="mt-1 w-28 tabular-nums">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {yearOptions.map((y) => (
                    <SelectItem key={y} value={String(y)} className="tabular-nums">
                      {y}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="ps-period">{t('ps_period')}</Label>
              <Select
                value={String(period)}
                onValueChange={(value) => setPeriod(parseInt(value))}
              >
                <SelectTrigger id="ps-period" className="mt-1 w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {periodOptions.map((opt) => (
                    <SelectItem key={opt.value} value={String(opt.value)}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {/* Re-runs the report for the SAME period: after fixing VAT
                numbers or bookings elsewhere, the blocking checks must be
                re-checkable without toggling the period away and back. */}
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('ps_refresh')}
              onClick={() => setRetryKey((k) => k + 1)}
              disabled={loading}
            >
              <ArrowPathIcon className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </Button>
          </div>
        </CardContent>
      </Card>

      {error && <LoadError title={error} onRetry={() => setRetryKey((k) => k + 1)} />}

      {!error && loading && !data && (
        <LateReveal className="space-y-3">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-32" />
        </LateReveal>
      )}

      {data && !error && (
        <div
          className={`space-y-8 transition-opacity duration-150 ${loading ? 'opacity-60' : ''}`}
        >
          {/* Summary */}
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between flex-wrap gap-2">
                <CardTitle>
                  {t('ps_title', { label: data.period.label })}
                </CardTitle>
                {data.totals.rowCount > 0 && (
                  <Badge variant={hasBlockingErrors ? 'destructive' : 'secondary'}>
                    {t('ps_rows_count', { count: data.totals.rowCount })}
                  </Badge>
                )}
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <div className="text-xs text-muted-foreground">Tjänster (typ 3)</div>
                  <div className="font-display text-xl tabular-nums">
                    {formatCurrency(data.totals.services, 'SEK', { maximumFractionDigits: 0 })}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Varor (typ 1)</div>
                  <div className="font-display text-xl tabular-nums">
                    {formatCurrency(data.totals.goods, 'SEK', { maximumFractionDigits: 0 })}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Trepart (typ 2)</div>
                  <div className="font-display text-xl tabular-nums">
                    {formatCurrency(data.totals.triangulation, 'SEK', { maximumFractionDigits: 0 })}
                  </div>
                </div>
              </div>

              {/* Reconciliation */}
              {data.reconciliation.matches !== null && (data.totals.rowCount > 0 || !data.reconciliation.matches) && (
                <div className="text-sm text-muted-foreground border-t-hairline pt-3">
                  {data.reconciliation.matches ? (
                    <span className="text-foreground inline-flex items-start gap-2">
                      <CheckCircleIcon className="h-4 w-4 mt-1 shrink-0 text-success" />
                      <span>
                        {t('ps_matches_vat')}
                        {' '}(Ruta 39: {formatCurrency(data.reconciliation.ruta39 ?? 0, 'SEK', { maximumFractionDigits: 0 })},
                        {' '}Ruta 35: {formatCurrency(data.reconciliation.ruta35 ?? 0, 'SEK', { maximumFractionDigits: 0 })},
                        {' '}Ruta 38: {formatCurrency(data.reconciliation.ruta38 ?? 0, 'SEK', { maximumFractionDigits: 0 })})
                      </span>
                    </span>
                  ) : (
                    <span className="text-destructive inline-flex items-start gap-2">
                      <ExclamationTriangleIcon className="h-4 w-4 mt-1 shrink-0" />
                      <span>
                        {t('ps_differs_vat')}
                        {' '}Ruta 39: {formatCurrency(data.reconciliation.ruta39 ?? 0, 'SEK', { maximumFractionDigits: 0 })},
                        {' '}Ruta 35: {formatCurrency(data.reconciliation.ruta35 ?? 0, 'SEK', { maximumFractionDigits: 0 })},
                        {' '}Ruta 38: {formatCurrency(data.reconciliation.ruta38 ?? 0, 'SEK', { maximumFractionDigits: 0 })}.
                      </span>
                    </span>
                  )}
                </div>
              )}

              {/* Deadline banner */}
              {data.totals.rowCount > 0 && (
                <div className="text-sm border-t-hairline pt-3">
                  <strong>{t('ps_deadline', { date: deadlineLabel(data.period.end, errorLocale) })}</strong>
                  {' '}{t('ps_deadline_rest')}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Errors */}
          {errors.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base text-destructive flex items-center gap-2">
                  <ExclamationCircleIcon className="h-4 w-4" />
                  {t('ps_errors_title', { count: errors.length })}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {errors.map((w, i) => <WarningItem key={`${w.code}-${w.journalEntryId ?? w.invoiceId ?? w.customerId ?? ''}-${i}`} warning={w} onBuyerSaved={() => setRetryKey((k) => k + 1)} />)}
                <div className="text-xs text-muted-foreground pt-2 border-t-hairline">
                  {t('ps_csv_blocked')}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Warnings */}
          {cautions.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2 text-foreground">
                  <ExclamationTriangleIcon className="h-4 w-4 text-warning" />
                  {t('ps_warnings_title', { count: cautions.length })}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {cautions.map((w, i) => <WarningItem key={`${w.code}-${w.journalEntryId ?? w.invoiceId ?? w.customerId ?? ''}-${i}`} warning={w} onBuyerSaved={() => setRetryKey((k) => k + 1)} />)}
              </CardContent>
            </Card>
          )}

          {/* Table */}
          {data.rows.length > 0 ? (
            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <CardTitle className="text-base">{t('ps_rows_title')}</CardTitle>
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="outline"
                    onClick={downloadCsv}
                    disabled={hasBlockingErrors}
                    loading={csvDownload.pending}
                  >
                    {!csvDownload.pending && <ArrowDownTrayIcon className="h-4 w-4" />}
                    {t('ps_download_csv')}
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('ps_col_country')}</TableHead>
                      <TableHead>{t('ps_col_vat_number')}</TableHead>
                      <TableHead className="text-right">Tjänster</TableHead>
                      <TableHead className="text-right">Varor</TableHead>
                      <TableHead className="text-right">Trepart</TableHead>
                      <TableHead>{t('ps_col_type')}</TableHead>
                      <TableHead>{t('ps_col_customer')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.rows.map((row, i) => (
                      <TableRow key={i}>
                        <TableCell className="tabular-nums font-mono text-xs">{row.country}</TableCell>
                        <TableCell className="tabular-nums font-mono text-xs">{row.vatNumber}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          {inFile(row, 'services') ? formatWholeKr(row.services) : '-'}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {inFile(row, 'goods') ? formatWholeKr(row.goods) : '-'}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {inFile(row, 'triangulation') ? formatWholeKr(row.triangulation) : '-'}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">{typeBadge(row)}</TableCell>
                        <TableCell className="text-xs">
                          {rowCustomers(row).length > 0
                            ? rowCustomers(row).map((customer, j) => (
                                <span key={customer.id}>
                                  {j > 0 && ', '}
                                  <Link href={`/customers/${customer.id}`} className="underline-offset-[3px] hover:underline">{customer.name ?? '-'}</Link>
                                </span>
                              ))
                            : <span className="text-muted-foreground">-</span>
                          }
                        </TableCell>
                      </TableRow>
                    ))}
                    <TableRow className="bg-muted/30 font-medium">
                      <TableCell colSpan={2}>{t('ps_total')}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatWholeKr(data.totals.services)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatWholeKr(data.totals.goods)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatWholeKr(data.totals.triangulation)}</TableCell>
                      <TableCell colSpan={2} />
                    </TableRow>
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          ) : hasBlockingErrors || hasUnattributedSales ? null : (
            // "Nothing to file" only when nothing is listed above either: an
            // EU sale no buyer can be named for leaves no rows but may still
            // be owed a row, and the cards above name the verifikat.
            <EmptyState
              icon={DocumentTextIcon}
              title={t('ps_empty_title')}
              description={t('ps_empty_description')}
            >
              <a
                href="https://www.skatteverket.se/foretag/skatterochavdrag/moms/periodisksammanstallning.html"
                target="_blank"
                rel="noopener noreferrer"
                className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1 underline underline-offset-[3px]"
              >
                {t('ps_read_more')}
                <ArrowTopRightOnSquareIcon className="h-3 w-3" />
              </a>
            </EmptyState>
          )}
        </div>
      )}
    </div>
  )
}

function WarningItem({ warning, onBuyerSaved }: { warning: PsWarning; onBuyerSaved: () => void }) {
  const t = useTranslations('reports')
  const locale = useLocale()
  return (
    <div className="flex items-start gap-2">
      <span className="text-muted-foreground shrink-0">•</span>
      <div className="flex-1">
        <div>{locale === 'en' && warning.messageEn ? warning.messageEn : warning.message}</div>
        {(warning.customerId || warning.invoiceId || warning.journalEntryId) && (
          <div className="text-xs text-muted-foreground mt-1 flex gap-3">
            {warning.customerId && (
              <Link href={`/customers/${warning.customerId}`} className="underline-offset-[3px] hover:underline">
                {t('ps_open_customer')}
              </Link>
            )}
            {warning.invoiceId && (
              <Link href={`/invoices/${warning.invoiceId}`} className="underline-offset-[3px] hover:underline">
                {t('ps_open_invoice')}
              </Link>
            )}
            {warning.journalEntryId && (
              <Link href={`/bookkeeping/${warning.journalEntryId}`} className="underline-offset-[3px] hover:underline">
                {t('ps_open_voucher', { voucher: warning.voucher ?? '' })}
              </Link>
            )}
            {warning.amount !== undefined && (
              <span className="tabular-nums">{formatCurrency(warning.amount)}</span>
            )}
          </div>
        )}
        {/* An EU sale no invoice names a buyer for, or whose named buyer
            can no longer be filed: name it here, under either accounting
            method (the verifikat is not changed). The report says which. */}
        {warning.resolveWith === 'set_eu_sale_buyer' && warning.journalEntryId && (
          <EuSaleBuyerPicker journalEntryId={warning.journalEntryId} onSaved={onBuyerSaved} />
        )}
      </div>
    </div>
  )
}

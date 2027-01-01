'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { StepBar } from '@/components/ui/step-bar'
import { Badge } from '@/components/ui/badge'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatCurrency, formatRowAmount } from '@/lib/utils'
import { VoucherLinesTable } from '@/components/bookkeeping/VoucherLinesTable'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import type { RevaluationItem, YearEndPreview } from '@/types'

/** A revaluation row's kind, named by year_end_wizard.preview_item_<type>. */
const REVALUATION_ITEM_KEY: Record<RevaluationItem['type'], string> = {
  receivable: 'preview_item_receivable',
  payable: 'preview_item_payable',
  cash_account: 'preview_item_cash_account',
}

interface PreviewStepProps {
  preview: YearEndPreview | null
  isLoading: boolean
  error: string | null
  /** Asks for the preview again after a failed load. */
  onRetry: () => void
  /** The year's årsredovisning, a draft while the year is open; null for a form that prepares none. */
  draftReportHref: string | null
  onBack: () => void
  onContinue: () => void
}

export function PreviewStep({
  preview,
  isLoading,
  error,
  onRetry,
  draftReportHref,
  onBack,
  onContinue,
}: PreviewStepProps) {
  // The step's own words follow the reader's language; the bokslutsverifikat
  // below keeps its Swedish heads, as the verifikat page does (the document).
  const t = useTranslations('year_end_wizard')
  const tCommon = useTranslations('common')
  if (isLoading) {
    return (
      <LateReveal className="space-y-3">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-32 w-full" />
      </LateReveal>
    )
  }

  if (error) {
    return <LoadError title={error} onRetry={onRetry} />
  }

  if (!preview) return null

  const isProfit = preview.netResult > 0
  const isLoss = preview.netResult < 0
  const revaluation = preview.currencyRevaluation
  const missingRates = revaluation?.missingClosingRates ?? []

  return (
    <div className="space-y-6">
      <div className="px-1">
        <p className="font-sans text-xs font-medium text-muted-foreground">{t('preview_result')}</p>
        <div className="mt-1 flex items-baseline justify-between gap-4">
          <p
            className={`font-display text-2xl tabular-nums tracking-tight ${isLoss ? 'text-destructive' : ''}`}
          >
            {formatCurrency(preview.netResult)}
          </p>
          {isProfit && <span className="text-xs text-muted-foreground">{t('preview_profit')}</span>}
          {isLoss && <Badge variant="destructive" className="font-normal">{t('preview_loss')}</Badge>}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('preview_transferred_to', { account: preview.closingAccount, name: preview.closingAccountName })}
        </p>
      </div>

      {preview.bolagsskattMissing && (
        <p className="px-1 text-xs leading-5 text-attn">
          {t('preview_bolagsskatt_missing')}{' '}
          <button type="button" onClick={onBack} className="underline underline-offset-[3px] hover:opacity-80">
            {t('preview_to_dispositions')}
          </button>
        </p>
      )}

      {/* The close refuses while a rate is missing (executeCurrencyRevaluation), so the step says it first. */}
      {missingRates.length > 0 && (
        <p className="px-1 text-xs leading-5 text-attn">
          {t('preview_missing_rates', {
            currencies: missingRates.map((missing) => missing.currency).join(', '),
            date: missingRates[0].date,
          })}{' '}
          <button type="button" onClick={onRetry} className="underline underline-offset-[3px] hover:opacity-80">
            {tCommon('retry')}
          </button>
        </p>
      )}

      {revaluation && revaluation.items.length > 0 && (
        <section>
          <div className="mb-1 flex items-center gap-2 px-1">
            <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('preview_revaluation_title')}</h3>
            <div className="h-px flex-1 bg-border/60" />
          </div>
          <p className="px-1 text-xs leading-5 text-muted-foreground">{t('preview_revaluation_hint')}</p>
          <div className="px-1 pt-4">
            <div className="grid grid-cols-3 gap-4 text-sm">
              <div>
                <p className="text-muted-foreground text-xs">{t('preview_fx_gain')}</p>
                <p className="font-display text-xl tabular-nums">
                  {formatCurrency(revaluation.totalGain)}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground text-xs">{t('preview_fx_loss')}</p>
                <p className="font-display text-xl tabular-nums">
                  {formatCurrency(revaluation.totalLoss)}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground text-xs">{t('preview_fx_net')}</p>
                <p className="font-display text-xl tabular-nums">
                  {formatCurrency(revaluation.netEffect)}
                </p>
              </div>
            </div>
          </div>
          {/* Capped height: a company with hundreds of open FX invoices must
              not push the wizard's own actions off the screen. */}
          <div className="max-h-80 overflow-y-auto px-1 pt-4">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('preview_col_reference')}</TableHead>
                  <TableHead>{t('preview_col_type')}</TableHead>
                  <TableHead className="text-right">{t('preview_col_amount')}</TableHead>
                  <TableHead className="text-right">{t('preview_col_rate')}</TableHead>
                  <TableHead className="text-right">{t('preview_col_difference')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {revaluation.items.map((item) => (
                  <TableRow key={`${item.type}-${item.source_id}`}>
                    <TableCell className="text-sm">{item.reference || '-'}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {t(REVALUATION_ITEM_KEY[item.type])}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatRowAmount(item.amount_in_currency, item.currency)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-sm text-muted-foreground">
                      {item.original_rate.toFixed(4)} → {item.closing_rate.toFixed(4)}
                    </TableCell>
                    <TableCell
                      className={`text-right tabular-nums ${item.difference_sek < 0 ? 'text-destructive' : ''}`}
                    >
                      {formatRowAmount(item.difference_sek)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>
      )}

      <section>
        <div className="mb-1 flex items-center gap-2 px-1">
          <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('preview_closing_title')}</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <p className="px-1 pb-2 text-xs leading-5 text-muted-foreground">
          {t('preview_closing_hint', { account: preview.closingAccount })}
        </p>
        {/* The bokslutsverifikat itself: Swedish heads in both locales, as on the verifikat page. */}
        <VoucherLinesTable
          lines={voucherLineViews(preview.closingLines)}
          withCurrency
          swedish
        />
      </section>

      <StepBar
        note={
          draftReportHref
            ? t('preview_open_note')
            : undefined
        }
      >
        <Button variant="ghost" onClick={onBack}>
          {tCommon('back')}
        </Button>
        {draftReportHref && (
          <Button variant="outline" asChild>
            <Link href={draftReportHref}>{t('preview_draft_report')}</Link>
          </Button>
        )}
        <Button onClick={onContinue}>
          {t('preview_next')}
        </Button>
      </StepBar>
    </div>
  )
}

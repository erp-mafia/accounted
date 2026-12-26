'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { CheckCircleIcon, ExclamationTriangleIcon } from '@/components/icons'
import Link from 'next/link'
import type { YearEndResult, ContinuityDiscrepancy } from '@/types'
import { formatRowAmount } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import {
  filesIncomeReturn,
  isEntityType,
  preparesArsredovisning,
  preparesForenklatArsbokslut,
  resultClosingAccounts,
} from '@/lib/company/entity-type'
import { ATTN_ACTION_CLASS } from '@/components/ui/attn-line'
import { FiscalYearReopenDialog } from '@/components/settings/FiscalYearReopenDialog'
import { useMayReopenClosedYear } from '@/components/settings/use-may-reopen-closed-year'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { StatementReconciliationPanel } from './StatementReconciliationPanel'

interface ResultStepProps {
  result: YearEndResult
  periodName: string
  /** The year is open again and its bokslut reversed. */
  onReopened: () => void
}

const ORE_TOLERANCE = 0.005

/** The report page of each income return the app prepares; INK3 has none of its own yet. */
const INCOME_RETURN_REPORT: Partial<Record<'INK2' | 'NE' | 'INK3', 'ink2-declaration' | 'ne-declaration'>> = {
  INK2: 'ink2-declaration',
  NE: 'ne-declaration',
}

export function ResultStep({ result, periodName, onReopened }: ResultStepProps) {
  const t = useTranslations('yearEndResult')
  const tSettings = useTranslations('settings_bookkeeping')
  const [acknowledged, setAcknowledged] = useState(false)
  const [reopenOpen, setReopenOpen] = useState(false)
  const mayReopen = useMayReopenClosedYear()

  const continuity = result.continuity
  const discrepancies = continuity?.discrepancies ?? []

  // The closing and carry accounts are the form's (AB 2099/2098, förening
  // 2069/2068, EF closes straight into equity): the labels name them from
  // the profile. Without a known form the copy stays account-neutral and
  // no årsredovisning is offered, since that flow is shaped for the forms
  // whose profile prepares one.
  const entityType = useCompanyOptional()?.company?.entity_type
  const form = isEntityType(entityType) ? entityType : null
  const closing = form ? resultClosingAccounts(form) : null
  const carryLabel =
    closing?.priorYearCarry
      ? `(${closing.closing} → ${closing.priorYearCarry})`
      : null
  const offersArsredovisning = form !== null && preparesArsredovisning(form)
  // A form that closes with a förenklat årsbokslut instead (ideell förening,
  // BFNAR 2010:1) is offered that document the same way.
  const offersForenklatArsbokslut = form !== null && preparesForenklatArsbokslut(form) !== null
  const offersDocument = offersArsredovisning || offersForenklatArsbokslut
  // The tax return is the other half of closing the year: link the form's
  // own declaration for the year just closed (the window picks the year).
  const incomeReturn = form ? filesIncomeReturn(form) : null
  const declarationSlug = incomeReturn ? INCOME_RETURN_REPORT[incomeReturn] ?? null : null
  const closedOn = result.closingEntry.entry_date
  const declarationHref = declarationSlug
    ? `/reports/${declarationSlug}?from_date=${closedOn}&to_date=${closedOn}`
    : null
  const disabledLink = !acknowledged ? 'pointer-events-none opacity-50' : ''

  // If the wizard reached ResultStep, executeYearEndClosing already enforced
  // that no per-account diff exceeded ORE_TOLERANCE: but surface a panel
  // grouped by BAS class so the user can confirm visually before leaving.
  return (
    <div className="space-y-6">
      <div className="space-y-4 py-6 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-success/10">
            <CheckCircleIcon className="h-7 w-7 text-success" />
          </div>
          <h2 className="text-2xl">{t('done_title')}</h2>
          <p className="text-muted-foreground">{t('done_body')}</p>
          {offersArsredovisning && mayReopen && (
            <p className="text-[13px] leading-5 text-muted-foreground">
              {t('reopen_note')}{' '}
              <button type="button" onClick={() => setReopenOpen(true)} className={ATTN_ACTION_CLASS}>
                {tSettings('fy_reopen_closed_submit')}
              </button>
            </p>
          )}
      </div>

      <FiscalYearReopenDialog
        periodId={result.closingEntry.fiscal_period_id}
        periodName={periodName}
        open={reopenOpen}
        onOpenChange={setReopenOpen}
        onReopened={() => void invalidateReferenceData('ref:fiscal-periods')}
        onDone={onReopened}
      />

      <section>
        <div className="mb-1 flex items-center gap-2 px-1">
          <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('section_result')}</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <div className="space-y-3 px-1 pt-2 text-sm">
          <ResultRow
            label={t('row_closing_entry')}
            value={formatVoucher(result.closingEntry)}
            href={`/bookkeeping/${result.closingEntry.id}`}
          />
          {result.revaluationEntry && (
            <ResultRow
              label={t('row_revaluation')}
              value={formatVoucher(result.revaluationEntry)}
              href={`/bookkeeping/${result.revaluationEntry.id}`}
            />
          )}
          <ResultRow
            label={t('row_opening_balances')}
            value={formatVoucher(result.openingBalanceEntry)}
            href={`/bookkeeping/${result.openingBalanceEntry.id}`}
          />
          {result.resultAppropriationEntry && (
            <ResultRow
              label={carryLabel ? t('row_appropriation_accounts', { accounts: carryLabel }) : t('row_appropriation')}
              value={formatVoucher(result.resultAppropriationEntry)}
              href={`/bookkeeping/${result.resultAppropriationEntry.id}`}
            />
          )}
          <ResultRow label={t('row_next_period')} value={result.nextPeriod.name} />
        </div>
      </section>

      {result.resultAppropriationFailed && (
        <div className="flex items-start gap-3 px-1 py-2 text-destructive">
            <ExclamationTriangleIcon className="h-4 w-4 mt-0.5 text-destructive shrink-0" />
            <p className="text-sm">
              <span className="font-medium">
                {carryLabel ? t('appropriation_failed_accounts', { accounts: carryLabel }) : t('appropriation_failed')}
              </span>{' '}
              {closing && closing.priorYearCarry
                ? t('appropriation_failed_carry', {
                    account: closing.closing,
                    name: closing.closingName,
                    carry: closing.priorYearCarry,
                  })
                : t('appropriation_failed_generic')}{' '}
              {t('appropriation_failed_rerun')}
            </p>
        </div>
      )}

      {continuity && (
        <ContinuityPanel
          discrepancies={discrepancies}
          checkedAccounts={continuity.checked_accounts}
        />
      )}

      <StatementReconciliationPanel periodId={result.closingEntry.fiscal_period_id} />

      <section className="space-y-4 px-1">
          <label className="flex items-start gap-3 cursor-pointer">
            <Checkbox
              checked={acknowledged}
              onCheckedChange={(v) => setAcknowledged(v === true)}
              className="mt-0.5"
              aria-label={t('confirm_aria')}
            />
            <span className="text-sm leading-relaxed">{t('confirm_text')}</span>
          </label>

          {/* The primary action is the year-end document for a form that
              prepares one (årsredovisning or förenklat årsbokslut); every
              other form's next step is the reports. */}
          <div className="flex flex-col sm:flex-row gap-3 sm:justify-end">
            <Button variant="outline" asChild disabled={!acknowledged}>
              <Link
                href="/bookkeeping"
                aria-disabled={!acknowledged}
                tabIndex={acknowledged ? undefined : -1}
                className={disabledLink}
              >
                {t('to_bookkeeping')}
              </Link>
            </Button>
            <Button variant={offersDocument || declarationHref ? 'outline' : 'default'} asChild disabled={!acknowledged}>
              <Link
                href="/reports"
                aria-disabled={!acknowledged}
                tabIndex={acknowledged ? undefined : -1}
                className={disabledLink}
              >
                {t('generate_reports')}
              </Link>
            </Button>
            {declarationHref && incomeReturn && (
              <Button variant={offersDocument ? 'outline' : 'default'} asChild disabled={!acknowledged}>
                <Link
                  href={declarationHref}
                  aria-disabled={!acknowledged}
                  tabIndex={acknowledged ? undefined : -1}
                  className={disabledLink}
                >
                  {incomeReturn === 'NE' ? t('open_ne') : t('open_ink2')}
                </Link>
              </Button>
            )}
            {offersArsredovisning && (
              <Button asChild disabled={!acknowledged}>
                <Link
                  href={`/bookkeeping/year-end/arsredovisning?period=${result.closingEntry.fiscal_period_id}`}
                  aria-disabled={!acknowledged}
                  tabIndex={acknowledged ? undefined : -1}
                  className={disabledLink}
                >
                  {t('create_arsredovisning')}
                </Link>
              </Button>
            )}
            {offersForenklatArsbokslut && (
              <Button asChild disabled={!acknowledged}>
                <Link
                  href={`/bookkeeping/year-end/forenklat-arsbokslut?period=${result.closingEntry.fiscal_period_id}`}
                  aria-disabled={!acknowledged}
                  tabIndex={acknowledged ? undefined : -1}
                  className={disabledLink}
                >
                  {t('create_forenklat')}
                </Link>
              </Button>
            )}
          </div>
      </section>
    </div>
  )
}

function ResultRow({ label, value, href }: { label: string; value: string; href?: string }) {
  return (
    <div className="flex items-center justify-between border-b-hairline last:border-b-0 pb-3 last:pb-0">
      <span className="text-muted-foreground">{label}</span>
      {href ? (
        <Link href={href} className="font-medium tabular-nums text-primary hover:underline">
          {value}
        </Link>
      ) : (
        <span className="font-medium tabular-nums">{value}</span>
      )}
    </div>
  )
}

interface ContinuityPanelProps {
  discrepancies: ContinuityDiscrepancy[]
  checkedAccounts: number
}

function ContinuityPanel({ discrepancies, checkedAccounts }: ContinuityPanelProps) {
  const t = useTranslations('yearEndResult')
  const grouped = useMemo(() => {
    const byClass = new Map<number, ContinuityDiscrepancy[]>()
    for (const d of discrepancies) {
      const klass = parseInt(d.account_number[0]) || 0
      if (klass !== 1 && klass !== 2) continue
      const list = byClass.get(klass) ?? []
      list.push(d)
      byClass.set(klass, list)
    }
    return byClass
  }, [discrepancies])

  const hasIssues = discrepancies.some(
    (d) => Math.abs(d.difference) > ORE_TOLERANCE
  )

  return (
    <section>
      <div className="mb-3 flex items-center justify-between gap-2 px-1">
        <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('continuity_title')}</h3>
        {hasIssues ? (
          <Badge variant="destructive" className="gap-1">
            <ExclamationTriangleIcon className="h-3 w-3" />
            {t('continuity_deviations')}
          </Badge>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <CheckCircleIcon className="h-3.5 w-3.5" />
            {t('continuity_ok')}
          </span>
        )}
      </div>
      <div className="space-y-4 px-1">
        <p className="text-sm text-muted-foreground">{t('continuity_checked', { count: checkedAccounts })}</p>

        {discrepancies.length === 0 ? (
          <p className="text-sm">{t('continuity_none')}</p>
        ) : (
          <div className="space-y-6">
            {[1, 2].map((klass) => {
              const rows = grouped.get(klass) ?? []
              if (rows.length === 0) return null
              return (
                <div key={klass}>
                  <h3 className="font-sans text-xs font-medium text-muted-foreground mb-2">
                    {t(klass === 1 ? 'continuity_class_1' : 'continuity_class_2')}
                  </h3>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('col_account')}</TableHead>
                        <TableHead className="text-right">{t('col_ub')}</TableHead>
                        <TableHead className="text-right">{t('col_ib')}</TableHead>
                        <TableHead className="text-right">{t('col_diff')}</TableHead>
                        <TableHead className="text-right">{t('col_status')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((d) => {
                        const overTol = Math.abs(d.difference) > ORE_TOLERANCE
                        return (
                          <TableRow key={d.account_number}>
                            <TableCell className="font-medium tabular-nums">
                              {d.account_number}
                              <span className="ml-2 font-normal text-muted-foreground">
                                {d.account_name}
                              </span>
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatRowAmount(d.previous_ub_net)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatRowAmount(d.current_ib_net)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatRowAmount(d.difference)}
                            </TableCell>
                            <TableCell className="text-right">
                              {overTol ? (
                                <Badge variant="destructive">{t('deviates')}</Badge>
                              ) : (
                                <span className="text-xs text-muted-foreground">{t('ok')}</span>
                              )}
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}

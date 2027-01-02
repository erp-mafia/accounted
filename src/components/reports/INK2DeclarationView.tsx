'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { LoadError } from '@/components/ui/empty-state'
import { Table, TableBody, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ArrowDownTrayIcon, ExclamationCircleIcon } from '@/components/icons'
import { DeclarationAmountCell, DeclarationRutaRow, formatWholeKronor, RutaCode } from '@/components/reports/DeclarationRutaRow'
import { ReportStepsLoading } from '@/components/reports/ReportLoading'
import { DeclarationFold, DeclarationSection } from '@/components/reports/declaration-parts'
import { ReportExportMenu } from '@/components/reports/ReportExportMenu'
import { Ink2ConfirmedFigures } from '@/components/reports/Ink2ConfirmedFigures'
import { Ink2ShareSales } from '@/components/reports/Ink2ShareSales'
import { Ink2UnmappedAccounts } from '@/components/reports/Ink2UnmappedAccounts'
import { Ink2Upplysningar } from '@/components/reports/Ink2Upplysningar'
import { Ink2UpplysningQuestions } from '@/components/reports/Ink2UpplysningQuestions'
import { DeclarationWarnings } from '@/components/reports/DeclarationWarnings'
import { SKV_FILE_TRANSFER_URL } from '@/components/reports/Ink2FilingHelp'
import { Ink2OutsideFileNotice, ink2OutsideTitle } from '@/components/reports/Ink2OutsideFileNotice'
import { IncomeTaxSkatteverketStatus, useYearAtSkatteverket } from '@/components/reports/IncomeTaxSkatteverketStatus'
import {
  IncomeTaxStepBar,
  IncomeTaxStepper,
  PassedChecks,
  StepPanel,
  useIncomeTaxStep,
} from '@/components/reports/IncomeTaxSteps'
import { ink2CheckItems } from '@/lib/reports/income-tax-steps'
import { ink2sTaxComputation } from '@/lib/reports/ink2/tax-computation'
import {
  ink2OtherRows,
  ink2ResultRows,
  ink2rRutaLabel,
  INK2R_ASSET_CODES,
  INK2R_EQUITY_LIABILITY_CODES,
  INK2R_INCOME_CODES,
  type INK2Declaration,
  type INK2RSRUCode,
} from '@/lib/reports/ink2/types'
import { downloadFile, RENDERED_DOWNLOAD_TIMEOUT_MS } from '@/lib/browser/download-file'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

/**
 * The INK2 as three steps, like the moms page. Kontrollera: what stops the
 * file, the figures the books propose for the person's word, the upplysningar
 * om årsredovisningen to answer, the warnings and the checks that passed.
 * Granska: from the year's result to the överskott or underskott, the
 * upplysningar om årsredovisningen the file ticks, then the whole return
 * folded. Lämna in: to Skatteverket where the company can send it from here,
 * else the SRU files. The page title, year picker and the "?" with how it is
 * filed (Ink2FilingHelp) live in the top bar; company and org.nr print on
 * paper via ReportPrintHeader, and the paper is the return itself whichever
 * step is open.
 */
export function INK2DeclarationView({
  periodId,
  ownerTaxHref = null,
  sendsReturn = false,
}: {
  periodId: string
  ownerTaxHref?: string | null
  /** The company can send the return to Skatteverket from here (incomeTaxApiAvailable). */
  sendsReturn?: boolean
}) {
  const t = useTranslations('income_tax_steps')
  const tReports = useTranslations('reports')
  const errorLocale = useLocale() as ErrorLocale
  // Fetch outcome tagged with the key it was requested under: switching
  // fiscal year discards stale responses instead of leaving last year's
  // declaration on screen (same pattern as the momsdeklaration view).
  const [result, setResult] = useState<{
    key: string
    data?: INK2Declaration
    error?: string
  } | null>(null)
  const [retryKey, setRetryKey] = useState(0)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const [figuresUnsaved, setFiguresUnsaved] = useState(false)
  const [salesUnsaved, setSalesUnsaved] = useState(false)
  const unsaved = figuresUnsaved || salesUnsaved

  const fetchKey = periodId ? `${periodId}:${retryKey}` : null

  useEffect(() => {
    if (!fetchKey || !periodId) return
    let cancelled = false
    fetch(`/api/reports/ink2?period_id=${periodId}`)
      .then(async (res) => {
        const json = await res.json().catch(() => null)
        if (cancelled) return
        if (!res.ok || json?.error) {
          setResult({ key: fetchKey, error: getErrorMessage(json, { locale: errorLocale, fallback: t('load_failed') }) })
        } else {
          setResult({ key: fetchKey, data: json.data })
        }
      })
      .catch(() => {
        if (!cancelled) setResult({ key: fetchKey, error: t('load_failed') })
      })
    return () => {
      cancelled = true
    }
  }, [fetchKey, periodId, errorLocale, t])

  const upToDate = result !== null && result.key === fetchKey
  const data = result?.data ?? null
  const error = upToDate ? (result.error ?? null) : null
  const loading = fetchKey !== null && !upToDate
  const year = useYearAtSkatteverket({ periodId, refreshKey: retryKey, unsaved, sendsReturn, ready: data !== null })

  const check = data ? ink2CheckItems(data) : null
  const { step, goTo, next, reviewed, stepperRef } = useIncomeTaxStep(check, year)

  const downloadSRU = async () => {
    setDownloading(true)
    setDownloadError(null)
    try {
      const result = await downloadFile({
        url: `/api/reports/ink2?period_id=${periodId}&format=sru`,
        filename: 'INK2_SRU.zip',
        preferServerFilename: true,
        timeoutMs: RENDERED_DOWNLOAD_TIMEOUT_MS,
      })
      if (!result.ok) {
        setDownloadError(result.reason === 'server' ? result.message : t('sru_failed'))
      }
    } catch {
      setDownloadError(t('sru_failed'))
    } finally {
      setDownloading(false)
    }
  }

  if (error) {
    return <LoadError title={error} onRetry={() => setRetryKey((k) => k + 1)} />
  }

  if (!data || !check || step === null) return <ReportStepsLoading />

  const computation = ink2sTaxComputation(data.ink2s)
  const sruBlocked = data.sruBlockers.length > 0
  const sending = year.overview !== null
  const showCheck = (
    <Button variant="link" onClick={() => goTo(1)}>
      {t('show_check')}
    </Button>
  )
  const sruButton = (variant: 'default' | 'outline') => (
    <Button variant={variant} onClick={downloadSRU} loading={downloading} disabled={sruBlocked || unsaved}>
      {!downloading && <ArrowDownTrayIcon className="h-4 w-4" />}
      {t('sru_download')}
    </Button>
  )
  const otherRows = ink2OtherRows(data)

  return (
    <div className={`space-y-8 transition-opacity duration-150 ${loading ? 'opacity-60' : ''}`}>
      {/* The owner's K10 belongs with this declaration, so its underlag is
          one click away in the top bar where the company has it. */}
      {ownerTaxHref && (
        <ReportExportMenu>
          <Button variant="ghost" asChild>
            <Link href={ownerTaxHref}>{tReports('ink2_k10_link')}</Link>
          </Button>
        </ReportExportMenu>
      )}

      <IncomeTaxStepper
        step={step}
        onSelect={goTo}
        check={check}
        taxableResult={computation.surplus - computation.deficit}
        reviewed={reviewed}
        year={year}
        stepperRef={stepperRef}
      />

      <StepPanel step={1} active={step}>
        {check.toFix.length > 0 && (
          <DeclarationWarnings
            title={t('to_fix_title', { count: check.toFix.length })}
            warnings={check.toFix}
            companyInfo={data.companyInfo}
          />
        )}
        {/* An account no INK2R field takes stops the file; its field is chosen here. */}
        <Ink2UnmappedAccounts
          accounts={data.unmappedAccounts ?? []}
          edition={data.fieldTableEdition}
          onSaved={() => setRetryKey((key) => key + 1)}
        />
        {(data.shareSales?.sales.length ?? 0) > 0 && (
          <div className="px-1 text-sm text-muted-foreground">
            <Ink2ShareSales
              periodId={data.fiscalYear.id}
              shareSales={data.shareSales}
              onSaved={() => setRetryKey((key) => key + 1)}
              onUnsavedChange={setSalesUnsaved}
            />
          </div>
        )}
        <Ink2ConfirmedFigures
          periodId={data.fiscalYear.id}
          figures={data.confirmedFigures}
          onSaved={() => setRetryKey((key) => key + 1)}
          onUnsavedChange={setFiguresUnsaved}
        />
        <DeclarationSection title={t('upplysningar_title')}>
          <Ink2UpplysningQuestions periodId={data.fiscalYear.id} onSaved={() => setRetryKey((key) => key + 1)} />
        </DeclarationSection>
        {check.warnings.length > 0 && (
          <DeclarationWarnings title={t('warnings_title', { count: check.warnings.length })} warnings={check.warnings} />
        )}
        <PassedChecks passed={check.passed} />
      </StepPanel>

      <StepPanel step={2} active={step} printed>
        <DeclarationSection
          title={computation.deficit > 0 && computation.surplus === 0 ? t('from_result_deficit') : t('from_result_surplus')}
          help={t('adjustments_help')}
        >
          <Table>
            <TableBody>
              {computation.lines.map((line) => (
                <DeclarationRutaRow
                  key={line.key}
                  code={line.point}
                  label={line.label}
                  amount={line.sign === '-' ? -line.amount : line.amount}
                  hideWhenZero={false}
                />
              ))}
            </TableBody>
            <tfoot>
              {ink2ResultRows(data.ink2).map((row) => (
                <tr key={row.code} className="border-t-2 border-foreground/80 font-medium">
                  <td className="py-2">
                    <RutaCode code={row.code} className="mr-2" />
                    {row.label}
                  </td>
                  <DeclarationAmountCell>{formatWholeKronor(row.amount)}</DeclarationAmountCell>
                </tr>
              ))}
            </tfoot>
          </Table>
        </DeclarationSection>

        {otherRows.length > 0 && (
          <DeclarationSection title={t('other_points')}>
            <Table>
              <TableBody>
                {otherRows.map((row) => (
                  <DeclarationRutaRow key={row.code} code={row.code} label={row.label} amount={row.amount} />
                ))}
              </TableBody>
            </Table>
          </DeclarationSection>
        )}

        <Ink2Upplysningar upplysningar={data.arsredovisningUpplysningar} />

        <DeclarationSection title={t('whole_return')}>
          <DeclarationFold title={t('income_statement')} amount={formatWholeKronor(data.totals.aretsResultat)}>
            <StatementTable
              data={data}
              codes={INK2R_INCOME_CODES}
              totals={[
                [t('operating_result'), data.totals.operatingResult],
                [t('year_result'), data.totals.aretsResultat],
              ]}
            />
          </DeclarationFold>
          <DeclarationFold title={t('assets')} amount={formatWholeKronor(data.totals.totalAssets)}>
            <StatementTable data={data} codes={INK2R_ASSET_CODES} totals={[[t('total_assets'), data.totals.totalAssets]]} />
          </DeclarationFold>
          <DeclarationFold title={t('equity_liabilities')} amount={formatWholeKronor(data.totals.totalEquityLiabilities)}>
            <StatementTable
              data={data}
              codes={INK2R_EQUITY_LIABILITY_CODES}
              totals={[[t('total_equity_liabilities'), data.totals.totalEquityLiabilities]]}
            />
          </DeclarationFold>
        </DeclarationSection>
      </StepPanel>

      <StepPanel step={3} active={step}>
        {sending ? (
          // What Skatteverket has registered for the year, and the send
          // (Inkomstdeklaration 2-4 API); the SRU files stay beside it.
          <IncomeTaxSkatteverketStatus year={year} otherWay={sruButton('outline')} unsavedHint={showCheck} />
        ) : (
          <DeclarationSection title={t('sru_title')}>
            <div className="space-y-4 text-sm">
              <p className="max-w-2xl">
                {t.rich('sru_how', {
                  link: (chunks) => (
                    <a
                      href={SKV_FILE_TRANSFER_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-foreground underline underline-offset-[3px]"
                    >
                      {chunks}
                    </a>
                  ),
                })}
              </p>
              {unsaved && (
                <p>
                  {t('unsaved_elsewhere')} {showCheck}
                </p>
              )}
              <div>{sruButton('default')}</div>
            </div>
          </DeclarationSection>
        )}
        {(sruBlocked || downloadError) && (
          <div className="space-y-2 px-1 text-sm">
            {sruBlocked && (
              <p className="text-muted-foreground">
                {t('sru_blocked')} {showCheck}
              </p>
            )}
            {downloadError && (
              <div role="alert" className="flex items-start gap-2 text-destructive">
                <ExclamationCircleIcon className="mt-1 h-4 w-4 shrink-0" />
                {downloadError}
              </div>
            )}
          </div>
        )}
        {/* What the declaration can need that the file does not hold. */}
        <div className="px-1 text-sm text-muted-foreground">
          <DeclarationFold title={ink2OutsideTitle(tReports, sending)}>
            <Ink2OutsideFileNotice sendsReturn={sending} titled={false} />
          </DeclarationFold>
        </div>
      </StepPanel>

      <IncomeTaxStepBar step={step} check={check} note={unsaved ? t('unsaved_note') : undefined} onNext={next} />
    </div>
  )
}

/** One statement of INK2R as the form lays it out, every row with its accounts, and its sums. */
function StatementTable({
  data,
  codes,
  totals,
}: {
  data: INK2Declaration
  codes: readonly INK2RSRUCode[]
  totals: readonly (readonly [string, number])[]
}) {
  const t = useTranslations('income_tax_steps')
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="px-0">{t('col_post')}</TableHead>
          <TableHead className="px-0 text-right">{t('col_amount')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {codes.map((code) => (
          <DeclarationRutaRow
            key={code}
            code={code}
            label={ink2rRutaLabel(code, data.fieldTableEdition)}
            amount={data.ink2r[code]}
            accounts={data.breakdown[code]?.accounts || []}
          />
        ))}
      </TableBody>
      <tfoot>
        {totals.map(([label, amount]) => (
          <tr key={label} className="border-t-total font-medium">
            <td className="py-2">{label}</td>
            <DeclarationAmountCell>{formatWholeKronor(amount)}</DeclarationAmountCell>
          </tr>
        ))}
      </tfoot>
    </Table>
  )
}

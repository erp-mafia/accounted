'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { Table, TableBody, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  ArrowDownTrayIcon,
  ExclamationCircleIcon,
} from '@/components/icons'
import {
  DeclarationRutaRow,
  formatWholeKronor,
} from '@/components/reports/DeclarationRutaRow'
import { ReportExportMenu } from '@/components/reports/ReportExportMenu'
import { Ink2ConfirmedFigures } from '@/components/reports/Ink2ConfirmedFigures'
import { Ink2ShareSales } from '@/components/reports/Ink2ShareSales'
import { Ink2UnmappedAccounts } from '@/components/reports/Ink2UnmappedAccounts'
import {
  ink2PensionTaxRows,
  ink2ResultRows,
  ink2sBuildingRows,
  ink2sDeficitRows,
  ink2sSchablonintaktRows,
  ink2sShareSaleRows,
  ink2sSplitAdjustmentRows,
  type INK2Declaration,
} from '@/lib/reports/ink2/types'
import {
  ink2rRutaLabel,
  INK2R_ASSET_CODES,
  INK2R_EQUITY_LIABILITY_CODES,
  INK2R_INCOME_CODES,
} from '@/lib/reports/ink2/types'
import { downloadFile, RENDERED_DOWNLOAD_TIMEOUT_MS } from '@/lib/browser/download-file'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { DeclarationWarnings } from '@/components/reports/DeclarationWarnings'
import { Ink2OutsideFileNotice } from '@/components/reports/Ink2OutsideFileNotice'
import { IncomeTaxSkatteverketStatus } from '@/components/reports/IncomeTaxSkatteverketStatus'

export function INK2DeclarationView({
  periodId,
  ownerTaxHref = null,
  sendsReturn = false,
}: {
  periodId: string
  ownerTaxHref?: string | null
  /** The page can send the return to Skatteverket (incomeTaxApiAvailable). */
  sendsReturn?: boolean
}) {
  const t = useTranslations('reports')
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

  const fetchKey = periodId ? `${periodId}:${retryKey}` : null

  useEffect(() => {
    if (!fetchKey || !periodId) return
    let cancelled = false
    fetch(`/api/reports/ink2?period_id=${periodId}`)
      .then(async (res) => {
        const json = await res.json().catch(() => null)
        if (cancelled) return
        if (!res.ok || json?.error) {
          setResult({
            key: fetchKey,
            error: getErrorMessage(json, { locale: errorLocale, fallback: 'Kunde inte hämta INK2-deklaration' }),
          })
        } else {
          setResult({ key: fetchKey, data: json.data })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResult({ key: fetchKey, error: 'Kunde inte hämta INK2-deklaration' })
        }
      })
    return () => {
      cancelled = true
    }
  }, [fetchKey, periodId, errorLocale])

  const upToDate = result !== null && result.key === fetchKey
  const data = result?.data ?? null
  const error = upToDate ? (result.error ?? null) : null
  const loading = fetchKey !== null && !upToDate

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
        setDownloadError(result.reason === 'server' ? result.message : 'Kunde inte ladda ner SRU-filer')
      }
    } catch {
      setDownloadError('Kunde inte ladda ner SRU-filer')
    } finally {
      setDownloading(false)
    }
  }

  if (error) {
    return <LoadError title={error} onRetry={() => setRetryKey((k) => k + 1)} />
  }

  if (loading && !data) {
    return (
      <LateReveal className="space-y-4">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-64" />
      </LateReveal>
    )
  }

  if (!data) return null

  return (
    <div
      className={`space-y-8 transition-opacity duration-150 ${loading ? 'opacity-60' : ''}`}
    >
      {/* The filing artifact sits in the report shell's toolbar slot beside
          the other reports' exports. The page title, year picker and the
          "?" with the filing steps (Ink2FilingHelp) live in the top bar, so
          no second title block here; company and org.nr print on paper via
          ReportPrintHeader. A declaration that does not tie to the books has
          no file: the reasons are the first warnings below. The owner's
          K10 belongs with this declaration, so its underlag is one click
          away in the same row where the company has it. */}
      <ReportExportMenu>
        {ownerTaxHref && (
          <Button variant="ghost" asChild>
            <Link href={ownerTaxHref}>{t('ink2_k10_link')}</Link>
          </Button>
        )}
        <Button
          variant="outline"
          onClick={downloadSRU}
          loading={downloading}
          disabled={data.sruBlockers.length > 0}
        >
          {!downloading && <ArrowDownTrayIcon className="h-4 w-4" />}
          Ladda ner SRU-filer
        </Button>
      </ReportExportMenu>
      {downloadError && (
        <div role="alert" className="flex items-start gap-2 px-1 text-sm text-destructive">
          <ExclamationCircleIcon className="h-4 w-4 mt-1 shrink-0" />
          {downloadError}
        </div>
      )}

      {/* Warnings */}
      <DeclarationWarnings warnings={data.warnings} companyInfo={data.companyInfo} />

      {/* An account no INK2R field takes stops the file; its field is chosen here. */}
      <Ink2UnmappedAccounts
        accounts={data.unmappedAccounts ?? []}
        edition={data.fieldTableEdition}
        onSaved={() => setRetryKey((key) => key + 1)}
      />

      {/* What Skatteverket has registered for the year (Inkomstdeklaration
          2-4 API): nothing renders while that API is off here. */}
      <IncomeTaxSkatteverketStatus periodId={periodId} refreshKey={retryKey} unsaved={figuresUnsaved || salesUnsaved} />

      {/* Assets section */}
      <section>
        <div className="mb-1 flex items-center gap-2 px-1">
          <h3 className="font-sans text-xs font-medium text-muted-foreground">Tillgångar</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <div className="px-1 pt-2">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="px-0">Post</TableHead>
                <TableHead className="px-0 text-right">Belopp</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {INK2R_ASSET_CODES.map((code) => (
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
              <tr className="border-t-total font-medium">
                <td className="py-2">Summa tillgångar</td>
                <td className="py-2 text-right tabular-nums">
                  {formatWholeKronor(data.totals.totalAssets)}
                </td>
              </tr>
            </tfoot>
          </Table>
        </div>
      </section>

      {/* Equity & Liabilities section */}
      <section>
        <div className="mb-1 flex items-center gap-2 px-1">
          <h3 className="font-sans text-xs font-medium text-muted-foreground">Eget kapital och skulder</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <div className="px-1 pt-2">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="px-0">Post</TableHead>
                <TableHead className="px-0 text-right">Belopp</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {INK2R_EQUITY_LIABILITY_CODES.map((code) => (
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
              <tr className="border-t-total font-medium">
                <td className="py-2">Summa eget kapital och skulder</td>
                <td className="py-2 text-right tabular-nums">
                  {formatWholeKronor(data.totals.totalEquityLiabilities)}
                </td>
              </tr>
            </tfoot>
          </Table>
        </div>
      </section>

      {/* Income Statement section */}
      <section>
        <div className="mb-1 flex items-center gap-2 px-1">
          <h3 className="font-sans text-xs font-medium text-muted-foreground">Resultaträkning</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <div className="px-1 pt-2">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="px-0">Post</TableHead>
                <TableHead className="px-0 text-right">Belopp</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {INK2R_INCOME_CODES.map((code) => (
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
              <tr className="border-t-total font-medium">
                <td className="py-2">Rörelseresultat</td>
                <td
                  className={`py-2 text-right tabular-nums ${
                    data.totals.operatingResult >= 0 ? 'text-success' : 'text-destructive'
                  }`}
                >
                  {formatWholeKronor(data.totals.operatingResult)}
                </td>
              </tr>
              <tr className="border-t-total font-medium">
                <td className="py-2">Årets resultat</td>
                <td
                  className={`py-2 text-right tabular-nums ${
                    data.totals.aretsResultat >= 0 ? 'text-success' : 'text-destructive'
                  }`}
                >
                  {formatWholeKronor(data.totals.aretsResultat)}
                </td>
              </tr>
            </tfoot>
          </Table>
        </div>
      </section>

      {/* INK2S summary */}
      <section>
        <div className="mb-1 flex items-center gap-2 px-1">
          <h3 className="font-sans text-xs font-medium text-muted-foreground">INK2S: Skattemässiga justeringar</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <div className="px-1 pt-2">
          <p className="text-sm text-muted-foreground mb-4">
            Här fylls bara de punkter som visas nedan i: årets resultat, de
            justeringar som sparats i bokslutet (nedskrivningar av finansiella
            tillgångar på 4.3b och utdelningar på 4.5b), schablonintäkten på
            periodiseringsfonder (punkt 4.6a), uppräkningen av återförda
            fonder som sattes av före 2021 (punkt 4.6d) och försäljningar av
            aktier och andelar (punkt 4.7 a, b, e och f samt 4.8 a och c för en
            handelsbolagsandel) efter vad företaget angett att det sålde.
            Schablonintäkten räknas
            på fonderna vid årets ingång, även för brutet, förkortat och förlängt
            räkenskapsår. När en av dem inte kan räknas ut står det som en
            varning ovan. Punkt 4.14a är det underskott som angetts i
            bokslutet eller i underskottsregistret, det hämtas inte från förra
            årets deklaration. Med underskottsregistret står hela underskottet
            på 4.14a och de spärrade delarna på 4.14b och 4.14c; 4.14c tas
            också upp i punkt 1.2. Upplysningarna om årsredovisningen (biträde
            av uppdragstagare, revision) tas med i SRU-filen när de är besvarade
            i bokslutets skattesteg. Övriga punkter på INK2S ingår inte i
            SRU-filen. Vid filöverföring ska hela deklarationen finnas i filen:
            behöver deklarationen någon av dem lämnar du den i stället i
            Skatteverkets e-tjänst Inkomstdeklaration 2, 3 och 4.
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="px-0">Post</TableHead>
                <TableHead className="px-0 text-right">Belopp</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {/* At most one of 4.1/4.2 is nonzero: render only that one. A
                  zero-result year has both at 0, so both render then, or the
                  table would be nothing but its total row. */}
              <DeclarationRutaRow
                code="4.1"
                label="Årets resultat (vinst)"
                amount={data.ink2s['7650']}
                hideWhenZero={data.ink2s['7750'] !== 0}
              />
              <DeclarationRutaRow
                code="4.2"
                label="Årets resultat (förlust)"
                amount={data.ink2s['7750']}
                hideWhenZero={data.ink2s['7650'] !== 0}
              />
              <DeclarationRutaRow
                code="4.3a"
                label="Skatt på årets resultat (ej avdragsgill)"
                amount={data.ink2s['7651']}
              />
              {ink2sSplitAdjustmentRows(data.ink2s).filter((row) => row.code === '4.3b').map((row) => (
                <DeclarationRutaRow key={row.field} code={row.code} label={row.label} amount={row.amount} />
              ))}
              <DeclarationRutaRow
                code="4.3c"
                label="Andra ej avdragsgilla kostnader"
                amount={data.ink2s['7653']}
              />
              {ink2sSplitAdjustmentRows(data.ink2s).filter((row) => row.code === '4.5b').map((row) => (
                <DeclarationRutaRow key={row.field} code={row.code} label={row.label} amount={row.amount} />
              ))}
              <DeclarationRutaRow
                code="4.5c"
                label="Andra ej skattepliktiga intäkter"
                amount={data.ink2s['7754']}
              />
              {ink2sSchablonintaktRows(data.ink2s).map((row) => (
                <DeclarationRutaRow key={row.field} code="4.6a" label={row.label} amount={row.amount} />
              ))}
              {ink2sSplitAdjustmentRows(data.ink2s).filter((row) => row.code === '4.6d').map((row) => (
                <DeclarationRutaRow key={row.field} code={row.code} label={row.label} amount={row.amount} />
              ))}
              {ink2sShareSaleRows(data.ink2s).map((row) => (
                <DeclarationRutaRow key={row.field} code={row.code} label={row.label} amount={row.amount} />
              ))}
              {ink2sBuildingRows(data.ink2s).map((row) => (
                <DeclarationRutaRow key={row.field} code="4.9" label={row.label} amount={row.amount} />
              ))}
              {ink2sDeficitRows(data.ink2s).map((row) => (
                <DeclarationRutaRow key={row.field} code={row.code} label={row.label} amount={row.amount} />
              ))}
            </TableBody>
            <tfoot>
              {/* 1.1 is the 4.15 överskott; 1.2 the 4.16 underskott plus 4.14c,
                  so a year with a koncernbidragsspärr can have both. */}
              {ink2ResultRows(data.ink2).map((row) => (
                <tr key={row.field} className="border-t-total font-medium">
                  <td className="py-2">{row.label}</td>
                  <td className={`py-2 text-right tabular-nums ${row.field === '7104' ? 'text-success' : 'text-destructive'}`}>
                    {formatWholeKronor(row.amount)}
                  </td>
                </tr>
              ))}
            </tfoot>
          </Table>
          {(data.shareSales?.sales.length ?? 0) > 0 && (
            <div className="mt-6 text-sm text-muted-foreground">
              <Ink2ShareSales
                periodId={data.fiscalYear.id}
                shareSales={data.shareSales}
                onSaved={() => setRetryKey((key) => key + 1)}
                onUnsavedChange={setSalesUnsaved}
              />
            </div>
          )}
          <div className="mt-6 text-sm text-muted-foreground">
            <Ink2ConfirmedFigures
              periodId={data.fiscalYear.id}
              figures={data.confirmedFigures}
              onSaved={() => setRetryKey((key) => key + 1)}
              onUnsavedChange={setFiguresUnsaved}
            />
          </div>
          {ink2PensionTaxRows(data.ink2).length > 0 && (
            <Table className="mt-4">
              <TableBody>
                {ink2PensionTaxRows(data.ink2).map((row) => (
                  <DeclarationRutaRow key={row.field} code={row.code} label={row.label} amount={row.amount} />
                ))}
              </TableBody>
            </Table>
          )}
        </div>
      </section>

      {/* What the declaration can need that the file does not hold. */}
      <section className="px-1 text-sm text-muted-foreground">
        <Ink2OutsideFileNotice sendsReturn={sendsReturn} />
      </section>
    </div>
  )
}

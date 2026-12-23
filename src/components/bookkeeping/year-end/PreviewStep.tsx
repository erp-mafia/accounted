'use client'

import Link from 'next/link'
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

/** Swedish in both locales, like the rest of the wizard: a statutory surface. */
const REVALUATION_ITEM_LABEL: Record<RevaluationItem['type'], string> = {
  receivable: 'Kundfordran',
  payable: 'Leverantörsskuld',
  cash_account: 'Valutakonto',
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

  return (
    <div className="space-y-6">
      <div className="px-1">
        <p className="font-sans text-xs font-medium text-muted-foreground">
          Årets resultat
        </p>
        <div className="mt-1 flex items-baseline justify-between gap-4">
          <p
            className={`font-display text-2xl tabular-nums tracking-tight ${isLoss ? 'text-destructive' : ''}`}
          >
            {formatCurrency(preview.netResult)}
          </p>
          {isProfit && <span className="text-xs text-muted-foreground">Vinst</span>}
          {isLoss && <Badge variant="destructive" className="font-normal">Förlust</Badge>}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          Nettoresultat överförs till {preview.closingAccount} {preview.closingAccountName}
        </p>
      </div>

      {preview.bolagsskattMissing && (
        <p className="px-1 text-xs leading-5 text-attn">
          Året visar vinst och skatten på det som är bokfört blir mer än 0 kr, men ingen
          bolagsskatt (konto 8910) är bokförd. Bokför bolagsskatten, eller de dispositioner som
          sänker den, i dispositionssteget. Varningen hindrar inte att du verkställer.{' '}
          <button type="button" onClick={onBack} className="underline underline-offset-[3px] hover:opacity-80">
            Till dispositionssteget
          </button>
        </p>
      )}

      {preview.currencyRevaluation && preview.currencyRevaluation.items.length > 0 && (
        <section>
          <div className="mb-1 flex items-center gap-2 px-1">
            <h3 className="font-sans text-xs font-medium text-muted-foreground">
              Kursrevaluering (ÅRL 4:13)
            </h3>
            <div className="h-px flex-1 bg-border/60" />
          </div>
          <p className="px-1 text-xs leading-5 text-muted-foreground">
            Fordringar och skulder i utländsk valuta som var öppna på balansdagen, och avstämda
            valutakonton, värderas om till balansdagens kurs. Raderna nedan bokförs som en del av
            verkställandet: kontrollera dem innan du går vidare.
          </p>
          <div className="px-1 pt-4">
            <div className="grid grid-cols-3 gap-4 text-sm">
              <div>
                <p className="text-muted-foreground text-xs">Kursvinst</p>
                <p className="font-display text-xl tabular-nums">
                  {formatCurrency(preview.currencyRevaluation.totalGain)}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground text-xs">Kursförlust</p>
                <p className="font-display text-xl tabular-nums">
                  {formatCurrency(preview.currencyRevaluation.totalLoss)}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground text-xs">Nettoeffekt</p>
                <p className="font-display text-xl tabular-nums">
                  {formatCurrency(preview.currencyRevaluation.netEffect)}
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
                  <TableHead>Faktura / konto</TableHead>
                  <TableHead>Typ</TableHead>
                  <TableHead className="text-right">Belopp</TableHead>
                  <TableHead className="text-right">Kurs → balansdag</TableHead>
                  <TableHead className="text-right">Differens</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {preview.currencyRevaluation.items.map((item) => (
                  <TableRow key={`${item.type}-${item.source_id}`}>
                    <TableCell className="text-sm">{item.reference || '-'}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {REVALUATION_ITEM_LABEL[item.type]}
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
          <h3 className="font-sans text-xs font-medium text-muted-foreground">
            Bokslutsverifikat: förhandsgranskning
          </h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <p className="px-1 pb-2 text-xs leading-5 text-muted-foreground">
          Bokför årets resultat på 8999 mot {preview.closingAccount}. Resultatkontona behåller sina saldon, så huvudboken och resultaträkningen visar samma belopp.
        </p>
        {/* Swedish in both locales: the year-end wizard is a statutory surface. */}
        <VoucherLinesTable
          lines={voucherLineViews(preview.closingLines)}
          withCurrency
          swedish
        />
      </section>

      <StepBar
        note={
          draftReportHref
            ? 'Året är öppet tills du verkställer bokslutet. Låt gärna en revisor granska utkastet till årsredovisning först.'
            : undefined
        }
      >
        <Button variant="ghost" onClick={onBack}>
          Tillbaka
        </Button>
        {draftReportHref && (
          <Button variant="outline" asChild>
            <Link href={draftReportHref}>Utkast till årsredovisning</Link>
          </Button>
        )}
        <Button onClick={onContinue}>
          Nästa: Verkställ
        </Button>
      </StepBar>
    </div>
  )
}

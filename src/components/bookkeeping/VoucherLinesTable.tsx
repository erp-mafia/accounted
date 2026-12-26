'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { AccountNumber } from '@/components/ui/account-number'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { getAccountDescription } from '@/lib/bookkeeping/account-descriptions'
import type { VoucherLineView } from '@/lib/bookkeeping/voucher-line-view'
import { roundOre } from '@/lib/money'
import { cn, formatAmount, formatCurrency } from '@/lib/utils'

/**
 * A row of the table: the shared posting-line view, which voucherLineView
 * (lib/bookkeeping/voucher-line-view.ts) builds from any line shape. The
 * description is hidden when it only repeats the account name or one of
 * `redundantTexts`; a foreign amount shows under the SEK amount; a struck row
 * is crossed out and muted.
 */
export interface VoucherTableLine extends VoucherLineView {
  /** Content after the text: a marker chip, a dimension tag, a row action. */
  extra?: ReactNode
}

interface VoucherLinesTableProps {
  lines: readonly VoucherTableLine[]
  /** A Summa row under the lines (struck rows are left out of it). */
  showTotals?: boolean
  /** What the Summa row says in place of "Summa", e.g. a preview's balance (Balanserar, Skiljer 12,50 kr). */
  totalLabel?: ReactNode
  /** Texts a line description adds nothing to besides the account name, e.g. the verifikat's own description. */
  redundantTexts?: ReadonlyArray<string | null | undefined>
  /** Render at most this many rows, then a "+ N more rows" row. */
  maxRows?: number
  /**
   * Account names from the caller, used instead of the active company's
   * chart: an approval card may show another company's operation, where the
   * active chart's custom names would be the wrong ones. A number the map
   * lacks shows bare.
   */
  accountNames?: Readonly<Record<string, string>>
  /** Amounts as kronor ("1 250 kr"), as confirm surfaces state them; the ledger form ("1 250,00") otherwise. */
  withCurrency?: boolean
  /**
   * Swedish heads in both locales, for the surfaces that stay Swedish
   * (the year-end wizard, the verifikat page).
   */
  swedish?: boolean
  /**
   * Fixed Debet and Kredit widths (px), so a host can line the amounts up
   * with its own columns: the verifikat list's foldout puts Debet under its
   * Belopp column (useAlignedAmountColumns). Without them the columns size
   * to their content.
   */
  amountColumnWidths?: AmountColumnWidths | null
  /**
   * Where an account opens (its huvudbok, verifikatAccountHref): the number
   * and name become a link to it. Left out on previews and approval cards,
   * which show an operation not yet booked.
   */
  accountHref?: (accountNumber: string) => string
  'aria-label'?: string
  className?: string
}

/** Debet's and Kredit's cell widths in px, padding included. */
export interface AmountColumnWidths {
  debit: number
  credit: number
}

const SWEDISH_HEADS = { account: 'Konto', description: 'Beskrivning', debit: 'Debet', credit: 'Kredit', total: 'Summa' } as const

const amountOf = (value: number | string | null | undefined): number => Number(value) || 0

/** The Summa row's figures: every line that is not struck, rounded to the öre. */
export function voucherLinesTotals(lines: readonly VoucherTableLine[]): { debit: number; credit: number } {
  const live = lines.filter((l) => !l.struck)
  return {
    debit: roundOre(live.reduce((sum, l) => sum + amountOf(l.debit_amount), 0)),
    credit: roundOre(live.reduce((sum, l) => sum + amountOf(l.credit_amount), 0)),
  }
}

/** Whether a line's own text says something its account name and the verifikat's texts do not. */
export function lineTextAddsSomething(
  text: string | null | undefined,
  accountName: string | null | undefined,
  redundantTexts: ReadonlyArray<string | null | undefined> = [],
): boolean {
  const own = text?.trim().toLowerCase()
  if (!own) return false
  if (accountName && own === accountName.trim().toLowerCase()) return false
  return !redundantTexts.some((r) => r && r.trim().toLowerCase() === own)
}

/**
 * The read-only kontering of a verifikat: Konto (number and name), Text
 * (only when a line has one), Debet, Kredit, and optionally a Summa row. One table for every surface
 * that shows the rows a booking posts or posted (the verifikat list foldout,
 * approval cards, payment and salary previews, the year-end closing preview),
 * in the verifikat list's dry-table idiom. Amounts are SEK, the bookkeeping
 * home currency: two decimals and no sign as in the ledger, or kronor on a
 * confirm surface (`withCurrency`); a foreign line shows its original amount
 * under the SEK figure.
 */
export function VoucherLinesTable({
  lines,
  showTotals = false,
  totalLabel,
  redundantTexts = [],
  maxRows,
  accountNames,
  withCurrency = false,
  swedish = false,
  amountColumnWidths,
  accountHref,
  'aria-label': ariaLabel,
  className,
}: VoucherLinesTableProps) {
  const tVoucher = useTranslations('voucher_lines')
  const head = (key: keyof typeof SWEDISH_HEADS) => (swedish ? SWEDISH_HEADS[key] : tVoucher(key))
  const moreRows = (count: number) =>
    swedish ? `+ ${count} ${count === 1 ? 'rad' : 'rader'} till` : tVoucher('more_rows', { count })
  const shown = maxRows != null ? lines.slice(0, maxRows) : lines
  const hidden = lines.length - shown.length
  const totals = voucherLinesTotals(lines)
  const money = (amount: number) => (withCurrency ? formatCurrency(amount, 'SEK') : formatAmount(amount))
  const rows = shown.map((line) => {
    const text = line.description?.trim() ?? ''
    const givenName = line.account_name || accountNames?.[line.account_number] || null
    const accountName = givenName || (accountNames ? null : getAccountDescription(line.account_number)?.name)
    return { line, text, givenName, showText: lineTextAddsSomething(text, accountName, redundantTexts) }
  })
  const accountCell = (number: string, givenName: string | null) =>
    accountNames ? (
      <>
        <span translate="no" className="font-mono text-sm">{number}</span>
        {givenName && <span className="ml-1">{givenName}</span>}
      </>
    ) : (
      <AccountNumber number={number} name={givenName || undefined} showName />
    )
  // The text column only when some line has a text of its own (or an extra):
  // a head over an empty column says nothing.
  const showTextColumn = rows.some(({ line, showText }) => showText || Boolean(line.extra))

  return (
    // Its own scroller: four columns can outgrow a phone, and the page must
    // not move sideways (relative keeps hidden helpers inside it too).
    <div className="relative overflow-x-auto">
      <table className={cn('w-full border-collapse text-[13px]', className)} aria-label={ariaLabel}>
        <thead>
          <tr>
            {/* No fixed width and no nowrap on Konto: a long account name
                wraps instead of pushing Debet and Kredit out of a narrow
                review panel behind a hidden sideways scroll (crm#1232). Where
                there is room the column still sizes to the name on one line. */}
            {/* Half the table, not the widest name: the names come from the
                chart after the rows do, and the columns beside them moved. */}
            <th className={cn(VTH_CLASS, 'w-1/2')}>{head('account')}</th>
            {showTextColumn && <th className={VTH_CLASS}>{head('description')}</th>}
            <th
              className={cn(VTH_CLASS, 'text-right')}
              style={amountColumnWidths ? { width: amountColumnWidths.debit } : undefined}
            >
              {head('debit')}
            </th>
            <th
              className={cn(VTH_CLASS, 'pr-0 text-right')}
              style={amountColumnWidths ? { width: amountColumnWidths.credit } : undefined}
            >
              {head('credit')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ line, text, givenName, showText }, i) => {
            const debit = amountOf(line.debit_amount)
            const credit = amountOf(line.credit_amount)
            const strike = line.struck ? 'line-through decoration-foreground/25' : undefined
            const amountCell = (amount: number) =>
              amount > 0 ? (
                <>
                  <span className={strike}>{money(amount)}</span>
                  {line.foreignAmount && (
                    <span className="block text-xs text-muted-foreground tabular-nums">{line.foreignAmount}</span>
                  )}
                </>
              ) : null
            // translate="no": a translated page would keep a figure's old value once React updates it.
            return (
              <tr key={line.key ?? i} className={line.struck ? 'text-muted-foreground' : undefined}>
                <td className={cn(VTD_CLASS, strike)}>
                  {accountHref ? (
                    <Link
                      href={accountHref(line.account_number)}
                      className="rounded-sm cursor-pointer hover:text-strong [&_*]:cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {accountCell(line.account_number, givenName)}
                    </Link>
                  ) : (
                    accountCell(line.account_number, givenName)
                  )}
                </td>
                {showTextColumn && (
                  <td className={cn(VTD_CLASS, 'text-muted-foreground')}>
                    {showText && <span className={strike}>{text}</span>}
                    {line.extra && <span className={cn(showText && 'ml-2')}>{line.extra}</span>}
                  </td>
                )}
                <td translate="no" className={cn(VTD_CLASS, 'text-right tabular-nums whitespace-nowrap')}>{amountCell(debit)}</td>
                <td translate="no" className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums whitespace-nowrap')}>{amountCell(credit)}</td>
              </tr>
            )
          })}
          {hidden > 0 && (
            <tr>
              <td colSpan={showTextColumn ? 4 : 3} className={cn(VTD_CLASS, 'pr-0 text-center text-muted-foreground')}>
                {moreRows(hidden)}
              </td>
            </tr>
          )}
          {showTotals && (
            <tr>
              <td colSpan={showTextColumn ? 2 : 1} className={TOTAL_TD_CLASS}>{totalLabel ?? head('total')}</td>
              <td translate="no" className={cn(TOTAL_TD_CLASS, 'text-right whitespace-nowrap')}>{money(totals.debit)}</td>
              <td translate="no" className={cn(TOTAL_TD_CLASS, 'pr-0 text-right whitespace-nowrap')}>{money(totals.credit)}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

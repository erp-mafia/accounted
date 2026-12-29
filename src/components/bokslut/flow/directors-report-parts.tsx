'use client'

import { useTranslations } from 'next-intl'
import { StatusGlyph } from '@/components/ui/status-glyph'
import type { EquitySpecification } from '@/lib/bokslut/arsredovisning/equity-specification'
import { equityTableOnScreen } from '@/lib/bokslut/arsredovisning/flow/directors-report-equity'
import { flerarsoversiktTable, type FlerarsoversiktFigure } from '@/lib/bokslut/arsredovisning/flerarsoversikt-table'
import type { EgenKapitalRow, FlerarsoversiktRow } from '@/lib/bokslut/arsredovisning/types'
import { roundThousands } from '@/lib/bokslut/ixbrl/thousand-kronor'
import { cn, formatRowAmount } from '@/lib/utils'

const HEAD_CELL = 'h-[34px] px-3 text-xs font-medium text-muted-foreground'
const SOLIDITY = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })

/** One of the three things a förvaltningsberättelse must say, ticked off as it is there. */
export function DirectorsReportMust({ done, title, children }: { done: boolean; title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-2 py-3">
      {done ? (
        <StatusGlyph tone="ok" className="mt-[3px]" />
      ) : (
        <span className="mt-[3px] h-3.5 w-3.5 shrink-0 rounded-full border border-foreground/25" aria-hidden="true" />
      )}
      <div className="min-w-0 text-xs leading-[18px] text-muted-foreground">
        <div className="text-[13px] font-medium leading-5 text-strong">{title}</div>
        {children}
      </div>
    </div>
  )
}

/** Each key figure's row heading on screen, in the user's language. */
const OVERVIEW_FIGURE_LABEL_KEY: Readonly<Record<FlerarsoversiktFigure, string>> = {
  net_revenue: 'overview.revenue',
  result_after_financial: 'overview.result',
  balance_sheet_total: 'overview.balance_sheet_total',
  soliditet: 'overview.solidity',
}

/**
 * The flerårsöversikt laid out as the PDF prints it (flerarsoversiktTable):
 * one row per key figure (the three K2 requires, and a K3 year's
 * balansomslutning), one column per year, the newest year first; in kronor
 * or, when the year states it so, in thousands rounded the way the PDF and
 * the iXBRL file round them. A year whose figures were entered by hand says
 * so under its name.
 */
export function OverviewTable({ rows, thousands }: { rows: readonly FlerarsoversiktRow[]; thousands: boolean }) {
  const t = useTranslations('annualReportFlow.directors_report')
  const table = flerarsoversiktTable(rows)
  const cell = (value: number | null, percent: boolean): string => {
    if (value === null) return '-'
    if (percent) return SOLIDITY.format(value)
    return formatRowAmount(thousands ? roundThousands(value) : value)
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr className="border-b-hairline">
            <th scope="col" className={cn(HEAD_CELL, 'text-left')}>
              {thousands ? t('overview.unit_thousands') : t('overview.unit_kronor')}
            </th>
            {table.years.map((year, i) => (
              <th key={i} scope="col" className={cn(HEAD_CELL, 'w-[104px] text-right')}>
                {year}
                {table.stated[i] ? <span className="block font-normal">{t('overview.stated_mark')}</span> : null}
              </th>
            ))}
          </tr>
        </thead>
        <tbody data-ph-mask="">
          {table.rows.map((row) => (
            <tr key={row.figure} className="border-b-hairline">
              <td className="px-3 py-2">{t(OVERVIEW_FIGURE_LABEL_KEY[row.figure])}</td>
              {row.values.map((value, i) => (
                <td
                  key={i}
                  className={cn('whitespace-nowrap px-3 py-2 text-right tabular-nums', i > 0 && 'text-muted-foreground')}
                >
                  {cell(value, row.percent)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Förändring av eget kapital as the PDF prints it: the year's specification
 * per post (equityTableOnScreen, held equal to the PDFs' table by a test), or
 * the year-end list a report built before the specification carries.
 */
export function EquityTable({
  specification,
  legacy,
}: {
  specification: EquitySpecification | undefined
  legacy: readonly EgenKapitalRow[]
}) {
  const t = useTranslations('annualReportFlow.directors_report')
  if (!specification) {
    return (
      <div data-ph-mask="">
        {legacy.map((row) => (
          <div key={row.label} className="flex justify-between gap-4 border-b-hairline px-3 py-2 text-[13px]">
            <span>{row.label}</span>
            <span className="whitespace-nowrap tabular-nums">{formatRowAmount(row.amount)}</span>
          </div>
        ))}
      </div>
    )
  }
  const table = equityTableOnScreen(specification.current, specification.row_labels)
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr className="border-b-hairline">
            <th scope="col" className={cn(HEAD_CELL, 'text-left')} />
            {table.columns.map((column) => (
              <th key={column.concept} scope="col" className={cn(HEAD_CELL, 'text-right')}>
                {column.label}
              </th>
            ))}
            <th scope="col" className={cn(HEAD_CELL, 'text-right')}>
              {t('equity.total')}
            </th>
          </tr>
        </thead>
        <tbody data-ph-mask="">
          {table.rows.map((row, index) => {
            // The closing balance sums the year; the opening one is a row like the rest.
            const closing = row.is_total && index === table.rows.length - 1
            return (
              <tr key={row.key} className={closing ? 'border-t-total font-medium text-strong' : 'border-b-hairline'}>
                <td className="px-3 py-2">{row.label}</td>
                {table.columns.map((column, i) => (
                  <td key={column.concept} className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                    {row.is_heading ? null : formatRowAmount(row.cells[i])}
                  </td>
                ))}
                <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{row.is_heading ? null : formatRowAmount(row.total)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

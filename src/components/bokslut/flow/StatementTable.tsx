'use client'

import * as React from 'react'
import { useTranslations } from 'next-intl'
import { ChevronRightIcon } from '@/components/icons'
import type { StatementRow } from '@/lib/bokslut/arsredovisning/types'
import { cn, formatRowAmount } from '@/lib/utils'

/** A post with no amount either year: hidden until the person asks for every post. */
function isEmptyPost(row: StatementRow): boolean {
  return !row.is_heading && !row.is_total && (row.current ?? 0) === 0 && (row.previous ?? 0) === 0
}

function amount(value: number | null): string {
  return value === null ? '' : formatRowAmount(value)
}

const POST_INDENT = ['pl-3', 'pl-5', 'pl-8'] as const

/**
 * A resultaträkning or balansräkning as it prints, both years side by side
 * (ÅRL 3:5 §): the same rows, labels and order as the PDF and the iXBRL file
 * (statement-rows.ts). Read-only: the amounts are the books.
 */
export function StatementTable({
  rows,
  currentYear,
  previousYear,
  onRowClick,
  className,
}: {
  rows: readonly StatementRow[]
  currentYear: string
  /** Null for the company's first year: no comparison column. */
  previousYear: string | null
  /** Opens what lies behind a post (its accounts); posts are inert without it. */
  onRowClick?: (row: StatementRow, index: number) => void
  className?: string
}) {
  const t = useTranslations('annualReportFlow.statement')
  const [showAll, setShowAll] = React.useState(false)
  const emptyPosts = rows.filter(isEmptyPost).length
  const posts = rows.filter((row) => !row.is_heading && !row.is_total).length
  const visible = showAll ? rows : rows.filter((row) => !isEmptyPost(row))
  const columns = previousYear ? 3 : 2

  return (
    <div className={className}>
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr className="border-b-hairline">
            <th scope="col" className="h-[34px] px-3 text-left text-xs font-medium text-muted-foreground">
              {t('post')}
            </th>
            <th scope="col" className="h-[34px] w-[118px] px-3 text-right text-xs font-medium text-muted-foreground">
              {currentYear}
            </th>
            {previousYear ? (
              <th scope="col" className="h-[34px] w-[118px] px-3 text-right text-xs font-medium text-muted-foreground">
                {previousYear}
              </th>
            ) : null}
            {onRowClick ? <th scope="col" className="w-7" aria-hidden="true" /> : null}
          </tr>
        </thead>
        <tbody data-ph-mask="">
          {visible.map((row, i) => {
            if (row.is_heading) {
              const section = (row.indent ?? 0) === 0
              return (
                <tr key={`${row.label}-${i}`} className={cn(section ? 'border-b-total' : 'border-b-hairline')}>
                  <td
                    colSpan={columns + (onRowClick ? 1 : 0)}
                    className={cn(
                      'px-3',
                      section
                        ? 'pt-5 pb-2 text-[13px] font-semibold text-strong'
                        : 'pt-2.5 pb-1.5 text-xs font-medium text-muted-foreground',
                    )}
                  >
                    {row.label}
                  </td>
                </tr>
              )
            }
            const result = row.semantic_key === 'income_statement_result'
            const grand = row.is_total && (row.indent ?? 0) === 0
            const clickable = Boolean(onRowClick) && !row.is_total
            return (
              <tr
                key={`${row.label}-${i}`}
                className={cn(
                  'border-b-hairline',
                  (result || grand) && 'border-t-total',
                  clickable && 'group cursor-pointer hover:bg-secondary/35',
                  isEmptyPost(row) && 'text-muted-foreground/80',
                )}
                onClick={clickable ? () => onRowClick?.(row, rows.indexOf(row)) : undefined}
              >
                <td
                  className={cn(
                    'py-2 pr-3',
                    row.is_total ? 'pl-3' : POST_INDENT[Math.min(row.indent ?? 0, 2)],
                    row.is_total && 'font-medium text-strong',
                    (result || grand) && 'font-semibold',
                  )}
                >
                  {clickable ? (
                    <button
                      type="button"
                      className="text-left outline-none focus-visible:underline"
                      onClick={(event) => {
                        event.stopPropagation()
                        onRowClick?.(row, rows.indexOf(row))
                      }}
                    >
                      {row.label}
                    </button>
                  ) : (
                    row.label
                  )}
                </td>
                <td
                  className={cn(
                    'w-[118px] px-3 py-2 text-right whitespace-nowrap tabular-nums',
                    row.is_total && 'font-medium text-strong',
                    (result || grand) && 'font-semibold',
                  )}
                >
                  {amount(row.current)}
                </td>
                {previousYear ? (
                  <td
                    className={cn(
                      'w-[118px] px-3 py-2 text-right whitespace-nowrap tabular-nums text-muted-foreground',
                      (result || grand) && 'font-semibold',
                    )}
                  >
                    {amount(row.previous)}
                  </td>
                ) : null}
                {onRowClick ? (
                  <td className="w-7 pr-2 text-muted-foreground" aria-hidden="true">
                    {clickable ? (
                      <ChevronRightIcon className="h-3.5 w-3.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100" />
                    ) : null}
                  </td>
                ) : null}
              </tr>
            )
          })}
        </tbody>
      </table>
      {emptyPosts > 0 ? (
        <div className="flex items-center justify-between gap-3 px-3 pt-3 text-xs text-muted-foreground">
          <span>{showAll ? t('all_shown', { count: posts }) : t('some_shown', { shown: posts - emptyPosts, count: posts })}</span>
          <button type="button" className="font-medium text-foreground hover:underline" onClick={() => setShowAll((v) => !v)}>
            {showAll ? t('show_some') : t('show_all')}
          </button>
        </div>
      ) : null}
    </div>
  )
}

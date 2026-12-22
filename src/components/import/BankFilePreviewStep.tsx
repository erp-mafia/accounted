'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { ImportNotices } from '@/components/import/ImportNotices'
import { ImportStatRow } from '@/components/import/ImportStatRow'
import { makeNotice, noticesFromParseIssues } from '@/lib/import/notices'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ArrowLeftIcon, ArrowRightIcon, ExclamationTriangleIcon } from '@/components/icons'
import { Switch } from '@/components/ui/switch'
import { cn, formatCurrency, formatRowAmount } from '@/lib/utils'
import { summarizeByCurrency } from '@/lib/import/bank-file/currency-summary'
import { cardStatementStats } from '@/lib/import/bank-file/card-statement'
import type { BankFileParseResult, BankFileDuplicateInfo } from '@/lib/import/bank-file/types'
import type { ImportStat } from '@/components/import/ImportStatRow'

/** Rows shown before "Visa alla". */
const PREVIEW_ROWS = 50

interface BankFilePreviewStepProps {
  parseResult: BankFileParseResult
  duplicateInfo?: BankFileDuplicateInfo | null
  /**
   * The company card the statement is imported to. The rows arrive in the
   * stored sign (a purchase negative); the switch says whether the file
   * printed purchases as plus, which flips every row.
   */
  card?: { name: string; ledger_account: string } | null
  cardSignsFlipped?: boolean
  onCardSignsFlippedChange?: (flipped: boolean) => void
  onContinue: () => void
  onBack: () => void
}

export default function BankFilePreviewStep({
  parseResult,
  duplicateInfo,
  card,
  cardSignsFlipped = false,
  onCardSignsFlippedChange,
  onContinue,
  onBack,
}: BankFilePreviewStepProps) {
  const t = useTranslations('transactions')
  const { transactions, stats, issues, date_from, date_to } = parseResult
  // The first 50 rows render at once; the rest on request (a statement can hold thousands).
  const [showAll, setShowAll] = useState(false)
  const shown = showAll ? transactions : transactions.slice(0, PREVIEW_ROWS)
  const errors = issues.filter((i) => i.severity === 'error')
  const hasIssues = errors.length > 0
  const warnings = issues.filter((i) => i.severity === 'warning')
  // Wise/camt.053 files can mix currencies per row: the parser-level totals
  // sum across currencies, so income/expenses are grouped per currency here.
  const currencyTotals = summarizeByCurrency(transactions)
  const totalsRows = currencyTotals.length
    ? currencyTotals
    : [{ currency: 'SEK', total_income: 0, total_expenses: 0 }]
  const duplicateCount = duplicateInfo?.duplicate_count ?? 0
  // Table rows render a prefix of transactions, so the row index IS the
  // original array index the server flagged.
  const duplicateRowSet = new Set(duplicateInfo?.duplicate_row_indexes ?? [])
  // Column presence once per render, not once per row ("Visa alla" can show thousands).
  const hasBalance = transactions.some((t) => t.balance != null)
  const hasReference = transactions.some((t) => t.reference)

  // A card statement reads as what it is: purchases, fees, the payment and
  // refunds, each with its count (one currency: the card's).
  const cardStats = card ? cardStatementStats(transactions) : null
  const cardCurrency = cardStats?.currencies.length === 1 ? cardStats.currencies[0] : 'SEK'
  const cardStatRow: ImportStat[] | null = cardStats
    ? [
        {
          key: 'period',
          label: t('import_card_period'),
          value: t('import_card_period_value', { from: date_from || '-', to: date_to || '-' }),
          plain: true,
        },
        ...([
          ['purchases', cardStats.purchases],
          ['fees', cardStats.fees],
          ['payments', cardStats.payments],
          ['refunds', cardStats.refunds],
        ] as const)
          .filter(([key, group]) => key === 'purchases' || group.count > 0)
          .map(([key, group]) => ({
            key,
            label: t(`import_card_${key}`, { count: group.count }),
            value: formatCurrency(group.total, cardCurrency),
          })),
      ]
    : null

  return (
    <div className="space-y-6">
      {card && (
        <div className="flex items-start justify-between gap-4 border-b-hairline pb-4">
          <div className="min-w-0">
            <label htmlFor="card-sign-switch" className="block text-[13px] font-medium">
              {t('import_card_sign_label')}
            </label>
            <div className="text-xs text-muted-foreground">
              {t('import_card_sign_hint', { card: card.name, ledger: card.ledger_account })}
            </div>
          </div>
          <Switch
            id="card-sign-switch"
            checked={cardSignsFlipped}
            onCheckedChange={(checked) => onCardSignsFlippedChange?.(checked)}
          />
        </div>
      )}

      {/* Summary: flat label/number pairs, no boxed tiles */}
      <ImportStatRow
        stats={cardStatRow ?? [
          {
            key: 'rows',
            label: t('bank_file_preview_transactions'),
            value: stats.parsed_rows,
            note: stats.skipped_rows > 0 ? t('bank_file_preview_skipped', { count: stats.skipped_rows }) : undefined,
          },
          {
            key: 'period',
            label: t('bank_file_preview_period'),
            value: t('bank_file_preview_range', { from: date_from || '-', to: date_to || '-' }),
            plain: true,
          },
          {
            key: 'income',
            label: t('bank_file_preview_income'),
            // Money in reads green, as on the bank rows page; money out stays in the ink.
            value: (
              <div className="space-y-1 text-success">
                {totalsRows.map((row) => (
                  <p key={row.currency}>{formatCurrency(row.total_income, row.currency)}</p>
                ))}
              </div>
            ),
          },
          {
            key: 'expenses',
            label: t('bank_file_preview_expenses'),
            value: (
              <div className="space-y-1">
                {totalsRows.map((row) => (
                  <p key={row.currency}>{formatCurrency(row.total_expenses, row.currency)}</p>
                ))}
              </div>
            ),
          },
        ]}
      />

      {/* Duplicate rows (ingest skips them) and rows the parser could not
          read: one folded list, nothing boxed. */}
      <ImportNotices
        notices={[
          ...(duplicateCount > 0
            ? [makeNotice('bank_duplicate_rows', 'notice', { count: duplicateCount })]
            : []),
          ...noticesFromParseIssues(warnings),
        ]}
      />

      {/* Transaction preview table */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('bank_file_preview_transactions')}</CardTitle>
          <CardDescription>
            {showAll || transactions.length <= PREVIEW_ROWS
              ? t('bank_preview_all_rows', { count: transactions.length })
              : t('bank_preview_first_rows', { count: PREVIEW_ROWS })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="max-h-96 overflow-x-auto overflow-y-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-28">{card ? t('import_card_purchase_date') : t('bank_file_map_date')}</TableHead>
                  <TableHead>{t('bank_file_map_description')}</TableHead>
                  <TableHead className="text-right w-32">{t('bank_file_map_amount')}</TableHead>
                  {hasBalance && (
                    <TableHead className="text-right w-32">{t('bank_file_map_balance')}</TableHead>
                  )}
                  {hasReference && (
                    <TableHead className="w-32 whitespace-nowrap">{t('bank_file_preview_reference')}</TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((tx, i) => (
                  <TableRow key={i}>
                    <TableCell className="whitespace-nowrap font-mono text-sm">{tx.date}</TableCell>
                    <TableCell className="text-sm">
                      {tx.description}
                      {duplicateRowSet.has(i) && (
                        <Badge variant="secondary" className="ml-2">
                          {t('import_duplicate_row_badge')}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell
                      className={cn('text-right font-mono text-sm', tx.amount > 0 && 'text-success')}
                    >
                      {formatRowAmount(tx.amount, tx.currency || 'SEK')}
                    </TableCell>
                    {hasBalance && (
                      <TableCell className="text-right font-mono text-sm text-muted-foreground">
                        {tx.balance != null ? formatRowAmount(tx.balance, tx.currency || 'SEK') : '-'}
                      </TableCell>
                    )}
                    {hasReference && (
                      <TableCell className="whitespace-nowrap font-mono text-sm text-muted-foreground">
                        {tx.reference ? tx.reference : '-'}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {transactions.length > PREVIEW_ROWS && (
            <div className="mt-2 flex flex-wrap items-center justify-center gap-2 text-sm text-muted-foreground">
              <span>{t('bank_preview_showing', { shown: shown.length, total: transactions.length })}</span>
              <Button variant="ghost" onClick={() => setShowAll((v) => !v)}>
                {showAll
                  ? t('bank_preview_show_first', { count: PREVIEW_ROWS })
                  : t('bank_preview_show_all', { count: transactions.length })}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Error blocking continuation */}
      {hasIssues && (
        <Card>
          <CardContent>
            <div className="flex gap-3">
              <ExclamationTriangleIcon className="h-5 w-5 text-destructive flex-shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-2">
                <p className="font-medium text-destructive">{t('bank_file_preview_blocking_errors')}</p>
                <div className="max-h-32 space-y-1 overflow-y-auto">
                  {errors.map((issue, i) => (
                    <p key={i} className="text-xs text-muted-foreground">
                      {t('bank_file_preview_row_issue', { row: issue.row, message: issue.message })}
                    </p>
                  ))}
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Navigation */}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-between">
        <Button variant="outline" onClick={onBack}>
          <ArrowLeftIcon className="h-4 w-4" />
          {t('bank_file_map_back')}
        </Button>
        <Button onClick={onContinue} disabled={hasIssues || transactions.length === 0}>
          {t('bank_file_map_continue')}
          <ArrowRightIcon className="h-4 w-4" />
        </Button>
      </div>
    </div>
  )
}

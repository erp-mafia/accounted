'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  ArrowRightIcon,
  ArrowUturnLeftIcon,
  CheckCircleIcon,
  XCircleIcon,
} from '@/components/icons'
import type { IngestResult } from '@/types'

interface BankFileResultStepProps {
  result: IngestResult
  onNewImport: () => void
  /** Where "Visa transaktioner" goes: a card import opens the card's rows. */
  transactionsHref?: string
  /** The company card imported to, when it was one. */
  card?: { name: string } | null
}

export default function BankFileResultStep({
  result,
  onNewImport,
  transactionsHref = '/transactions',
  card,
}: BankFileResultStepProps) {
  const t = useTranslations('transactions')
  const isSuccess = result.imported > 0 || result.duplicates > 0

  return (
    <div className="space-y-6">
      {/* Status header */}
      <Card className={isSuccess ? 'border-border' : 'border-destructive/50'}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {isSuccess ? (
              <>
                <CheckCircleIcon className="h-5 w-5 text-success" />
                {t('bank_file_result_done')}
              </>
            ) : (
              <>
                <XCircleIcon className="h-5 w-5 text-destructive" />
                {t('bank_file_result_failed')}
              </>
            )}
          </CardTitle>
          <CardDescription>
            {isSuccess
              ? t('bank_file_result_imported', { count: result.imported })
              : t('bank_file_result_errors', { count: result.errors })}
          </CardDescription>
          {/* Close the silent-dedup loop: without this line, skipped rows just
              look like they vanished (fewer imported than parsed, no
              explanation). */}
          {result.duplicates > 0 && (
            <CardDescription>
              {t('import_duplicate_result', { count: result.duplicates })}
            </CardDescription>
          )}
        </CardHeader>
        {!isSuccess && result.first_error && (
          <CardContent>
            <div className="bg-destructive/8 rounded-lg p-3 text-sm">
              <p className="font-medium text-destructive">{t('bank_file_result_database_error')}</p>
              <p className="mt-1 font-mono text-xs text-muted-foreground break-all">
                {result.first_error.message}
                {result.first_error.details ? `: ${result.first_error.details}` : ''}
                {result.first_error.code ? ` (${result.first_error.code})` : ''}
              </p>
            </div>
          </CardContent>
        )}
      </Card>

      {/* Next steps */}
      {isSuccess && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('bank_file_result_next_steps')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-6 h-6 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-sm font-medium flex-shrink-0">
                1
              </div>
              <div>
                <p className="font-medium">{t('bank_file_result_review_unbooked')}</p>
                <p className="text-sm text-muted-foreground">
                  {result.imported - result.auto_categorized > 0
                    ? t('bank_file_result_to_book', { count: result.imported - result.auto_categorized })
                    : t('bank_file_result_all_booked')}
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <div className="w-6 h-6 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-sm font-medium flex-shrink-0">
                2
              </div>
              <div>
                <p className="font-medium">{t('bank_file_result_confirm_matches')}</p>
                <p className="text-sm text-muted-foreground">
                  {result.auto_matched_invoices > 0
                    ? t('bank_file_result_matched', { count: result.auto_matched_invoices })
                    : t('bank_file_result_no_matches')}
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <div className="w-6 h-6 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-sm font-medium flex-shrink-0">
                3
              </div>
              <div>
                <p className="font-medium">{t('bank_file_result_more_statements')}</p>
                <p className="text-sm text-muted-foreground">
                  {t('bank_file_result_more_statements_hint')}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Actions */}
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-between">
        <Button variant="outline" onClick={onNewImport}>
          <ArrowUturnLeftIcon className="h-4 w-4" />
          {t('bank_file_result_new_import')}
        </Button>
        {isSuccess && (
          <Button asChild>
            <Link href={transactionsHref}>
              {card ? t('import_card_book_purchases') : t('bank_file_result_show_transactions')}
              <ArrowRightIcon className="ml-2 h-4 w-4" />
            </Link>
          </Button>
        )}
      </div>
    </div>
  )
}

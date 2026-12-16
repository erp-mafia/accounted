'use client'

import { useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import type { SkattekontoBatchRowResult } from '@/types/skatteverket'

/**
 * How a bulk skattekonto booking answers, the same on Bankrader and the
 * skattekonto page: one aggregate toast, and the short reason per refusal.
 */
export function useSkattekontoBulkOutcome() {
  const t = useTranslations('transactions')
  const { toast } = useToast()

  /** The refusal in a few words; null for a code that has none of its own. */
  function refusalReason(code: SkattekontoBatchRowResult['error_code']): string | null {
    switch (code) {
      case 'PERIOD_LOCKED':
        return t('skv_err_period_locked')
      case 'NO_COUNTER_ACCOUNT':
        return t('skv_err_no_counter_account')
      case 'ALREADY_BOOKED':
        return t('skv_err_already_booked')
      case 'NOT_SETTLED':
        return t('skv_err_not_settled')
      case 'COMMIT_FAILED':
        return t('skv_err_commit_failed')
      case 'LEDGER_TWIN_EXISTS':
        return t('skv_err_ledger_twin')
      case 'LEDGER_COVER_EXISTS':
        return t('skv_err_ledger_cover')
      case 'LEDGER_DIRECT_EXISTS':
        return t('skv_err_ledger_direct')
      default:
        return null
    }
  }

  function toastOutcome(results: readonly SkattekontoBatchRowResult[]) {
    const succeeded = results.filter((r) => r.ok).length
    const failures = results.filter((r) => !r.ok)
    if (failures.length === 0) {
      toast({
        title: t('skv_bulk_done_title'),
        description: t('skv_bulk_done_description', { count: succeeded }),
      })
      return
    }
    const codeCounts = new Map<NonNullable<SkattekontoBatchRowResult['error_code']>, number>()
    for (const f of failures) {
      const code = f.error_code ?? 'UNKNOWN'
      codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1)
    }
    const parts = [t('skv_bulk_partial_ok', { count: succeeded })]
    for (const [code, n] of codeCounts) parts.push(`${n} ${refusalReason(code) ?? t('skv_err_other')}`)
    toast({
      title: t('skv_bulk_partial_title'),
      description: parts.join(', '),
      variant: 'destructive',
    })
  }

  return { refusalReason, toastOutcome }
}

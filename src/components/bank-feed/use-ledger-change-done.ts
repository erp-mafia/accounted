'use client'

import { useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import type { CashAccountLedgerMove } from '@/lib/cash-accounts/ledger-change-client'
import { forgetLedgerSuggestions, relinkBankTransactions } from '@/lib/cash-accounts/ledger-suggestion-client'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'

/**
 * What follows a saved ledger-account change, for every dialog that makes it.
 * The rows and every account chooser read cash accounts and the chart from
 * the session cache, and the suggestions may no longer hold. Bank rows the
 * books already hold as verifikat on the new account get linked to them, as
 * when a suggestion is applied: in the background, the change itself is done.
 */
export function useLedgerChangeDone(): (moves: readonly CashAccountLedgerMove[]) => Promise<void> {
  const t = useTranslations('bank_ledger_suggestion')
  const { toast } = useToast()
  return async (moves) => {
    void invalidateReferenceData(['ref:cash-accounts', 'ref:accounts'])
    forgetLedgerSuggestions()
    const relinked = await relinkBankTransactions(moves.map((move) => move.to_ledger))
    toast({
      title: t('applied_title'),
      description: relinked
        ? t('applied_description', { linked: relinked.linked, suggested: relinked.suggested })
        : t('applied_matching_failed'),
    })
  }
}

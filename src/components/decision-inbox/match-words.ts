'use client'

import { useTranslations } from 'next-intl'
import type { ToBookSuggestion } from '@/lib/bookkeeping/to-book'

/**
 * The words for the match the product has for a bank row, shared by the
 * list's row and the bank row's stage, so the row says what its button does.
 */

/** The match the product already has for a bank row, in Att bokföra's words. */
export function useSuggestionLabel(): (suggestion: ToBookSuggestion) => string {
  const tList = useTranslations('to_book_list')
  return (suggestion) => {
    switch (suggestion.kind) {
      case 'invoice':
        return suggestion.number ? tList('suggestion_invoice', { number: suggestion.number }) : tList('suggestion_invoice_unnumbered')
      case 'supplier_invoice':
        return suggestion.number
          ? tList('suggestion_supplier_invoice', { number: suggestion.number })
          : tList('suggestion_supplier_invoice_unnumbered')
      case 'rot_rut':
        return tList('suggestion_rot_rut')
      case 'expense_payout':
        return suggestion.name ? tList('suggestion_expense_payout', { name: suggestion.name }) : tList('suggestion_expense_payout_unnamed')
      case 'salary':
        return tList('suggestion_salary', { period: suggestion.period })
      case 'salary_to_book':
        return tList('suggestion_salary_to_book', { period: suggestion.period })
      case 'voucher':
        return tList('suggestion_voucher', { voucher: suggestion.voucher })
      case 'ledger':
        return tList('suggestion_ledger')
    }
  }
}

/** A label of the list inside a sentence: "Faktura 1042" reads "faktura 1042", "ROT/RUT-utbetalning" stays. */
export function inSentence(label: string): string {
  return label.length > 1 && label[1] === label[1].toLowerCase() ? label[0].toLowerCase() + label.slice(1) : label
}

/** The match named inside a sentence ("Koppla till {what}"): a verifikat by its number, anything else as the list names it. */
export function useMatchWhat(): (suggestion: ToBookSuggestion | null) => string {
  const t = useTranslations('decision_inbox')
  const suggestionLabel = useSuggestionLabel()
  return (suggestion) =>
    !suggestion || suggestion.kind === 'ledger' ? t('a_voucher') : suggestion.kind === 'voucher' ? suggestion.voucher : inSentence(suggestionLabel(suggestion))
}

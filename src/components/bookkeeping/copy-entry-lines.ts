/**
 * The lines a Kopiera copy of a verifikat starts from: the source's own lines
 * in their posted order. Pure, so the booking page and its test share it.
 */

import type { FormLine } from '@/components/bookkeeping/JournalEntryForm'
import { formatAmountInput } from '@/lib/money'
import type { JournalEntryLine } from '@/types'

type SourceLine = Pick<
  JournalEntryLine,
  'account_number' | 'debit_amount' | 'credit_amount' | 'line_description' | 'sort_order' | 'dimensions'
>

export function copyEntryLines(sourceLines: SourceLine[]): FormLine[] {
  return sourceLines
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((l) => {
      const debit = Number(l.debit_amount) || 0
      const credit = Number(l.credit_amount) || 0
      return {
        account_number: l.account_number,
        debit_amount: debit > 0 ? formatAmountInput(debit, '.') : '',
        credit_amount: credit > 0 ? formatAmountInput(credit, '.') : '',
        line_description: l.line_description || '',
        // Kostnadsställe and projekt follow the line, as when a draft is edited.
        ...(l.dimensions && Object.keys(l.dimensions).length > 0
          ? { dimensions: { ...l.dimensions } }
          : {}),
      }
    })
}

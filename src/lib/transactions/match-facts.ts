import type { Transaction } from '@/types'

/**
 * What a bank row says about the other party, for the match dialog's
 * transaction column, so a suggested invoice can be checked against the
 * payment without leaving the dialog: the payee or payer the bank names, the
 * reference the payment carried (an OCR number or a message) and the giro or
 * account the money went to or came from. The bank text itself is the
 * dialog's context line, so a name the text already holds is not repeated.
 */
export interface BankRowFacts {
  counterparty: string | null
  reference: string | null
  account: string | null
}

type FactsRow = Pick<Transaction, 'description' | 'merchant_name' | 'reference' | 'counterparty_account' | 'counterparty_iban'>

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.replace(/\s+/g, ' ').trim()
  return trimmed ? trimmed : null
}

export function bankRowFacts(row: FactsRow): BankRowFacts {
  const text = (clean(row.description) ?? '').toLowerCase()
  const merchant = clean(row.merchant_name)
  return {
    counterparty: merchant && !text.includes(merchant.toLowerCase()) ? merchant : null,
    reference: clean(row.reference),
    account: clean(row.counterparty_account) ?? clean(row.counterparty_iban),
  }
}

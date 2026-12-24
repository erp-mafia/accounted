import type { JournalEntrySourceType } from '@/types'

/**
 * How a verifikat came about (journal_entries.source_type): the one list for
 * code that needs the types at run time, the API's schema and the labels
 * people read. A new type is named in both languages, source_label_<type>.
 */
export const JOURNAL_ENTRY_SOURCE_TYPES = [
  'manual',
  'bank_transaction',
  'invoice_created',
  'invoice_paid',
  'invoice_cash_payment',
  'credit_note',
  'salary_payment',
  'opening_balance',
  'year_end',
  'storno',
  'correction',
  'import',
  'system',
  'tax_account',
  'inbox_item',
  'supplier_invoice_registered',
  'supplier_invoice_paid',
  'supplier_invoice_cash_payment',
  'supplier_invoice_privately_paid',
  'supplier_credit_note',
  'currency_revaluation',
  'reminder_fee',
  'accrual',
  'result_appropriation',
  'rot_rut_payout',
  'vat_settlement',
  'stripe_payout',
  'webshop_order',
  'expense_claim',
  'expense_payout',
  'rot_rut_reclaim',
  'pos_daily_sales',
  'collection_settlement',
  'customer_loss',
  'counterparty_setoff',
  'rot_rut_reclassification',
  'spend_item',
] as const satisfies readonly JournalEntrySourceType[]

/** Entries that never book an invoice, on either ledger. */
export const NOT_AN_INVOICE_SOURCE_TYPES: ReadonlySet<string> = new Set<JournalEntrySourceType>(['year_end', 'storno'])

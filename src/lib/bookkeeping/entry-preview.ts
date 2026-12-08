/**
 * The public preview of a verifikat that a dry run would post: the lines the
 * entry generator builds, before the engine runs. Used by the deferred
 * "Bokför" operations (lib/invoices/book-service.ts,
 * lib/supplier-invoices/book-service.ts), whose dry run and MCP staging
 * preview must show what would be booked without booking it.
 *
 * What the preview does NOT include, stated in `note`: the engine applies the
 * company's account dimension rules (default/fixed values) onto the line bags
 * at commit, and assigns the voucher number atomically in commit_journal_entry.
 *
 * A dry run whose preview is read as the kontering beside the posted lines
 * (lib/supplier-invoices/book-service.ts, shown by booking-lines.ts) asks for
 * `originalAmounts`: a line that will store an amount in another currency
 * then says so, as the posted line does. The other dry runs answer as they
 * always have.
 */
import { withBankLegCurrency } from './bank-booking-context'
import { isLedgerCurrency } from './currency-utils'
import { validateBalance } from './engine'
import { storedLineValues } from './line-balance'
import type { CreateJournalEntryInput } from '@/types'

export interface EntryPreviewLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description: string | null
  /**
   * Only on a preview made with `originalAmounts`, and only on a line that
   * will store more than kronor: its currency and the amount in it, as
   * journal_entry_lines will hold them (storedLineValues). A line in kronor
   * carries neither.
   */
  currency?: string
  amount_in_currency?: number | null
  dimensions?: Record<string, string> | null
}

export interface EntryPreview {
  /** Absent when the stager shows the lines without resolving the period. */
  fiscal_period_id?: string
  entry_date: string
  description: string
  lines: EntryPreviewLine[]
  total_debit: number
  total_credit: number
  balanced: boolean
  note: string
}

export const ENTRY_PREVIEW_NOTE =
  'Lines as the entry generator builds them. At commit the voucher number is assigned and the company\'s account dimension rules may add default dimension values; amounts and accounts do not change.'

/**
 * The period is optional: the lines do not depend on it, and a stager that
 * shows them (one verifikat per skattekonto row) leaves period resolution to
 * the executor, which refuses a row without an open period on its own terms.
 */
export type EntryPreviewInput = Omit<CreateJournalEntryInput, 'fiscal_period_id'> & {
  fiscal_period_id?: string
}

export interface EntryPreviewOptions {
  /** Say each line's currency and the amount in it where the line will store one (EntryPreviewLine.currency). */
  originalAmounts?: boolean
}

/** No account ids: the preview reads the stored amounts, which do not depend on them. */
const NO_ACCOUNT_IDS = new Map<string, string>()

/**
 * The lines as the engine will store them, by its own two steps
 * (createDraftEntry): a foreign bank row's figure onto the line that books it
 * (withBankLegCurrency), then the stored columns (storedLineValues). Same
 * order and count as the input's lines.
 */
function storedLines(input: EntryPreviewInput) {
  return storedLineValues(withBankLegCurrency(input.lines, input.bank_booking_context), NO_ACCOUNT_IDS)
}

/**
 * The currency columns a line will store, or nothing for a line that keeps
 * kronor only: every line of a verifikat in kronor previews exactly as it did
 * before.
 */
function originalAmount(stored: { currency: string; amount_in_currency: number | null }): Pick<EntryPreviewLine, 'currency' | 'amount_in_currency'> {
  if (isLedgerCurrency(stored.currency) && stored.amount_in_currency === null) return {}
  return { currency: stored.currency, amount_in_currency: stored.amount_in_currency }
}

export function toEntryPreview(input: EntryPreviewInput, options: EntryPreviewOptions = {}): EntryPreview {
  const balance = validateBalance(input.lines)
  const stored = options.originalAmounts ? storedLines(input) : null
  return {
    ...(input.fiscal_period_id ? { fiscal_period_id: input.fiscal_period_id } : {}),
    entry_date: input.entry_date,
    description: input.description,
    lines: input.lines.map((line, index) => ({
      account_number: line.account_number,
      debit_amount: line.debit_amount || 0,
      credit_amount: line.credit_amount || 0,
      line_description: line.line_description ?? null,
      ...(stored ? originalAmount(stored[index]) : {}),
      ...(line.dimensions && Object.keys(line.dimensions).length > 0
        ? { dimensions: line.dimensions }
        : {}),
    })),
    total_debit: balance.totalDebit,
    total_credit: balance.totalCredit,
    balanced: balance.valid,
    note: ENTRY_PREVIEW_NOTE,
  }
}

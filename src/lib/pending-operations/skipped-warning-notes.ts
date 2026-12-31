/**
 * The approval card's note for a proposal staged with the caller's word to go
 * past a warning (confirm_*, acknowledge_*, force, allow_deep_chain): the
 * warning in the words of the person who approves, from what the staging dry
 * run answered. Empty when the warning did not apply, whatever flag was sent.
 * Swedish, like every compliance_warning. Pure.
 */
import { CORRECTION_CHAIN_GUARD_DEPTH, MAX_CHAIN_WALK } from '@/lib/core/bookkeeping/correction-chain'
import type { OperationStageExtras } from '@/lib/operations/types'
import { paymentDateAheadRefusal } from '@/lib/salary/payout-date'
import { formatAmount, formatCurrency } from '@/lib/utils'

type Preview = Record<string, unknown>
const note = (text: string): OperationStageExtras => ({ complianceNote: text })
/** Several notes on one card, in the order given. */
export function joinNotes(...extras: OperationStageExtras[]): OperationStageExtras {
  const text = extras.flatMap((extra) => extra.complianceNote ?? []).join(' ')
  return text ? note(text) : {}
}

const listOf = (value: unknown): Preview[] => (Array.isArray(value) ? (value as Preview[]) : [])

/** Invoices of a new betalfil that sit in another active one: both files uploaded pay what each says. */
export function alreadyBatchedNote(preview: Preview): OperationStageExtras {
  const items = listOf(preview.items)
  const twice = items.filter((item) => Array.isArray(item.warnings) && item.warnings.includes('already_batched'))
  if (twice.length === 0) return {}
  const named = twice.slice(0, 3).map((item) => `${String(item.payee_name)} (${formatAmount(Number(item.amount))} kr)`)
  const rest = twice.length > named.length ? ` och ${twice.length - named.length} till` : ''
  return note(
    `${twice.length} av ${items.length} fakturor ligger redan i en annan aktiv betalfil: ${named.join(', ')}${rest}. ` +
      'Laddas båda filerna upp i banken betalas beloppen i båda.',
  )
}

/** A salary run marked paid before its payment date. Worded to hold also when it is approved later. */
export function salaryPaidAheadNote(run: { payment_date?: string | null; total_net?: number | null }): OperationStageExtras {
  const ahead = paymentDateAheadRefusal(run, false)
  if (!ahead) return {}
  return note(
    `Utbetalningsdagen är ${ahead.details.payment_date}, men lönen räknas som utbetald när du godkänner. ` +
      'Godkänn före den dagen bara om lönerna redan är utbetalda eller om betalningen ligger klar i banken.',
  )
}

/** A sign-off with a difference nobody has explained, or no balance to compare with. */
export function forcedSignoffNote(preview: Preview, reason: string | null | undefined): OperationStageExtras {
  if (preview.forced !== true) return {}
  const difference = typeof preview.unexplained_difference === 'number' ? preview.unexplained_difference : null
  const said = reason?.trim() ? ` Angiven förklaring: ${reason.trim()}` : ''
  return note(
    (difference
      ? `Kontot markeras som avstämt trots en oförklarad skillnad på ${typeof preview.currency === 'string' ? formatCurrency(difference, preview.currency) : formatAmount(difference)}.`
      : 'Kontot markeras som avstämt trots att saldot inte kunde jämföras.') + said,
  )
}

/** A rättelse stacked on a chain the guard stops at (correction-chain.ts). */
export function deepChainNote(chain: { depth: number; rootVoucher?: string | null }): OperationStageExtras {
  if (!(chain.depth >= CORRECTION_CHAIN_GUARD_DEPTH)) return {}
  return note(
    `Verifikatet är redan rättat i ${chain.depth >= MAX_CHAIN_WALK ? 'minst ' : ''}${chain.depth} led${chain.rootVoucher ? ` (från verifikat ${chain.rootVoucher})` : ''}. ` +
      'Varningen för det hoppas över. En enda rättelse av hela kedjan är oftast rätt.',
  )
}

/** A SIE file of another organisation number than the company's. No number is written out: a sole trader's is a personnummer. */
export const OTHER_COMPANY_SIE_NOTE =
  'SIE-filen har ett annat organisationsnummer än det här företaget. Godkänn bara om filen hör hit.'

/** An expense linked to a verifikat without a line of its amount. */
export function spendAmountDiffersNote(preview: Preview): OperationStageExtras {
  if (preview.amount_matches !== false) return {}
  return note(
    `Ingen rad på verifikatet har utgiftens belopp (${formatAmount(Number(preview.amount))} ${String(preview.currency ?? '')}). ` +
      'Godkänn bara om verifikatet ändå bokför utgiften.',
  )
}

/** An expense flagged for review, booked on the caller's word that a person looked. */
export function spendReviewedNote(preview: Preview): OperationStageExtras {
  if (listOf(preview.acknowledged_reasons).length === 0) return {}
  return note('Utgiften är markerad för granskning, och den bokförs ändå. Se anledningen i Kortköp innan du godkänner.')
}

/** A till day the provider reported issues on. */
export function posIssuesNote(preview: Preview): OperationStageExtras {
  if (listOf(preview.acknowledged_issues).length === 0) return {}
  return note('Kassasystemet har anmärkningar på dagen, och den bokförs ändå. Läs dagsrapporten innan du godkänner.')
}

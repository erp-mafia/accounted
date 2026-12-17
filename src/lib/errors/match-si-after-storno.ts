/**
 * The sentences for a supplier match that stopped after it had reversed the
 * bank row's own categorization (lib/invoices/book-supplier-bank-match.ts):
 *
 *   MATCH_SI_PAYMENT_FAILED_AFTER_STORNO  the payment did not book; the same
 *                                         match again completes it
 *   MATCH_SI_ROW_TAKEN_AFTER_STORNO       another booking took the row
 *                                         between the two
 *
 * Each names the reversed verifikat, a registration booked first, a payment
 * verifikat that could not be cancelled, and what stopped the payment. Worded
 * by the server alone (buildResponse), so no page carries these texts.
 */
interface AfterStornoDetails {
  reversed_voucher?: unknown
  registration_journal_entry_id?: unknown
  standing_payment_journal_entry_id?: unknown
  row_released?: unknown
  cause?: { code?: unknown; message_sv?: unknown; message_en?: unknown }
}

/** The invoice holds the payment already: matching the row again cannot help. */
const INVOICE_PAID_CODES = new Set(['MATCH_SI_NOT_OPEN', 'MATCH_SI_DUPLICATE_PAYMENT'])

export function matchSiAfterStornoMessages(code: string, details: unknown): { message_sv: string; message_en: string } | null {
  const taken = code === 'MATCH_SI_ROW_TAKEN_AFTER_STORNO'
  if (!taken && code !== 'MATCH_SI_PAYMENT_FAILED_AFTER_STORNO') return null
  const d = details as AfterStornoDetails | null | undefined
  if (!d?.cause) return null
  const voucher = typeof d.reversed_voucher === 'string' && d.reversed_voucher ? d.reversed_voucher : null
  const sv = [
    `${voucher ? `Verifikat ${voucher} är återfört (storno)` : 'Transaktionens tidigare bokföring är återförd (storno)'}, men betalningen bokfördes inte.`,
  ]
  const en = [
    `${voucher ? `Verifikat ${voucher} is reversed (storno)` : "The transaction's earlier booking is reversed (storno)"}, but the payment was not booked.`,
  ]
  if (typeof d.registration_journal_entry_id === 'string') {
    sv.push('Fakturan bokfördes innan dess och den verifikationen står kvar.')
    en.push('The invoice was booked before that, and that verifikat stands.')
  }
  if (taken) {
    sv.push('Transaktionen bokfördes samtidigt på annat håll. Ladda om sidan och se vad den är bokförd på.')
    en.push('Another booking took the transaction at the same time. Read the transaction again to see what books it.')
  }
  // A cause whose own sentence says that nothing was saved is not repeated.
  const causeCode = typeof d.cause.code === 'string' ? d.cause.code : ''
  if (!taken && causeCode !== 'MATCH_SI_JE_FAILED' && typeof d.cause.message_sv === 'string' && typeof d.cause.message_en === 'string') {
    sv.push(d.cause.message_sv)
    en.push(d.cause.message_en)
  }
  if (typeof d.standing_payment_journal_entry_id === 'string') {
    sv.push('Ett betalningsverifikat hann bokföras och kunde inte makuleras: återför det (storno) innan du matchar igen.')
    en.push('A payment verifikat was posted and could not be cancelled: reverse it (storno) before matching again.')
  }
  if (d.row_released === false) {
    sv.push('Transaktionen är fortfarande kopplad till fakturan. Ladda om sidan och se vad som står kvar.')
    en.push('The transaction is still linked to the invoice. Read both again to see what stands.')
  } else if (!taken && typeof d.standing_payment_journal_entry_id !== 'string') {
    const paid = INVOICE_PAID_CODES.has(causeCode)
    sv.push(paid ? 'Transaktionen är nu obokförd.' : 'Transaktionen är nu obokförd: matcha den igen, eller bokför den på annat sätt.')
    en.push(paid ? 'The transaction is now unbooked.' : 'The transaction is now unbooked: match it again, or book it another way.')
  }
  return { message_sv: sv.join(' '), message_en: en.join(' ') }
}

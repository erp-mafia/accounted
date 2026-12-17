/**
 * The payee check at registration (lib/payments/payee-alerts.ts): what a new
 * supplier invoice states, compared with the supplier card before any create
 * path touches the card. Its own module because it validates the document's
 * details with the supplier backfill's rules, which the client-reachable
 * worklist must not import.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { statedPayeeColumns, type StatedPayeeColumns, type SupplierPaymentDetails } from './payment-details'
import { CARD_PAYEE_COLUMNS, loadPaidSuppliers } from './payee-alerts'
import { classifyPayeeChange, payeeAlertFor, statedPayeeKey, type CardPayeeSource, type PayeeAlert } from './payee-change'

export interface RegisteredPayeeAssessment {
  /** The supplier_invoices.payee_* columns: what the document states, validated. */
  stated: StatedPayeeColumns
  /** Set when the invoice alerts; the caller then leaves the supplier card alone. */
  alert: PayeeAlert | null
  /** Whether the card may take the document's details the card lacks (the backfill). */
  backfill: boolean
  /** The account the document states and the card's payment account, as payee keys (./payee-change.ts); null when none. */
  statedKey: string | null
  cardKey: string | null
}

/**
 * What a new invoice states, compared with the supplier card BEFORE the
 * card is touched. A decision already on file for the account does not
 * reopen the backfill: a person who confirmed an account without putting it
 * on the card chose to keep the card as it is.
 */
export async function assessRegisteredPayee(
  supabase: SupabaseClient,
  companyId: string,
  supplierId: string,
  details: SupplierPaymentDetails | null | undefined,
): Promise<RegisteredPayeeAssessment> {
  const stated = statedPayeeColumns(details)
  const statedKey = statedPayeeKey(stated)
  if (!statedKey) return { stated, alert: null, backfill: true, statedKey: null, cardKey: null }
  const { data: card, error } = await supabase
    .from('suppliers')
    .select(CARD_PAYEE_COLUMNS)
    .eq('id', supplierId)
    .eq('company_id', companyId)
    .maybeSingle()
  // Never stops a registration: the payment paths compare the invoice with
  // the card again before any money moves. The card then has to be as it was:
  // an account filled in from this invoice would compare as the card's own.
  if (error) return { stated, alert: null, backfill: false, statedKey, cardKey: null }
  if (!card) return { stated, alert: null, backfill: true, statedKey, cardKey: null }
  const change = classifyPayeeChange({ invoice: stated, card: card as CardPayeeSource })
  const keys = { statedKey: change.statedKey, cardKey: change.cardKey }
  if (change.kind !== 'changed' && change.kind !== 'new_supplier_account') return { stated, alert: null, backfill: true, ...keys }
  let paid = false
  if (change.kind === 'new_supplier_account') {
    try {
      paid = (await loadPaidSuppliers(supabase, companyId, [supplierId], new Set())).has(supplierId)
    } catch {
      // Whether the supplier was paid before is not known: the card stays as it is, as above.
      return { stated, alert: null, backfill: false, ...keys }
    }
  }
  const alert = payeeAlertFor(change.kind, paid)
  return { stated, alert, backfill: alert === null, ...keys }
}

/** The warning a registration that alerts carries, for the person booking the invoice. */
export function payeeAlertWarning(alert: PayeeAlert): { code: string; message_sv: string; message_en: string } {
  return alert === 'changed'
    ? {
        code: 'SUPPLIER_PAYEE_CHANGED',
        message_sv:
          'Fakturan anger andra bankuppgifter än leverantörskortet. Betalningen är spärrad tills någon har godkänt de nya uppgifterna under Att göra.',
        message_en:
          'The invoice states different bank details than the supplier card. Payment is held until someone approves the new details under Att göra.',
      }
    : {
        code: 'SUPPLIER_PAYEE_NEW',
        message_sv:
          'Fakturan anger bankuppgifter för en leverantör ni redan har betalat utan sådana på kortet. Betalningen är spärrad tills någon har godkänt dem under Att göra.',
        message_en:
          'The invoice states bank details for a supplier you have paid before without any on its card. Payment is held until someone approves them under Att göra.',
      }
}

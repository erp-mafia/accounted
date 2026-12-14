import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * What crediting an invoice means for its begäran om utbetalning (rot, rut,
 * grön teknik), told to the user at the credit: in the credit editor before
 * it is made, in the v1 credit response and at the agent's credit.
 *
 * Skatteverket's decision rests on what the buyer paid. When the utförare
 * pays back an amount a payout was decided on, the law asks for word:
 *   - lag (2009:194) 13 § andra stycket: "Om utföraren till köparen betalar
 *     tillbaka ett belopp, som tidigare har legat till grund för beslut om
 *     utbetalning av ett belopp från Skatteverket, ska utföraren snarast
 *     underrätta Skatteverket om denna återbetalning."
 *   - lag (2020:1066) 12 § andra stycket, the same for grön teknik.
 *   - "Så fungerar rotavdraget" (Skatteverket, and the same on the rut page):
 *     "Om rotavdraget ska betalas tillbaka under samma år som kunden betalade
 *     dig för arbetet är det du som utförare som gör återbetalningen. Det gör
 *     du enklast genom att skicka in blanketten Återbetalning, Preliminär
 *     skattereduktion för husarbete." The form's own page names it
 *     "Återbetalning - Installation av grön teknik, rot- eller rutarbete"
 *     (SKV 4533), for the utförare who "har fått ett för högt belopp utbetalt".
 *
 * A begäran Skatteverket has not decided is not covered by that text. One
 * marked as uploaded gets the fact and Skatteverket's channel for it, from
 * the same pages under "Rätta och komplettera": "Du kan skicka in rättelser
 * och kompletteringar via sidan Ställ en fråga eller lämna ett svar. ... Ange
 * alltid ditt organisationsnummer och dina kontaktuppgifter samt kundens
 * personnummer." One whose file is not marked as uploaded can still be
 * cancelled in Accounted (Avbryt on the rot/rut page).
 * A rejected or cancelled begäran, and a partly paid one that refused this
 * invoice, ask nothing.
 */

export type CreditDeductionState = 'decided' | 'submitted' | 'generated'

export interface CreditDeductionNotice {
  code: 'ROT_RUT_PAYOUT_DECIDED' | 'ROT_RUT_PAYOUT_SUBMITTED' | 'ROT_RUT_PAYOUT_NOT_UPLOADED'
  message: string
}

/** One begäran item that carries the invoice. */
export interface CreditDeductionItem {
  /** The begäran's status (rot_rut_payout_requests.status). */
  status: string
  /** Godkänt belopp for this invoice from the beslut; null until recorded. */
  decided_amount: number | string | null
}

/**
 * A beslut that paid out on this invoice: a begäran paid in full paid every
 * invoice in it; a partly paid one paid the item's godkänt belopp, so an item
 * it set to 0 was refused. An item without a recorded amount counts as paid,
 * because the beslut may have paid it.
 */
function paidOut(item: CreditDeductionItem): boolean {
  if (item.status === 'paid') return true
  if (item.status !== 'partially_paid') return false
  return item.decided_amount == null || Number(item.decided_amount) > 0
}

/** The state the credit meets, from the begäran items that carry the invoice. */
export function creditDeductionState(items: readonly CreditDeductionItem[]): CreditDeductionState | null {
  if (items.some(paidOut)) return 'decided'
  if (items.some((item) => item.status === 'submitted')) return 'submitted'
  if (items.some((item) => item.status === 'generated')) return 'generated'
  return null
}

const MESSAGES: Record<CreditDeductionState, CreditDeductionNotice> = {
  decided: {
    code: 'ROT_RUT_PAYOUT_DECIDED',
    message:
      'Skatteverket har beslutat om utbetalning av skattereduktion för fakturan. Betalar du tillbaka ett belopp till köparen som legat till grund för beslutet ska du snarast underrätta Skatteverket om återbetalningen (lag 2009:194 13 §, för grön teknik lag 2020:1066 12 §). Ska avdraget betalas tillbaka samma år som köparen betalade dig gör du som utförare återbetalningen, enklast med blanketten Återbetalning: Installation av grön teknik, rot- eller rutarbete (SKV 4533).',
  },
  submitted: {
    code: 'ROT_RUT_PAYOUT_SUBMITTED',
    message:
      'Fakturan ingår i en begäran om utbetalning som är markerad som uppladdad till Skatteverket men inte beslutad. Krediteringen ändrar inte begäran: Skatteverket tar emot rättelser via sidan Ställ en fråga eller lämna ett svar, med organisationsnummer, kontaktuppgifter och kundens personnummer.',
  },
  generated: {
    code: 'ROT_RUT_PAYOUT_NOT_UPLOADED',
    message:
      'Fakturan ingår i en begäran om utbetalning vars fil inte är markerad som uppladdad till Skatteverket. Krediteringen ändrar inte filen: under Skattereduktion hos Skatteverket kan du avbryta begäran innan filen laddas upp.',
  },
}

export function creditDeductionNotice(state: CreditDeductionState | null): CreditDeductionNotice | null {
  return state ? MESSAGES[state] : null
}

/**
 * The state of the begäran items that carry `invoiceId`; null when none does
 * or when the read fails (the notice is advice and never stops a credit).
 */
export async function readCreditDeductionState(
  // The browser client (no auth) in the credit editor, a server client elsewhere.
  supabase: Pick<SupabaseClient, 'from'>,
  companyId: string,
  invoiceId: string,
): Promise<CreditDeductionState | null> {
  const { data, error } = await supabase
    .from('rot_rut_payout_request_items')
    .select('decided_amount, request:rot_rut_payout_requests!inner(status, company_id)')
    .eq('invoice_id', invoiceId)
    .eq('request.company_id', companyId)
  if (error || !data) return null
  type Row = {
    decided_amount: number | string | null
    request: { status: string } | Array<{ status: string }> | null
  }
  const items = (data as unknown as Row[]).flatMap((row) => {
    const requests = Array.isArray(row.request) ? row.request : row.request ? [row.request] : []
    return requests.map((request) => ({ status: request.status, decided_amount: row.decided_amount }))
  })
  return creditDeductionState(items)
}

/** The notice for crediting `invoiceId`, or null (readCreditDeductionState). */
export async function readCreditDeductionNotice(
  supabase: Pick<SupabaseClient, 'from'>,
  companyId: string,
  invoiceId: string,
): Promise<CreditDeductionNotice | null> {
  return creditDeductionNotice(await readCreditDeductionState(supabase, companyId, invoiceId))
}

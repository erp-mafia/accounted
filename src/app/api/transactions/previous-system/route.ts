/**
 * /api/transactions/previous-system (crm#1954)
 *
 * Bank rows dated on or before the last day the company's SIE import covers,
 * which the previous system already booked: a row it booked split (one
 * payment for several invoices, a card settlement, bank fees) has no single
 * imported bank line for the relink to pair it with, so it stays among the
 * rows to book. The rule and the selection live in
 * lib/transactions/previous-system-rows.ts.
 *
 * GET answers how many there are, for the attention line on Transaktioner,
 * and which, for a list that gathers them into one row (Inkorg).
 * POST marks them with the ignore flag, given the cut-off the person saw: a
 * cut-off that has moved since (an import undone or replaced) writes nothing
 * and answers 409, as does a mark while the bank sweep after an import is
 * still pairing rows with the imported verifikat.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isoDateSchema } from '@/lib/invariants/zod'
import { findPreviousSystemRows, markPreviousSystemRows } from '@/lib/transactions/previous-system-rows'

const MarkPreviousSystemRowsSchema = z.object({
  /** The cut-off the attention line named: the day the person confirmed. */
  cutoff: isoDateSchema,
  /** Only this bank account's rows (the account the page is narrowed to). */
  cash_account_id: z.uuid().optional(),
})

export const GET = withRouteContext('transaction.previous_system_rows', async (request, { supabase, companyId }) => {
  const account = new URL(request.url).searchParams.get('cash_account_id')
  const cashAccountId = account && z.uuid().safeParse(account).success ? account : undefined
  const found = await findPreviousSystemRows(supabase, companyId, { cashAccountId })
  return NextResponse.json({
    data: {
      cutoff: found.cutoff,
      count: found.ids.length,
      // The rows themselves, so a list can gather them into one line of its own (Inkorg).
      transaction_ids: found.ids,
      first_date: found.first_date,
      last_date: found.last_date,
      sums: found.sums,
      accounts: found.accounts,
    },
  })
})

export const POST = withRouteContext(
  'transaction.previous_system_rows_mark',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, MarkPreviousSystemRowsSchema)
    if (!validation.success) return validation.response

    const outcome = await markPreviousSystemRows(supabase, companyId, validation.data.cutoff, {
      cashAccountId: validation.data.cash_account_id,
      userId: user.id,
    })
    if (!outcome.ok) {
      return errorResponseFromCode('CONFLICT', log, {
        requestId,
        details: { reason: outcome.reason, cutoff: outcome.cutoff },
        ...(outcome.reason === 'no_import'
          ? {
              messageSv: 'Det finns ingen slutförd SIE-import längre. Ladda om sidan.',
              messageEn: 'There is no completed SIE import any more. Reload the page.',
            }
          : outcome.reason === 'relink_pending'
          ? {
              messageSv: 'Bankraderna kopplas just nu till verifikaten från importen. Vänta en minut och ladda om sidan.',
              messageEn: 'The bank rows are being paired with the imported verifikat right now. Wait a minute and reload the page.',
            }
          : {
              messageSv: 'Importen har ändrats sedan sidan laddades. Ladda om sidan och försök igen.',
              messageEn: 'The import has changed since the page loaded. Reload the page and try again.',
            }),
      })
    }

    log.info('bank rows marked as booked in the previous system', {
      cutoff: outcome.cutoff,
      count: outcome.transaction_ids.length,
      linked: outcome.linked,
      suggested: outcome.suggested,
    })
    return NextResponse.json({
      data: { cutoff: outcome.cutoff, transaction_ids: outcome.transaction_ids, linked: outcome.linked, suggested: outcome.suggested },
    })
  },
  { requireWrite: true },
)

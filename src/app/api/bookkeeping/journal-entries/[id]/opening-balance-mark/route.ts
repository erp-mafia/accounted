import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { isUuid } from '@/lib/invariants/uuid'

/**
 * DELETE /api/bookkeeping/journal-entries/[id]/opening-balance-mark
 *
 * Take the opening balance mark off a verifikat that is not the year's whole
 * IB (#5524): it counts as an ordinary verifikat again and the year opens on
 * the balances of the year before. Nothing in the verifikat itself changes.
 * The unmark_entry_as_opening_balance RPC holds the rules (owner or admin, an
 * open and unlocked year, never a year's real IB); its refusals are only
 * translated to Swedish here, as in /api/reconciliation/bank/mark-opening-balance.
 */
export const DELETE = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal_entry.opening_balance_mark.remove',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!isUuid(id)) return errorResponseFromCode('JOURNAL_ENTRY_NOT_FOUND', log, { requestId })

    const { data, error } = await supabase.rpc('unmark_entry_as_opening_balance', {
      p_company_id: companyId,
      p_entry_id: id,
    })
    if (!error) return NextResponse.json({ data })

    const raw = error.message || ''
    if (/not found/i.test(raw)) return errorResponseFromCode('JOURNAL_ENTRY_NOT_FOUND', log, { requestId })
    let message = 'Kunde inte ta bort markeringen som ingående balans.'
    let status = 400
    if (/owners and admins/i.test(raw)) {
      message = 'Endast ägare och administratörer kan ta bort markeringen som ingående balans.'
      status = 403
    } else if (/tagged as opening balance/i.test(raw)) {
      message = 'Verifikationen är inte markerad som ingående balans.'
    } else if (/is the opening balance of its fiscal period/i.test(raw)) {
      message =
        'Markeringen kan inte tas bort. Är verifikationen årets ingående balans korrigerar du den i stället, och pågår en SIE-import får den bli klar först.'
    } else if (/closed fiscal period/i.test(raw)) {
      message = 'Perioden är stängd. Öppna perioden innan du ändrar verifikationen.'
    } else if (/locked fiscal period/i.test(raw)) {
      message = 'Perioden är låst. Lås upp perioden innan du ändrar verifikationen.'
    } else {
      log.error('opening balance mark not removed', new Error(raw), { entryId: id })
      status = 500
    }
    return NextResponse.json({ error: message }, { status })
  },
  { requireWrite: true },
)

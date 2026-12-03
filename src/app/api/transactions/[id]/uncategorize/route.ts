import { NextResponse } from 'next/server'
import { bankLineStornoBusinessEvent } from '@/lib/bookkeeping/bank-line-business-events'
import { bookkeepingErrorResponse } from '@/lib/bookkeeping/errors'
import { withRouteContext } from '@/lib/api/with-route-context'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { linkBasisColumns } from '@/lib/links/stamp'
import { postingPort } from '@/lib/posting/port'
import { BANK_ROW_NOT_RELEASED, bankRowReleasedAfterStorno } from '@/lib/transactions/bank-row-after-storno'

export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'transaction.uncategorize',
  async (_request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params

    // Fetch transaction
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('id, journal_entry_id')
      .eq('id', id)
      .eq('company_id', companyId)
      .single()

    if (txError || !transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }

    if (!transaction.journal_entry_id) {
      return NextResponse.json({ error: 'Transaction has no journal entry' }, { status: 400 })
    }

    // Verify journal entry is posted
    const { data: entry, error: entryError } = await supabase
      .from('journal_entries')
      .select('id, status')
      .eq('id', transaction.journal_entry_id)
      .eq('company_id', companyId)
      .single()

    if (entryError || !entry) {
      return NextResponse.json({ error: 'Journal entry not found' }, { status: 400 })
    }

    if (entry.status !== 'posted') {
      return NextResponse.json({ error: 'Journal entry is not posted' }, { status: 400 })
    }

    // Storno reversal (legally compliant: never deletes), through the posting
    // port (step 2e): while POSTING_EVENTS is on, it records ledger.storno of
    // the bank line, which the person asked for (user_created), dated the day.
    try {
      await postingPort.reverseJournalEntry({
        supabase,
        companyId,
        userId: user.id,
        entryId: transaction.journal_entry_id,
        event: () => bankLineStornoBusinessEvent(id, todayIsoStockholm(), linkBasisColumns('user_created')),
        role: 'reversal',
      })
    } catch (err) {
      const typed = bookkeepingErrorResponse(err)
      if (typed) return typed
      return NextResponse.json(
        { error: getErrorMessage(err, { context: 'transaction' }) },
        { status: 500 },
      )
    }

    // The storno returned the row to Att bokföra itself (reverseEntry releases
    // every bank row the verifikat anchored). The answer follows the row: a
    // storno that went through is never answered as a failure, and a row
    // still on the reversed verifikat is never answered as a success.
    if (!(await bankRowReleasedAfterStorno(supabase, companyId, id, transaction.journal_entry_id, log))) {
      return errorResponseFromCode('INTERNAL_ERROR', log, {
        requestId,
        reason: 'the bank row did not come back after its storno',
        messageSv: BANK_ROW_NOT_RELEASED.sv,
        messageEn: BANK_ROW_NOT_RELEASED.en,
      })
    }

    return NextResponse.json({ success: true })
  },
  { requireWrite: true },
)

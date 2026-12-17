import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { CommitJournalEntryDraftSchema } from '@/lib/api/schemas'
import { bookkeepingErrorResponse } from '@/lib/bookkeeping/errors'
import { errorResponseFromCode, isLockDateRefusal } from '@/lib/errors/get-structured-error'
import { postDraftVoucher, type PostDraftResult } from '@/lib/operations/draft-posting'

export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'bookkeeping.journal-entry.commit',
  async (request, { supabase, companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    // The body is optional (older callers POST none): its one field is the
    // warnings the person confirmed. Malformed JSON is a caller bug: 400.
    let acknowledged: string[] | undefined
    const rawText = await request.text()
    if (rawText.trim()) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(rawText)
      } catch {
        // Not swallowed: a body that is not JSON is the caller's bug, answered as 400.
        return errorResponseFromCode('VALIDATION_ERROR', log, { requestId, messageSv: 'Ogiltig JSON i förfrågan.', messageEn: 'Body is not valid JSON.' })
      }
      const parsed = CommitJournalEntryDraftSchema.safeParse(parsedJson)
      if (!parsed.success) {
        return errorResponseFromCode('VALIDATION_ERROR', log, { requestId, details: { issues: parsed.error.issues } })
      }
      acknowledged = parsed.data.acknowledged_warnings
    }

    // A typed draft (the voucher form's "spara som utkast", an agent's or an
    // API draft) meets the same booking-time warnings as a direct posting;
    // drafts other flows generate keep their own checks.
    const { data: draft, error: draftError } = await supabase
      .from('journal_entries')
      .select('entry_date, description, source_type, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()
    // Unread is not "no typed draft": the engine would post it without the warnings.
    if (draftError) {
      log.error('draft read failed before posting', draftError, { entryId: id })
      return errorResponseFromCode('BOOKKEEPING_DATABASE_ERROR', log, { requestId })
    }
    let posted: PostDraftResult
    try {
      posted = await postDraftVoucher({
        supabase,
        companyId,
        userId: user.id,
        log,
        entryId: id,
        draft,
        acknowledged,
        commitMethod: 'user_accept',
        door: 'dashboard_draft_commit',
      })
    } catch (err) {
      // On or before the lock date: the sentence names it, as the voucher form's does.
      const refused = isLockDateRefusal(err) ? bookkeepingErrorResponse(err) : null
      if (refused) return refused
      throw err
    }
    if (!posted.ok) return errorResponseFromCode(posted.code, log, { details: { ...posted.details }, requestId })
    // Skattekonto rows the edited draft no longer booked were released before
    // the commit (lib/skatteverket/skattekonto-draft-release.ts): said with
    // the posted verifikat, so the page can tell the person.
    const released = posted.skattekontoRowsReleased
    return NextResponse.json({ data: released ? { ...posted.entry, skattekonto_rows_released: released } : posted.entry })
  },
  { requireWrite: true, uuidParams: { id: 'JOURNAL_ENTRY_NOT_FOUND' } },
)

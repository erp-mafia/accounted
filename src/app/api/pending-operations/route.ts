import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateQuery } from '@/lib/api/validate'
import { PendingOperationsQuerySchema } from '@/lib/api/schemas'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { withPeriodLocks } from '@/lib/pending-operations/period-lock'
import { waitsForPersonApproval, withPayeeAccountsInFull } from '@/lib/payments/orders/person-approval'
import { getCompanyRole } from '@/lib/auth/require-write'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { resolveHandledProposals } from '@/lib/pending-operations/resolve-handled'
import { withoutSealedPersonnummer } from '@/lib/salary/personnummer'
import type { PendingOperation } from '@/types'

/**
 * A proposed SIE import without its file and its account mappings: the
 * approval reads them from the row, no view shows them, and a page of mailed
 * files (lib/import/sie-mail-proposal.ts) would be more than the platform
 * sends in one answer.
 */
function withoutFile(op: PendingOperation): PendingOperation {
  if (op.operation_type !== 'import_sie' || !op.params) return op
  const { file_base64: _bytes, file_content: _text, mappings: _mappings, ...params } = op.params
  return { ...op, params }
}

/**
 * GET /api/pending-operations
 *
 * List pending operations for the authenticated user.
 * Query params: status (default: pending), limit, offset
 */
export const GET = withRouteContext(
  'pending_operation.list',
  async (request, { supabase, companyId, user, role }) => {
    const result = validateQuery(request, PendingOperationsQuerySchema)
    if (!result.success) return result.response
    const { status, limit, offset, order } = result.data

    // Terminal tabs (Godkända/Avvisade) order by when the op was RESOLVED, not
    // created: auto-expired ops are ≥30 days old by construction, so a
    // created_at ordering would bury a fresh expiry sweep below a month of
    // newer rejections and the "Utgick automatiskt" context would never be seen.
    const orderColumn = status === 'pending' ? 'created_at' : 'resolved_at'

    // 'failed_partial' rows (issue #842: op failed AFTER posting an
    // irreversible voucher) surface inside the Avvisade tab rather than a
    // fourth tab: they are resolved-with-failure and must stay visible to the
    // operator, but a dedicated tab for a rare state would bury it. A direct
    // ?status=failed_partial query still returns only those rows.
    const statusesFor = (candidate: string): string[] =>
      candidate === 'rejected' ? ['rejected', 'failed_partial', 'unknown'] : [candidate]

    const readList = () =>
      supabase
        .from('pending_operations')
        .select('*', { count: 'exact' })
        .eq('company_id', companyId)
        .in('status', statusesFor(status))
        .order(orderColumn, { ascending: order === 'asc', nullsFirst: false })
        // Offset paging needs a total order: a bulk reject or a stuck-commit
        // sweep stamps one resolved_at on the whole batch, and rows tied on it
        // could repeat or vanish between the list's "Ladda fler" pages.
        .order('id', { ascending: order === 'asc' })
        .range(offset, offset + limit - 1)

    // The queue never shows a proposal whose work was done another way (its
    // bank row booked, its account added, its underlag booked, its rows
    // linked): those on this page are closed first, and the page is read
    // again without them (lib/pending-operations/resolve-handled.ts).
    let firstRead: Awaited<ReturnType<typeof readList>> | null = null
    if (status === 'pending') {
      firstRead = await readList()
      const closed = firstRead.error
        ? []
        : await resolveHandledProposals(supabase, companyId, (firstRead.data ?? []) as PendingOperation[])
      if (closed.length > 0) firstRead = null
    }
    const listPromise = firstRead ? Promise.resolve(firstRead) : readList()

    // Return every tab count with the active list. The browser previously
    // called this authenticated route four times, repeating auth and company
    // resolution for one list plus three counters. The active list already
    // supplies its own exact count, so only the other two lightweight head
    // queries are needed here.
    const statuses = ['pending', 'committed', 'rejected'] as const
    const otherStatuses = statuses.filter((candidate) => candidate !== status)
    const [listResult, ...otherCountResults] = await Promise.all([
      listPromise,
      ...otherStatuses.map((candidate) =>
        supabase
          .from('pending_operations')
          .select('id', { count: 'exact', head: true })
          .eq('company_id', companyId)
          .in('status', statusesFor(candidate)),
      ),
    ])

    const { data, error, count } = listResult

    if (error) {
      return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })
    }

    const counts: Partial<Record<(typeof statuses)[number] | 'failed_partial', number>> = {
      [status]: count ?? 0,
    }
    otherStatuses.forEach((candidate, index) => {
      const result = otherCountResults[index]
      if (!result.error) counts[candidate] = result.count ?? 0
    })

    // A waiting proposal whose posting date is locked now says so before the
    // click (preview_data.period_status), read here and never stored: the
    // lock may come or go while the proposal waits (crm#1923).
    const rows = (data ?? []) as PendingOperation[]
    const locked = status === 'pending' ? await withPeriodLocks(supabase, companyId, rows) : rows
    // A person's approval of payments to an account nobody confirmed shows
    // each account in full to whoever may decide it: owner, admin and member,
    // the roles the approval's own route lets through. Everyone else sees the
    // staged preview, which masks an employee's account. Read here and never
    // stored, like the period lock.
    const mayDecide = async () => {
      const resolved = await getCompanyRole(supabase, user.id, { companyId, role })
      return resolved.ok && isBookkeepingWriterRole(resolved.role)
    }
    const listed = locked.some(waitsForPersonApproval) && (await mayDecide())
      ? await withPayeeAccountsInFull(supabase, companyId, locked)
      : locked

    return NextResponse.json({ data: listed.map(withoutFile).map(withoutSealedPersonnummer), count, counts })
  },
)

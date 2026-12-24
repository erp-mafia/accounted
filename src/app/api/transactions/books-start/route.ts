/**
 * /api/transactions/books-start: the Inkorg's start step (where the books
 * here begin). The rules live in lib/transactions/books-start-rows.ts and
 * lib/transactions/books-start-date.ts.
 *
 * GET answers whether the step shows for this person and company: nothing
 * booked here, no imported books, the step not answered, and open bank rows
 * reaching more than 60 days back; with how many rows wait and their first
 * and last date.
 *
 * POST sets the books' start: the open bank rows dated before start_date
 * that are linked to nothing get the ignore flag, and the ids written are
 * answered. A start later than today is refused (400), and so is any start
 * while the company has books here (409): a verifikat of its own, or the
 * previous system's books imported.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { booksStartDateIssue } from '@/lib/transactions/books-start-date'
import { readStartStep, startBooksAt } from '@/lib/transactions/books-start-rows'

const BooksStartSchema = z.object({
  /** The first day booked here: the rows dated before it are set aside. Never later than today. */
  start_date: saneIsoDateSchema.refine(
    (date) => booksStartDateIssue(date, todayIsoStockholm()) === null,
    'Startdatumet kan inte vara senare än i dag.',
  ),
})

export const GET = withRouteContext('transaction.books_start_step', async (_request, { supabase, companyId, user }) => {
  const step = await readStartStep(supabase, companyId, { userId: user.id, today: todayIsoStockholm() })
  return NextResponse.json({ data: step })
})

export const POST = withRouteContext(
  'transaction.books_start',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const validation = await validateBody(request, BooksStartSchema)
    if (!validation.success) return validation.response

    const outcome = await startBooksAt(supabase, companyId, validation.data.start_date, user.id)
    if (!outcome.ok) {
      return errorResponseFromCode('CONFLICT', log, {
        requestId,
        details: { reason: outcome.reason },
        ...(outcome.reason === 'own_verifikat'
          ? {
              messageSv: 'Det finns redan verifikat bokförda här, så bokföringens start sätts inte. Ladda om sidan.',
              messageEn: 'There are already verifikat booked here, so the start of the books is not set. Reload the page.',
            }
          : {
              messageSv: 'Bokföringen från ditt förra system är redan importerad. Ladda om sidan.',
              messageEn: 'The books from your previous system are already imported. Reload the page.',
            }),
      })
    }

    log.info('bank rows from before the books start set aside', {
      start_date: outcome.start_date,
      count: outcome.transaction_ids.length,
    })
    return NextResponse.json({ data: { start_date: outcome.start_date, transaction_ids: outcome.transaction_ids } })
  },
  { requireWrite: true },
)

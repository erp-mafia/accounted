/**
 * Cancelling an open payment signing link, end to end over a real PostgREST:
 * gnubok_cancel_payment_signing_link stages the proposal and leaves the link
 * open, the approval (commitPendingOperation, the one every approval path
 * calls) closes it, and it no longer stands in the way of a new link. The
 * mocked tests vouch for each call, not for the CHECK accepting the type or
 * the update's filters matching the row.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: () => supabase }))

import { tools } from '@/extensions/general/mcp-server/server'
import { listOpenPaymentSigningLinks } from '@/lib/payments/orders/signing-links'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

const cancel = tools.find((t) => t.name === 'gnubok_cancel_payment_signing_link')!
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }

async function openLink(companyId: string, userId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.payment_signing_links (company_id, created_by, token_hash, recipient_email, order_ids, total_amount, currency)
     VALUES ($1, $2, $3, 'anna@example.se', $4::uuid[], 1475, 'SEK') RETURNING id`,
    [companyId, userId, randomBytes(32).toString('hex'), [randomUUID(), randomUUID()]],
  )
  return rows[0]!.id
}

describe('gnubok_cancel_payment_signing_link', () => {
  it('leaves the link open while the proposal waits, and closes it and no other at the approval', async () => {
    const { userId, companyId } = await seedCompany()
    const linkId = await openLink(companyId, userId)
    const otherLinkId = await openLink(companyId, userId)
    const theirs = await seedCompany()
    const theirLinkId = await openLink(theirs.companyId, theirs.userId)
    const openIn = async (id: string) =>
      (await listOpenPaymentSigningLinks({ supabase: supabase as never, companyId: id })).map((l) => l.signing_link_id).sort()

    const staged = (await cancel.execute({ signing_link_id: linkId }, companyId, userId, supabase as never, actor)) as { operation_id: string; preview: unknown }
    expect(staged.preview).toMatchObject({ email: 'anna@example.se', order_count: 2, total_amount: 1475 })
    expect(await openIn(companyId)).toEqual([linkId, otherLinkId].sort())

    const { data: op, error } = await supabase.from('pending_operations').select('*').eq('id', staged.operation_id).single()
    if (error) throw error
    expect(op).toMatchObject({ operation_type: 'cancel_payment_signing_link', risk_level: 'low', title: 'Avbryt signeringslänk för bankbetalningar (anna@example.se)' })
    const result = await commitPendingOperation(supabase as never, userId, companyId, op as PendingOperation, { commitMethod: 'user_accept' })
    expect(result.status).toBe('committed')
    // The update runs as the service role, without RLS: its own filters are all that keep every other link open.
    expect(await openIn(companyId)).toEqual([otherLinkId])
    expect(await openIn(theirs.companyId)).toEqual([theirLinkId])
  })

  it('does not find a link of another company', async () => {
    const theirs = await seedCompany()
    const linkId = await openLink(theirs.companyId, theirs.userId)
    const { userId, companyId } = await seedCompany()
    await expect(cancel.execute({ signing_link_id: linkId }, companyId, userId, supabase as never, actor)).rejects.toMatchObject({ code: 'PAYMENT_SIGNING_LINK_NOT_FOUND' })
  })
})

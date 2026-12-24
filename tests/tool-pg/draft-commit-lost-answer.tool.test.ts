/**
 * The commit of a draft whose answer never comes back. The database posted the
 * verifikat, so the verifikat is the answer: a person who is told that it
 * failed books it again. A commit the database never got left the draft a
 * draft, and is a failure.
 *
 * Over a real PostgREST and Postgres: the number is drawn and the draft posted
 * by the time the answer is lost. Nothing in the books is faked.
 */
import { describe, expect, it, vi } from 'vitest'
import { commitEntry, createDraftEntry } from '@/lib/bookkeeping/engine'
import { createJournalEntries } from '@/lib/bookkeeping/journal-entry-batch'
import { eventBus } from '@/lib/events/bus'
import type { CreateJournalEntryInput } from '@/types'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientHeldAt, clientLosing } from './lost-answer'

const supabase = createToolPgClient()
const committing = (_method: string, url: string) => url.includes('/rpc/commit_journal_entry')

type Company = Awaited<ReturnType<typeof seedCompany>>

async function company(): Promise<Company> {
  const seeded = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, vat_registered) VALUES ($1, $2, false)`,
    [seeded.userId, seeded.companyId],
  )
  return seeded
}

const input = (c: Company, description: string): CreateJournalEntryInput => ({
  fiscal_period_id: c.fiscalPeriodId,
  entry_date: '2026-03-14',
  description,
  source_type: 'manual',
  lines: [
    { account_number: '5420', debit_amount: 400, credit_amount: 0 },
    { account_number: '2893', debit_amount: 0, credit_amount: 400 },
  ],
})

async function books(c: Company) {
  const { rows } = await getPool().query<{ id: string; status: string; voucher_number: number }>(
    `SELECT id, status, voucher_number FROM public.journal_entries WHERE company_id = $1 ORDER BY created_at`,
    [c.companyId],
  )
  return rows
}

describe('the commit of a draft whose answer is lost', () => {
  it('is answered as the verifikat it posted', async () => {
    const c = await company()
    const { id } = await createDraftEntry(supabase, c.companyId, c.userId, input(c, 'Licens'))

    const entry = await commitEntry(clientLosing(committing), c.companyId, c.userId, id)

    expect(entry).toMatchObject({ id, status: 'posted', voucher_number: 1 })
    expect(entry.lines).toHaveLength(2)
    expect(await books(c)).toEqual([{ id, status: 'posted', voucher_number: 1 }])
  })

  it('does not stop a set of verifikat halfway', async () => {
    const c = await company()

    const set = await createJournalEntries(clientLosing(committing), c.companyId, c.userId, [input(c, 'Lön'), input(c, 'Avgifter')])

    expect(set.map((entry) => entry.voucher_number)).toEqual([1, 2])
    expect((await books(c)).map((entry) => entry.status)).toEqual(['posted', 'posted'])
  })

  it('is a failure when another call posted the draft meanwhile, which announced it: nothing is announced twice', async () => {
    const c = await company()
    const { id } = await createDraftEntry(supabase, c.companyId, c.userId, input(c, 'Licens'))
    const announced = vi.fn()
    const stop = eventBus.on('journal_entry.committed', ({ entry }) => announced(entry.id))
    const second = clientHeldAt(committing)
    const pressed = commitEntry(second.client, c.companyId, c.userId, id)
    await second.reached
    await commitEntry(supabase, c.companyId, c.userId, id)
    second.release()

    await expect(pressed).rejects.toMatchObject({ operation: 'commit_entry', pgCode: 'P0001' })
    stop()
    expect(announced.mock.calls).toEqual([[id]])
    expect(await books(c)).toEqual([{ id, status: 'posted', voucher_number: 1 }])
  })

  it('is a failure when the database never got it: the draft is a draft, and can be posted', async () => {
    const c = await company()
    const { id } = await createDraftEntry(supabase, c.companyId, c.userId, input(c, 'Licens'))
    const cutOff = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (committing(method, url)) throw new Error('the connection was dropped')
      },
    })

    await expect(commitEntry(cutOff, c.companyId, c.userId, id)).rejects.toThrow('the connection was dropped')
    expect((await books(c)).map((entry) => entry.status)).toEqual(['draft'])

    expect(await commitEntry(supabase, c.companyId, c.userId, id)).toMatchObject({ id, status: 'posted', voucher_number: 1 })
  })

  it('is a failure for a verifikat that was posted before', async () => {
    const c = await company()
    const { id } = await createDraftEntry(supabase, c.companyId, c.userId, input(c, 'Licens'))
    await commitEntry(supabase, c.companyId, c.userId, id)

    await expect(commitEntry(supabase, c.companyId, c.userId, id)).rejects.toMatchObject({ operation: 'commit_entry' })
    expect(await books(c)).toEqual([{ id, status: 'posted', voucher_number: 1 }])
  })
})

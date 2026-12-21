/**
 * A verifikat whose commit answered an error although the database posted it
 * is answered as posted. The engine used to throw, so an agent's approved
 * voucher read "failed" while it stood in the books, and the agent proposed
 * the same voucher again.
 *
 * Over a real PostgREST and Postgres. Nothing in the books is faked.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { eventBus } from '@/lib/events'
import { whenInitialized } from '@/lib/initialized'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientLosing, standing } from './lost-answer'

const supabase = createToolPgClient()
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }
const committing = (_: string, url: string) => url.includes('/rpc/commit_journal_entry')

type Company = Awaited<ReturnType<typeof seedCompany>>

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

async function company(): Promise<Company> {
  const seeded = await seedCompany()
  await getPool().query(`INSERT INTO public.company_settings (user_id, company_id, vat_registered) VALUES ($1, $2, false)`, [
    seeded.userId,
    seeded.companyId,
  ])
  return seeded
}

const lines = [
  { account_number: '5420', debit_amount: 1250, credit_amount: 0 },
  { account_number: '2893', debit_amount: 0, credit_amount: 1250 },
]

async function operation(id: string): Promise<PendingOperation> {
  const { data, error } = await supabase.from('pending_operations').select('*').eq('id', id).single()
  if (error) throw error
  return data as PendingOperation
}

async function entries(c: Company, description: string) {
  const { rows } = await getPool().query<{ id: string; status: string; voucher_number: number | null }>(
    `SELECT id, status, voucher_number FROM public.journal_entries WHERE company_id = $1 AND description = $2 ORDER BY created_at`,
    [c.companyId, description],
  )
  return rows
}

/** The verifikat the engine announces (journal_entry.committed) while `run` runs. */
async function announcedDuring<T>(run: () => Promise<T>): Promise<{ result: PromiseSettledResult<T>; announced: string[] }> {
  const emit = vi.spyOn(eventBus, 'emit')
  try {
    const [result] = await Promise.allSettled([run()])
    const announced = emit.mock.calls.flatMap(([event]) =>
      event.type === 'journal_entry.committed' ? [(event.payload as { entry: { id: string } }).entry.id] : [],
    )
    return { result: result!, announced }
  } finally {
    emit.mockRestore()
  }
}

const input = (c: Company, description: string) => ({
  fiscal_period_id: c.fiscalPeriodId,
  entry_date: '2026-03-14',
  description,
  source_type: 'manual' as const,
  lines,
})

describe('a commit whose answer was lost', () => {
  it('answers and announces once the verifikat the database posted', async () => {
    const c = await company()
    const description = `Licens ${randomUUID()}`

    const { result, announced } = await announcedDuring(() => createJournalEntry(clientLosing(committing), c.companyId, c.userId, input(c, description)))

    const posted = await entries(c, description)
    expect(posted).toEqual([expect.objectContaining({ status: 'posted' })])
    expect(result).toMatchObject({ status: 'fulfilled', value: { id: posted[0]!.id, status: 'posted', voucher_number: posted[0]!.voucher_number } })
    expect(announced.filter((id) => id === posted[0]!.id)).toHaveLength(1)
  })

  it('still throws, and leaves nothing posted, when the commit never reached the database', async () => {
    const c = await company()
    const description = `Hyra ${randomUUID()}`
    const refusing = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (committing(method, url)) throw new Error('the connection was refused')
      },
    })

    const { result, announced } = await announcedDuring(() => createJournalEntry(refusing, c.companyId, c.userId, input(c, description)))

    expect(result.status).toBe('rejected')
    expect(await entries(c, description)).toEqual([expect.objectContaining({ status: 'cancelled' })])
    expect(announced).toHaveLength(0)
  })

  it("leaves an agent's approved voucher committed, not failed", async () => {
    const c = await company()
    const description = `Konsultarvode ${randomUUID()}`
    const tool = tools.find((t) => t.name === 'gnubok_create_voucher')!
    const staged = (await tool.execute(
      { fiscal_period_id: c.fiscalPeriodId, entry_date: '2026-03-14', description, lines },
      c.companyId,
      c.userId,
      supabase as never,
      actor,
    )) as { operation_id: string }

    const result = await commitPendingOperation(clientLosing(committing) as never, c.userId, c.companyId, await operation(staged.operation_id), {
      commitMethod: 'user_accept',
      actor: { type: 'user', label: 'test' },
    })

    const posted = await entries(c, description)
    expect(posted).toEqual([expect.objectContaining({ status: 'posted' })])
    expect(result).toMatchObject({ status: 'committed', data: { journal_entry_id: posted[0]!.id } })
    expect((await operation(staged.operation_id)).status).toBe('committed')
    expect(await standing(c, description)).toBe(1)
  })
})

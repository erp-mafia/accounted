/**
 * A verifikat whose commit answered an error although the database posted it
 * is answered as posted. The engine used to throw, so an agent's approved
 * voucher read "failed" while it stood in the books, and the agent proposed
 * the same voucher again.
 *
 * Over a real PostgREST and Postgres. Nothing in the books is faked.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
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

describe('a commit whose answer was lost', () => {
  it('answers the verifikat the database posted', async () => {
    const c = await company()
    const description = `Licens ${randomUUID()}`

    const entry = await createJournalEntry(clientLosing(committing), c.companyId, c.userId, {
      fiscal_period_id: c.fiscalPeriodId,
      entry_date: '2026-03-14',
      description,
      source_type: 'manual',
      lines,
    })

    const [posted] = await entries(c, description)
    expect(await entries(c, description)).toHaveLength(1)
    expect(posted).toMatchObject({ status: 'posted' })
    expect(entry).toMatchObject({ id: posted!.id, status: 'posted', voucher_number: posted!.voucher_number })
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

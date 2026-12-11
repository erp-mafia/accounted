/**
 * gnubok_post_draft_entry over a real PostgREST and Postgres: an agent finds a
 * draft, proposes that it is posted, and a person approves. The unit tests
 * vouch for each rule with a mocked engine; only here does the CHECK accept
 * the pending type, commit_journal_entry draw the number in the draft's own
 * series, and the draft that is read back at the approval fingerprint the same
 * as the one that was staged (numeric columns, jsonb dimensions, line order).
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { createDraftEntry, updateDraftEntry } from '@/lib/bookkeeping/engine'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { CreateJournalEntryInput, PendingOperation } from '@/types'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }

type Company = Awaited<ReturnType<typeof seedCompany>>

async function company(): Promise<Company> {
  const seeded = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, vat_registered) VALUES ($1, $2, false)`,
    [seeded.userId, seeded.companyId],
  )
  return seeded
}

/** A draft in series B: a purchase in euro with öre, a rate and a kostnadsställe. */
function draftInput(c: Company, over: Partial<CreateJournalEntryInput> = {}): CreateJournalEntryInput {
  return {
    fiscal_period_id: c.fiscalPeriodId,
    entry_date: '2026-03-14',
    description: 'Licens mars',
    source_type: 'manual',
    voucher_series: 'B',
    lines: [
      {
        account_number: '5420',
        debit_amount: 1123.4,
        credit_amount: 0,
        currency: 'EUR',
        amount_in_currency: 100,
        exchange_rate: 11.234,
        dimensions: { '1': 'KS1' },
      },
      { account_number: '2893', debit_amount: 0, credit_amount: 1123.4 },
    ],
    ...over,
  }
}

const draft = async (c: Company, over: Partial<CreateJournalEntryInput> = {}) =>
  (await createDraftEntry(supabase, c.companyId, c.userId, draftInput(c, over))).id

async function call(c: Company, name: string, args: Record<string, unknown>) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`no MCP tool named ${name}`)
  return (await tool.execute(args, c.companyId, c.userId, supabase as never, actor)) as Record<string, unknown>
}

const stage = async (c: Company, entryId: string) =>
  (await call(c, 'gnubok_post_draft_entry', { journal_entry_id: entryId })) as { operation_id: string; risk_level: string }

async function operation(id: string): Promise<PendingOperation> {
  const { data, error } = await supabase.from('pending_operations').select('*').eq('id', id).single()
  if (error) throw error
  return data as PendingOperation
}

/** A person presses Godkänn in the app. */
const approve = async (c: Company, operationId: string) =>
  commitPendingOperation(supabase as never, c.userId, c.companyId, await operation(operationId), {
    commitMethod: 'user_accept',
    actor: { type: 'user', label: 'test' },
  })

async function entries(c: Company) {
  const { rows } = await getPool().query<{ id: string; status: string; voucher_series: string; voucher_number: number; entry_date: string; commit_method: string | null }>(
    `SELECT id, status, voucher_series, voucher_number, entry_date::text, commit_method
       FROM public.journal_entries WHERE company_id = $1 ORDER BY created_at`,
    [c.companyId],
  )
  return rows
}

describe('gnubok_post_draft_entry', () => {
  it('posts the draft itself, in its own series and on its own date, once a person approves', async () => {
    const c = await company()
    // Two numbers taken in A already: the draft in B must not continue them.
    for (const description of ['Ett', 'Två']) {
      const first = await draft(c, { description, voucher_series: 'A' })
      expect((await approve(c, (await stage(c, first)).operation_id)).status).toBe('committed')
    }
    const entryId = await draft(c)

    // The agent finds it: the draft is in the journal query by its status.
    const found = (await call(c, 'gnubok_query_journal', { status: 'draft' })) as { lines: Array<{ journal_entry_id: string }> }
    expect([...new Set(found.lines.map((l) => l.journal_entry_id))]).toEqual([entryId])

    const staged = await stage(c, entryId)
    const op = await operation(staged.operation_id)
    expect(op).toMatchObject({
      operation_type: 'post_draft_entry',
      status: 'pending',
      risk_level: 'high',
      title: 'Bokför utkast: Licens mars',
      preview_data: { voucher_series: 'B', entry_date: '2026-03-14', total_debit: 1123.4, line_count: 2 },
    })
    // Nothing is posted by the proposal.
    expect((await entries(c)).find((e) => e.id === entryId)).toMatchObject({ status: 'draft' })

    const result = await approve(c, staged.operation_id)

    expect(result).toMatchObject({
      status: 'committed',
      data: { journal_entry_id: entryId, voucher_series: 'B', voucher_number: 1 },
    })
    const after = await entries(c)
    // The draft became the verifikat: no copy beside it.
    expect(after).toHaveLength(3)
    expect(after.find((e) => e.id === entryId)).toEqual({
      id: entryId,
      status: 'posted',
      voucher_series: 'B',
      voucher_number: 1,
      entry_date: '2026-03-14',
      commit_method: 'user_accept',
    })
    expect((await operation(staged.operation_id)).status).toBe('committed')
  })

  it('posts nothing when the draft was changed after the proposal', async () => {
    const c = await company()
    const entryId = await draft(c)
    const staged = await stage(c, entryId)
    await updateDraftEntry(supabase, c.companyId, c.userId, entryId, draftInput(c, { voucher_series: 'C' }))

    const result = await approve(c, staged.operation_id)

    expect(result).toMatchObject({ status: 'rejected', code: 'DRAFT_CHANGED_SINCE_STAGED' })
    expect(await entries(c)).toEqual([expect.objectContaining({ id: entryId, status: 'draft' })])
  })

  it('posts a draft saved again with the same content', async () => {
    const c = await company()
    const entryId = await draft(c)
    const staged = await stage(c, entryId)
    await updateDraftEntry(supabase, c.companyId, c.userId, entryId, draftInput(c))

    expect(await approve(c, staged.operation_id)).toMatchObject({ status: 'committed' })
  })

  it('posts a draft once, however often it is proposed', async () => {
    const c = await company()
    const entryId = await draft(c)
    const [first, second] = [await stage(c, entryId), await stage(c, entryId)]

    // The second is the first said again: one card, not two.
    expect((await operation(first.operation_id)).status).toBe('rejected')
    expect(await approve(c, second.operation_id)).toMatchObject({ status: 'committed' })
    await expect(stage(c, entryId)).rejects.toMatchObject({ code: 'CANNOT_POST_NON_DRAFT' })
    expect(await entries(c)).toHaveLength(1)
  })

  it('leaves the draft a draft when the period is locked before the approval', async () => {
    const c = await company()
    const entryId = await draft(c)
    const staged = await stage(c, entryId)
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-03-31' WHERE company_id = $1`, [c.companyId])

    const result = await approve(c, staged.operation_id)

    expect(result).toMatchObject({ code: 'PERIOD_LOCKED', operation_status: 'rejected' })
    expect(await entries(c)).toEqual([expect.objectContaining({ id: entryId, status: 'draft' })])
  })

  it("never reaches another company's draft", async () => {
    const [mine, theirs] = [await company(), await company()]
    const entryId = await draft(theirs)

    await expect(stage(mine, entryId)).rejects.toMatchObject({ code: 'JOURNAL_ENTRY_NOT_FOUND' })
    expect(await entries(theirs)).toEqual([expect.objectContaining({ id: entryId, status: 'draft' })])
  })
})

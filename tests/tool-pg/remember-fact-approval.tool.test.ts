/**
 * A fact an agent saves for a company that reviews what agents learn
 * (company_settings.agent_memory_requires_approval), end to end over a real
 * PostgREST: gnubok_remember_fact writes the row inactive and stages a
 * remember_fact proposal; the approval (commitPendingOperation, the one every
 * approval path calls) makes it active and retires the fact it updates; a
 * rejection leaves it inactive. The mocked tests vouch for each step's call,
 * not for the CHECK accepting the type, the update's filters matching the row,
 * or the dispatcher reaching the executor.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { rejectPendingOperations } from '@/lib/pending-operations/reject'
import type { PendingOperation } from '@/types'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const remember = tools.find((t) => t.name === 'gnubok_remember_fact')!
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }

async function reviewingCompany(): Promise<{ userId: string; companyId: string }> {
  const { userId, companyId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, agent_memory_requires_approval) VALUES ($1, $2, true)`,
    [userId, companyId],
  )
  return { userId, companyId }
}

async function fact(id: string): Promise<{ is_active: boolean; superseded_by: string | null }> {
  const { rows } = await getPool().query<{ is_active: boolean; superseded_by: string | null }>(
    `SELECT is_active, superseded_by FROM public.agent_memory WHERE id = $1`,
    [id],
  )
  return rows[0]!
}

async function operation(id: string): Promise<PendingOperation> {
  const { data, error } = await supabase.from('pending_operations').select('*').eq('id', id).single()
  if (error) throw error
  return data as PendingOperation
}

async function stage(companyId: string, userId: string, args: Record<string, unknown>) {
  return (await remember.execute(args, companyId, userId, supabase as never, actor)) as Record<string, unknown> & {
    fact_id: string
    operation_id: string
  }
}

describe('gnubok_remember_fact for a company that reviews what agents learn', () => {
  it('stages the fact inactive, and the approval makes it active', async () => {
    const { userId, companyId } = await reviewingCompany()
    const staged = await stage(companyId, userId, { content: 'Bolaget hyr lager av AB Foo från 1 januari 2027.' })

    expect(staged).toMatchObject({ staged: true, content: 'Bolaget hyr lager av AB Foo från 1 januari 2027.' })
    expect(await fact(staged.fact_id)).toEqual({ is_active: false, superseded_by: null })
    const op = await operation(staged.operation_id)
    expect(op).toMatchObject({ operation_type: 'remember_fact', status: 'pending', risk_level: 'low' })

    const result = await commitPendingOperation(supabase as never, userId, companyId, op, { commitMethod: 'user_accept' })
    expect(result.status).toBe('committed')
    expect(await fact(staged.fact_id)).toEqual({ is_active: true, superseded_by: null })
    expect((await operation(staged.operation_id)).status).toBe('committed')
  })

  it('retires the fact it updates only at the approval', async () => {
    const { userId, companyId } = await reviewingCompany()
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.agent_memory (company_id, kind, content, source, relevance_score, is_active, created_by_user_id)
       VALUES ($1, 'fact', 'Hyran är 12 000 kr i månaden.', 'agent_learned', 0.8, true, $2) RETURNING id`,
      [companyId, userId],
    )
    const old = rows[0]!.id
    const staged = await stage(companyId, userId, { content: 'Hyran är 14 000 kr i månaden från 2027.', replaces: old })

    expect(await fact(old)).toEqual({ is_active: true, superseded_by: null })
    expect((await operation(staged.operation_id)).preview_data).toMatchObject({ replaces_memory: 'Hyran är 12 000 kr i månaden.' })

    const result = await commitPendingOperation(supabase as never, userId, companyId, await operation(staged.operation_id), { commitMethod: 'user_accept' })
    expect(result.status).toBe('committed')
    expect(await fact(staged.fact_id)).toEqual({ is_active: true, superseded_by: null })
    expect(await fact(old)).toEqual({ is_active: false, superseded_by: staged.fact_id })
  })

  it('leaves a rejected fact inactive', async () => {
    const { userId, companyId } = await reviewingCompany()
    const staged = await stage(companyId, userId, { content: 'Ägaren tar ut lön varje månad.' })

    const rejected = await rejectPendingOperations(supabase as never, {
      companyId,
      ids: [staged.operation_id],
      actor: { userId, type: 'user' },
      channel: 'app',
    })
    expect(rejected.ok).toBe(true)
    expect((await operation(staged.operation_id)).status).toBe('rejected')
    expect(await fact(staged.fact_id)).toEqual({ is_active: false, superseded_by: null })
  })

  it('saves at once for a company that does not review, as before', async () => {
    const { userId, companyId } = await seedCompany()
    await getPool().query(`INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)`, [userId, companyId])
    const saved = await stage(companyId, userId, { content: 'Bokslut görs av byrån.' })

    expect(saved).not.toHaveProperty('staged')
    expect(await fact(saved.fact_id)).toEqual({ is_active: true, superseded_by: null })
  })
})

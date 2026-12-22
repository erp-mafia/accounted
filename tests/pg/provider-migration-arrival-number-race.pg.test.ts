import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeEach, describe, expect, it } from 'vitest'
import { insertWithArrivalNumber } from '@/lib/supplier-invoices/arrival-number'
import { seedCompany } from './fixtures'
import { getClient, getPool, runAsServiceRole } from './setup'

/**
 * Covers 20261220191500_provider_migration_arrival_number_race: a person
 * registers a supplier invoice while a provider import stores its own, each on
 * its own connection. get_next_arrival_number reserves nothing, so both can
 * draw one ankomstnummer and the unique index refuses the later of them.
 */

const ROW = {
  supplier_invoice_number: 'IMP-1', invoice_date: '2026-01-28', due_date: '2026-02-28', currency: 'SEK',
  subtotal: 450, subtotal_sek: 450, vat_amount: 0, vat_amount_sek: 0, total: 450, total_sek: 450,
  vat_treatment: 'exempt', status: 'registered', remaining_amount: 450, is_credit_note: false, payment_reference: null,
}
const PARTY = { name: 'Leverantör AB', org_number: '5566778811' }

interface Chunk { id: string; source_id: string; state: string; error_code: string | null; imported: boolean | null; target_id: string | null }

let userId: string
let companyId: string
let supplierId: string
let job: { id: string; attempt: number }
const worker = randomUUID()

async function rpc(name: string, args: unknown[]): Promise<void> {
  await runAsServiceRole((client) =>
    client.query(`SELECT public.${name}(${args.map((_, i) => `$${i + 1}`).join(',')})`, args))
}

async function chunks(resource = 'supplierInvoices'): Promise<Chunk[]> {
  const { rows } = await getPool().query<Chunk>(
    `SELECT id, source_id, state, error_code, (receipt->>'imported')::boolean AS imported, target_id
       FROM public.migration_job_chunks WHERE job_id = $1 AND resource = $2 ORDER BY source_id`, [job.id, resource])
  return rows
}

/** What the worker does in the import phase: every pending record, one batch. */
async function importPending(refuseSource?: string): Promise<void> {
  const pending = (await chunks()).filter((chunk) => chunk.state === 'pending')
  await rpc('commit_provider_migration_records', [job.id, worker, job.attempt, JSON.stringify(pending.map((chunk) => ({
    ...(chunk.source_id === refuseSource ? { error: 'MIGRATION_SOURCE_CHANGED' } : {}),
    id: chunk.id, party_source_id: 'sup-1', party: PARTY, items: [],
    row: { ...ROW, supplier_invoice_number: chunk.source_id },
  })))])
}

async function invoices(): Promise<{ number: string; arrival: number }[]> {
  const { rows } = await getPool().query<{ number: string; arrival: number }>(
    `SELECT supplier_invoice_number AS number, arrival_number AS arrival
       FROM public.supplier_invoices WHERE company_id = $1 ORDER BY arrival_number`, [companyId])
  return rows
}

const INSERT_BY_HAND = `INSERT INTO public.supplier_invoices
  (user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, currency, total, remaining_amount)
  VALUES ($1, $2, $3, $4, $5, '2026-01-28', '2026-02-28', 'SEK', 450, 450)`

/** Resolves once a session waits for the one given: the two are in the race, not one after the other. */
async function someoneWaitsFor(pid: number): Promise<void> {
  await expect.poll(async () => {
    const { rows } = await getPool().query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])
    return rows[0]!.n
  }, { timeout: 8000, interval: 20 }).toBeGreaterThan(0)
}

/** The import's batch meets an invoice by hand that has the next number and is not committed yet. */
async function importWhileRegistering(number: string): Promise<void> {
  const person = await getClient()
  try {
    await person.query('BEGIN')
    const { rows } = await person.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    await person.query(INSERT_BY_HAND, [userId, companyId, supplierId, 1, number])
    const batch = importPending()
    await Promise.race([someoneWaitsFor(rows[0]!.pid), batch])
    await person.query('COMMIT')
    await batch
  } finally {
    await person.query('ROLLBACK')
    person.release()
  }
}

async function finishJob(): Promise<string> {
  for (const phase of ['link', 'reconcile', 'settle', 'completed']) {
    if (phase !== 'link') {
      await rpc('commit_provider_migration_followup', [job.id, worker, job.attempt, JSON.stringify(
        (await chunks()).filter((chunk) => chunk.state !== 'needs_attention').map((chunk) => ({ id: chunk.id })))])
    }
    await rpc('advance_provider_migration_job', [job.id, worker, job.attempt])
  }
  const { rows } = await getPool().query<{ state: string }>('SELECT state FROM public.migration_jobs WHERE id = $1', [job.id])
  return rows[0]!.state
}

beforeEach(async () => {
  ;({ userId, companyId } = await seedCompany())
  const consent = randomUUID()
  const pool = getPool()
  await pool.query(`INSERT INTO public.provider_consents (id, company_id, name, provider, org_number, status)
    VALUES ($1, $2, 'Race test', 'bokio', '556000-0003', 1)`, [consent, companyId])
  await pool.query(`INSERT INTO public.provider_consent_tokens (consent_id, provider, access_token)
    VALUES ($1, 'bokio', 'not-a-real-token')`, [consent])
  await pool.query(`INSERT INTO public.sie_imports (company_id, user_id, filename, file_hash, sie_type, status)
    VALUES ($1, $2, 'race.se', md5(gen_random_uuid()::text), 4, 'completed')`, [companyId, userId])
  job = await runAsServiceRole(async (client) => {
    const created = await client.query<{ id: string }>(
      `SELECT id FROM public.create_provider_migration_job($1, $2, $3, ARRAY['suppliers','supplierInvoices'], NULL)`,
      [companyId, userId, consent])
    return (await client.query<{ id: string; attempt: number }>(
      'SELECT id, attempt FROM public.claim_provider_migration_job($1, $2)', [worker, created.rows[0]!.id])).rows[0]!
  })
  const page = (ids: string[]) => JSON.stringify(ids.map((id) => ({ source_id: id, payload: 'c', payload_hash: 'h' })))
  await rpc('save_provider_migration_page', [job.id, worker, job.attempt, 'suppliers', 1, page(['sup-1']), null])
  await rpc('save_provider_migration_page', [job.id, worker, job.attempt, 'supplierInvoices', 1, page(['IMP-1', 'IMP-2']), null])
  const [supplier] = await chunks('suppliers')
  await rpc('commit_provider_migration_records', [job.id, worker, job.attempt, JSON.stringify([{ id: supplier!.id, row: PARTY }])])
  supplierId = (await chunks('suppliers'))[0]!.target_id!
})

describe('a person registers a supplier invoice while a provider import runs', () => {
  it('the import stores every invoice, each with its own arrival number, and finishes', async () => {
    await importWhileRegistering('BY-HAND')
    // The record that lost its number is whole again and waits for the worker's next batch.
    expect((await chunks()).map((chunk) => [chunk.source_id, chunk.state, chunk.error_code])).toEqual([
      ['IMP-1', 'pending', null], ['IMP-2', 'imported', null],
    ])
    await importPending()
    expect(await invoices()).toEqual([
      { number: 'BY-HAND', arrival: 1 }, { number: 'IMP-2', arrival: 2 }, { number: 'IMP-1', arrival: 3 },
    ])
    expect(await finishJob()).toBe('completed')
  })

  it('the same invoice registered by hand is taken for the record, not stored twice', async () => {
    await importWhileRegistering('IMP-1')
    await importPending()
    expect(await invoices()).toEqual([{ number: 'IMP-1', arrival: 1 }, { number: 'IMP-2', arrival: 2 }])
    expect((await chunks()).map((chunk) => [chunk.state, chunk.imported])).toEqual([['imported', false], ['imported', true]])
  })

  it('keeps distinct invoices when the supplier reuses its reference', async () => {
    await getPool().query(INSERT_BY_HAND.replace('450, 450', '451, 451'), [userId, companyId, supplierId, 1, 'IMP-1'])
    await importPending()
    expect(await invoices()).toEqual([
      { number: 'IMP-1', arrival: 1 }, { number: 'IMP-1', arrival: 2 }, { number: 'IMP-2', arrival: 3 },
    ])
  })

  it('any other refusal still needs a person', async () => {
    await importPending('IMP-1')
    expect((await chunks()).map((chunk) => [chunk.state, chunk.error_code])).toEqual([
      ['needs_attention', 'MIGRATION_SOURCE_CHANGED'], ['imported', null],
    ])
  })

  it('the person draws again when the import took the number', async () => {
    const batch = await getClient()
    try {
      const pending = await chunks()
      await batch.query('BEGIN')
      const { rows } = await batch.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await batch.query('SELECT public.commit_provider_migration_records($1, $2, $3, $4)', [job.id, worker, job.attempt,
        JSON.stringify(pending.map((chunk) => ({ id: chunk.id, party_source_id: 'sup-1', party: PARTY, items: [],
          row: { ...ROW, supplier_invoice_number: chunk.source_id } })))])

      const supabase = { rpc: async () => ({ error: null,
        data: (await getPool().query('SELECT public.get_next_arrival_number($1) AS n', [companyId])).rows[0].n }) }
      const tried: number[] = []
      const registered = insertWithArrivalNumber(supabase as unknown as SupabaseClient, companyId, async (arrivalNumber) => {
        tried.push(arrivalNumber)
        try {
          await getPool().query(INSERT_BY_HAND, [userId, companyId, supplierId, arrivalNumber, 'BY-HAND'])
          return { data: arrivalNumber, error: null }
        } catch (error) {
          return { data: null, error: error as { code?: string; message: string } }
        }
      })
      await someoneWaitsFor(rows[0]!.pid)
      await batch.query('COMMIT')
      expect(await registered).toMatchObject({ arrivalNumber: 3, error: null })
      expect(tried).toEqual([1, 3])
    } finally {
      await batch.query('ROLLBACK')
      batch.release()
    }
    expect((await invoices()).map((invoice) => invoice.arrival)).toEqual([1, 2, 3])
  })
})

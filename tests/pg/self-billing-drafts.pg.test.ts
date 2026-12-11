import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261204152500_self_billing_drafts.sql (#4105):
// self_billing_drafts is read by the company's members and written only by a
// writer of the active company (the supplier_invoices model), anon has no
// grant, and supplier_invoices.self_billing_draft_id lets a draft be issued
// at most once without spending a number of the self-billing series.

interface PgError {
  code?: string
  message?: string
}

async function seed() {
  const { userId, companyId } = await seedCompany()
  await setActiveCompany(userId, companyId)
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, self_billing_prefix, next_self_billing_number)
     VALUES ($1, $2, 'SF-', 1)
     ON CONFLICT (company_id) DO UPDATE
       SET self_billing_prefix = EXCLUDED.self_billing_prefix,
           next_self_billing_number = EXCLUDED.next_self_billing_number`,
    [userId, companyId],
  )
  const supplierId = randomUUID()
  await getPool().query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, self_billing_agreement_ref)
     VALUES ($1, $2, $3, 'Exempel Energi AB', 'Flexavtal 2026')`,
    [supplierId, userId, companyId],
  )
  return { userId, companyId, supplierId }
}

const DRAFT_COLUMNS = `(id, company_id, supplier_id, payload, invoice_date, due_date, currency,
  subtotal, vat_amount, total, self_billing_agreement_ref, created_by)`

function draftValues(s: { userId: string; companyId: string; supplierId: string }, id = randomUUID()): unknown[] {
  return [
    id,
    s.companyId,
    s.supplierId,
    JSON.stringify({ supplier_id: s.supplierId, is_self_billed: true, invoice_date: '2026-12-04', items: [] }),
    s.userId,
  ]
}

const INSERT_DRAFT_SQL = `INSERT INTO public.self_billing_drafts ${DRAFT_COLUMNS}
  VALUES ($1, $2, $3, $4::jsonb, '2026-12-04', '2027-01-03', 'SEK', 1000, 250, 1250, 'Flexavtal 2026', $5)
  RETURNING id`

async function insertDraft(s: { userId: string; companyId: string; supplierId: string }): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(INSERT_DRAFT_SQL, draftValues(s))
  return rows[0].id
}

async function refusal(promise: Promise<unknown>): Promise<PgError | null> {
  try {
    await promise
  } catch (err) {
    return err as PgError
  }
  return null
}

describe('self_billing_drafts RLS', () => {
  it('lets a writer of the active company create, claim, read and delete a draft', async () => {
    const s = await seed()
    await withUserContext(s.userId, async (client) => {
      const id = randomUUID()
      await client.query(INSERT_DRAFT_SQL, draftValues(s, id))
      const claimed = await client.query(
        `UPDATE public.self_billing_drafts SET issuing_since = now() WHERE id = $1 AND issuing_since IS NULL RETURNING id`,
        [id],
      )
      expect(claimed.rowCount).toBe(1)
      // The compare-and-set: a second claim finds it taken.
      const again = await client.query(
        `UPDATE public.self_billing_drafts SET issuing_since = now() WHERE id = $1 AND issuing_since IS NULL RETURNING id`,
        [id],
      )
      expect(again.rowCount).toBe(0)
      const read = await client.query('SELECT id FROM public.self_billing_drafts WHERE id = $1', [id])
      expect(read.rowCount).toBe(1)
      const deleted = await client.query('DELETE FROM public.self_billing_drafts WHERE id = $1', [id])
      expect(deleted.rowCount).toBe(1)
    })
  })

  it('lets a viewer read the drafts but not write them', async () => {
    const s = await seed()
    const draftId = await insertDraft(s)
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: s.companyId, userId: viewer, role: 'viewer' })
    await setActiveCompany(viewer, s.companyId)
    await withUserContext(viewer, async (client) => {
      const read = await client.query('SELECT id FROM public.self_billing_drafts WHERE id = $1', [draftId])
      expect(read.rowCount).toBe(1)
      const updated = await client.query(`UPDATE public.self_billing_drafts SET issuing_since = now() WHERE id = $1`, [draftId])
      expect(updated.rowCount).toBe(0)
      const deleted = await client.query('DELETE FROM public.self_billing_drafts WHERE id = $1', [draftId])
      expect(deleted.rowCount).toBe(0)
      await client.query('SAVEPOINT viewer_insert')
      const insertError = await refusal(client.query(INSERT_DRAFT_SQL, draftValues(s)))
      expect(insertError?.code).toBe('42501')
      await client.query('ROLLBACK TO SAVEPOINT viewer_insert')
    })
  })

  it('shows another company nothing and refuses its writes', async () => {
    const s = await seed()
    const draftId = await insertDraft(s)
    const other = await seed()
    await withUserContext(other.userId, async (client) => {
      const read = await client.query('SELECT id FROM public.self_billing_drafts WHERE id = $1', [draftId])
      expect(read.rowCount).toBe(0)
      const deleted = await client.query('DELETE FROM public.self_billing_drafts WHERE id = $1', [draftId])
      expect(deleted.rowCount).toBe(0)
      // A draft for a company that is not the caller's active one.
      await client.query('SAVEPOINT foreign_insert')
      const insertError = await refusal(client.query(INSERT_DRAFT_SQL, draftValues(s)))
      expect(insertError?.code).toBe('42501')
      await client.query('ROLLBACK TO SAVEPOINT foreign_insert')
    })
  })

  it('grants anon nothing on the table', async () => {
    const { rows } = await getPool().query<{ anon_select: boolean; anon_insert: boolean; auth_select: boolean }>(
      `SELECT has_table_privilege('anon', 'public.self_billing_drafts', 'SELECT') AS anon_select,
              has_table_privilege('anon', 'public.self_billing_drafts', 'INSERT') AS anon_insert,
              has_table_privilege('authenticated', 'public.self_billing_drafts', 'SELECT') AS auth_select`,
    )
    expect(rows[0]).toEqual({ anon_select: false, anon_insert: false, auth_select: true })
  })
})

describe('supplier_invoices.self_billing_draft_id', () => {
  const INSERT_INVOICE_SQL = `INSERT INTO public.supplier_invoices
     (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
      invoice_date, due_date, subtotal, vat_amount, total, remaining_amount, status,
      is_self_billed, self_billing_agreement_ref, self_billing_snapshot, self_billing_draft_id)
   VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, NULL,
           '2026-12-04', '2027-01-03', 1000, 250, 1250, 1250, 'registered',
           true, 'Flexavtal 2026', '{"v":1}'::jsonb, $5)
   RETURNING supplier_invoice_number`

  it('issues a draft once: a second invoice from it is refused and spends no number', async () => {
    const s = await seed()
    const draftId = randomUUID()
    const first = await getPool().query<{ supplier_invoice_number: string }>(INSERT_INVOICE_SQL, [
      randomUUID(), s.userId, s.companyId, s.supplierId, draftId,
    ])
    expect(first.rows[0].supplier_invoice_number).toBe('SF-001')

    const second = await refusal(
      getPool().query(INSERT_INVOICE_SQL, [randomUUID(), s.userId, s.companyId, s.supplierId, draftId]),
    )
    expect(second?.code).toBe('23505')
    expect(second?.message ?? '').toContain('idx_supplier_invoices_self_billing_draft')

    // The refused INSERT rolled the series back with it: the next is SF-002.
    const next = await getPool().query<{ supplier_invoice_number: string }>(INSERT_INVOICE_SQL, [
      randomUUID(), s.userId, s.companyId, s.supplierId, randomUUID(),
    ])
    expect(next.rows[0].supplier_invoice_number).toBe('SF-002')
  })

  it('leaves invoices without a draft as they were', async () => {
    const s = await seed()
    const a = await getPool().query<{ supplier_invoice_number: string }>(INSERT_INVOICE_SQL, [
      randomUUID(), s.userId, s.companyId, s.supplierId, null,
    ])
    const b = await getPool().query<{ supplier_invoice_number: string }>(INSERT_INVOICE_SQL, [
      randomUUID(), s.userId, s.companyId, s.supplierId, null,
    ])
    expect([a.rows[0].supplier_invoice_number, b.rows[0].supplier_invoice_number]).toEqual(['SF-001', 'SF-002'])
  })
})

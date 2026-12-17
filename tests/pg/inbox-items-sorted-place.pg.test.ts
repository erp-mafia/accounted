import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SORT_CONFIDENCES, SORT_DESTINATIONS, SORT_REASONS } from '@/lib/intake/sorter'
import { getPool } from '@/tests/pg/setup'
import { insertAuthUser, seedCompany } from '@/tests/pg/fixtures'

// Tests for 20261217160100_inbox_items_sorted_place.sql (validated in
// 20261217160200, its index in 20261217160300): the inflow sorter's decision on an inbox item, the
// supplier invoice it concerns and a task's Klar. The CHECKs hold the
// sorter's own vocabulary (lib/intake/sorter.ts), so a value the code can
// write is never refused and a value it cannot is.

async function failureOf(fn: () => Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await fn()
    return {}
  } catch (err) {
    return { code: (err as { code?: string }).code, constraint: (err as { constraint?: string }).constraint }
  }
}

async function seedItem(): Promise<{ companyId: string; userId: string; itemId: string; supplierInvoiceId: string }> {
  const { companyId, userId } = await seedCompany()
  const db = getPool()
  const { rows: suppliers } = await db.query<{ id: string }>(
    `INSERT INTO public.suppliers (user_id, company_id, name) VALUES ($1, $2, 'Påhittad Leverantör AB') RETURNING id::text`,
    [userId, companyId],
  )
  const supplierInvoiceId = randomUUID()
  await db.query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date,
        currency, subtotal, vat_amount, total, remaining_amount)
     VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, '1234', '2026-11-02', '2026-12-02', 'SEK', 800, 200, 1000, 1000)`,
    [supplierInvoiceId, userId, companyId, suppliers[0]!.id],
  )
  const { rows: items } = await db.query<{ id: string }>(
    `INSERT INTO public.invoice_inbox_items (company_id, user_id, source, status, extracted_data)
     VALUES ($1, $2, 'email', 'received', '{"documentKind":"supplier_invoice"}'::jsonb) RETURNING id::text`,
    [companyId, userId],
  )
  return { companyId, userId, itemId: items[0]!.id, supplierInvoiceId }
}

const SORT = `UPDATE public.invoice_inbox_items
   SET sorted_as = $2, sort_reason = $3, sort_confidence = $4, sorted_at = now(), concerns_supplier_invoice_id = $5
 WHERE id = $1`

describe('invoice_inbox_items: the sorted place', () => {
  it('adds the columns nullable, so every existing item reads as not sorted', async () => {
    const { itemId } = await seedItem()
    const { rows } = await getPool().query(
      `SELECT sorted_as, sort_reason, sort_confidence, sorted_at, concerns_supplier_invoice_id, handled_at, handled_by
         FROM public.invoice_inbox_items WHERE id = $1`,
      [itemId],
    )
    expect(rows[0]).toEqual({
      sorted_as: null,
      sort_reason: null,
      sort_confidence: null,
      sorted_at: null,
      concerns_supplier_invoice_id: null,
      handled_at: null,
      handled_by: null,
    })
  })

  it('takes every destination, reason and confidence the sorter can write', async () => {
    const { itemId, supplierInvoiceId } = await seedItem()
    for (const destination of SORT_DESTINATIONS) {
      for (const reason of SORT_REASONS[destination]) {
        for (const confidence of SORT_CONFIDENCES) {
          const link = destination === 'link_invoice' ? supplierInvoiceId : null
          await getPool().query(SORT, [itemId, destination, reason, confidence, link])
        }
      }
    }
  })

  it('refuses a destination, a confidence or a reason outside the vocabulary, and a reason in words', async () => {
    const { itemId } = await seedItem()
    const db = getPool()
    expect(await failureOf(() => db.query(SORT, [itemId, 'arkiv', 'arkiv_type', 'likely', null]))).toMatchObject({
      code: '23514',
      constraint: 'invoice_inbox_items_sorted_as_check',
    })
    expect(await failureOf(() => db.query(SORT, [itemId, 'inkommande', 'purchase', 'certain', null]))).toMatchObject({
      constraint: 'invoice_inbox_items_sort_confidence_check',
    })
    expect(await failureOf(() => db.query(SORT, [itemId, 'inkommande', 'Från Påhittad AB', 'likely', null]))).toMatchObject({
      constraint: 'invoice_inbox_items_sort_reason_check',
    })
  })

  it('writes a decision whole or not at all, a link only with link_invoice, a Klar only on a task', async () => {
    const { itemId, supplierInvoiceId, userId } = await seedItem()
    const db = getPool()
    expect(await failureOf(() => db.query(`UPDATE public.invoice_inbox_items SET sorted_as = 'inkommande' WHERE id = $1`, [itemId]))).toMatchObject({
      constraint: 'invoice_inbox_items_sort_decision_whole_check',
    })
    expect(await failureOf(() => db.query(SORT, [itemId, 'inkommande', 'purchase', 'strong', supplierInvoiceId]))).toMatchObject({
      constraint: 'invoice_inbox_items_concerns_link_check',
    })
    await db.query(SORT, [itemId, 'inkommande', 'purchase', 'strong', null])
    expect(await failureOf(() => db.query(`UPDATE public.invoice_inbox_items SET handled_at = now(), handled_by = $2 WHERE id = $1`, [itemId, userId]))).toMatchObject({
      constraint: 'invoice_inbox_items_handled_check',
    })
    await db.query(SORT, [itemId, 'task', 'authority_letter', 'likely', null])
    expect(await failureOf(() => db.query(`UPDATE public.invoice_inbox_items SET handled_by = $2 WHERE id = $1`, [itemId, userId]))).toMatchObject({
      constraint: 'invoice_inbox_items_handled_check',
    })
    await db.query(`UPDATE public.invoice_inbox_items SET handled_at = now(), handled_by = $2 WHERE id = $1`, [itemId, userId])
  })

  it('refuses a link to an invoice that does not exist, and lets go of one that is deleted', async () => {
    const { itemId, supplierInvoiceId } = await seedItem()
    const db = getPool()
    expect(await failureOf(() => db.query(SORT, [itemId, 'link_invoice', 'reminder_invoice_number', 'exact', randomUUID()]))).toMatchObject({
      code: '23503',
      constraint: 'invoice_inbox_items_concerns_supplier_invoice_id_fkey',
    })
    await db.query(SORT, [itemId, 'link_invoice', 'reminder_invoice_number', 'exact', supplierInvoiceId])
    await db.query('DELETE FROM public.supplier_invoices WHERE id = $1', [supplierInvoiceId])
    const { rows } = await db.query('SELECT sorted_as, concerns_supplier_invoice_id FROM public.invoice_inbox_items WHERE id = $1', [itemId])
    expect(rows[0]).toEqual({ sorted_as: 'link_invoice', concerns_supplier_invoice_id: null })
  })

  it('names who marked a task Klar by a user that exists', async () => {
    const { itemId } = await seedItem()
    const db = getPool()
    await db.query(SORT, [itemId, 'task', 'authority_letter', 'likely', null])
    expect(await failureOf(() => db.query(`UPDATE public.invoice_inbox_items SET handled_at = now(), handled_by = $2 WHERE id = $1`, [itemId, randomUUID()]))).toMatchObject({
      code: '23503',
      constraint: 'invoice_inbox_items_handled_by_fkey',
    })
    const someone = await insertAuthUser()
    await db.query(`UPDATE public.invoice_inbox_items SET handled_at = now(), handled_by = $2 WHERE id = $1`, [itemId, someone])
  })

  it('validated every constraint it added', async () => {
    const { rows } = await getPool().query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conrelid = 'public.invoice_inbox_items'::regclass
          AND conname IN ('invoice_inbox_items_sorted_as_check', 'invoice_inbox_items_sort_confidence_check',
                          'invoice_inbox_items_sort_reason_check', 'invoice_inbox_items_sort_decision_whole_check',
                          'invoice_inbox_items_concerns_link_check', 'invoice_inbox_items_handled_check',
                          'invoice_inbox_items_concerns_supplier_invoice_id_fkey', 'invoice_inbox_items_handled_by_fkey')`,
    )
    expect(rows).toHaveLength(8)
    expect(rows.every((r) => r.convalidated)).toBe(true)
  })

  it('indexes the link, built concurrently in a migration of its own, valid and partial', async () => {
    const { rows } = await getPool().query<{ valid: boolean; def: string }>(
      `SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = 'idx_invoice_inbox_items_concerns_supplier_invoice'`,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.valid).toBe(true)
    expect(rows[0]!.def).toContain('WHERE (concerns_supplier_invoice_id IS NOT NULL)')
  })

  it('registers DocumentSorted, so the decision is never lost from the history', async () => {
    const { rows } = await getPool().query(`SELECT 1 FROM public.processing_event_types WHERE event_type = 'DocumentSorted'`)
    expect(rows).toHaveLength(1)
  })
})

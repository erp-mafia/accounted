/**
 * What a partial credit leaves open on its original, written over a real
 * PostgREST and Postgres (settleOriginalAfterPartialCredit,
 * lib/invoices/issue-credit-note.ts). The write is a compare-and-set on
 * paid_amount, a PostgREST filter, and invoices.paid_amount has no default:
 * an issued invoice nobody has paid can carry NULL, and `paid_amount = 0`
 * never matches a NULL in SQL. A mock cannot vouch for that.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { settleOriginalAfterPartialCredit } from '@/lib/invoices/issue-credit-note'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

describe('the open amount a partial credit writes to its original, over a real PostgREST', () => {
  const supabase = createToolPgClient()
  let companyId: string
  let userId: string
  let customerId: string

  beforeAll(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId
    userId = seed.userId
    customerId = randomUUID()
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
      [customerId, userId, companyId],
    )
  })

  /** An issued original of 12 500 with `paid` stored as paid_amount, and an issued partial credit note of 2 500 against it. */
  async function partlyCredited(paid: number | null): Promise<string> {
    const pool = getPool()
    const originalId = randomUUID()
    const number = `F-${originalId.slice(0, 8)}`
    await pool.query(
      `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status,
         document_type, currency, subtotal, vat_amount, total, vat_treatment, paid_amount, remaining_amount)
       VALUES ($1, $2, $3, $4, $5, '2026-11-02', '2026-12-31', 'sent', 'invoice', 'SEK', 10000, 2500, 12500, 'standard_25', $6, 12500)`,
      [originalId, userId, companyId, customerId, number, paid],
    )
    await pool.query(
      `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status,
         document_type, currency, subtotal, vat_amount, total, vat_treatment, credited_invoice_id, creation_complete)
       VALUES ($1, $2, $3, $4, $5, '2026-12-04', '2026-12-04', 'sent', 'invoice', 'SEK', -2000, -500, -2500, 'standard_25', $6, true)`,
      [randomUUID(), userId, companyId, customerId, `KR-${number}-1`, originalId],
    )
    return originalId
  }

  async function stored(invoiceId: string) {
    const { rows } = await getPool().query<{ status: string; paid_amount: string | null; remaining_amount: string }>(
      `SELECT status, paid_amount, remaining_amount FROM public.invoices WHERE id = $1`,
      [invoiceId],
    )
    return { status: rows[0].status, paid: rows[0].paid_amount === null ? null : Number(rows[0].paid_amount), remaining: Number(rows[0].remaining_amount) }
  }

  it('an original whose paid_amount was never written (NULL) gets 12 500 - 2 500 open', async () => {
    const originalId = await partlyCredited(null)

    const result = await settleOriginalAfterPartialCredit(supabase, companyId, originalId)

    expect(result).toMatchObject({ moved: true, changed: true, error: null })
    expect(await stored(originalId)).toEqual({ status: 'sent', paid: null, remaining: 10000 })
  })

  it('an original with paid_amount 0 gets the same', async () => {
    const originalId = await partlyCredited(0)

    const result = await settleOriginalAfterPartialCredit(supabase, companyId, originalId)

    expect(result).toMatchObject({ moved: true, changed: true, error: null })
    expect(await stored(originalId)).toEqual({ status: 'sent', paid: 0, remaining: 10000 })
  })
})

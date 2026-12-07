/**
 * What a partial credit leaves open on its original, written over a real
 * PostgREST and Postgres (settleOriginalAfterPartialCredit,
 * lib/bookkeeping/settle-original-after-credit.ts). The write is a
 * compare-and-set on paid_amount and remaining_amount, PostgREST filters, and
 * invoices.paid_amount has no default: an issued invoice nobody has paid can
 * carry NULL, and `paid_amount = 0` never matches a NULL in SQL. A mock
 * cannot vouch for that.
 *
 * Two partial credits of one original issued at the same moment each read
 * the credit notes, then write: the writes are played here in the orders
 * that matter, one request held back between its read and its write.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { settleOriginalAfterPartialCredit } from '@/lib/bookkeeping/settle-original-after-credit'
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

  /** A second partial credit note of 1 000 against the original, still a draft: its issue flips it to sent. */
  async function secondCreditDraft(originalId: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status,
         document_type, currency, subtotal, vat_amount, total, vat_treatment, credited_invoice_id, creation_complete)
       VALUES ($1, $2, $3, $4, $5, '2026-12-04', '2026-12-04', 'draft', 'invoice', 'SEK', -800, -200, -1000, 'standard_25', $6, true)`,
      [id, userId, companyId, customerId, `KR-${id.slice(0, 8)}-2`, originalId],
    )
    return id
  }

  /** issueCreditNoteDraft's compare-and-set: the second credit note is issued and now counts. */
  async function issue(creditNoteId: string): Promise<void> {
    const { rowCount } = await getPool().query(
      `UPDATE public.invoices SET status = 'sent' WHERE id = $1 AND status = 'draft'`,
      [creditNoteId],
    )
    expect(rowCount).toBe(1)
  }

  /** A writer whose first write to invoices waits until released: stopped between its read and its write. */
  function heldWriter() {
    let reachedWrite!: () => void
    const atWrite = new Promise<void>((resolve) => {
      reachedWrite = resolve
    })
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding = true
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (holding && method === 'PATCH' && new URL(url).pathname === '/invoices') {
          holding = false
          reachedWrite()
          await released
        }
      },
    })
    return { client, atWrite, release }
  }

  it('two partial credits at the same moment: the write of the one that read before the other was issued does not win', async () => {
    const originalId = await partlyCredited(0)
    const secondId = await secondCreditDraft(originalId)

    // The first credit has read its original: only its own credit note is issued.
    const first = heldWriter()
    const firstSettle = settleOriginalAfterPartialCredit(first.client, companyId, originalId)
    await first.atWrite

    // The second is issued and settles in full meanwhile: both credit notes count.
    await issue(secondId)
    const second = await settleOriginalAfterPartialCredit(supabase, companyId, originalId)
    expect(second).toMatchObject({ moved: true, error: null })
    expect((await stored(originalId)).remaining).toBe(9000)

    // The first write lands last.
    first.release()
    expect(await firstSettle).toMatchObject({ moved: true, error: null })

    // 12 500 less the two credit notes, 2 500 and 1 000.
    expect(await stored(originalId)).toEqual({ status: 'sent', paid: 0, remaining: 9000 })
  })

  it('two partial credits at the same moment: the one that read both writes last and is not refused', async () => {
    const originalId = await partlyCredited(0)
    const secondId = await secondCreditDraft(originalId)

    const first = heldWriter()
    const firstSettle = settleOriginalAfterPartialCredit(first.client, companyId, originalId)
    await first.atWrite

    // The second reads both credit notes, then waits at its write.
    await issue(secondId)
    const second = heldWriter()
    const secondSettle = settleOriginalAfterPartialCredit(second.client, companyId, originalId)
    await second.atWrite

    first.release()
    expect(await firstSettle).toMatchObject({ moved: true, error: null })
    second.release()
    expect(await secondSettle).toMatchObject({ moved: true, error: null })

    expect(await stored(originalId)).toEqual({ status: 'sent', paid: 0, remaining: 9000 })
  })
})

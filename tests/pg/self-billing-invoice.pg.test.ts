import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from '@/tests/pg/setup'
import { seedCompany } from '@/tests/pg/fixtures'

/**
 * Constraints added by 20260613100000_self_billing_received_invoices.sql:
 *   - invoices_self_billed_numbering: a self-billed row carries the
 *     counterparty's number in external_invoice_number and never an own one.
 *   - invoices_sent_requires_number: loosened so a self-billed row may be 'sent'
 *     with a NULL own invoice_number (its löpnummer is the external number).
 */
describe('self-billing invoice constraints', () => {
  async function insertSelfBilled(params: {
    userId: string
    companyId: string
    customerId?: string
    status?: string
    invoiceNumber?: string | null
    externalNumber?: string | null
    isSelfBilled?: boolean
  }): Promise<string> {
    const id = randomUUID()
    const customerId = params.customerId ?? randomUUID()
    if (!params.customerId) {
      await getPool().query(
        `INSERT INTO public.customers (id, user_id, company_id, name)
         VALUES ($1, $2, $3, 'Stora Bolaget AB')`,
        [customerId, params.userId, params.companyId],
      )
    }
    await getPool().query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number,
          is_self_billed, external_invoice_number, received_date,
          invoice_date, due_date, currency, subtotal, vat_amount, total,
          vat_treatment, vat_rate, moms_ruta, status)
       VALUES ($1, $2, $3, $4, $5,
               $6, $7, '2026-06-02',
               '2026-06-01', '2026-06-30', 'SEK', 10000, 2500, 12500,
               'standard_25', 25, '05', $8)`,
      [
        id,
        params.userId,
        params.companyId,
        customerId,
        params.invoiceNumber ?? null,
        params.isSelfBilled ?? true,
        params.externalNumber ?? null,
        params.status ?? 'sent',
      ],
    )
    return id
  }

  it('accepts a self-billed sale: external number set, own number null, status sent', async () => {
    const { userId, companyId } = await seedCompany()

    const id = await insertSelfBilled({
      userId,
      companyId,
      externalNumber: 'KUND-55012',
      invoiceNumber: null,
      status: 'sent',
    })

    const { rows } = await getPool().query<{ is_self_billed: boolean; external_invoice_number: string }>(
      'SELECT is_self_billed, external_invoice_number FROM public.invoices WHERE id = $1',
      [id],
    )
    expect(rows[0]!.is_self_billed).toBe(true)
    expect(rows[0]!.external_invoice_number).toBe('KUND-55012')
  })

  it('rejects concurrent copies for the same customer and permits the same number for another customer', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = randomUUID()
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name)
       VALUES ($1, $2, $3, 'Stora Bolaget AB')`,
      [customerId, userId, companyId],
    )
    const results = await Promise.allSettled([
      insertSelfBilled({ userId, companyId, customerId, externalNumber: 'SF-123' }),
      insertSelfBilled({ userId, companyId, customerId, externalNumber: ' SF-123 ' }),
    ])

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: '23505', message: expect.stringContaining('SELF_BILLED_INVOICE_DUPLICATE') },
    })
    await expect(insertSelfBilled({ userId, companyId, externalNumber: 'SF-123' })).resolves.toEqual(expect.any(String))
  })

  it('lets a credited registration be registered again, and refuses taking the old one back out of credited', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = randomUUID()
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name)
       VALUES ($1, $2, $3, 'Stora Bolaget AB')`,
      [customerId, userId, companyId],
    )
    const wrong = await insertSelfBilled({ userId, companyId, customerId, externalNumber: 'SF-200' })
    await getPool().query(`UPDATE public.invoices SET status = 'credited' WHERE id = $1`, [wrong])

    await expect(insertSelfBilled({ userId, companyId, customerId, externalNumber: 'SF-200' })).resolves.toEqual(expect.any(String))
    await expect(
      getPool().query(`UPDATE public.invoices SET status = 'sent' WHERE id = $1`, [wrong]),
    ).rejects.toMatchObject({ code: '23505' })
  })

  it('leaves numbers that already repeat alone (one stored with a tab): they can still be credited, and a new copy is refused', async () => {
    const { userId, companyId } = await seedCompany()
    const customerId = randomUUID()
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name)
       VALUES ($1, $2, $3, 'Stora Bolaget AB')`,
      [customerId, userId, companyId],
    )
    // Two rows that shared a number before the trigger existed.
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('ALTER TABLE public.invoices DISABLE TRIGGER invoices_self_billed_number_once')
      for (const [id, number] of [[randomUUID(), 'SF-300'], [randomUUID(), '\tSF-300 ']]) {
        await client.query(
          `INSERT INTO public.invoices
             (id, user_id, company_id, customer_id, is_self_billed, external_invoice_number, received_date,
              invoice_date, due_date, currency, subtotal, vat_amount, total,
              vat_treatment, vat_rate, moms_ruta, status)
           VALUES ($1, $2, $3, $4, true, $5, '2026-06-02',
                   '2026-06-01', '2026-06-30', 'SEK', 10000, 2500, 12500,
                   'standard_25', 25, '05', 'sent')`,
          [id, userId, companyId, customerId, number],
        )
      }
      await client.query('ALTER TABLE public.invoices ENABLE TRIGGER invoices_self_billed_number_once')
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.invoices WHERE company_id = $1 AND btrim(external_invoice_number, E' \\t') = 'SF-300' ORDER BY external_invoice_number DESC`,
      [companyId],
    )
    expect(rows).toHaveLength(2)

    await expect(
      getPool().query(`UPDATE public.invoices SET status = 'credited' WHERE id = $1`, [rows[0]!.id]),
    ).resolves.toMatchObject({ rowCount: 1 })
    await expect(insertSelfBilled({ userId, companyId, customerId, externalNumber: 'SF-300' })).rejects.toMatchObject({
      code: '23505',
    })
  })

  it('rejects a self-billed row that also carries an own invoice_number', async () => {
    const { userId, companyId } = await seedCompany()

    await expect(
      insertSelfBilled({ userId, companyId, externalNumber: 'KUND-55012', invoiceNumber: 'F-2026001' }),
    ).rejects.toThrow(/invoices_self_billed_numbering/i)
  })

  it('rejects a self-billed row with no external_invoice_number', async () => {
    const { userId, companyId } = await seedCompany()

    await expect(
      insertSelfBilled({ userId, companyId, externalNumber: null, invoiceNumber: null }),
    ).rejects.toThrow(/invoices_self_billed_numbering/i)
  })

  it('still rejects a NON-self-billed sent invoice with a NULL number', async () => {
    const { userId, companyId } = await seedCompany()

    await expect(
      insertSelfBilled({
        userId,
        companyId,
        isSelfBilled: false,
        externalNumber: null,
        invoiceNumber: null,
        status: 'sent',
      }),
    ).rejects.toThrow(/invoices_sent_requires_number/i)
  })
})

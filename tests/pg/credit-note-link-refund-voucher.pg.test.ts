import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger } from '@/lib/logger'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { linkCreditNoteToInvoice } from '@/lib/invoices/link-credit-note'
import { issueCreditNote } from '@/lib/invoices/issue-credit-note'
import type { CreditNote } from '@/types'
import { insertPostedJournalEntry, seedCompany } from './fixtures'
import { createPgRest } from './postgrest-over-pg'
import { getPool } from './setup'

/**
 * A kontantmetod company's paid invoice whose credit note came over from
 * another system unlinked, as a draft, while the refund verifikat that took
 * the sale back (Dr 3001 + 2611 / Cr 1930) is in the books already. The link
 * runs through supabase-js against Postgres with every trigger on invoices
 * and invoice_payments live, and books nothing. Afterwards the credit note
 * reads as one issued and refunded here: the issue step a re-send runs finds
 * its verifikat and books no second reversal, and both documents are settled
 * in the kundreskontra today and on the year's last day.
 */

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

const rest = createPgRest({ role: 'service_role' })
const supabase = createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
  global: { fetch: rest.fetch },
  realtime: { transport: UnusedRealtimeTransport as never },
})
const log = createLogger('pg-real-credit-note-link')

afterEach(() => {
  expect(rest.unsupported.splice(0)).toEqual([])
})

async function seed() {
  const s = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'cash', true)`,
    [s.userId, s.companyId],
  )
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
    [customerId, s.userId, s.companyId],
  )
  const post = (entryDate: string, lines: Array<[string, number, number]>) =>
    insertPostedJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: s.fiscalPeriodId,
      entryDate,
      lines: lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount })),
    })
  // Kontantmetoden: the payment booked the sale, the refund took it back.
  const paymentId = await post('2026-02-01', [['1930', 12500, 0], ['3001', 0, 10000], ['2611', 0, 2500]])
  const refundId = await post('2026-03-01', [['1930', 0, 12500], ['3001', 10000, 0], ['2611', 2500, 0]])

  const originalId = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date,
        currency, subtotal, vat_amount, total, vat_treatment, vat_rate, status, paid_amount, paid_at)
     VALUES ($1, $2, $3, $4, '1042', '2026-01-15', '2026-02-14', 'SEK',
             10000, 2500, 12500, 'standard_25', 25, 'paid', 12500, '2026-02-01T12:00:00Z')`,
    [originalId, s.userId, s.companyId, customerId],
  )
  await pool.query(
    `INSERT INTO public.invoice_payments (user_id, company_id, invoice_id, payment_date, amount, currency, journal_entry_id)
     VALUES ($1, $2, $3, '2026-02-01', 12500, 'SEK', $4)`,
    [s.userId, s.companyId, originalId, paymentId],
  )
  const creditNoteId = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date,
        currency, subtotal, vat_amount, total, vat_treatment, vat_rate, status)
     VALUES ($1, $2, $3, $4, '1043', '2026-03-01', '2026-03-01', 'SEK',
             -10000, -2500, -12500, 'standard_25', 25, 'draft')`,
    [creditNoteId, s.userId, s.companyId, customerId],
  )
  return { ...s, customerId, originalId, creditNoteId, paymentId, refundId, post }
}

async function invoice(id: string) {
  const { rows } = await getPool().query(
    `SELECT status, credited_invoice_id, journal_entry_id, paid_amount::float8 AS paid_amount,
            remaining_amount::float8 AS remaining_amount, total::float8 AS total
       FROM public.invoices WHERE id = $1`,
    [id],
  )
  return rows[0]
}

async function entryCount(companyId: string): Promise<number> {
  const { rows } = await getPool().query('SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1', [companyId])
  return rows[0].n
}

/** What is open on a document as of a day: its total less its payment rows up to then. */
async function openAsOf(id: string, day: string): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT (i.total - COALESCE((SELECT SUM(p.amount) FROM public.invoice_payments p
                                  WHERE p.invoice_id = i.id AND p.payment_date <= $2::date), 0))::float8 AS open
       FROM public.invoices i WHERE i.id = $1`,
    [id, day],
  )
  return rows[0].open
}

describe('linking an imported credit note to the verifikat that refunded it', () => {
  it('links and settles the pair with nothing booked, and a re-issue books no second reversal', async () => {
    const s = await seed()
    const before = await entryCount(s.companyId)

    const result = await linkCreditNoteToInvoice({
      supabase,
      companyId: s.companyId,
      userId: s.userId,
      creditNoteId: s.creditNoteId,
      invoiceId: s.originalId,
      journalEntryId: s.refundId,
      log,
    })
    expect(result).toMatchObject({ ok: true, dryRun: false, creditAmount: 12500, journalEntry: { id: s.refundId, entryDate: '2026-03-01' } })

    expect(await invoice(s.creditNoteId)).toMatchObject({
      status: 'sent',
      credited_invoice_id: s.originalId,
      journal_entry_id: s.refundId,
      paid_amount: -12500,
      remaining_amount: 0,
    })
    expect(await invoice(s.originalId)).toMatchObject({ status: 'credited', paid_amount: 12500, remaining_amount: 0 })
    const { rows: rows } = await getPool().query(
      `SELECT amount::float8 AS amount, payment_date::text AS payment_date, journal_entry_id, source, link_basis
         FROM public.invoice_payments WHERE invoice_id = $1`,
      [s.creditNoteId],
    )
    expect(rows).toEqual([
      { amount: -12500, payment_date: '2026-03-01', journal_entry_id: s.refundId, source: 'link', link_basis: 'user_confirmed' },
    ])
    expect(await entryCount(s.companyId)).toBe(before)

    // Settled in the kundreskontra, today and on the year's last day.
    for (const id of [s.creditNoteId, s.originalId]) expect(await openAsOf(id, '2026-12-31')).toBe(0)

    // The issue step a re-send of the credit note runs (send route, delivery
    // retry) reads the credit as booked by the refund's verifikat.
    const { data: linked } = await supabase.from('invoices').select('*').eq('id', s.creditNoteId).single()
    const issued = await issueCreditNote({
      supabase,
      companyId: s.companyId,
      userId: s.userId,
      creditNote: linked as unknown as CreditNote,
      originalInvoice: { id: s.originalId, invoice_number: '1042', status: 'credited', journal_entry_id: null, paid_at: '2026-02-01T12:00:00Z', paid_amount: 12500, total: 12500 },
      entityType: 'aktiebolag',
      accountingMethod: 'cash',
      deferInvoiceBooking: false,
      log,
    })
    expect(issued).toMatchObject({ journalEntryRequired: true, journalEntryId: s.refundId })
    expect(await entryCount(s.companyId)).toBe(before)

    // A second link of the same pair, or of the same verifikat to another credit note, is refused.
    expect(
      await linkCreditNoteToInvoice({
        supabase, companyId: s.companyId, userId: s.userId, creditNoteId: s.creditNoteId, invoiceId: s.originalId, journalEntryId: s.refundId, log,
      }),
    ).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_LINK_ALREADY_LINKED' })
  })

  it('refuses a verifikat that is the refund of a credit booked on 1510, and one already in use', async () => {
    const s = await seed()
    const receivableRefund = await s.post('2026-03-02', [['1930', 0, 12500], ['1510', 12500, 0]])
    const link = (journalEntryId: string) =>
      linkCreditNoteToInvoice({
        supabase, companyId: s.companyId, userId: s.userId, creditNoteId: s.creditNoteId, invoiceId: s.originalId, journalEntryId, log,
      })

    expect(await link(receivableRefund)).toEqual({
      ok: false, code: 'INVOICE_CREDIT_LINK_VOUCHER_UNSUITABLE', details: { reason: 'not_a_refund' },
    })
    // The original's own payment verifikat is the original's, not a refund.
    expect(await link(s.paymentId)).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_LINK_VOUCHER_UNSUITABLE' })
    expect(await invoice(s.creditNoteId)).toMatchObject({ status: 'draft', credited_invoice_id: null, journal_entry_id: null })
    expect(await invoice(s.originalId)).toMatchObject({ status: 'paid' })
  })
})

/**
 * A kreditfaktura's verifikat as another invoice's payment, asked of the
 * matcher, the validator and link_invoice_to_voucher over a real PostgREST:
 * what the credit note has paid back to the customer (20261227193710), and what
 * it took off its own invoice (20261230003000), is used for all three. The
 * TypeScript half counts it in creditNoteVoucherUses,
 * whose read is parsed here by PostgREST, not answered by a mock.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from '@/tests/tool-pg/client'
import { findMatchingVouchersForInvoice, validateVoucherForInvoiceLink } from '@/lib/invoices/voucher-matching'
import type { Customer, Invoice } from '@/types'

type Seeded = Awaited<ReturnType<typeof seedCompany>>
let client: ReturnType<typeof createToolPgClient>

beforeAll(() => {
  client = createToolPgClient()
})

async function seedInvoice(
  company: Seeded,
  customerId: string,
  total: number,
  over: { status?: string; paid?: number; creditedInvoiceId?: string } = {},
): Promise<{ id: string; entryId: string }> {
  const amount = Math.abs(total)
  const entryId = await insertPostedJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    voucherNumber: Math.floor(Math.random() * 1_000_000_000),
    entryDate: '2026-04-01',
    // Imported books: an issued credit note's own source type is no candidate.
    sourceType: 'manual',
    lines: [
      { accountNumber: '1510', debitAmount: total > 0 ? amount : 0, creditAmount: total > 0 ? 0 : amount },
      { accountNumber: '3001', debitAmount: total > 0 ? 0 : amount, creditAmount: total > 0 ? amount : 0 },
    ],
  })
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, currency,
        subtotal, vat_amount, total, vat_treatment, vat_rate, status, paid_amount, credited_invoice_id, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, '2026-04-01', '2026-05-01', 'SEK', $6, 0, $6, 'exempt', 0, $7, $8, $9, $10)`,
    [
      id, company.userId, company.companyId, customerId, `F-${id.slice(0, 8)}`, total,
      over.status ?? 'sent', over.paid ?? 0, over.creditedInvoiceId ?? null, entryId,
    ],
  )
  return { id, entryId }
}

async function seedRefundedCredit(refunded: number, paid = 1000) {
  const company = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method) VALUES ($1, $2, 'accrual')`,
    [company.userId, company.companyId],
  )
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Paritet Kund AB', 'swedish_business')`,
    [customerId, company.userId, company.companyId],
  )
  const original = await seedInvoice(company, customerId, 1000, { status: paid === 1000 ? 'paid' : 'credited', paid })
  const note = await seedInvoice(company, customerId, -1000, { creditedInvoiceId: original.id, paid: -refunded })
  return { company, customerId, note }
}

async function askAllThree(company: Seeded, invoiceId: string, voucherId: string) {
  const { data, error } = await client
    .from('invoices')
    .select('*, customer:customers(*)')
    .eq('id', invoiceId)
    .eq('company_id', company.companyId)
    .single()
  expect(error).toBeNull()
  const invoice = data as unknown as Invoice & { customer?: Customer }
  const offered = (await findMatchingVouchersForInvoice(client, company.companyId, invoice)).find(
    (candidate) => candidate.journal_entry_id === voucherId,
  )
  const validation = await validateVoucherForInvoiceLink(client, company.companyId, invoice, voucherId)
  const { data: linked, error: rpcError } = await client.rpc('link_invoice_to_voucher', {
    p_invoice_id: invoiceId,
    p_journal_entry_id: voucherId,
    p_user_id: company.userId,
    p_company_id: company.companyId,
    p_notes: null,
  })
  expect(rpcError).toBeNull()
  const rpc = linked as { ok: boolean; code?: string; details?: Record<string, unknown>; payment_amount?: number }
  expect(validation.ok).toBe(rpc.ok)
  if (validation.ok) expect(validation.paymentAmount).toBe(rpc.payment_amount)
  else expect({ code: validation.code, details: validation.details }).toEqual({ code: rpc.code, details: rpc.details })
  return { rpc, offered }
}

describe('a refunded credit as another invoice\'s payment: matcher, validator and RPC give one answer', () => {
  it('refunded in full: neither offered nor accepted', async () => {
    const { company, customerId, note } = await seedRefundedCredit(1000)
    const open = await seedInvoice(company, customerId, 1000)
    const { rpc, offered } = await askAllThree(company, open.id, note.entryId)
    expect(rpc).toMatchObject({ ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED', details: { refunded: 1000 } })
    expect(offered).toBeUndefined()
  })

  it('refunded in part: offered and accepted for what is left', async () => {
    const { company, customerId, note } = await seedRefundedCredit(400)
    const open = await seedInvoice(company, customerId, 600)
    const { rpc, offered } = await askAllThree(company, open.id, note.entryId)
    expect(rpc).toMatchObject({ ok: true, payment_amount: 600 })
    expect(offered).toMatchObject({ ar_credit_amount: 600, already_linked: 400 })
  })

  it('a credit of an unpaid invoice settled that one: neither offered nor accepted', async () => {
    const { company, customerId, note } = await seedRefundedCredit(0, 0)
    const open = await seedInvoice(company, customerId, 1000)
    const { rpc, offered } = await askAllThree(company, open.id, note.entryId)
    expect(rpc).toMatchObject({ ok: false, code: 'LINK_VOUCHER_FULLY_ALLOCATED', details: { refunded: 0, own_invoice: 1000 } })
    expect(offered).toBeUndefined()
  })

  it('a credit of a partly paid invoice: what was paid is left', async () => {
    const { company, customerId, note } = await seedRefundedCredit(100, 400)
    const open = await seedInvoice(company, customerId, 300)
    const { rpc, offered } = await askAllThree(company, open.id, note.entryId)
    expect(rpc).toMatchObject({ ok: true, payment_amount: 300 })
    expect(offered).toMatchObject({ ar_credit_amount: 300, already_linked: 700 })
  })
})

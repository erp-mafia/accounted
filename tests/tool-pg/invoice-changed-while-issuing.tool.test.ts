/**
 * An invoice is issued as it was read, or not at all.
 *
 * Every door reads the draft, takes a number, renders the PDF and fetches a
 * payment link before the issue step marks it sent and posts its verifikat.
 * A draft can be saved again in that time, from another tab or over the API,
 * and the issue step asked only whether it was still a draft: the customer
 * got the PDF of the invoice that was read, the books its verifikat, and the
 * stored invoice said something else.
 *
 * Over a real PostgREST and Postgres.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ userId: '', companyId: '', supabase: undefined as unknown }))

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})
// The editor's session: the owner of the seeded company, on the client a test gives it.
vi.mock('@/lib/api/with-route-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/with-route-context')>()),
  withRouteContext:
    (_operation: string, handler: (...args: unknown[]) => unknown) =>
    (request: Request, params: unknown) =>
      handler(
        request,
        { supabase: session.supabase, companyId: session.companyId, user: { id: session.userId }, log, requestId: 'test' },
        params,
      ),
}))
// An API key of the same owner, on the same client.
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    createServiceClientNoCookies: () => session.supabase ?? createToolPgClient(),
    validateApiKey: async () => ({
      userId: session.userId,
      companyId: session.companyId,
      apiKeyId: null,
      apiKeyName: 'Nyckel',
      scopes: ['invoices:write'],
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      serviceAccount: null,
    }),
  }
})

import { applyPaymentLinkToInvoice, renewPaymentLinkOfEarlierTry } from '@/lib/extensions/payment-links'
import { extensionRegistry } from '@/lib/extensions/registry'
import type { InvoiceWriteItemRow } from '@/lib/invoices/build-invoice-write'
import { ensureInvoiceNumber } from '@/lib/invoices/ensure-invoice-number'
import { bookingRowsMadeFrom } from '@/lib/invoices/invoice-as-read'
import { snapshotInvoicePayee } from '@/lib/invoices/invoice-payee'
import { issueAndBookInvoice, markInvoiceSentAndBook, type IssuableInvoice } from '@/lib/invoices/issue-and-book-invoice'
import { refreshDraftRate } from '@/lib/invoices/refresh-draft-rate'
import { replaceInvoiceItems } from '@/lib/invoices/replace-invoice-items'
import { PATCH as saveInEditor } from '@/app/api/invoices/[id]/route'
import { PATCH as editOverApi } from '@/app/api/v1/companies/[companyId]/invoices/[id]/route'
import type { CompanySettings } from '@/types'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as never
const settings = { accounting_method: 'accrual', entity_type: 'aktiebolag', vat_registered: true } as CompanySettings

async function draft({ numbered = true } = {}) {
  const { userId, companyId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const customer = async (name: string) => {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, $4, 'swedish_business', 'SE')`,
      [id, userId, companyId, name],
    )
    return id
  }
  const customerId = await customer('Kund AB')
  const invoiceId = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
        currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
     VALUES ($1, $2, $3, $4, $5, '2026-03-10', '2026-04-09', 'draft', 'invoice', 'SEK', 1000, 250, 1250, 0, 1250, 'standard_25', 25)`,
    [invoiceId, userId, companyId, customerId, numbered ? `F-${invoiceId.slice(0, 8)}` : null],
  )
  await pool.query(
    `INSERT INTO public.invoice_items (invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount)
     VALUES ($1, 0, 'Konsulttimme', 1, 'st', 1000, 1000, 25, 250)`,
    [invoiceId],
  )
  const supabase = createToolPgClient()
  /** The invoice as a door reads it. */
  const read = async () => {
    const { data, error } = await supabase
      .from('invoices')
      .select('*, customer:customers(*), items:invoice_items(*)')
      .eq('id', invoiceId)
      .single()
    if (error) throw error
    return data as IssuableInvoice
  }
  const issue = (invoice: IssuableInvoice, overrides: Partial<CompanySettings> = {}) =>
    markInvoiceSentAndBook({ supabase, companyId, userId, invoice, settings: { ...settings, ...overrides }, log })
  /** What an edit of the draft does to the row, with its own condition on the status. */
  const save = async (set: string, values: unknown[] = []) => {
    const { rowCount } = await pool.query(
      `UPDATE public.invoices SET ${set}, updated_at = now() WHERE id = $1 AND status = 'draft'`,
      [invoiceId, ...values],
    )
    expect(rowCount).toBe(1)
  }
  /** What the same edit does to its lines after that: all of them replaced, with `change` made. */
  const saveLines = async (change: Partial<InvoiceWriteItemRow> = {}) => {
    const { rows } = await pool.query(
      `SELECT sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount, revenue_account
         FROM public.invoice_items WHERE invoice_id = $1`,
      [invoiceId],
    )
    const items: InvoiceWriteItemRow[] = rows.map((row) => ({ ...row, ...change }))
    expect(await replaceInvoiceItems(supabase, invoiceId, items)).toEqual({ ok: true })
  }
  /** The receivable the books hold for the invoice, and how many verifikat. */
  const books = async () => {
    const { rows } = await pool.query<{ entries: string; receivable: string }>(
      `SELECT count(DISTINCT e.id) AS entries, coalesce(sum(l.debit_amount - l.credit_amount) FILTER (WHERE l.account_number = '1510'), 0) AS receivable
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND e.source_id = $2 AND e.status = 'posted'`,
      [companyId, invoiceId],
    )
    return { verifikat: Number(rows[0]!.entries), receivable: Number(rows[0]!.receivable) }
  }
  return { supabase, companyId, customer, read, issue, save, saveLines, books }
}

const NOTHING_BOOKED = { verifikat: 0, receivable: 0 }

/** Riksbanken's rate of the draft's day, in the shared cache, so nothing calls out. No other test uses NOK. */
const cacheTheDaysRate = () =>
  getPool().query(
    `INSERT INTO public.exchange_rates (currency, rate_date, rate, observation_date)
     VALUES ('NOK', '2026-03-10', 1.0325, '2026-03-10') ON CONFLICT (currency, rate_date) DO NOTHING`,
  )

/** Payment links are turned on for the company, and its provider answers with this. */
async function withPaymentLinks(companyId: string, createInvoicePaymentLink: () => Promise<{ url: string; externalId: string } | null>, run: () => Promise<void>) {
  await getPool().query('UPDATE public.company_settings SET invoice_payment_links_enabled = true WHERE company_id = $1', [companyId])
  const provider = vi.spyOn(extensionRegistry, 'getAll').mockResolvedValue([
    { id: 'psp', name: 'PSP', version: '1.0.0', services: { createInvoicePaymentLink } },
  ])
  try {
    await run()
  } finally {
    provider.mockRestore()
  }
}

describe('a draft saved again while it is being issued', () => {
  it('is not booked with an amount the invoice no longer has', async () => {
    const sale = await draft()
    const asRead = await sale.read()
    await sale.save('subtotal = 2000, vat_amount = 500, total = 2500, remaining_amount = 2500')

    const issued = await sale.issue(asRead)

    // An issued invoice and its verifikat say the same amount.
    const stored = await sale.read()
    if (stored.status === 'sent') expect((await sale.books()).receivable).toBe(Number(stored.total))
    expect(issued).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(stored).toMatchObject({ status: 'draft', total: 2500, journal_entry_id: null })
    expect(await sale.books()).toEqual(NOTHING_BOOKED)
  })

  it.each<[string, Partial<InvoiceWriteItemRow>]>([
    ['a text', { description: 'Konsulttimme i mars' }],
    ['the account a line is booked on', { revenue_account: '3520' }],
    ['nothing that anyone can see', {}],
  ])('is not issued with the lines it had, although no amount moved: %s', async (_what, change) => {
    const sale = await draft()
    const asRead = await sale.read()
    await sale.saveLines(change)

    expect(await sale.issue(asRead)).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(await sale.read()).toMatchObject({ status: 'draft', journal_entry_id: null })
    expect(await sale.books()).toEqual(NOTHING_BOOKED)

    // Read again, it is issued as it now stands.
    expect(await sale.issue(await sale.read())).toMatchObject({ ok: true })
    expect(await sale.books()).toEqual({ verifikat: 1, receivable: 1250 })
  })

  it('is not issued when it was read halfway through the save, with its new total and its old lines', async () => {
    const sale = await draft()
    await sale.save('subtotal = 2000, vat_amount = 500, total = 2500, remaining_amount = 2500')
    const halfway = await sale.read()
    await sale.saveLines({ unit_price: 2000, line_total: 2000, vat_amount: 500 })

    expect(await sale.issue(halfway)).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(await sale.books()).toEqual(NOTHING_BOOKED)

    expect(await sale.issue(await sale.read())).toMatchObject({ ok: true })
    expect(await sale.books()).toEqual({ verifikat: 1, receivable: 2500 })
  })

  it('is not issued with anything it no longer has: document type, customer, account, dates, currency, VAT treatment, delivery country, deduction, rounding, dimensions, payment link', async () => {
    // Without a number, which would keep its document type.
    const sale = await draft({ numbered: false })
    const first = await insertCashAccount({ companyId: sale.companyId, ledgerAccount: '1930' })
    const second = await insertCashAccount({ companyId: sale.companyId, ledgerAccount: '1940' })

    const changes: Array<[string, unknown[]]> = [
      ['payment_cash_account_id = $2', [first]],
      ['payment_cash_account_id = $2', [second]],
      ['payment_cash_account_id = NULL', []],
      ['customer_id = $2', [await sale.customer('Annan kund AB')]],
      ["invoice_date = '2026-03-11'", []],
      ["due_date = '2026-05-09'", []],
      ["delivery_date = '2026-03-01'", []],
      ['exchange_rate = 11.4325', []],
      ['exchange_rate = NULL', []],
      ["vat_treatment = 'export'", []],
      ["vat_treatment = 'standard_25'", []],
      ["delivery_country = 'NO'", []],
      ["delivery_country = 'DE'", []],
      ['delivery_country = NULL', []],
      ["currency = 'EUR'", []],
      ["currency = 'SEK'", []],
      ['deduction_total = 300', []],
      ['deduction_total = 0', []],
      ['ore_rounding = false', []],
      ['ore_rounding = true', []],
      ['ore_rounding = NULL', []],
      [`default_dimensions = '{"1": "KS 10"}'::jsonb`, []],
      ["default_dimensions = '{}'::jsonb", []],
      ["document_type = 'proforma'", []],
      ["document_type = 'invoice'", []],
      ["payment_link_url = 'https://pay.example/own'", []],
      ['payment_link_url = NULL', []],
    ]
    for (const [set, values] of changes) {
      const asRead = await sale.read()
      await sale.save(set, values)
      expect(await sale.issue(asRead), set).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
      expect(await sale.read(), set).toMatchObject({ status: 'draft', journal_entry_id: null })
    }
    expect(await sale.books()).toEqual(NOTHING_BOOKED)

    // Read again, it is numbered and issued as it now stands.
    const asItStands = await sale.read()
    await ensureInvoiceNumber(sale.supabase, sale.companyId, asItStands)
    expect(await sale.issue(asItStands)).toMatchObject({ ok: true })
    expect(await sale.books()).toEqual({ verifikat: 1, receivable: 1250 })
  })
})

describe('an unnumbered draft made into a proforma while it was being issued', () => {
  /** The number the company's next invoice gets. */
  const nextInvoiceNumber = async (companyId: string) => {
    const { rows } = await getPool().query<{ next_invoice_number: number }>(
      'SELECT next_invoice_number FROM public.company_settings WHERE company_id = $1',
      [companyId],
    )
    return rows[0]!.next_invoice_number
  }

  it('takes no invoice number: the next invoice gets it, and the series has no hole', async () => {
    const sale = await draft({ numbered: false })
    const asRead = await sale.read()
    await sale.save("document_type = 'proforma'")

    const issued = await issueAndBookInvoice({
      supabase: sale.supabase,
      companyId: sale.companyId,
      userId: asRead.user_id,
      invoice: asRead,
      settings: { ...settings, company_name: 'Butik AB', vat_number: 'SE556677889901', bankgiro: '5050-1055' } as CompanySettings,
      log,
    })

    expect(await sale.read()).toMatchObject({ document_type: 'proforma', status: 'draft', invoice_number: null })
    expect(await nextInvoiceNumber(sale.companyId)).toBe(1)
    expect(issued).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
  })

  it('stays an invoice when its number was taken first, and the editor says why', async () => {
    const sale = await draft({ numbered: false })
    const { user_id: userId, customer_id: customerId, id } = await sale.read()
    // The save has read the draft and is about to write it when an issue takes the number.
    const supabase = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (method === 'PATCH' && url.includes('/invoices?')) {
          await ensureInvoiceNumber(sale.supabase, sale.companyId, await sale.read())
        }
      },
    })
    Object.assign(session, { userId, companyId: sale.companyId, supabase })

    const answer = await saveInEditor(
      new Request(`http://localhost/api/invoices/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          document_type: 'proforma',
          customer_id: customerId,
          invoice_date: '2026-03-10',
          due_date: '2026-04-09',
          currency: 'SEK',
          items: [{ description: 'Konsulttimme', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 }],
        }),
      }),
      { params: Promise.resolve({ id }) },
    )

    expect(await sale.read()).toMatchObject({ document_type: 'invoice', status: 'draft', invoice_number: '001' })
    expect([answer.status, (await answer.json()).error?.code]).toEqual([400, 'INVOICE_UPDATE_DOCUMENT_TYPE_LOCKED'])
  })
})

describe('a draft made into another document while an API edit of its lines was on the way', () => {
  it('stays as the editor saved it: the edit was worked out for the document it had been', async () => {
    const sale = await draft({ numbered: false })
    const { user_id: userId, id } = await sale.read()
    await sale.save("document_type = 'proforma', remaining_amount = 0")
    // The edit has read the proforma, on which nothing is owed, and is about
    // to write it when the editor makes it an invoice.
    const supabase = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (method === 'PATCH' && url.includes('/invoices?')) {
          await sale.save("document_type = 'invoice', remaining_amount = 1250")
        }
      },
    })
    Object.assign(session, { userId, companyId: sale.companyId, supabase })

    const answer = await editOverApi(
      new Request(`http://localhost/api/v1/companies/${sale.companyId}/invoices/${id}`, {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer test-fixture-not-a-real-key',
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ items: [{ description: 'Konsulttimme', quantity: 2, unit: 'st', unit_price: 1000, vat_rate: 25 }] }),
      }),
      { params: Promise.resolve({ companyId: sale.companyId, id }) },
    )

    expect(await sale.read()).toMatchObject({ document_type: 'invoice', total: 1250, remaining_amount: 1250, items: [{ quantity: 1 }] })
    expect([answer.status, (await answer.json()).error?.code]).toEqual([409, 'INVOICE_UPDATE_NOT_DRAFT'])
  })
})

describe('a draft whose customer\'s Autogiro mandate changed while it was being issued', () => {
  it('is not issued as one the customer pays when it is to be debited, nor the other way around', async () => {
    const sale = await draft()
    const paid = await sale.read()
    await getPool().query(
      `INSERT INTO public.autogiro_mandates (company_id, customer_id, payer_number, status, source) VALUES ($1, $2, '556677', 'active', 'manual')`,
      [sale.companyId, paid.customer_id],
    )
    const debited = await sale.read()
    expect({ before: paid.autogiro_payer_number, after: debited.autogiro_payer_number }).toEqual({ before: null, after: '556677' })
    expect(await sale.issue(paid)).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })

    await getPool().query(`UPDATE public.autogiro_mandates SET status = 'cancelled' WHERE company_id = $1`, [sale.companyId])
    expect(await sale.issue(debited)).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(await sale.books()).toEqual(NOTHING_BOOKED)
  })
})

describe('a draft whose payment account was removed while it was being issued', () => {
  it('does not get the payee of the account it had', async () => {
    const sale = await draft()
    const account = await insertCashAccount({ companyId: sale.companyId, ledgerAccount: '1930' })
    await getPool().query(`UPDATE public.cash_accounts SET invoice_payee = true, bankgiro = '5050-1055' WHERE id = $1`, [account])
    await sale.save('payment_cash_account_id = $2', [account])
    const asRead = await sale.read()
    await sale.save('payment_cash_account_id = NULL, payment_details = NULL')

    expect(await snapshotInvoicePayee(sale.supabase, sale.companyId, asRead)).toMatchObject({ ok: false, code: 'INVOICE_CHANGED_DURING_ISSUE' })

    // With no account chosen the stored payee is printed as it is, so the
    // next send would have carried the removed account's.
    expect(await sale.read()).toMatchObject({ payment_cash_account_id: null, payment_details: null })
    expect(await sale.issue(asRead)).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
  })
})

describe('a foreign draft saved again while its rate was being read', () => {
  it('keeps the kronor of that save, and is not issued as it was read', async () => {
    await cacheTheDaysRate()
    const sale = await draft()
    await sale.save("currency = 'NOK'")
    const asRead = await sale.read()
    await sale.save('subtotal = 2000, vat_amount = 500, total = 2500, remaining_amount = 2500, exchange_rate = 1.0211, total_sek = 2552.75')

    await refreshDraftRate(sale.supabase, sale.companyId, asRead)

    expect(await sale.read()).toMatchObject({ total: 2500, exchange_rate: 1.0211, total_sek: 2552.75 })
    expect(asRead).toMatchObject({ total: 1250, exchange_rate: null })
    expect(await sale.issue(asRead)).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(await sale.books()).toEqual(NOTHING_BOOKED)
  })
})

describe('a payment link pasted while the first one was being made', () => {
  it('stays on the draft, which is not issued with the made one', async () => {
    const sale = await draft()
    const invoice = await sale.read()
    const pastedMeanwhile = async () => {
      await sale.save("payment_link_url = 'https://pay.example/own'")
      return { url: 'https://pay.example/made', externalId: 'plink_made' }
    }
    await withPaymentLinks(sale.companyId, pastedMeanwhile, async () => {
      expect(await applyPaymentLinkToInvoice(sale.supabase, sale.companyId, invoice.user_id, invoice, log)).toMatchObject({ failure: expect.any(String) })
    })

    expect(await sale.issue(invoice)).toMatchObject({ ok: false, errorCode: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(await sale.read()).toMatchObject({ status: 'draft', payment_link_url: 'https://pay.example/own', stripe_payment_link_id: null })
    expect(await sale.books()).toEqual(NOTHING_BOOKED)
  })
})

describe('booking rows edited in the send dialog', () => {
  it('still belong to the invoice after a send that was refused, and not after its VAT treatment or dimensions moved', async () => {
    const sale = await draft()
    const first = await sale.read()
    const madeFrom = bookingRowsMadeFrom(first)
    // What the refused send leaves on the draft: its number, payee and link,
    // and the öresavrundning that froze when it was marked sent.
    await sale.save(`invoice_number = 'F-9002', payment_details = '{"bankgiro": "123-4567"}'::jsonb, payment_link_url = 'https://pay.example/1'`)
    await sale.save("status = 'sent'")
    await getPool().query(`UPDATE public.invoices SET status = 'draft' WHERE id = $1`, [first.id])

    const again = await sale.read()
    expect({ before: first.ore_rounding, after: again.ore_rounding }).toEqual({ before: null, after: true })
    expect(bookingRowsMadeFrom(again)).toBe(madeFrom)

    for (const [set, back] of [
      ["vat_treatment = 'reverse_charge'", "vat_treatment = 'standard_25'"],
      [`default_dimensions = '{"6": "P1"}'::jsonb`, "default_dimensions = '{}'::jsonb"],
    ] as const) {
      await sale.save(set)
      expect(bookingRowsMadeFrom(await sale.read()), set).not.toBe(madeFrom)
      await sale.save(back)
      expect(bookingRowsMadeFrom(await sale.read()), back).toBe(madeFrom)
    }
  })
})

describe('an invoice nobody else changed', () => {
  it('is issued after the door has written its own number, payee and payment link', async () => {
    const sale = await draft()
    const asRead = await sale.read()
    await sale.save(`invoice_number = 'F-9001', payment_details = '{"bankgiro": "123-4567"}'::jsonb, payment_link_url = 'https://pay.example/1'`)

    // The door holds the link it saved (applyPaymentLinkToInvoice).
    expect(await sale.issue({ ...asRead, payment_link_url: 'https://pay.example/1' })).toMatchObject({ ok: true })
    expect(await sale.read()).toMatchObject({ status: 'sent' })
    expect(await sale.books()).toEqual({ verifikat: 1, receivable: 1250 })
  })

  it('gets the payee of the account it chose, and is issued on the same read', async () => {
    const sale = await draft()
    const account = await insertCashAccount({ companyId: sale.companyId, ledgerAccount: '1930' })
    await getPool().query(`UPDATE public.cash_accounts SET invoice_payee = true, bankgiro = '5050-1055' WHERE id = $1`, [account])
    await sale.save('payment_cash_account_id = $2', [account])
    const invoice = await sale.read()

    expect(await snapshotInvoicePayee(sale.supabase, sale.companyId, invoice)).toMatchObject({ ok: true, payee: { bankgiro: '5050-1055' } })
    expect(await sale.issue(invoice)).toMatchObject({ ok: true })
    expect(await sale.read()).toMatchObject({ status: 'sent', payment_cash_account_id: account, payment_details: { bankgiro: '5050-1055' } })
  })

  it('saved without a rate gets the one of its day, and is issued with it on the same read', async () => {
    await cacheTheDaysRate()
    const sale = await draft()
    await sale.save("currency = 'NOK'")
    const invoice = await sale.read()

    await refreshDraftRate(sale.supabase, sale.companyId, invoice)

    expect(await sale.issue(invoice)).toMatchObject({ ok: true })
    expect(await sale.read()).toMatchObject({
      status: 'sent',
      exchange_rate: 1.0325,
      exchange_rate_date: '2026-03-10',
      subtotal_sek: 1032.5,
      vat_amount_sek: 258.13,
      total_sek: 1290.63,
    })
    expect(await sale.books()).toEqual({ verifikat: 1, receivable: 1290.63 })
  })

  it('gets its first payment link, and is issued with it on the same read', async () => {
    const sale = await draft()
    const invoice = await sale.read()
    await withPaymentLinks(sale.companyId, async () => ({ url: 'https://pay.example/first', externalId: 'plink_first' }), async () => {
      expect(await applyPaymentLinkToInvoice(sale.supabase, sale.companyId, invoice.user_id, invoice, log)).toEqual({ failure: null })
    })

    expect(await sale.issue(invoice)).toMatchObject({ ok: true })
    expect(await sale.read()).toMatchObject({ status: 'sent', payment_link_url: 'https://pay.example/first', stripe_payment_link_id: 'plink_first' })
  })

  it.each([
    ['renewed', { url: 'https://pay.example/new', externalId: 'plink_new' }],
    ['withdrawn', null],
  ])('is issued at once when the payment link of an earlier try was %s on the way', async (_case, answer) => {
    const sale = await draft()
    await sale.save(`payment_link_url = 'https://pay.example/old', stripe_payment_link_id = 'plink_old'`)
    const invoice = await sale.read()
    await withPaymentLinks(sale.companyId, async () => answer, async () => {
      await renewPaymentLinkOfEarlierTry(sale.supabase, sale.companyId, invoice.user_id, invoice, log)
      expect(await sale.issue(invoice)).toMatchObject({ ok: true })
    })
    expect(await sale.read()).toMatchObject({
      status: 'sent',
      payment_link_url: answer?.url ?? null,
      stripe_payment_link_id: answer?.externalId ?? null,
    })
    expect(await sale.books()).toEqual({ verifikat: 1, receivable: 1250 })
  })

  it('is issued whatever its values look like: none of them is lost between the row and the comparison', async () => {
    const sale = await draft()
    const account = await insertCashAccount({ companyId: sale.companyId, ledgerAccount: '1930' })
    await sale.save(
      `currency = 'EUR', exchange_rate = 11.432578, subtotal = 1234.57, vat_amount = 308.64, total = 1543.21,
       remaining_amount = 1543.21, deduction_total = 0.1, delivery_date = '2026-03-01',
       delivery_country = 'NO', ore_rounding = false, payment_cash_account_id = $2,
       default_dimensions = '{"6": "P 1, \\"å\\"", "1": "KS(10)"}'::jsonb,
       payment_link_url = 'https://pay.example/a?ref=1,2(3)&namn=%C3%A5%20"x"'`,
      [account],
    )

    // Kontantmetoden: nothing is booked at issue, so only the comparison decides.
    expect(await sale.issue(await sale.read(), { accounting_method: 'cash' })).toMatchObject({ ok: true })
    expect(await sale.read()).toMatchObject({ status: 'sent', total: 1543.21, exchange_rate: 11.432578 })
  })

  it('answers a second issue as before: another request got there first', async () => {
    const sale = await draft()
    const asRead = await sale.read()
    await sale.save("status = 'sent'")

    expect(await sale.issue(asRead)).toMatchObject({ ok: false, errorCode: 'INVOICE_MARK_SENT_RACE' })
    expect(await sale.books()).toEqual(NOTHING_BOOKED)
  })
})

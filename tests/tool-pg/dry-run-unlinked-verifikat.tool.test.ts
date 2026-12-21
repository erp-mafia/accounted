/**
 * A dry run says what the real call will, also when a verifikat for the
 * invoice is already posted and the invoice does not name it (its answer was
 * lost). The real calls refuse it with VOUCHER_POSTED_NOT_LINKED: booking
 * again would count the sale, its utgående moms or the money twice, and a
 * posted verifikat is only linked or reversed (BFL 5 kap 5 §). A preview that
 * answers yes there lets a person or an agent approve a booking that then
 * fails.
 *
 * Over a real PostgREST and Postgres: the v1 mark-sent dry run, the agent's
 * stagings of mark-sent and of a bank match, and the dry run of bulk Bokför,
 * each beside the real call it previews. A dry run writes nothing.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ userId: '', companyId: '' }))

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})
// The key, on the service role: the owner of the seeded company.
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    createServiceClientNoCookies: () => createToolPgClient(),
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

import { tools } from '@/extensions/general/mcp-server/server'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { bulkBookInvoices } from '@/lib/invoices/book-service'
import { bookCustomerBankMatch } from '@/lib/invoices/book-customer-bank-match'
import { markInvoiceSentAndBook, type IssuableInvoice } from '@/lib/invoices/issue-and-book-invoice'
import type { CompanySettings } from '@/types'
import { POST as v1MarkSent } from '@/app/api/v1/companies/[companyId]/invoices/[id]/mark-sent/route'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'
const PAID_DAY = '2026-03-20'
const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as never
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }
const tool = (name: string) => tools.find((t) => t.name === name)!

type Status = 'draft' | 'sent'

/**
 * An invoice of 1 250 kr (250 kr moms) and a verifikat of `standing` for it,
 * posted and not named by the invoice. `booked`: the invoice names its own
 * sale verifikat (invoice_created).
 */
async function invoiceWithStandingVerifikat(opts: {
  method: 'accrual' | 'cash'
  status: Status
  booked?: boolean
  standing: 'invoice_created' | 'invoice_cash_payment' | 'invoice_paid'
}) {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  Object.assign(session, { userId, companyId })
  const pool = getPool()
  const supabase = createToolPgClient()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, org_number, address_line1, postal_code, city,
       entity_type, accounting_method, vat_registered, vat_number, bankgiro)
     VALUES ($1, $2, 'Butik AB', '5566778899', 'Storgatan 1', '11122', 'Stockholm', 'aktiebolag', $3, true, 'SE556677889901', '123-4567')`,
    [userId, companyId, opts.method],
  )
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country, address_line1, postal_code, city)
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE', 'Kundvägen 2', '22233', 'Lund')`,
    [customerId, userId, companyId],
  )
  const invoiceId = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
        currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate, moms_ruta)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-04-09', $7, 'invoice', 'SEK', 1000, 250, 1250, 0, 1250, 'standard_25', 25, '05')`,
    [invoiceId, userId, companyId, customerId, `F-${invoiceId.slice(0, 8)}`, DAY, opts.status],
  )
  await pool.query(
    `INSERT INTO public.invoice_items (invoice_id, sort_order, description, quantity, unit, unit_price, line_total, vat_rate, vat_amount)
     VALUES ($1, 0, 'Konsulttimme', 1, 'st', 1000, 1000, 25, 250)`,
    [invoiceId],
  )
  const post = (source_type: string, entry_date: string, lines: Array<[string, number, number]>) =>
    createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date,
      description: 'Faktura',
      source_type: source_type as never,
      source_id: invoiceId,
      lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
    })
  const sale = (debit: string) => [[debit, 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]] as Array<[string, number, number]>
  if (opts.booked) {
    const own = await post('invoice_created', DAY, sale('1510'))
    await pool.query('UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2', [own.id, invoiceId])
  }
  const standing =
    opts.standing === 'invoice_paid'
      ? await post('invoice_paid', DAY, [['1930', 1250, 0], ['1510', 0, 1250]])
      : await post(opts.standing, DAY, sale(opts.standing === 'invoice_created' ? '1510' : '1930'))

  /** What a dry run must leave as it was: the invoice, the verifikat and the staged operations. */
  const state = async () => {
    const { rows } = await pool.query(
      `SELECT i.status, i.invoice_number, i.journal_entry_id, i.paid_amount,
              (SELECT count(*) FROM public.journal_entries e WHERE e.company_id = $1) AS entries,
              (SELECT count(*) FROM public.pending_operations p WHERE p.company_id = $1) AS staged
         FROM public.invoices i WHERE i.id = $2`,
      [companyId, invoiceId],
    )
    return rows[0]
  }
  const bankRow = async () => {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO public.transactions (id, company_id, user_id, currency, amount, date, description, cash_account_id, category)
       VALUES ($1, $2, $3, 'SEK', 1250, $4, 'Kund AB', $5, 'uncategorized')`,
      [id, companyId, userId, PAID_DAY, cashAccountId],
    )
    return id
  }
  /** The way out the refusal names: a storno of the standing verifikat. */
  const reverse = () => reverseEntry(supabase, companyId, userId, standing.id)
  return { supabase, companyId, userId, invoiceId, standing, state, bankRow, reverse }
}

const refused = (journalEntryId: string) => ({ code: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: journalEntryId } })

async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise
  } catch (err) {
    return err as Record<string, unknown>
  }
  throw new Error('staged, where the approval refuses')
}

describe('mark-sent of a draft whose sale verifikat already stands', () => {
  async function draftWithStandingSale() {
    const s = await invoiceWithStandingVerifikat({ method: 'accrual', status: 'draft', standing: 'invoice_created' })
    const dryRun = () =>
      v1MarkSent(
        new Request(`http://localhost/api/v1/companies/${s.companyId}/invoices/${s.invoiceId}/mark-sent?dry_run=true`, {
          method: 'POST',
          headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': randomUUID() },
        }),
        { params: Promise.resolve({ companyId: s.companyId, id: s.invoiceId }) },
      )
    const stageIt = () =>
      tool('gnubok_mark_invoice_as_sent').execute({ invoice_id: s.invoiceId }, s.companyId, s.userId, s.supabase as never, actor)
    /** The issue step itself, which holds the check. */
    const issue = async () => {
      const { data, error } = await s.supabase
        .from('invoices')
        .select('*, customer:customers(*), items:invoice_items(*)')
        .eq('id', s.invoiceId)
        .single()
      if (error) throw error
      const settings = { accounting_method: 'accrual', entity_type: 'aktiebolag', vat_registered: true } as CompanySettings
      return markInvoiceSentAndBook({
        supabase: s.supabase,
        companyId: s.companyId,
        userId: s.userId,
        invoice: data as IssuableInvoice,
        settings,
        log,
      })
    }
    return { ...s, dryRun, stageIt, issue }
  }

  it('is refused by the v1 dry run, as by the issue step', async () => {
    const s = await draftWithStandingSale()
    const before = await s.state()
    const response = await s.dryRun()
    const body = (await response.json()) as { error?: { code: string; details?: unknown } }
    expect({ status: response.status, code: body.error?.code, details: body.error?.details }).toMatchObject({
      status: 409,
      ...refused(s.standing.id),
    })
    expect(await s.state()).toEqual(before)
    expect(await s.issue()).toMatchObject({ ok: false, errorCode: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: s.standing.id } })
    expect(await s.state()).toEqual(before)

    // Once it is reversed, the dry run says yes again.
    await s.reverse()
    expect((await s.dryRun()).status).toBe(200)
  })

  it('is refused by the agent\'s staging, as by the issue step', async () => {
    const s = await draftWithStandingSale()
    const before = await s.state()
    expect(await rejection(s.stageIt())).toMatchObject({ code: 'VOUCHER_POSTED_NOT_LINKED' })
    expect(await s.state()).toEqual(before)

    await s.reverse()
    expect(await s.stageIt()).toMatchObject({ staged: true })
  })
})

describe('bulk Bokför of an invoice whose verifikat already stands', () => {
  it.each([
    ['a draft whose sale verifikat stands', 'draft', 'invoice_created'],
    ['a sent invoice whose kontantfaktura verifikat stands', 'sent', 'invoice_cash_payment'],
  ] as const)('answers the dry run as the commit: %s', async (_label, status, standing) => {
    const s = await invoiceWithStandingVerifikat({ method: 'accrual', status, standing })
    const ctx = { supabase: s.supabase, companyId: s.companyId, userId: s.userId, log }
    const before = await s.state()

    const preview = await bulkBookInvoices(ctx, [s.invoiceId], { dryRun: true })
    expect(await s.state()).toEqual(before)
    const committed = await bulkBookInvoices(ctx, [s.invoiceId])

    expect(committed).toMatchObject({ ok: true, data: { results: [{ status: 'failed', error_code: 'VOUCHER_POSTED_NOT_LINKED' }] } })
    expect(preview).toMatchObject({
      ok: true,
      preview: { results: [{ status: 'failed', error_code: 'VOUCHER_POSTED_NOT_LINKED' }], summary: { would_book: 0 } },
    })

    await s.reverse()
    expect(await bulkBookInvoices(ctx, [s.invoiceId], { dryRun: true })).toMatchObject({
      ok: true,
      preview: { results: [{ status: 'would_book' }], summary: { would_book: 1 } },
    })
  })
})

describe('a bank match of an invoice whose payment verifikat already stands', () => {
  it.each([
    ['faktureringsmetoden, the payment', 'accrual', true, 'invoice_paid'],
    ['kontantmetoden, the payment with the sale', 'cash', false, 'invoice_cash_payment'],
    // Found only by asking for the payment with the sale, as the approval asks.
    ['kontantmetoden, the sale of a payment that books it', 'cash', false, 'invoice_created'],
  ] as const)('is refused at staging as at the booking: %s', async (_label, method, booked, standing) => {
    const s = await invoiceWithStandingVerifikat({ method, status: 'sent', booked, standing })
    const transactionId = await s.bankRow()
    const before = await s.state()

    const staged = await rejection(
      tool('gnubok_match_transaction_to_invoice').execute(
        { transaction_id: transactionId, invoice_id: s.invoiceId },
        s.companyId,
        s.userId,
        s.supabase as never,
        actor,
      ),
    )
    expect(staged).toMatchObject({ code: 'VOUCHER_POSTED_NOT_LINKED' })

    const auto = (await tool('gnubok_auto_match_period').execute(
      { date_from: PAID_DAY, date_to: PAID_DAY, dry_run: false, confidence_threshold: 0 },
      s.companyId,
      s.userId,
      s.supabase as never,
      actor,
    )) as { staged_count: number; stage_failures: Array<{ invoice_id: string; error: string }> }
    expect(auto).toMatchObject({
      staged_count: 0,
      stage_failures: [{ invoice_id: s.invoiceId, error: expect.stringContaining('VOUCHER_POSTED_NOT_LINKED') }],
    })
    expect(await s.state()).toEqual(before)

    const booking = await bookCustomerBankMatch(
      { supabase: s.supabase, companyId: s.companyId, userId: s.userId, log },
      { transactionId, invoiceId: s.invoiceId, overrideVia: 'dashboard_force' },
    )
    expect(booking).toMatchObject({ ok: false, ...refused(s.standing.id) })

    await s.reverse()
    expect(
      await tool('gnubok_match_transaction_to_invoice').execute(
        { transaction_id: transactionId, invoice_id: s.invoiceId },
        s.companyId,
        s.userId,
        s.supabase as never,
        actor,
      ),
    ).toMatchObject({ staged: true })
  })
})

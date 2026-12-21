/**
 * The storno of a payment verifikat no payment row names, on an invoice that
 * came from another system already paid in part. The migration brought the
 * paid amount without payment rows, so the storno cannot tell what of it the
 * verifikat added: it is refused, naming the invoice, and the invoice keeps
 * what was paid. Linked to the invoice as its payment first, the verifikat
 * has a row, and its storno takes back exactly that row.
 *
 * Every door that undoes the verifikat answers the same: the v1 dry run and
 * the agent's staging of the storno refuse it as the storno does, and
 * Radera verifikat refuses it before anything is deleted. A supplier invoice
 * migrated in part and paid in cash here (a cash payment books no payment
 * row) is refused the same way.
 *
 * Over a real PostgREST and Postgres, through the application's own doors.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'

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
      scopes: ['bookkeeping:write'],
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      serviceAccount: null,
    }),
  }
})
// Radera verifikat's session: the seeded owner, whom delete_last_voucher reads as auth.uid().
vi.mock('@/lib/api/with-route-context', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet }
  return {
    ...(await importOriginal<typeof import('@/lib/api/with-route-context')>()),
    withRouteContext:
      (_operation: string, handler: (...args: unknown[]) => unknown) =>
      (request: Request, params: unknown) =>
        handler(
          request,
          {
            supabase: createToolPgClient({ actingUserId: session.userId }),
            companyId: session.companyId,
            user: { id: session.userId },
            log: quiet,
            requestId: 'test',
          },
          params,
        ),
  }
})

import { tools } from '@/extensions/general/mcp-server/server'
import { DELETE as deleteVoucher } from '@/app/api/bookkeeping/journal-entries/[id]/route'
import { POST as v1Reverse } from '@/app/api/v1/companies/[companyId]/journal-entries/[id]/reverse/route'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { settleInvoicePayment } from '@/lib/invoices/settle-invoice-payment'
import { linkInvoiceToVoucher } from '@/lib/invoices/voucher-matching'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { installClaimsAuthUid } from './claims-auth-uid'

const DAY = '2026-03-10'

// Radera verifikat names its user to delete_last_voucher, which asks for an owner or admin.
beforeAll(installClaimsAuthUid)
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }
const reverseTool = () => tools.find((t) => t.name === 'gnubok_reverse_journal_entry')!

/** The refusal every door gives, naming the invoice. */
const refusal = (invoiceId: string, invoiceNumber: string, kind: 'customer' | 'supplier') => ({
  code: 'PAYMENT_STORNO_UNEXPLAINED_PAID',
  details: { invoiceId, invoiceNumber, invoiceKind: kind },
})

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (err) {
    return err
  }
  throw new Error('expected a refusal')
}

/** The v1 storno, as a dry run or for real. */
function reverseOverV1(companyId: string, entryId: string, dryRun: boolean) {
  return v1Reverse(
    new Request(`http://localhost/api/v1/companies/${companyId}/journal-entries/${entryId}/reverse${dryRun ? '?dry_run=true' : ''}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': randomUUID() },
    }),
    { params: Promise.resolve({ companyId, id: entryId }) },
  )
}

/** Radera verifikat, as the page calls it. */
function deleteInApp(entryId: string) {
  return deleteVoucher(new Request(`http://localhost/api/bookkeeping/journal-entries/${entryId}`, { method: 'DELETE' }), {
    params: Promise.resolve({ id: entryId }),
  })
}

async function answerOf(response: Response) {
  const body = (await response.json()) as { error?: { code?: string; details?: unknown } }
  return { status: response.status, code: body.error?.code, details: body.error?.details }
}

/** The database posts the next verifikat; its answer never arrives, and the connection stays down: nothing after it is sent, so no read-back finds it posted. */
function clientLosingFirstCommitAnswer() {
  let lost = false
  return createToolPgClient({
    beforeRequest: async () => {
      if (lost) throw new TypeError('fetch failed')
    },
    afterResponse: async (method, url) => {
      if (lost || method !== 'POST' || !url.includes('/rpc/commit_journal_entry')) return
      lost = true
      throw new TypeError('fetch failed')
    },
  })
}

/**
 * An invoice of 1 250 kr migrated with 400 paid, and a part payment of 300
 * whose answer was lost: its verifikat stands and no payment row names it.
 */
async function migratedInvoiceWithUnlinkedPayment() {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    Object.assign(session, { userId, companyId })
    const pool = getPool()
    const supabase = createToolPgClient()
    await pool.query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
       VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
      [userId, companyId],
    )
    const [customerId, invoiceId] = [randomUUID(), randomUUID()]
    const invoiceNumber = `F-${invoiceId.slice(0, 8)}`
    await pool.query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
      [customerId, userId, companyId],
    )
    // Brought over from the previous system with 400 of 1 250 paid there.
    await pool.query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
          currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate)
       VALUES ($1, $2, $3, $4, $5, $6, '2099-12-31', 'partially_paid', 'invoice', 'SEK', 1000, 250, 1250, 400, 850, 'standard_25', 25)`,
      [invoiceId, userId, companyId, customerId, invoiceNumber, DAY],
    )
    await pool.query(
      `INSERT INTO public.migration_source_records (company_id, user_id, provider, account_key, resource, source_id, target_id)
       VALUES ($1, $2, 'fortnox', 'account-1', 'salesInvoices', 'source-1', $3)`,
      [companyId, userId, invoiceId],
    )
    // The previous system's books: the sale, and the part paid there.
    const sale = await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: 'Faktura',
      source_type: 'manual',
      lines: [
        { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
      ],
    })
    await pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [sale.id, invoiceId])
    await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: 'Inbetalning i tidigare system',
      source_type: 'manual',
      lines: [
        { account_number: '1930', debit_amount: 400, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: 400 },
      ],
    })

    const read = async () => {
      const { data, error } = await supabase.from('invoices').select('*, customer:customers(*), items:invoice_items(*)').eq('id', invoiceId).single()
      if (error) throw error
      return data
    }
    const pay = async (client: typeof supabase, amount: number) =>
      settleInvoicePayment(client, companyId, userId, {
        invoice: (await read()) as never,
        paymentAmountInInvoiceCurrency: amount,
        paymentDate: DAY,
        accountingMethod: 'accrual',
        entityType: 'aktiebolag',
        settlementAccountNumber: '1930',
        paymentSource: 'manual',
        customLines: [
          { account_number: '1930', debit_amount: amount, credit_amount: 0 },
          { account_number: '1510', debit_amount: 0, credit_amount: amount },
        ],
      })

    expect(await pay(clientLosingFirstCommitAnswer(), 300)).toMatchObject({ ok: false })
    const refused = await pay(supabase, 300)
    expect(refused).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' })
    const { details } = refused as { details: { journal_entry_id: string } }
    const entryId = details.journal_entry_id
    const entryStatus = async () => {
      const { rows } = await pool.query<{ status: string }>(`SELECT status FROM public.journal_entries WHERE id = $1`, [entryId])
      return rows[0]?.status ?? 'gone'
    }
    const staged = async () => {
      const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM public.pending_operations WHERE company_id = $1`, [companyId])
      return Number(rows[0]!.n)
    }
    return { userId, companyId, invoiceId, invoiceNumber, entryId, supabase, read, entryStatus, staged }
}

describe('the storno of an unlinked payment on an invoice migrated as paid in part', () => {
  it('is refused, names the invoice and leaves the migrated payment, until the verifikat is linked', async () => {
    const { userId, companyId, invoiceId, invoiceNumber, entryId, supabase, read, entryStatus } = await migratedInvoiceWithUnlinkedPayment()
    const details = { journal_entry_id: entryId }

    await expect(reverseEntry(supabase, companyId, userId, details.journal_entry_id)).rejects.toMatchObject({
      code: 'PAYMENT_STORNO_UNEXPLAINED_PAID',
      invoiceId,
      invoiceNumber,
      message: expect.stringContaining(`faktura ${invoiceNumber}`),
      messageEn: expect.stringContaining(`invoice ${invoiceNumber}`),
    })
    expect(await entryStatus()).toBe('posted')
    expect(await read()).toMatchObject({ status: 'partially_paid', paid_amount: 400, remaining_amount: 850 })

    const linked = await linkInvoiceToVoucher(supabase, userId, companyId, {
      invoiceId,
      journalEntryId: details.journal_entry_id,
    })
    expect(linked).toMatchObject({ ok: true })
    expect(await read()).toMatchObject({ status: 'partially_paid', paid_amount: 700, remaining_amount: 550 })

    await reverseEntry(supabase, companyId, userId, details.journal_entry_id)
    expect(await read()).toMatchObject({ status: 'partially_paid', paid_amount: 400, remaining_amount: 850 })
  })

  it('is refused by the v1 dry run and the agent\'s staging, as by the storno itself', async () => {
    const s = await migratedInvoiceWithUnlinkedPayment()
    const expected = refusal(s.invoiceId, s.invoiceNumber, 'customer')

    expect(await answerOf(await reverseOverV1(s.companyId, s.entryId, true))).toMatchObject({ status: 409, ...expected })
    expect(await rejection(reverseTool().execute({ entry_id: s.entryId }, s.companyId, s.userId, s.supabase as never, actor)))
      .toMatchObject({ code: expected.code, ...expected.details })
    expect(await s.staged()).toBe(0)
    expect(await answerOf(await reverseOverV1(s.companyId, s.entryId, false))).toMatchObject({ status: 409, ...expected })
    expect(await s.entryStatus()).toBe('posted')
    expect(await s.read()).toMatchObject({ status: 'partially_paid', paid_amount: 400, remaining_amount: 850 })

    // Linked as its payment, both say yes, as the storno does.
    await linkInvoiceToVoucher(s.supabase, s.userId, s.companyId, { invoiceId: s.invoiceId, journalEntryId: s.entryId })
    expect((await reverseOverV1(s.companyId, s.entryId, true)).status).toBe(200)
    expect(await reverseTool().execute({ entry_id: s.entryId }, s.companyId, s.userId, s.supabase as never, actor)).toMatchObject({ staged: true })
  })

  it('is refused by Radera verifikat before anything is deleted', async () => {
    const s = await migratedInvoiceWithUnlinkedPayment()

    expect(await answerOf(await deleteInApp(s.entryId))).toMatchObject({
      status: 409,
      ...refusal(s.invoiceId, s.invoiceNumber, 'customer'),
    })
    expect(await s.entryStatus()).toBe('posted')
    expect(await s.read()).toMatchObject({ status: 'partially_paid', paid_amount: 400, remaining_amount: 850 })

    // Linked as its payment, the delete takes back exactly that payment.
    await linkInvoiceToVoucher(s.supabase, s.userId, s.companyId, { invoiceId: s.invoiceId, journalEntryId: s.entryId })
    expect((await deleteInApp(s.entryId)).status).toBe(200)
    expect(await s.entryStatus()).toBe('gone')
    expect(await s.read()).toMatchObject({ status: 'partially_paid', paid_amount: 400, remaining_amount: 850 })
  })
})

describe('Radera verifikat of a cash payment on a supplier invoice migrated as paid in part', () => {
  // 400 of 1 250 paid in the previous system, the rest paid in cash here: a
  // cash payment books no payment row, so nothing tells the 850 from the 400.
  // Deleted, the invoice would read unpaid, or paid in full, while 2440 says
  // 850 is owed: refused before anything is deleted.
  it('is refused, and the invoice and the verifikat stay as they are', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    Object.assign(session, { userId, companyId })
    const pool = getPool()
    const supabase = createToolPgClient()
    await pool.query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
       VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'cash', true)`,
      [userId, companyId],
    )
    const [supplierId, invoiceId] = [randomUUID(), randomUUID()]
    const invoiceNumber = `L-${invoiceId.slice(0, 8)}`
    await pool.query(`INSERT INTO public.suppliers (id, user_id, company_id, name) VALUES ($1, $2, $3, 'Leverantör AB')`, [
      supplierId,
      userId,
      companyId,
    ])
    const payment = await createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: 'Kontant betalning av leverantörsfaktura',
      source_type: 'supplier_invoice_cash_payment',
      source_id: invoiceId,
      lines: [
        { account_number: '4010', debit_amount: 850, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 850 },
      ],
    })
    await pool.query(
      `INSERT INTO public.supplier_invoices
         (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date,
          subtotal, vat_amount, total, paid_amount, remaining_amount, status, paid_at, payment_journal_entry_id)
       VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, $5, $6, '2099-12-31',
               1250, 0, 1250, 1250, 0, 'paid', now(), $7)`,
      [invoiceId, userId, companyId, supplierId, invoiceNumber, DAY, payment.id],
    )
    await pool.query(
      `INSERT INTO public.migration_source_records (company_id, user_id, provider, account_key, resource, source_id, target_id)
       VALUES ($1, $2, 'fortnox', 'account-1', 'supplierInvoices', 'source-1', $3)`,
      [companyId, userId, invoiceId],
    )
    const invoice = async () =>
      (
        await pool.query(
          `SELECT status, paid_amount::float8 AS paid_amount, remaining_amount::float8 AS remaining_amount, payment_journal_entry_id
             FROM public.supplier_invoices WHERE id = $1`,
          [invoiceId],
        )
      ).rows[0]
    const before = await invoice()

    expect(await answerOf(await deleteInApp(payment.id))).toMatchObject({
      status: 409,
      ...refusal(invoiceId, invoiceNumber, 'supplier'),
    })
    const { rows } = await pool.query<{ status: string }>(`SELECT status FROM public.journal_entries WHERE id = $1`, [payment.id])
    expect(rows[0]?.status).toBe('posted')
    expect(await invoice()).toEqual(before)
  })
})

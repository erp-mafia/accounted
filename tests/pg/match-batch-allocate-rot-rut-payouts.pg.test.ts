import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildBatchAllocationPreview } from '@/lib/invoices/batch-allocation-preview'
import { getClient } from './setup'
import { seedCompany } from './fixtures'

/**
 * Migration 20261201233000: match_batch_allocate books Skatteverket's ROT/RUT
 * payout that arrived in the same bank row as the customers' payments.
 *
 * Bankgirot pools a day's incoming payments into one deposit, Skatteverket's
 * payout of a begäran among them. The split settles the invoices and books
 * each begäran's payout lines (p_payout_lines: the settle flow's lines
 * without the bank leg, lib/invoices/batch-rot-rut-payouts.ts) in the same
 * verifikat, and points the begäran at it with the settle flow's writes.
 */

type Company = Awaited<ReturnType<typeof seedCompany>>
type Allocation =
  | { kind: 'supplier_invoice'; supplier_invoice_id: string; amount: number }
  | { kind: 'customer_invoice'; invoice_id: string; amount: number }
type PayoutLine = { account_number: string; debit_amount: number; credit_amount: number; line_description?: string }
type Payout = { request_id: string; amount: number; lines: PayoutLine[] }
type RpcResult = {
  ok: boolean
  code?: string
  details?: Record<string, unknown>
  journal_entry_id?: string
  total_allocated?: number
  total_rot_rut_payouts?: number
  rot_rut_payouts?: Array<{ request_id: string; status: string; amount: number }>
  cash_method?: boolean
}

let owner: Company
let client: PoolClient
let serial = 1

async function asServiceRole() {
  await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: 'service_role' })])
  await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)")
  await client.query('SET LOCAL ROLE service_role')
}

async function chartAccount(number: string, active = true) {
  const klass = Number(number[0])
  const type = klass === 1 ? 'asset' : klass === 2 ? 'liability' : klass === 3 ? 'revenue' : 'expense'
  await client.query(
    `INSERT INTO chart_of_accounts(user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     VALUES ($1, $2, $3, 'PG payout lines', $4, $5, $6, $7)`,
    [owner.userId, owner.companyId, number, klass, type, klass === 1 || klass >= 4 ? 'debit' : 'credit', active],
  )
}

async function accountingMethod(method: 'cash' | 'accrual') {
  await client.query(
    `INSERT INTO company_settings (user_id, company_id, accounting_method) VALUES ($1, $2, $3)`,
    [owner.userId, owner.companyId, method],
  )
}

async function customer(): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO customers(id, user_id, company_id, name, customer_type, country)
     VALUES ($1, $2, $3, 'PG customer', 'individual', 'SE')`,
    [id, owner.userId, owner.companyId],
  )
  return id
}

/** An open invoice, unbooked: total incl. moms, the customer owes total - deduction. */
async function customerInvoice(params: { subtotal: number; vat: number; deduction?: number }): Promise<string> {
  const id = randomUUID()
  const total = Math.round((params.subtotal + params.vat) * 100) / 100
  const deduction = params.deduction ?? 0
  await client.query(
    `INSERT INTO invoices(id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date,
       status, currency, subtotal, vat_amount, total, deduction_total, paid_amount, remaining_amount, vat_treatment)
     VALUES ($1, $2, $3, $4, $5, '2026-11-01', '2026-11-30', 'sent', 'SEK', $6, $7, $8, $9, 0, $10, 'standard_25')`,
    [id, owner.userId, owner.companyId, await customer(), `PG-P${serial++}`, params.subtotal, params.vat, total, deduction,
      Math.round((total - deduction) * 100) / 100],
  )
  return id
}

async function supplierInvoice(total: number): Promise<string> {
  const id = randomUUID()
  const supplier = randomUUID()
  await client.query(
    `INSERT INTO suppliers(id, user_id, company_id, name, supplier_type, country)
     VALUES ($1, $2, $3, 'PG supplier', 'swedish_business', 'SE')`,
    [supplier, owner.userId, owner.companyId],
  )
  const number = serial++
  await client.query(
    `INSERT INTO supplier_invoices(id, user_id, company_id, supplier_id, arrival_number,
       supplier_invoice_number, invoice_date, due_date, received_date, status, currency, subtotal, vat_amount, total,
       paid_amount, remaining_amount, vat_treatment, reverse_charge, is_credit_note)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-11-01', '2026-11-30', '2026-11-01', 'approved', 'SEK',
       $7, 0, $7, 0, $7, 'standard_25', false, false)`,
    [id, owner.userId, owner.companyId, supplier, number, `PG-S${number}`, total],
  )
  return id
}

/**
 * A begäran over one invoice issued earlier (already paid by its customer):
 * requested `requested`, decided `decided` when a beslut is recorded.
 */
async function payoutRequest(params: {
  requested: number
  decided?: number | null
  status?: string
  invoiceId?: string
}): Promise<{ requestId: string; invoiceId: string }> {
  const requestId = randomUUID()
  await client.query(
    `INSERT INTO rot_rut_payout_requests
       (id, company_id, user_id, deduction_type, name, status, requested_total, decided_total, file_name)
     VALUES ($1, $2, $3, 'rut', $4, $5, $6, $7, 'rut.xml')`,
    [requestId, owner.companyId, owner.userId, `RUT 2026-11-${String(serial++).padStart(2, '0')}`,
      params.status ?? 'submitted', params.requested, params.decided ?? null],
  )
  const invoiceId =
    params.invoiceId ?? (await customerInvoice({ subtotal: params.requested * 2, vat: params.requested / 2, deduction: params.requested }))
  await client.query(
    `INSERT INTO rot_rut_payout_request_items (request_id, invoice_id, requested_amount) VALUES ($1, $2, $3)`,
    [requestId, invoiceId, params.requested],
  )
  return { requestId, invoiceId }
}

async function bankRow(amount: number): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO transactions(id, company_id, user_id, date, amount, currency, description)
     VALUES ($1, $2, $3, '2026-11-24', $4, 'SEK', 'Summa insättningar')`,
    [id, owner.companyId, owner.userId, amount],
  )
  return id
}

async function allocate(
  txId: string,
  allocations: Allocation[],
  payouts: unknown,
  cashLines?: unknown,
): Promise<RpcResult> {
  return (
    await client.query(
      `SELECT match_batch_allocate(p_tx_id => $1, p_allocations => $2::jsonb, p_company_id => $3, p_user_id => $4,
         p_cash_lines => $5::jsonb, p_payout_lines => $6::jsonb) AS result`,
      [
        txId,
        JSON.stringify(allocations),
        owner.companyId,
        owner.userId,
        cashLines === undefined ? null : JSON.stringify(cashLines),
        payouts === undefined ? null : JSON.stringify(payouts),
      ],
    )
  ).rows[0].result as RpcResult
}

type PostedLine = { account_number: string; debit: number; credit: number; line_description: string; dimensions: Record<string, unknown> }

async function postedLines(entryId: string): Promise<PostedLine[]> {
  return (
    await client.query(
      `SELECT account_number, debit_amount::float8 AS debit, credit_amount::float8 AS credit, line_description, dimensions
         FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY sort_order`,
      [entryId],
    )
  ).rows as PostedLine[]
}

async function requestRow(id: string) {
  return (
    await client.query(
      `SELECT status, settlement_journal_entry_id, decided_total::float8 AS decided_total, decided_at IS NOT NULL AS decided
         FROM rot_rut_payout_requests WHERE id = $1`,
      [id],
    )
  ).rows[0] as { status: string; settlement_journal_entry_id: string | null; decided_total: number | null; decided: boolean }
}

const shape = (lines: Array<{ account_number: string; debit: number; credit: number }>) =>
  lines.map((l) => `${l.account_number} D${l.debit} K${l.credit}`)

const previewShape = (lines: Array<{ account_number: string; debit: number; credit: number }>) => shape(lines)

beforeEach(async () => {
  owner = await seedCompany()
  client = await getClient()
  await client.query('BEGIN')
  for (const account of ['1510', '1513', '3001', '2611', '3740']) await chartAccount(account)
})

afterEach(async () => {
  await client.query('ROLLBACK')
  client.release()
})

describe('match_batch_allocate p_payout_lines: Skatteverket’s payout in the same deposit', () => {
  it('faktureringsmetoden: an invoice and a RUT begäran in one row: Cr 1510, Cr 1513, Dr 1930; the begäran paid', async () => {
    const invoice = await customerInvoice({ subtotal: 2400, vat: 600 })
    const { requestId } = await payoutRequest({ requested: 1250 })
    const txId = await bankRow(4250)
    const allocations: Allocation[] = [{ kind: 'customer_invoice', invoice_id: invoice, amount: 3000 }]
    const payouts: Payout[] = [
      {
        request_id: requestId,
        amount: 1250,
        lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 1250, line_description: '  Utbetalning RUT-avdrag  ' }],
      },
    ]

    const preview = buildBatchAllocationPreview({
      transaction: { amount: 4250, date: '2026-11-24' },
      bankAccount: '1930',
      allocations,
      invoices: { [invoice]: { currency: 'SEK', remaining_amount: 3000, total: 3000 } },
      rotRutPayouts: payouts,
    })

    await asServiceRole()
    const result = await allocate(txId, allocations, payouts)
    expect(result).toMatchObject({
      ok: true,
      total_allocated: 3000,
      total_rot_rut_payouts: 1250,
      rot_rut_payouts: [{ request_id: requestId, status: 'paid', amount: 1250 }],
    })

    const lines = await postedLines(result.journal_entry_id!)
    expect(shape(lines)).toEqual(['1510 D0 K3000', '1513 D0 K1250', '1930 D4250 K0'])
    expect(previewShape(preview.lines)).toEqual(shape(lines))
    expect(preview.description).toBe('Samlingsinbetalning 2026-11-24')
    expect(lines[1]).toMatchObject({ line_description: 'Utbetalning RUT-avdrag', dimensions: {} })
    // The preview shows the payout line's text as the RPC posts it.
    expect(preview.lines[1]!.description).toBe(lines[1]!.line_description)

    const entry = (
      await client.query('SELECT status, description, source_type FROM journal_entries WHERE id = $1', [result.journal_entry_id])
    ).rows[0]
    expect(entry).toEqual({ status: 'posted', description: 'Samlingsinbetalning 2026-11-24', source_type: 'invoice_paid' })

    expect(await requestRow(requestId)).toEqual({
      status: 'paid',
      settlement_journal_entry_id: result.journal_entry_id,
      decided_total: 1250,
      decided: true,
    })
    const items = (
      await client.query(
        'SELECT requested_amount::float8 AS requested, decided_amount::float8 AS decided FROM rot_rut_payout_request_items WHERE request_id = $1',
        [requestId],
      )
    ).rows
    expect(items).toEqual([{ requested: 1250, decided: 1250 }])

    const settled = (await client.query('SELECT status, remaining_amount::float8 AS remaining FROM invoices WHERE id = $1', [invoice])).rows[0]
    expect(settled).toEqual({ status: 'paid', remaining: 0 })
    // The row pays more than the one invoice: booked, not linked to it.
    const row = (await client.query('SELECT journal_entry_id, invoice_id FROM transactions WHERE id = $1', [txId])).rows[0]
    expect(row).toEqual({ journal_entry_id: result.journal_entry_id, invoice_id: null })
  })

  it('a fully paid begäran clearing its öre: Cr 1513 for the receivable, Dr 3740 for the öre, the bank leg the paid sum', async () => {
    const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
    const { requestId } = await payoutRequest({ requested: 1250 })
    const txId = await bankRow(2250)
    await asServiceRole()
    const result = await allocate(txId, [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }], [
      {
        request_id: requestId,
        amount: 1250,
        lines: [
          { account_number: '3740', debit_amount: 0.4, credit_amount: 0 },
          { account_number: '1513', debit_amount: 0, credit_amount: 1250.4 },
        ],
      },
    ])
    expect(result).toMatchObject({ ok: true, total_rot_rut_payouts: 1250 })
    const lines = await postedLines(result.journal_entry_id!)
    expect(shape(lines)).toEqual(['1510 D0 K1000', '3740 D0.4 K0', '1513 D0 K1250.4', '1930 D2250 K0'])
    expect(lines[2]!.line_description).toBe('Utbetalning skattereduktion från Skatteverket')
  })

  it('a lower beslut recorded: the begäran paid at it ends partially_paid, its items untouched', async () => {
    const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
    const { requestId } = await payoutRequest({ requested: 1250, decided: 1000, status: 'partially_paid' })
    const txId = await bankRow(2000)
    await asServiceRole()
    const result = await allocate(txId, [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }], [
      { request_id: requestId, amount: 1000, lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 1000 }] },
    ])
    expect(result).toMatchObject({ ok: true, rot_rut_payouts: [{ request_id: requestId, status: 'partially_paid', amount: 1000 }] })
    expect(await requestRow(requestId)).toMatchObject({ status: 'partially_paid', decided_total: 1000 })
    const items = (
      await client.query('SELECT decided_amount FROM rot_rut_payout_request_items WHERE request_id = $1', [requestId])
    ).rows
    expect(items).toEqual([{ decided_amount: null }])
  })

  it('kontantmetoden: an unbooked sale and the payout’s försäljning and moms in one invoice_cash_payment verifikat', async () => {
    await accountingMethod('cash')
    const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
    const { requestId } = await payoutRequest({ requested: 625 })
    const txId = await bankRow(1625)
    const allocations: Allocation[] = [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }]
    const cashLines = {
      [invoice]: [
        { account_number: '3001', debit_amount: 0, credit_amount: 800 },
        { account_number: '2611', debit_amount: 0, credit_amount: 200 },
      ],
    }
    const payouts: Payout[] = [
      {
        request_id: requestId,
        amount: 625,
        lines: [
          { account_number: '3001', debit_amount: 0, credit_amount: 500 },
          { account_number: '2611', debit_amount: 0, credit_amount: 125 },
        ],
      },
    ]
    await asServiceRole()
    const result = await allocate(txId, allocations, payouts, cashLines)
    expect(result).toMatchObject({ ok: true, cash_method: true, total_rot_rut_payouts: 625 })
    expect(shape(await postedLines(result.journal_entry_id!))).toEqual([
      '3001 D0 K800',
      '2611 D0 K200',
      '3001 D0 K500',
      '2611 D0 K125',
      '1930 D1625 K0',
    ])
    const entry = (await client.query('SELECT source_type FROM journal_entries WHERE id = $1', [result.journal_entry_id])).rows[0]
    expect(entry.source_type).toBe('invoice_cash_payment')
    expect((await requestRow(requestId)).status).toBe('paid')
  })

  it('kontantmetoden: a sale whose own lines already debit 1513 beside a payout on 1513 is booked', async () => {
    await accountingMethod('cash')
    // A RUT invoice whose sale books the deduction on 1513 itself (no two-step split).
    const invoice = await customerInvoice({ subtotal: 1600, vat: 400, deduction: 1000 })
    const { requestId } = await payoutRequest({ requested: 500 })
    const txId = await bankRow(1500)
    const cashLines = {
      [invoice]: [
        { account_number: '1513', debit_amount: 1000, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1600 },
        { account_number: '2611', debit_amount: 0, credit_amount: 400 },
      ],
    }
    await asServiceRole()
    const result = await allocate(
      txId,
      [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }],
      [{ request_id: requestId, amount: 500, lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 500 }] }],
      cashLines,
    )
    expect(result).toMatchObject({ ok: true, cash_method: true, total_rot_rut_payouts: 500 })
    expect(shape(await postedLines(result.journal_entry_id!))).toEqual([
      '1513 D1000 K0',
      '3001 D0 K1600',
      '2611 D0 K400',
      '1513 D0 K500',
      '1930 D1500 K0',
    ])
  })

  it('a reversal of the verifikat hands the begäran back', async () => {
    const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
    const { requestId } = await payoutRequest({ requested: 500 })
    const txId = await bankRow(1500)
    await asServiceRole()
    const result = await allocate(txId, [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }], [
      { request_id: requestId, amount: 500, lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 500 }] },
    ])
    expect(result.ok).toBe(true)
    // As the link function's suite flips it: the release trigger fires on the status.
    await client.query('RESET ROLE')
    await client.query(`UPDATE journal_entries SET status = 'reversed' WHERE id = $1`, [result.journal_entry_id])
    expect((await requestRow(requestId)).settlement_journal_entry_id).toBeNull()
  })

  describe('refusals book nothing and leave the begäran open', () => {
    async function refused(txId: string, allocations: Allocation[], payouts: unknown, cashLines?: unknown) {
      const result = await allocate(txId, allocations, payouts, cashLines)
      expect(result.ok).toBe(false)
      const row = (await client.query('SELECT journal_entry_id FROM transactions WHERE id = $1', [txId])).rows[0]
      expect(row.journal_entry_id).toBeNull()
      return result
    }

    const oneLine = (requestId: string, amount: number, account = '1513'): Payout[] => [
      { request_id: requestId, amount, lines: [{ account_number: account, debit_amount: 0, credit_amount: amount }] },
    ]

    it('a supplier batch: BATCH_ROT_RUT_CUSTOMER_ONLY', async () => {
      await chartAccount('2440')
      const invoice = await supplierInvoice(1000)
      const { requestId } = await payoutRequest({ requested: 500 })
      const txId = await bankRow(-1000)
      await asServiceRole()
      const result = await refused(txId, [{ kind: 'supplier_invoice', supplier_invoice_id: invoice, amount: 1000 }], oneLine(requestId, 500))
      expect(result.code).toBe('BATCH_ROT_RUT_CUSTOMER_ONLY')
    })

    it('a begäran that is cancelled or already settled: BATCH_ROT_RUT_REQUEST_NOT_OPEN; an unknown one: NOT_FOUND', async () => {
      const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
      const { requestId } = await payoutRequest({ requested: 500, status: 'cancelled' })
      const txId = await bankRow(1500)
      await asServiceRole()
      const allocations: Allocation[] = [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }]
      expect(await refused(txId, allocations, oneLine(requestId, 500))).toMatchObject({
        code: 'BATCH_ROT_RUT_REQUEST_NOT_OPEN',
        details: { request_id: requestId, status: 'cancelled', already_settled: false },
      })
      const unknown = randomUUID()
      expect(await refused(txId, allocations, oneLine(unknown, 500))).toMatchObject({
        code: 'BATCH_ROT_RUT_REQUEST_NOT_FOUND',
        details: { request_id: unknown },
      })
    })

    it('an amount other than the beslut: BATCH_ROT_RUT_AMOUNT names what Skatteverket decided', async () => {
      const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
      const { requestId } = await payoutRequest({ requested: 1250, decided: 1000 })
      const txId = await bankRow(2250)
      await asServiceRole()
      const result = await refused(txId, [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }], oneLine(requestId, 1250))
      expect(result).toMatchObject({ code: 'BATCH_ROT_RUT_AMOUNT', details: { request_id: requestId, amount: 1250, expected_amount: 1000 } })
      expect((await requestRow(requestId)).settlement_journal_entry_id).toBeNull()
    })

    it('a begäran whose invoice the batch also allocates: BATCH_ROT_RUT_INVOICE_IN_BATCH', async () => {
      const invoice = await customerInvoice({ subtotal: 1600, vat: 400, deduction: 500 })
      const { requestId } = await payoutRequest({ requested: 500, invoiceId: invoice })
      const txId = await bankRow(2000)
      await asServiceRole()
      const result = await refused(txId, [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1500 }], oneLine(requestId, 500))
      expect(result).toMatchObject({ code: 'BATCH_ROT_RUT_INVOICE_IN_BATCH', details: { request_id: requestId } })
    })

    it('a line on the bank, 1510 or an inactive account: BATCH_ROT_RUT_ACCOUNT_INVALID', async () => {
      await chartAccount('3002', false)
      const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
      const { requestId } = await payoutRequest({ requested: 500 })
      const txId = await bankRow(1500)
      await asServiceRole()
      const allocations: Allocation[] = [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }]
      for (const account of ['1930', '1510', '3002', '6570']) {
        const result = await refused(txId, allocations, oneLine(requestId, 500, account))
        expect(result).toMatchObject({ code: 'BATCH_ROT_RUT_ACCOUNT_INVALID', details: { account } })
      }
    })

    it('lines that do not credit the amount, a duplicate begäran, a bad amount or not an array: BATCH_ROT_RUT_INVALID', async () => {
      const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
      const { requestId } = await payoutRequest({ requested: 500 })
      const txId = await bankRow(1500)
      await asServiceRole()
      const allocations: Allocation[] = [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }]
      const unbalanced = await refused(txId, allocations, [
        { request_id: requestId, amount: 500, lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 499 }] },
      ])
      expect(unbalanced).toMatchObject({ code: 'BATCH_ROT_RUT_INVALID', details: { reason: 'unbalanced' } })
      const twice = await refused(txId, allocations, [...oneLine(requestId, 500), ...oneLine(requestId, 500)])
      expect(twice).toMatchObject({ code: 'BATCH_ROT_RUT_INVALID', details: { reason: 'duplicate_request' } })
      for (const payouts of [
        [{ request_id: requestId, amount: 499.995, lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 499.995 }] }],
        [{ request_id: 'not-a-uuid', amount: 500, lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 500 }] }],
        [{ request_id: requestId, amount: 500, lines: [] }],
        { request_id: requestId, amount: 500 },
      ]) {
        expect((await refused(txId, allocations, payouts)).code).toBe('BATCH_ROT_RUT_INVALID')
      }
    })

    it('a 1513 line beside the kontantmetoden sale of an invoice with a deduction: BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE', async () => {
      await accountingMethod('cash')
      // The customer's share of a RUT invoice: 1 000 of 2 000, the rest is Skatteverket's.
      const invoice = await customerInvoice({ subtotal: 1600, vat: 400, deduction: 1000 })
      const { requestId } = await payoutRequest({ requested: 500 })
      const txId = await bankRow(1500)
      await asServiceRole()
      const cashLines = {
        [invoice]: [
          { account_number: '3001', debit_amount: 0, credit_amount: 800 },
          { account_number: '2611', debit_amount: 0, credit_amount: 200 },
        ],
      }
      const result = await refused(txId, [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }], oneLine(requestId, 500), cashLines)
      expect(result.code).toBe('BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE')
      expect((await requestRow(requestId)).settlement_journal_entry_id).toBeNull()
    })

    it('more than 200 lines for one begäran: BATCH_ROT_RUT_TOO_MANY_LINES', async () => {
      const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
      const { requestId } = await payoutRequest({ requested: 201 })
      const txId = await bankRow(1201)
      await asServiceRole()
      const lines = Array.from({ length: 201 }, () => ({ account_number: '3001', debit_amount: 0, credit_amount: 1 }))
      const result = await refused(txId, [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }], [
        { request_id: requestId, amount: 201, lines },
      ])
      expect(result).toMatchObject({ code: 'BATCH_ROT_RUT_TOO_MANY_LINES', details: { lines: 201, max: 200 } })
    })

    it('the invoices and the payouts short of the row: BATCH_AMOUNT_BELOW_TX names the payouts', async () => {
      const invoice = await customerInvoice({ subtotal: 800, vat: 200 })
      const { requestId } = await payoutRequest({ requested: 500 })
      const txId = await bankRow(1600)
      await asServiceRole()
      const result = await refused(txId, [{ kind: 'customer_invoice', invoice_id: invoice, amount: 1000 }], oneLine(requestId, 500))
      expect(result).toMatchObject({
        code: 'BATCH_AMOUNT_BELOW_TX',
        details: { allocated: 1000, rot_rut_payouts: 500, tx_amount_abs: 1600 },
      })
    })
  })
})

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getClient } from './setup'
import { seedCompany } from './fixtures'

/**
 * Migration 20261207043000: a corrected payout verifikat keeps its begäran.
 *
 * A begäran is settled while a live verifikat books its payout
 * (rot_rut_payout_requests.settlement_journal_entry_id). A storno releases it
 * (release_rot_rut_settlement_on_reversal), so a new payout can be booked. A
 * rättelse (correctEntry: the storno, the corrected verifikat posted with
 * correction_of_id, then the original marked reversed) rebooks the same
 * payout, as the payment rows that follow the correction say
 * (correction-payment-relink.ts). Releasing the begäran there left it open
 * while the correction still booked its payout, and a second bank row could
 * settle it again: 1513 credited twice for one payout.
 *
 * Pinned: the samlingsverifikat of a batch match (match_batch_allocate's
 * p_payout_lines) and the payout match's own verifikat, each corrected: the
 * begäran follows the correction and a second settle is refused. A plain
 * storno still releases it, and so does a storno of the correction.
 */

type Company = Awaited<ReturnType<typeof seedCompany>>
type RpcResult = { ok: boolean; code?: string; journal_entry_id?: string }

let owner: Company
let client: PoolClient
let serial = 1
let voucher = 100

async function chartAccount(number: string) {
  const klass = Number(number[0])
  const type = klass === 1 ? 'asset' : klass === 2 ? 'liability' : klass === 3 ? 'revenue' : 'expense'
  await client.query(
    `INSERT INTO chart_of_accounts(user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     VALUES ($1, $2, $3, 'PG correction', $4, $5, $6, true)`,
    [owner.userId, owner.companyId, number, klass, type, klass === 1 || klass >= 4 ? 'debit' : 'credit'],
  )
}

async function customerInvoice(total: number): Promise<string> {
  const customerId = randomUUID()
  await client.query(
    `INSERT INTO customers(id, user_id, company_id, name, customer_type, country)
     VALUES ($1, $2, $3, 'PG customer', 'individual', 'SE')`,
    [customerId, owner.userId, owner.companyId],
  )
  const id = randomUUID()
  await client.query(
    `INSERT INTO invoices(id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date,
       status, currency, subtotal, vat_amount, total, deduction_total, paid_amount, remaining_amount, vat_treatment)
     VALUES ($1, $2, $3, $4, $5, '2026-11-01', '2026-11-30', 'sent', 'SEK', $6, $7, $8, 0, 0, $8, 'standard_25')`,
    [id, owner.userId, owner.companyId, customerId, `PG-C${serial++}`, total * 0.8, total * 0.2, total],
  )
  return id
}

/** An open begäran of 500 kr over one invoice its customer already paid. */
async function payoutRequest(): Promise<string> {
  const requestId = randomUUID()
  await client.query(
    `INSERT INTO rot_rut_payout_requests
       (id, company_id, user_id, deduction_type, name, status, requested_total, file_name)
     VALUES ($1, $2, $3, 'rut', $4, 'submitted', 500, 'rut.xml')`,
    [requestId, owner.companyId, owner.userId, `RUT 2026-11-${String(serial++).padStart(2, '0')}`],
  )
  await client.query(
    `INSERT INTO rot_rut_payout_request_items (request_id, invoice_id, requested_amount) VALUES ($1, $2, 500)`,
    [requestId, await customerInvoice(1500)],
  )
  return requestId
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

/** The deposit of one invoice of 1 000 kr and Skatteverket's 500 kr on the begäran, split by the batch match. */
async function batchWithPayout(requestId: string): Promise<RpcResult> {
  const txId = await bankRow(1500)
  const invoiceId = await customerInvoice(1000)
  await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: 'service_role' })])
  await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)")
  await client.query('SET LOCAL ROLE service_role')
  const result = (
    await client.query(
      `SELECT match_batch_allocate(p_tx_id => $1, p_allocations => $2::jsonb, p_company_id => $3, p_user_id => $4,
         p_payout_lines => $5::jsonb) AS result`,
      [
        txId,
        JSON.stringify([{ kind: 'customer_invoice', invoice_id: invoiceId, amount: 1000 }]),
        owner.companyId,
        owner.userId,
        JSON.stringify([
          { request_id: requestId, amount: 500, lines: [{ account_number: '1513', debit_amount: 0, credit_amount: 500 }] },
        ]),
      ],
    )
  ).rows[0].result as RpcResult
  await client.query('RESET ROLE')
  return result
}

/** A posted verifikat: a draft with its lines, then posted under the next voucher number. */
async function postEntry(params: {
  sourceType: string
  sourceId?: string | null
  reversesId?: string | null
  correctionOfId?: string | null
  lines: Array<{ account: string; debit: number; credit: number }>
}): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description,
        source_type, source_id, reverses_id, correction_of_id, status, bank_booking_context)
     VALUES ($1, $2, $3, $4, $5, 'B', '2026-11-24', $6, $7, $8, $9, $10, 'draft', '[]'::jsonb)`,
    [id, owner.userId, owner.companyId, owner.fiscalPeriodId, voucher++, params.sourceType, params.sourceType,
      params.sourceId ?? null, params.reversesId ?? null, params.correctionOfId ?? null],
  )
  for (const [i, line] of params.lines.entries()) {
    await client.query(
      `INSERT INTO journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
       VALUES ($1, $2, $3, $4, 'SEK', $5)`,
      [id, line.account, line.debit, line.credit, i],
    )
  }
  await client.query(`UPDATE journal_entries SET status = 'posted' WHERE id = $1`, [id])
  return id
}

async function linesOf(entryId: string): Promise<Array<{ account: string; debit: number; credit: number }>> {
  return (
    await client.query(
      `SELECT account_number AS account, debit_amount::float8 AS debit, credit_amount::float8 AS credit
         FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY sort_order`,
      [entryId],
    )
  ).rows
}

/** The storno of a posted verifikat: its lines swapped, posted. */
async function storno(originalId: string): Promise<string> {
  const lines = (await linesOf(originalId)).map((l) => ({ account: l.account, debit: l.credit, credit: l.debit }))
  return postEntry({ sourceType: 'storno', reversesId: originalId, lines })
}

async function markReversed(originalId: string, stornoId: string) {
  await client.query(`UPDATE journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [originalId, stornoId])
}

/** correctEntry's order: the storno, the corrected verifikat (its lines unchanged here), then the original reversed. */
async function correct(originalId: string): Promise<string> {
  const stornoId = await storno(originalId)
  const correctionId = await postEntry({ sourceType: 'correction', correctionOfId: originalId, lines: await linesOf(originalId) })
  await markReversed(originalId, stornoId)
  return correctionId
}

async function settlementOf(requestId: string): Promise<string | null> {
  return (await client.query('SELECT settlement_journal_entry_id FROM rot_rut_payout_requests WHERE id = $1', [requestId]))
    .rows[0].settlement_journal_entry_id
}

beforeEach(async () => {
  owner = await seedCompany()
  client = await getClient()
  await client.query('BEGIN')
  for (const account of ['1510', '1513', '1930', '3001', '2611']) await chartAccount(account)
})

afterEach(async () => {
  await client.query('ROLLBACK')
  client.release()
})

describe('release_rot_rut_settlement_on_reversal: a corrected payout verifikat keeps its begäran', () => {
  it('a batch samlingsverifikat with the payout, corrected: the begäran follows the correction, a second settle is refused', async () => {
    const requestId = await payoutRequest()
    const first = await batchWithPayout(requestId)
    expect(first.ok).toBe(true)

    const correctionId = await correct(first.journal_entry_id!)
    expect(await settlementOf(requestId)).toBe(correctionId)

    // The correction still books Skatteverket's 500 kr: a second deposit
    // carrying the same begäran must not credit 1513 again.
    const second = await batchWithPayout(requestId)
    expect(second).toMatchObject({ ok: false, code: 'BATCH_ROT_RUT_REQUEST_NOT_OPEN' })
  })

  it('the payout match’s own verifikat, corrected: the begäran follows the correction', async () => {
    const requestId = await payoutRequest()
    const payoutId = await postEntry({
      sourceType: 'rot_rut_payout',
      sourceId: requestId,
      lines: [
        { account: '1930', debit: 500, credit: 0 },
        { account: '1513', debit: 0, credit: 500 },
      ],
    })
    await client.query(
      `UPDATE rot_rut_payout_requests SET settlement_journal_entry_id = $1, status = 'paid', decided_total = 500 WHERE id = $2`,
      [payoutId, requestId],
    )

    const correctionId = await correct(payoutId)
    expect(await settlementOf(requestId)).toBe(correctionId)
  })

  it('a plain storno still hands the begäran back, and so does a storno of the correction', async () => {
    const requestId = await payoutRequest()
    const first = await batchWithPayout(requestId)
    expect(first.ok).toBe(true)
    const correctionId = await correct(first.journal_entry_id!)
    expect(await settlementOf(requestId)).toBe(correctionId)

    await markReversed(correctionId, await storno(correctionId))
    expect(await settlementOf(requestId)).toBeNull()

    const other = await payoutRequest()
    const booked = await batchWithPayout(other)
    expect(booked.ok).toBe(true)
    await markReversed(booked.journal_entry_id!, await storno(booked.journal_entry_id!))
    expect(await settlementOf(other)).toBeNull()
  })
})

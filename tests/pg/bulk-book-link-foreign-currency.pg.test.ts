import { describe, expect, it } from 'vitest'
import { insertCashAccount, insertPostedJournalEntry, insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20261210003000_bulk_book_link_foreign_currency.
 *
 * Bank rows in one other currency than kronor (a Stripe balance in USD) may
 * be linked to a posted verifikat in one call, measured in that currency:
 *   - every line the verifikat has on the rows' ledger must state its amount
 *     in the currency (BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT otherwise);
 *   - those amounts must net to the rows' sum (BULK_BOOK_AMOUNT_MISMATCH,
 *     never compared with the kronor columns);
 *   - the room other rows leave of the bank leg is counted in the currency
 *     (VOUCHER_BANK_LEG_CONSUMED);
 *   - a row its link slice cannot hold exactly (more than two decimals) is
 *     refused, never stored rounded (BULK_BOOK_TX_AMOUNT_DECIMALS);
 *   - a new samlingsverifikat over them stays refused (BULK_BOOK_FOREIGN_CURRENCY).
 */

interface RpcResult {
  ok: boolean
  code?: string
  details?: Record<string, unknown>
  mode?: 'link_existing' | 'create_new'
  linked_tx_count?: number
  tx_sum?: number
}

async function seedTenant() {
  const tenant = await seedCompany()
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     SELECT $1, $2, n, name, cls, atype, nbal, true
     FROM (VALUES
       ('1930', 'Företagskonto',               1, 'asset',   'debit'),
       ('1932', 'Stripe-saldo USD',            1, 'asset',   'debit'),
       ('3105', 'Försäljning varor utanför EU', 3, 'revenue', 'credit')
     ) AS t(n, name, cls, atype, nbal)
     ON CONFLICT DO NOTHING`,
    [tenant.userId, tenant.companyId],
  )
  await insertCashAccount({ companyId: tenant.companyId, ledgerAccount: '1930', source: 'manual' })
  const usd = await insertCashAccount({ companyId: tenant.companyId, ledgerAccount: '1932', currency: 'USD', source: 'manual' })
  return { ...tenant, usd }
}

type Tenant = Awaited<ReturnType<typeof seedTenant>>

function usdRow(tenant: Tenant, amount: number, journalEntryId: string | null = null) {
  return insertTransaction({
    ...tenant,
    amount,
    currency: 'USD',
    date: '2026-12-01',
    cashAccountId: tenant.usd,
    journalEntryId,
  })
}

/**
 * A webshop day in USD on 1932: sales in (debit) and refunds out (credit),
 * each line in kronor at 10.5 and, when `statesUsd`, with its USD amount.
 */
function usdDay(tenant: Tenant, salesUsd: number, refundsUsd = 0, statesUsd = true) {
  const usd = (amount: number) => (statesUsd ? { currency: 'USD', amountInCurrency: amount } : {})
  const sek = (amount: number) => Math.round(amount * 10.5 * 100) / 100
  return insertPostedJournalEntry({
    ...tenant,
    entryDate: '2026-12-01',
    voucherNumber: 1,
    description: 'Dagsförsäljning 2026-12-01 (stripe)',
    lines: [
      { accountNumber: '1932', debitAmount: sek(salesUsd), creditAmount: 0, ...usd(salesUsd) },
      { accountNumber: '3105', debitAmount: 0, creditAmount: sek(salesUsd), ...usd(salesUsd) },
      ...(refundsUsd > 0
        ? [
            { accountNumber: '3105', debitAmount: sek(refundsUsd), creditAmount: 0, ...usd(refundsUsd) },
            { accountNumber: '1932', debitAmount: 0, creditAmount: sek(refundsUsd), ...usd(refundsUsd) },
          ]
        : []),
    ],
  })
}

/** The RPC as the member, rolled back afterwards: enough for a refusal. */
async function tryLink(tenant: Tenant, txIds: string[], journalEntryId: string): Promise<RpcResult> {
  return withUserContext(tenant.userId, async (client) => {
    const r = await client.query<{ result: RpcResult }>(
      `SELECT bulk_book_transactions($1::uuid[], $2, NULL, $3) AS result`,
      [txIds, journalEntryId, tenant.companyId],
    )
    return r.rows[0]!.result
  })
}

/** The RPC as the member, committed, so the written rows can be read back. */
async function link(tenant: Tenant, txIds: string[], journalEntryId: string): Promise<RpcResult> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: tenant.userId, role: 'authenticated' }),
    ])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [tenant.userId])
    await client.query('SET LOCAL ROLE authenticated')
    const r = await client.query<{ result: RpcResult }>(
      `SELECT bulk_book_transactions($1::uuid[], $2, NULL, $3) AS result`,
      [txIds, journalEntryId, tenant.companyId],
    )
    await client.query('COMMIT')
    return r.rows[0]!.result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function bankLineLinks(journalEntryId: string) {
  const r = await getPool().query<{ transaction_id: string; allocated_amount: string }>(
    `SELECT transaction_id, allocated_amount FROM public.transaction_voucher_links
      WHERE journal_entry_id = $1 AND role = 'bank_line'`,
    [journalEntryId],
  )
  return r.rows
}

async function rowState(ids: string[]) {
  const r = await getPool().query<{ id: string; journal_entry_id: string | null; reconciliation_method: string | null }>(
    `SELECT id, journal_entry_id, reconciliation_method FROM public.transactions WHERE id = ANY($1::uuid[])`,
    [ids],
  )
  return new Map(r.rows.map((x) => [x.id, x]))
}

describe('bulk_book_transactions link: rows in another currency, measured in it', () => {
  it('links several USD rows to a day whose line states their sum in USD', async () => {
    const tenant = await seedTenant()
    const day = await usdDay(tenant, 125)
    const charges = [await usdRow(tenant, 60), await usdRow(tenant, 40), await usdRow(tenant, 25)]

    const result = await link(tenant, charges, day)

    expect(result).toMatchObject({ ok: true, mode: 'link_existing', linked_tx_count: 3, tx_sum: 125 })
    const links = await bankLineLinks(day)
    // Each slice is the row's own amount, in its own currency.
    expect(new Map(links.map((l) => [l.transaction_id, Number(l.allocated_amount)]))).toEqual(
      new Map([
        [charges[0], 60],
        [charges[1], 40],
        [charges[2], 25],
      ]),
    )
    for (const state of (await rowState(charges)).values()) {
      expect(state).toMatchObject({ journal_entry_id: null, reconciliation_method: 'manual' })
    }
  })

  it('measures a day that moves the account both ways by its net in USD', async () => {
    const tenant = await seedTenant()
    const day = await usdDay(tenant, 200, 50)
    const charges = [await usdRow(tenant, 90), await usdRow(tenant, 60)]

    expect(await link(tenant, charges, day)).toMatchObject({ ok: true, linked_tx_count: 2, tx_sum: 150 })
  })

  it('refuses a day whose line states no USD amount, and writes nothing', async () => {
    const tenant = await seedTenant()
    const day = await usdDay(tenant, 125, 0, false)
    const charges = [await usdRow(tenant, 100), await usdRow(tenant, 25)]

    const result = await tryLink(tenant, charges, day)

    expect(result).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT',
      details: { account: '1932', currency: 'USD' },
    })
    await link(tenant, charges, day)
    expect(await bankLineLinks(day)).toEqual([])
  })

  it('refuses a line on the ledger in kronor beside one in USD', async () => {
    const tenant = await seedTenant()
    const day = await insertPostedJournalEntry({
      ...tenant,
      entryDate: '2026-12-01',
      voucherNumber: 1,
      lines: [
        { accountNumber: '1932', debitAmount: 1050, creditAmount: 0, currency: 'USD', amountInCurrency: 100 },
        { accountNumber: '1932', debitAmount: 262.5, creditAmount: 0 },
        { accountNumber: '3105', debitAmount: 0, creditAmount: 1312.5 },
      ],
    })
    const charges = [await usdRow(tenant, 100), await usdRow(tenant, 25)]

    expect(await tryLink(tenant, charges, day)).toMatchObject({ ok: false, code: 'BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT' })
  })

  it('compares the USD amounts, never the kronor columns', async () => {
    const tenant = await seedTenant()
    // 100 kr on 1932 that states 105 USD: the rows sum to 100 USD.
    const day = await insertPostedJournalEntry({
      ...tenant,
      entryDate: '2026-12-01',
      voucherNumber: 1,
      lines: [
        { accountNumber: '1932', debitAmount: 100, creditAmount: 0, currency: 'USD', amountInCurrency: 105 },
        { accountNumber: '3105', debitAmount: 0, creditAmount: 100, currency: 'USD', amountInCurrency: 105 },
      ],
    })
    const charges = [await usdRow(tenant, 50), await usdRow(tenant, 50)]

    expect(await tryLink(tenant, charges, day)).toMatchObject({
      ok: false,
      code: 'BULK_BOOK_AMOUNT_MISMATCH',
      details: { tx_sum: 100, voucher_bank_net: 105, account: '1932', account_tx_sum: 100, currency: 'USD' },
    })
  })

  it('refuses a row with more decimals than its link slice holds, before any link', async () => {
    const tenant = await seedTenant()
    // 1.234 + 2.344 + 3.422 = 7.000 USD matches the line exactly, but each
    // slice (allocated_amount numeric(15,2)) would be stored as 1.23, 2.34
    // and 3.42: 6.99 in all.
    const day = await usdDay(tenant, 7)
    const charges = [await usdRow(tenant, 1.234), await usdRow(tenant, 2.344), await usdRow(tenant, 3.422)]

    const result = await tryLink(tenant, charges, day)

    expect(result).toMatchObject({ ok: false, code: 'BULK_BOOK_TX_AMOUNT_DECIMALS', details: { currency: 'USD' } })
    expect(charges).toContain(result.details?.tx_id)
    await link(tenant, charges, day)
    expect(await bankLineLinks(day)).toEqual([])
  })

  it('counts the room other USD rows hold in USD', async () => {
    const tenant = await seedTenant()
    // 200 USD in, 50 USD out: net 150. A row already holds 100 of the money in.
    const day = await usdDay(tenant, 200, 50)
    await usdRow(tenant, 100, day)
    const charges = [await usdRow(tenant, 90), await usdRow(tenant, 60)]

    expect(await tryLink(tenant, charges, day)).toMatchObject({
      ok: false,
      code: 'VOUCHER_BANK_LEG_CONSUMED',
      details: { account: '1932', tx_sum: 150, booked: 200, held: 100, remaining: 100 },
    })
  })

  it('still refuses a new samlingsverifikat over USD rows', async () => {
    const tenant = await seedTenant()
    const charges = [await usdRow(tenant, 60), await usdRow(tenant, 40)]

    const result = await withUserContext(tenant.userId, async (client) => {
      const r = await client.query<{ result: RpcResult }>(
        `SELECT bulk_book_transactions($1::uuid[], NULL, $2::jsonb, $3) AS result`,
        [
          charges,
          JSON.stringify({
            description: 'Stripe',
            lines: [
              { account_number: '1932', debit_amount: 100, credit_amount: 0 },
              { account_number: '3105', debit_amount: 0, credit_amount: 100 },
            ],
          }),
          tenant.companyId,
        ],
      )
      return r.rows[0]!.result
    })

    expect(result).toMatchObject({ ok: false, code: 'BULK_BOOK_FOREIGN_CURRENCY', details: { currency: 'USD' } })
  })
})

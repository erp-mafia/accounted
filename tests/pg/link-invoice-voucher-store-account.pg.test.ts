/**
 * pg-real tests for
 * 20261207160000_kontantmetod_store_provider_account_links_invoice.sql.
 *
 * Under kontantmetoden a card sale booked when the card was charged settles
 * its invoice on the claim on the card acquirer (20261206220000). Only 1686
 * and 1580 counted, while a webshop store may book a payment method to an
 * account of the company's own (a 168x per provider), the same account the
 * kontantfaktura rule already accepts. card_acquirer_receivable_accounts()
 * now gives the company's claim accounts, and link_invoice_to_voucher reads
 * them on the bank_debit side.
 *
 * What only real Postgres can prove here:
 *   - card_acquirer_receivable_accounts(company) reads the company's stores:
 *     book-mode accounts in 158x and 168x join 1686 / 1580, in the order and
 *     with the filter of its TypeScript twin
 *     (cardAcquirerReceivableAccounts); another company's stores never join,
 *     also through RLS for a user of another company;
 *   - a card sale on a store-mapped account links and books nothing, also
 *     when an authenticated member calls the RPC (the definer context reads
 *     the stores); an account no store of the company maps is still refused,
 *     and so is a store's 151x or 1630 account;
 *   - the double-count guard holds for the store-mapped account: its payout
 *     alone, and the sale and its payout in one verifikat, are no payment;
 *   - the three-argument invoice_settlement_line() and
 *     invoice_voucher_books_sale() agree with settlesOnAccount and
 *     voucherBooksSale given the same claim accounts, and the two-argument
 *     forms still answer as before;
 *   - grants: anon cannot execute the new functions.
 *
 * All amounts are synthetic.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertPostedJournalEntry, seedCompany, type PostedJournalEntryLine } from './fixtures'
import { type CashCompany, insertCustomerInvoice, nextSeq, seedCashCompany } from './kontantmetod-carry-fixtures'
import {
  AR_CREDIT_SIDE,
  BANK_DEBIT_SIDE,
  CARD_ACQUIRER_RECEIVABLE_ACCOUNTS,
  cardAcquirerReceivableAccounts,
  settlesOnAccount,
  voucherBooksSale,
  type SaleCheckLine,
} from '@/lib/invoices/invoice-settlement-side'

interface LinkResult {
  ok: boolean
  code?: string
  invoice_status?: string
  payment_amount?: number
  payment_date?: string
  voucher_remaining?: number | null
  fx_journal_entry_id?: string | null
}

/** One webshop store of the company with this payment_method_account_map. */
async function mapStore(
  company: { userId: string; companyId: string },
  policies: Record<string, unknown>,
): Promise<void> {
  await getPool().query(
    `INSERT INTO public.webshop_store_settings
       (company_id, user_id, platform, store_scope, payment_method_account_map)
     VALUES ($1, $2, 'woocommerce', $3, $4::jsonb)`,
    [company.companyId, company.userId, `butik-${randomUUID()}.example.se`, JSON.stringify(policies)],
  )
}

const bookTo = (account: string) => ({ mode: 'book', account })

async function claimAccounts(companyId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ accounts: string[] }>(
    'SELECT public.card_acquirer_receivable_accounts($1::uuid) AS accounts',
    [companyId],
  )
  return rows[0].accounts
}

async function link(
  company: CashCompany,
  invoiceId: string,
  voucherId: string,
  amount: number | null = null,
): Promise<LinkResult> {
  const { rows } = await getPool().query<{ result: LinkResult }>(
    `SELECT public.link_invoice_to_voucher(
       p_invoice_id => $1, p_journal_entry_id => $2, p_user_id => $3, p_company_id => $4,
       p_amount => $5::numeric) AS result`,
    [invoiceId, voucherId, company.userId, company.companyId, amount],
  )
  return rows[0].result
}

async function voucher(company: CashCompany, lines: PostedJournalEntryLine[]): Promise<string> {
  return insertPostedJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    voucherNumber: nextSeq() % 1_000_000_000,
    entryDate: '2026-11-20',
    description: 'Kortförsäljning',
    lines,
  })
}

async function journalCount(companyId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1',
    [companyId],
  )
  return rows[0].n
}

async function paymentRows(invoiceId: string) {
  const { rows } = await getPool().query<{ journal_entry_id: string; payment_date: string }>(
    `SELECT journal_entry_id, payment_date::text AS payment_date
       FROM public.invoice_payments WHERE invoice_id = $1`,
    [invoiceId],
  )
  return rows
}

/** A card sale booked when the card was charged, on `account`. */
const cardSale = (account: string, gross = 1250): PostedJournalEntryLine[] => [
  { accountNumber: account, debitAmount: gross, creditAmount: 0 },
  { accountNumber: '3001', debitAmount: 0, creditAmount: gross * 0.8 },
  { accountNumber: '2611', debitAmount: 0, creditAmount: gross * 0.2 },
]

/** A cash-method company whose store books a provider to 1687 (and others to accounts that are no claim). */
async function storeCompany(): Promise<CashCompany> {
  const company = await seedCashCompany('cash')
  await mapStore(company, {
    klarna: bookTo('1687'),
    swish: bookTo('1930'),
    kort: bookTo('1517'),
    skatt: bookTo('1630'),
    faktura: { mode: 'invoice' },
  })
  return company
}

describe('card_acquirer_receivable_accounts', () => {
  it('names 1686 and 1580 without a company, as CARD_ACQUIRER_RECEIVABLE_ACCOUNTS does', async () => {
    const { rows } = await getPool().query<{ accounts: string[] }>(
      'SELECT public.card_acquirer_receivable_accounts() AS accounts',
    )
    expect(rows[0].accounts).toEqual([...CARD_ACQUIRER_RECEIVABLE_ACCOUNTS])
  })

  it('adds the claim accounts the company\'s stores book to, as its TypeScript twin filters them', async () => {
    const mapped = ['1680', '1681', '1687', '1689', '1690', '1517', '1510', '1513', '1630', '1650', '1930', '1999', '2013', '2018', '3001', '1686', '1580', '168', '16870', '1x87']
    const company = await seedCashCompany('cash')
    await mapStore(company, Object.fromEntries(mapped.map((account, i) => [`method-${i}`, bookTo(account)])))
    // A second store of the same company repeats one account and adds one.
    await mapStore(company, { klarna: bookTo('1687'), paypal: bookTo('1581'), faktura: { mode: 'invoice' } })

    const sql = await claimAccounts(company.companyId)

    // loadPaidAtIssueProviderAccounts hands the twin every book-mode account, sorted, once each.
    const storeAccounts = [...new Set([...mapped, '1581'])].sort()
    expect(sql).toEqual(cardAcquirerReceivableAccounts(storeAccounts))
    expect(sql).toEqual(['1686', '1580', '1581', '1680', '1681', '1687', '1689'])
  })

  it('reads no other company\'s stores, and a company without stores has 1686 and 1580', async () => {
    const company = await seedCashCompany('cash')
    const other = await seedCashCompany('cash')
    await mapStore(other, { klarna: bookTo('1687') })

    expect(await claimAccounts(company.companyId)).toEqual(['1686', '1580'])
    expect(await claimAccounts(other.companyId)).toEqual(['1686', '1580', '1687'])
  })

  it('answers a user of another company through RLS with 1686 and 1580 only', async () => {
    const company = await storeCompany()
    const outsider = await seedCompany()

    const asOutsider = await withUserContext(outsider.userId, (client) =>
      client.query<{ accounts: string[] }>('SELECT public.card_acquirer_receivable_accounts($1::uuid) AS accounts', [
        company.companyId,
      ]))
    expect(asOutsider.rows[0].accounts).toEqual(['1686', '1580'])

    const asMember = await withUserContext(company.userId, (client) =>
      client.query<{ accounts: string[] }>('SELECT public.card_acquirer_receivable_accounts($1::uuid) AS accounts', [
        company.companyId,
      ]))
    expect(asMember.rows[0].accounts).toEqual(['1686', '1580', '1687'])
  })
})

describe('link_invoice_to_voucher: a kontantmetod sale on a store\'s own claim account', () => {
  it('links the sale on the store-mapped account to its invoice and books nothing', async () => {
    const company = await storeCompany()
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, cardSale('1687'))
    const before = await journalCount(company.companyId)

    const result = await link(company, invoiceId, voucherId)

    expect(result).toMatchObject({ ok: true, invoice_status: 'paid', payment_date: '2026-11-20' })
    expect(Number(result.payment_amount)).toBe(1250)
    expect(result.fx_journal_entry_id).toBeNull()
    expect(await journalCount(company.companyId)).toBe(before)
    expect(await paymentRows(invoiceId)).toEqual([{ journal_entry_id: voucherId, payment_date: '2026-11-20' }])
  })

  it('links the same sale when an authenticated member calls the RPC: the definer context reads the stores', async () => {
    const company = await storeCompany()
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, cardSale('1687'))

    // withUserContext rolls its transaction back, so the result is read inside it.
    await withUserContext(company.userId, async (client) => {
      const { rows } = await client.query<{ result: LinkResult }>(
        `SELECT public.link_invoice_to_voucher(
           p_invoice_id => $1, p_journal_entry_id => $2, p_user_id => $3, p_company_id => $4) AS result`,
        [invoiceId, voucherId, company.userId, company.companyId],
      )
      expect(rows[0].result).toMatchObject({ ok: true, invoice_status: 'paid', payment_date: '2026-11-20' })
      expect(Number(rows[0].result.payment_amount)).toBe(1250)
    })
  })

  it('still refuses an account no store of the company maps', async () => {
    const company = await storeCompany()
    // Another company's store maps 1688: it does not count here.
    const other = await seedCashCompany('cash')
    await mapStore(other, { klarna: bookTo('1688') })
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, cardSale('1688'))

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_AR_CREDIT' })
    expect(await paymentRows(invoiceId)).toEqual([])
  })

  it('still refuses a sale debited to a store\'s 151x account: a kundfordran, not a payment', async () => {
    const company = await storeCompany()
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, cardSale('1517'))

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_AR_CREDIT' })
  })

  it('still refuses a sale debited to a store\'s 1630 account: the skattekonto holds no provider\'s money', async () => {
    const company = await storeCompany()
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, cardSale('1630'))

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_AR_CREDIT' })
    expect(await paymentRows(invoiceId)).toEqual([])
  })

  it('refuses the provider\'s payout from the store-mapped account as the payment', async () => {
    const company = await storeCompany()
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, [
      { accountNumber: '1930', debitAmount: 1250, creditAmount: 0 },
      { accountNumber: '1687', debitAmount: 0, creditAmount: 1250 },
    ])

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    expect(await paymentRows(invoiceId)).toEqual([])
  })

  it('refuses a verifikat that books the sale and its payout on the store-mapped account together, with or without a share', async () => {
    // Dr 1687 1250 and Dr 1930 1220 are the same money: summed they would
    // leave 1220 to mark a second invoice paid whose sale was never booked.
    const company = await storeCompany()
    const first = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const second = await insertCustomerInvoice(company, { subtotal: 976, vat: 244 })
    const voucherId = await voucher(company, [
      ...cardSale('1687'),
      { accountNumber: '1930', debitAmount: 1220, creditAmount: 0 },
      { accountNumber: '6570', debitAmount: 30, creditAmount: 0 },
      { accountNumber: '1687', debitAmount: 0, creditAmount: 1250 },
    ])
    const before = await journalCount(company.companyId)

    expect(await link(company, first, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    expect(await link(company, first, voucherId, 1250)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    expect(await link(company, second, voucherId, 1220)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
    expect(await paymentRows(first)).toEqual([])
    expect(await paymentRows(second)).toEqual([])
    expect(await journalCount(company.companyId)).toBe(before)
  })

  it('links a sale whose fee is credited to the store-mapped account in the same verifikat', async () => {
    const company = await storeCompany()
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, [
      ...cardSale('1687'),
      { accountNumber: '6570', debitAmount: 30, creditAmount: 0 },
      { accountNumber: '1687', debitAmount: 0, creditAmount: 30 },
    ])

    const result = await link(company, invoiceId, voucherId)

    expect(result).toMatchObject({ ok: true, invoice_status: 'paid' })
    expect(Number(result.payment_amount)).toBe(1250)
  })

  it('keeps the guard on 1686 for a company whose store maps another account', async () => {
    const company = await storeCompany()
    const invoiceId = await insertCustomerInvoice(company, { subtotal: 1000, vat: 250 })
    const voucherId = await voucher(company, [
      ...cardSale('1686'),
      { accountNumber: '1930', debitAmount: 1250, creditAmount: 0 },
      { accountNumber: '1686', debitAmount: 0, creditAmount: 1250 },
    ])

    expect(await link(company, invoiceId, voucherId)).toMatchObject({ ok: false, code: 'LINK_VOUCHER_NO_SALE' })
  })
})

describe('the three-argument forms agree with their TypeScript twins', () => {
  const claims = ['1686', '1580', '1687']
  const accounts = ['1686', '1580', '1687', '1688', '1680', '1517', '1510', '1930', '2013', '2018', '3001']

  it.each([
    ['bank_debit', BANK_DEBIT_SIDE],
    ['ar_credit', AR_CREDIT_SIDE],
  ] as const)('invoice_settlement_line, %s', async (sideName, side) => {
    const { rows } = await getPool().query<{ account: string; with_claims: boolean; base: boolean; two_arg: boolean }>(
      `SELECT a AS account,
              public.invoice_settlement_line($1, a, $3::text[]) AS with_claims,
              public.invoice_settlement_line($1, a, NULL) AS base,
              public.invoice_settlement_line($1, a) AS two_arg
         FROM unnest($2::text[]) AS a`,
      [sideName, accounts, claims],
    )
    expect(rows.map((r) => [r.account, r.with_claims])).toEqual(
      accounts.map((account) => [account, settlesOnAccount(side, account, claims)]),
    )
    expect(rows.map((r) => [r.account, r.base])).toEqual(accounts.map((account) => [account, settlesOnAccount(side, account)]))
    expect(rows.map((r) => r.two_arg)).toEqual(rows.map((r) => r.base))
  })

  type Row = [account: string, debit: number, credit: number]
  const SHAPES: ReadonlyArray<[label: string, rows: Row[]]> = [
    ['a card sale on the store account', [['1687', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]]],
    ['its payout alone', [['1930', 1250, 0], ['1687', 0, 1250]]],
    ['the sale and its payout together', [['1687', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250], ['1930', 1220, 0], ['6570', 30, 0], ['1687', 0, 1250]]],
    ['a sale next to the store account paid out to the owner', [['2013', 2500, 0], ['3001', 0, 1000], ['2611', 0, 250], ['1687', 0, 1250]]],
    ['a sale with its fee credited to the store account', [['1687', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250], ['6570', 30, 0], ['1687', 0, 30]]],
    ['the 1686 samlingsverifikat', [['1686', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250], ['1930', 1250, 0], ['1686', 0, 1250]]],
  ]

  it.each(SHAPES)('invoice_voucher_books_sale: %s', async (_label, rows) => {
    const lines: SaleCheckLine[] = rows.map(([account_number, debit_amount, credit_amount]) => ({
      account_number,
      debit_amount,
      credit_amount,
    }))
    const { rows: out } = await getPool().query<{ with_claims: boolean; base: boolean; two_arg: boolean }>(
      `SELECT public.invoice_voucher_books_sale($1::jsonb, NULL, $2::text[]) AS with_claims,
              public.invoice_voucher_books_sale($1::jsonb, NULL, NULL) AS base,
              public.invoice_voucher_books_sale($1::jsonb, NULL) AS two_arg`,
      [JSON.stringify(lines), claims],
    )
    expect(out[0].with_claims).toBe(voucherBooksSale(lines, [], claims))
    expect(out[0].base).toBe(voucherBooksSale(lines, []))
    expect(out[0].two_arg).toBe(out[0].base)
  })
})

describe('grants', () => {
  it('lets authenticated and service_role execute the new functions, never anon', async () => {
    const fns = [
      'public.card_acquirer_receivable_accounts()',
      'public.card_acquirer_receivable_accounts(uuid)',
      'public.invoice_settlement_line(text,text,text[])',
      'public.invoice_voucher_books_sale(jsonb,text[],text[])',
    ]
    const { rows } = await getPool().query<{ fn: string; anon: boolean; authenticated: boolean; service_role: boolean }>(
      `SELECT fn,
              has_function_privilege('anon', fn, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', fn, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', fn, 'EXECUTE') AS service_role
         FROM unnest($1::text[]) AS fn`,
      [fns],
    )
    expect(rows).toEqual(fns.map((fn) => ({ fn, anon: false, authenticated: true, service_role: true })))
  })
})

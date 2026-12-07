import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  AR_CREDIT_SIDE,
  BANK_DEBIT_SIDE,
  CARD_ACQUIRER_RECEIVABLE_ACCOUNTS,
  SETTLEMENT_ACCOUNTS_BEYOND_PREFIX,
  cardAcquirerReceivableAccounts,
  cardAcquirerReceivableAccountsFor,
  invoiceSettlementSideFor,
  isStoreProviderClaimAccount,
  loadCardAcquirerReceivableAccounts,
  refundLeavesFromAccount,
  resolveInvoiceSettlementSide,
  settlementAccountsBeyondPrefix,
  settlesOnAccount,
  voucherBooksSale,
  voucherReversesSale,
  vouchersBookingSale,
  writtenOffRemainder,
} from '../invoice-settlement-side'
import { createQueuedMockSupabase } from '@/tests/helpers'

describe('invoiceSettlementSideFor (the TypeScript twin of invoice_settlement_side)', () => {
  it.each([
    ['cash', null, BANK_DEBIT_SIDE],
    ['cash', undefined, BANK_DEBIT_SIDE],
    // A kontantmetod invoice carried over the year end, or booked at issue
    // before a method switch: its receivable sits on 1510 (#3440).
    ['cash', 'je-carry', AR_CREDIT_SIDE],
    ['accrual', null, AR_CREDIT_SIDE],
    ['accrual', 'je-reg', AR_CREDIT_SIDE],
    // No settings row: faktureringsmetoden, as the SQL COALESCE.
    [null, null, AR_CREDIT_SIDE],
    [undefined, null, AR_CREDIT_SIDE],
  ] as const)('method %s, journal_entry_id %s', (method, link, expected) => {
    expect(invoiceSettlementSideFor(method, link)).toEqual(expected)
  })
})

describe('settlesOnAccount (the TypeScript twin of invoice_settlement_line)', () => {
  it.each([
    // Unbooked kontantmetod invoice: where the money landed, the firm's
    // liquid funds or the owner's private funds (crm#1580).
    [BANK_DEBIT_SIDE, '1930', true],
    [BANK_DEBIT_SIDE, '1910', true],
    [BANK_DEBIT_SIDE, '2013', true],
    // A card sale booked when the card was charged: the claim on the card
    // acquirer, BAS 2026 1686 or its BAS 2025 number 1580. No other 168x.
    [BANK_DEBIT_SIDE, '1686', true],
    [BANK_DEBIT_SIDE, '1580', true],
    [BANK_DEBIT_SIDE, '1685', false],
    [BANK_DEBIT_SIDE, '1680', false],
    [BANK_DEBIT_SIDE, '15800', false],
    [BANK_DEBIT_SIDE, '2018', false],
    [BANK_DEBIT_SIDE, '1510', false],
    [BANK_DEBIT_SIDE, '2440', false],
    [BANK_DEBIT_SIDE, null, false],
    // Booked invoice: the receivable only.
    [AR_CREDIT_SIDE, '1510', true],
    [AR_CREDIT_SIDE, '1513', true],
    [AR_CREDIT_SIDE, '2013', false],
    [AR_CREDIT_SIDE, '1930', false],
    [AR_CREDIT_SIDE, '1686', false],
  ] as const)('%o on %s settles: %s', (side, account, expected) => {
    expect(settlesOnAccount(side, account)).toBe(expected)
  })

  it('reads the card receivable from the pack: the provider-balance role and its BAS 2025 number', () => {
    expect(CARD_ACQUIRER_RECEIVABLE_ACCOUNTS).toEqual(['1686', '1580'])
    expect(SETTLEMENT_ACCOUNTS_BEYOND_PREFIX.bank_debit).toEqual(['2013', '1686', '1580'])
    expect(SETTLEMENT_ACCOUNTS_BEYOND_PREFIX.ar_credit).toEqual([])
  })

  it('settles on the company\'s own claim accounts when given, on the bank_debit side only', () => {
    const claims = ['1686', '1580', '1687']
    expect(settlesOnAccount(BANK_DEBIT_SIDE, '1687', claims)).toBe(true)
    expect(settlesOnAccount(BANK_DEBIT_SIDE, '1686', claims)).toBe(true)
    expect(settlesOnAccount(BANK_DEBIT_SIDE, '1688', claims)).toBe(false)
    expect(settlesOnAccount(BANK_DEBIT_SIDE, '1687')).toBe(false)
    expect(settlesOnAccount(AR_CREDIT_SIDE, '1687', claims)).toBe(false)
    expect(settlementAccountsBeyondPrefix('bank_debit', claims)).toEqual(['2013', '1686', '1580', '1687'])
    expect(settlementAccountsBeyondPrefix('ar_credit', claims)).toEqual([])
  })
})

describe('the company\'s own claim on a payment provider (a webshop store\'s account)', () => {
  it.each([
    // 168x: 1686 and the company's own account per provider.
    ['1687', true],
    ['1680', true],
    ['1681', true],
    ['1686', true],
    // 158x: 1580's group in a BAS 2025 ledger.
    ['1580', true],
    ['1581', true],
    ['1589', true],
    // Liquid funds settle on their own; kundfordringar is the customer's.
    ['1930', false],
    ['1999', false],
    ['1510', false],
    ['1517', false],
    // The rest of class 1 holds no provider's money.
    ['1630', false],
    ['1650', false],
    ['1385', false],
    ['1690', false],
    // Not class 1, or not a BAS account number.
    ['2013', false],
    ['3001', false],
    ['168', false],
    ['16870', false],
    [null, false],
  ] as const)('%s is a store claim account: %s', (account, expected) => {
    expect(isStoreProviderClaimAccount(account)).toBe(expected)
  })

  it('adds the store accounts that are claims to 1686 and 1580, once each', () => {
    expect(cardAcquirerReceivableAccounts([])).toEqual(['1686', '1580'])
    expect(cardAcquirerReceivableAccounts(['1517', '1580', '1581', '1630', '1650', '1680', '1687', '1930'])).toEqual(['1686', '1580', '1581', '1680', '1687'])
    expect(cardAcquirerReceivableAccounts(['1687', '1687'])).toEqual(['1686', '1580', '1687'])
  })

  it('reads the stores as the kontantfaktura rule does: book-mode accounts only', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { payment_method_account_map: { klarna: { mode: 'book', account: '1687' }, swish: { mode: 'book', account: '1930' } } },
        { payment_method_account_map: { faktura: { mode: 'invoice' }, kort: { mode: 'book', account: '1517' } } },
        { payment_method_account_map: null },
      ],
    })

    expect(await loadCardAcquirerReceivableAccounts(supabase as never, 'company-1')).toEqual(['1686', '1580', '1687'])
    expect(findCalls('webshop_store_settings', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('reads the stores only for lines on an account they could name', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const plain = lines([['1930', 1000, 0], ['1686', 250, 0], ['1510', 0, 1250], ['2013', 0, 0]])
    expect(await cardAcquirerReceivableAccountsFor(supabase as never, 'company-1', plain)).toEqual(['1686', '1580'])
    expect(findCalls('webshop_store_settings', 'select')).toEqual([])

    enqueue({ data: [{ payment_method_account_map: { klarna: { mode: 'book', account: '1687' } } }] })
    const store = lines([['1687', 1250, 0], ['3001', 0, 1250]])
    expect(await cardAcquirerReceivableAccountsFor(supabase as never, 'company-1', store)).toEqual(['1686', '1580', '1687'])
    expect(findCalls('webshop_store_settings', 'select')).toHaveLength(1)
  })

  it('throws when the stores cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(
      cardAcquirerReceivableAccountsFor(supabase as never, 'company-1', lines([['1687', 1250, 0]])),
    ).rejects.toThrow('boom')
  })
})

type Line = [account: string, debit: number, credit: number]
const lines = (rows: Line[]) =>
  rows.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount }))

describe('voucherBooksSale (the TypeScript twin of invoice_voucher_books_sale)', () => {
  // The shapes production links on the bank_debit side (#146 review) and the
  // two the issue is about. The SQL twin runs the same table in
  // tests/pg/invoice-voucher-books-sale-parity.pg.test.ts.
  it.each([
    ['the sale booked at payment', [['1930', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]], [], true],
    ['the sale the customer paid the owner privately', [['2013', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]], [], true],
    ['a receivable booked elsewhere (a migrated carry)', [['1930', 1250, 0], ['1510', 0, 1250]], [], true],
    ['an outlay the invoice line posts to 1680', [['1930', 1000, 0], ['3740', 0.4, 0], ['1680', 0, 1000.4]], ['1680'], true],
    ['the same outlay when no line posts to 1680', [['1930', 1000, 0], ['3740', 0.4, 0], ['1680', 0, 1000.4]], [], false],
    ['interest on an invoice line\'s 8xxx account', [['1930', 500, 0], ['8313', 0, 500]], ['8313'], true],
    ['a private withdrawal', [['2013', 1250, 0], ['1930', 0, 1250]], [], false],
    ['an owner deposit', [['1930', 1250, 0], ['2018', 0, 1250]], [], false],
    ['a sale next to a withdrawal from the bank', [['2013', 1750, 0], ['3001', 0, 1000], ['2611', 0, 250], ['1930', 0, 500]], [], false],
    ['a 3xxx debit only (no sale credited)', [['1930', 100, 0], ['3740', 0, 0], ['2018', 0, 100]], [], false],
    // The claim on a card acquirer (1686; 1580 in BAS 2025).
    ['a card sale on 1686', [['1686', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]], [], true],
    ['a card sale with its fee credited to 1686 (no payout)', [['1686', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250], ['6570', 30, 0], ['1686', 0, 30]], [], true],
    ['the card sale and its payout in one verifikat', [['1686', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250], ['1930', 1220, 0], ['6570', 30, 0], ['1686', 0, 1250]], [], false],
    ['the same on 1580', [['1580', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250], ['1930', 1220, 0], ['6570', 30, 0], ['1580', 0, 1250]], [], false],
    ['a sale next to a card payout to the owner', [['2013', 2500, 0], ['3001', 0, 1000], ['2611', 0, 250], ['1686', 0, 1250]], [], false],
  ] as const)('%s: %s', (_label, rows, lineAccounts, expected) => {
    expect(voucherBooksSale(lines(rows as unknown as Line[]), lineAccounts)).toBe(expected)
  })

  it('holds the card guard for the company\'s own claim account', () => {
    const claims = ['1686', '1580', '1687']
    const sale: Line[] = [['1687', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]]
    const saleAndPayout: Line[] = [...sale, ['1930', 1220, 0], ['6570', 30, 0], ['1687', 0, 1250]]
    const toOwner: Line[] = [['2013', 2500, 0], ['3001', 0, 1000], ['2611', 0, 250], ['1687', 0, 1250]]
    expect(voucherBooksSale(lines(sale), [], claims)).toBe(true)
    expect(voucherBooksSale(lines(saleAndPayout), [], claims)).toBe(false)
    expect(voucherBooksSale(lines(toOwner), [], claims)).toBe(false)
    // Without the company's accounts the 1687 credit is no claim.
    expect(voucherBooksSale(lines(saleAndPayout), [])).toBe(true)
  })

  it('reads account numbers as strings, by prefix', () => {
    expect(voucherBooksSale([{ account_number: null, debit_amount: 0, credit_amount: 100 }], [])).toBe(false)
    expect(voucherBooksSale([{ account_number: '1930', debit_amount: 0, credit_amount: '100' }], [])).toBe(false)
    expect(voucherBooksSale([{ account_number: '1519', debit_amount: 0, credit_amount: '100' }], [])).toBe(true)
  })
})

describe('writtenOffRemainder (the TypeScript twin of the write-off check in link_invoice_to_voucher)', () => {
  // A sale of 3 999 received 3 998,94 and booked with the 0,06 gap on 3740.
  const MIGRATED: Line[] = [['1930', 3998.94, 0], ['3740', 0.06, 0], ['3001', 0, 3199.2], ['2611', 0, 799.8]]

  it('answers the gap the verifikat debits to 3740 or a write-off account', () => {
    expect(writtenOffRemainder(lines(MIGRATED), 3999, 3998.94)).toBe(0.06)
    const writeOff: Line[] = [['1930', 3998.94, 0], ['6352', 0.06, 0], ['3001', 0, 3199.2], ['2611', 0, 799.8]]
    expect(writtenOffRemainder(lines(writeOff), 3999, 3998.94)).toBe(0.06)
    // Paid to the owner privately: 2013 is the settlement side, 3740 the write-off.
    const owner: Line[] = [['2013', 499.5, 0], ['3740', 0.5, 0], ['3001', 0, 400], ['2611', 0, 100]]
    expect(writtenOffRemainder(lines(owner), 500, 499.5)).toBe(0.5)
    // The edge of the band: 0,99 counts.
    const edge: Line[] = [['1930', 999.01, 0], ['3740', 0.99, 0], ['3001', 0, 1000]]
    expect(writtenOffRemainder(lines(edge), 1000, 999.01)).toBe(0.99)
  })

  it('answers 0 for a gap of one krona or more, whatever the verifikat books', () => {
    const krona: Line[] = [['1930', 3998, 0], ['3740', 1, 0], ['3001', 0, 3199.2], ['2611', 0, 799.8]]
    expect(writtenOffRemainder(lines(krona), 3999, 3998)).toBe(0)
    const more: Line[] = [['1930', 3900, 0], ['6352', 99, 0], ['3001', 0, 3199.2], ['2611', 0, 799.8]]
    expect(writtenOffRemainder(lines(more), 3999, 3900)).toBe(0)
  })

  it('reads the company\'s own claim account as the settlement side, never as the write-off', () => {
    const store: Line[] = [['1687', 499.5, 0], ['3740', 0.5, 0], ['3001', 0, 400], ['2611', 0, 100]]
    expect(writtenOffRemainder(lines(store), 500, 499.5, ['1686', '1580', '1687'])).toBe(0.5)
    // A 0,5 debit on the claim account is part of what was received, not a write-off.
    const onClaim: Line[] = [['1930', 499.5, 0], ['1687', 0.5, 0], ['3001', 0, 400], ['2611', 0, 100]]
    expect(writtenOffRemainder(lines(onClaim), 500, 499.5, ['1686', '1580', '1687'])).toBe(0)
    expect(writtenOffRemainder(lines(onClaim), 500, 499.5)).toBe(0.5)
  })

  it('answers 0 when nothing is short or the verifikat holds more than the remainder', () => {
    expect(writtenOffRemainder(lines(MIGRATED), 3998.94, 3998.94)).toBe(0)
    expect(writtenOffRemainder(lines(MIGRATED), 3998.9, 3998.94)).toBe(0)
  })

  it('answers 0 when the verifikat does not book the gap itself', () => {
    // A part payment of the same amount with no write-off line.
    const plain: Line[] = [['1930', 3998.94, 0], ['3001', 0, 3199.15], ['2611', 0, 799.79]]
    expect(writtenOffRemainder(lines(plain), 3999, 3998.94)).toBe(0)
    // A write-off of another amount.
    const other: Line[] = [['1930', 3998.94, 0], ['3740', 0.05, 0], ['3001', 0, 3199.19], ['2611', 0, 799.8]]
    expect(writtenOffRemainder(lines(other), 3999, 3998.94)).toBe(0)
    // The gap left as a receivable on 151x is still owed, not written off.
    const receivable: Line[] = [['1930', 3998.94, 0], ['1510', 0.06, 0], ['3001', 0, 3199.2], ['2611', 0, 799.8]]
    expect(writtenOffRemainder(lines(receivable), 3999, 3998.94)).toBe(0)
    // The gap on a second bank line is money, not a write-off.
    const bank: Line[] = [['1930', 3998.94, 0], ['1910', 0.06, 0], ['3001', 0, 3199.2], ['2611', 0, 799.8]]
    expect(writtenOffRemainder(lines(bank), 3999, 3998.94)).toBe(0)
  })
})

describe('voucherReversesSale (a kreditfaktura refunded under kontantmetoden)', () => {
  it.each([
    ['the credit booked at refund', [['1930', 0, 1250], ['3001', 1000, 0], ['2611', 250, 0]], [], true],
    ['a moms-free credit on 3044', [['1930', 0, 500], ['3044', 500, 0]], [], true],
    ['an outlay the original posts to 1680', [['1930', 0, 1000], ['1680', 1000, 0]], ['1680'], true],
    ['the same outlay when no line posts to 1680', [['1930', 0, 1000], ['1680', 1000, 0]], [], false],
    ['the refund of a credit booked on 1510 elsewhere', [['1930', 0, 1250], ['1510', 1250, 0]], [], false],
    ['a sale booked (the payment, not its refund)', [['1930', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]], [], false],
    ['an owner withdrawal', [['1930', 0, 1250], ['2013', 1250, 0]], [], false],
    ['an öresavrundning credited beside the credit', [['1930', 0, 999], ['3001', 799.5, 0], ['2611', 199.75, 0], ['3740', 0, 0.25]], [], true],
    ['the öresavrundning alone', [['1930', 0, 1], ['3740', 1, 0]], [], false],
    ['a cost that debits the öresavrundning', [['1930', 0, 1000], ['3740', 0.25, 0], ['6110', 999.75, 0]], [], false],
    ['a sale taken back beside a credited cost', [['1930', 0, 800], ['3001', 800, 0], ['2611', 200, 0], ['6570', 0, 200]], [], false],
    ['ingående moms on the debit side', [['1930', 0, 1250], ['3001', 1000, 0], ['2641', 250, 0]], [], false],
    // The card acquirer refunded the card: the refund booked on the claim.
    ['a card refund on the claim on the acquirer', [['1686', 0, 1250], ['3001', 1000, 0], ['2611', 250, 0]], [], true],
    ['a card refund on 1580 (BAS 2025)', [['1580', 0, 1250], ['3001', 1000, 0], ['2611', 250, 0]], [], true],
    ['a refund split over the claim and the bank', [['1686', 0, 1000], ['1930', 0, 250], ['3001', 1000, 0], ['2611', 250, 0]], [], true],
    ['a card refund netted into the acquirer\'s payout', [['1686', 0, 2250], ['1930', 1000, 0], ['3001', 1000, 0], ['2611', 250, 0]], [], true],
    ['a card payout alone', [['1930', 1250, 0], ['1686', 0, 1250]], [], false],
    ['a card refund beside a chargeback fee', [['1686', 0, 1450], ['3001', 1000, 0], ['2611', 250, 0], ['6570', 200, 0]], [], false],
    // The claim paid back to the acquirer in the same verifikat (the mirror of voucherBooksSale's card guard).
    ['a card refund and its payback from the bank', [['1686', 0, 1250], ['3001', 1000, 0], ['2611', 250, 0], ['1686', 1250, 0], ['1930', 0, 1250]], [], false],
    ['a card refund and its payback by the owner', [['1580', 0, 1250], ['3001', 1000, 0], ['2611', 250, 0], ['1580', 1250, 0], ['2013', 0, 1250]], [], false],
  ] as const)('%s', (_label, rows, lineAccounts, expected) => {
    expect(voucherReversesSale(lines(rows as unknown as Line[]), lineAccounts)).toBe(expected)
  })

  it('reads a card refund on the company\'s own claim account, and holds the payback guard there', () => {
    const claims = ['1686', '1580', '1687']
    const refund: Line[] = [['1687', 0, 1250], ['3001', 1000, 0], ['2611', 250, 0]]
    const paidBack: Line[] = [...refund, ['1687', 1250, 0], ['1930', 0, 1250]]
    expect(voucherReversesSale(lines(refund), [], claims)).toBe(true)
    expect(voucherReversesSale(lines(refund), [])).toBe(false)
    expect(voucherReversesSale(lines(paidBack), [], claims)).toBe(false)
  })
})

describe('refundLeavesFromAccount (where a kreditfaktura\'s refund leaves from)', () => {
  it.each([
    ['1930', true],
    ['1910', true],
    ['1686', true],
    ['1580', true],
    ['2013', false],
    ['1510', false],
    ['1680', false],
    [null, false],
  ] as const)('%s', (account, expected) => {
    expect(refundLeavesFromAccount(account)).toBe(expected)
  })

  it('leaves from the company\'s own claim account when given', () => {
    expect(refundLeavesFromAccount('1687', ['1686', '1580', '1687'])).toBe(true)
    expect(refundLeavesFromAccount('1687')).toBe(false)
    expect(refundLeavesFromAccount('1688', ['1686', '1580', '1687'])).toBe(false)
  })
})

describe('vouchersBookingSale', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps the vouchers that book the sale and reads no invoice lines when all do', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'l1', journal_entry_id: 'je-sale', account_number: '1930', debit_amount: 1250, credit_amount: 0 },
        { id: 'l2', journal_entry_id: 'je-sale', account_number: '3001', debit_amount: 0, credit_amount: 1250 },
        { id: 'l3', journal_entry_id: 'je-carry', account_number: '1930', debit_amount: 1250, credit_amount: 0 },
        { id: 'l4', journal_entry_id: 'je-carry', account_number: '1510', debit_amount: 0, credit_amount: 1250 },
      ],
    })

    const sales = await vouchersBookingSale(supabase as never, 'inv-1', ['je-sale', 'je-carry'])

    expect([...sales].sort()).toEqual(['je-carry', 'je-sale'])
    expect(findCalls('invoice_items', 'select')).toEqual([])
  })

  it('reads the invoice\'s line accounts only for a voucher that needs them', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'l1', journal_entry_id: 'je-outlay', account_number: '1930', debit_amount: 1000, credit_amount: 0 },
        { id: 'l2', journal_entry_id: 'je-outlay', account_number: '1680', debit_amount: 0, credit_amount: 1000 },
        { id: 'l3', journal_entry_id: 'je-deposit', account_number: '1930', debit_amount: 1000, credit_amount: 0 },
        { id: 'l4', journal_entry_id: 'je-deposit', account_number: '2018', debit_amount: 0, credit_amount: 1000 },
      ],
    })
    enqueue({ data: [{ id: 'it-1', revenue_account: '1680' }, { id: 'it-2', revenue_account: null }] })

    const sales = await vouchersBookingSale(supabase as never, 'inv-1', ['je-outlay', 'je-deposit'])

    expect([...sales]).toEqual(['je-outlay'])
  })

  it('reads every voucher in chunks, so a wide window drops none', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const ids = Array.from({ length: 150 }, (_, i) => `je-${i}`)
    for (const chunkIds of [ids.slice(0, 100), ids.slice(100)]) {
      enqueue({
        data: chunkIds.flatMap((id) => [
          { id: `${id}-a`, journal_entry_id: id, account_number: '1930', debit_amount: 10, credit_amount: 0 },
          { id: `${id}-b`, journal_entry_id: id, account_number: '3001', debit_amount: 0, credit_amount: 10 },
        ]),
      })
    }

    const sales = await vouchersBookingSale(supabase as never, 'inv-1', ids)

    expect(sales.size).toBe(150)
    expect(findCalls('journal_entry_lines', 'in').map((args) => (args[1] as string[]).length)).toEqual([100, 50])
  })

  it('drops a voucher that pays the company\'s own claim account out beside its sale', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        { id: 'l1', journal_entry_id: 'je-sale', account_number: '1687', debit_amount: 1250, credit_amount: 0 },
        { id: 'l2', journal_entry_id: 'je-sale', account_number: '3001', debit_amount: 0, credit_amount: 1250 },
        { id: 'l3', journal_entry_id: 'je-both', account_number: '1687', debit_amount: 1250, credit_amount: 0 },
        { id: 'l4', journal_entry_id: 'je-both', account_number: '3001', debit_amount: 0, credit_amount: 1250 },
        { id: 'l5', journal_entry_id: 'je-both', account_number: '1930', debit_amount: 1250, credit_amount: 0 },
        { id: 'l6', journal_entry_id: 'je-both', account_number: '1687', debit_amount: 0, credit_amount: 1250 },
      ],
    })
    enqueue({ data: [] }) // invoice_items: no line account

    const sales = await vouchersBookingSale(supabase as never, 'inv-1', ['je-sale', 'je-both'], ['1686', '1580', '1687'])

    expect([...sales]).toEqual(['je-sale'])
  })

  it('throws when the lines cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(vouchersBookingSale(supabase as never, 'inv-1', ['je-1'])).rejects.toThrow('boom')
  })
})

describe('resolveInvoiceSettlementSide', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('asks the database function, by invoice id, and returns what it says', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { settlement_side: 'bank_debit', account_prefix: '19', entry_side: 'debit' } })

    const side = await resolveInvoiceSettlementSide(supabase as never, 'company-1', 'inv-1')

    expect(side).toEqual(BANK_DEBIT_SIDE)
    expect(supabase.rpc).toHaveBeenCalledWith('invoice_settlement_side', {
      p_invoice_id: 'inv-1',
      p_company_id: 'company-1',
    })
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('reads the 151x credit for a carried kontantmetod invoice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { settlement_side: 'ar_credit', account_prefix: '151', entry_side: 'credit' } })
    expect(await resolveInvoiceSettlementSide(supabase as never, 'company-1', 'inv-1'))
      .toEqual(AR_CREDIT_SIDE)
  })

  // A deploy that reaches the app before the migration, or a transient read
  // failure: the twin decides from the same two facts, read directly.
  it.each([
    ['the call fails', { data: null, error: { message: 'function does not exist' } }],
    ['the invoice is not visible (no row)', { data: null }],
    ['the answer is not one of the two sides', { data: { settlement_side: 'x' } }],
  ])('falls back to the twin when %s', async (_label, response) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue(response)
    enqueue({ data: { accounting_method: 'cash' } }) // company_settings
    enqueue({ data: { id: 'inv-1', journal_entry_id: null } }) // invoices
    expect(await resolveInvoiceSettlementSide(supabase as never, 'company-1', 'inv-1'))
      .toEqual(BANK_DEBIT_SIDE)
  })

  it('keeps a carried invoice on 151x in the fallback too', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    enqueue({ data: { accounting_method: 'cash' } })
    enqueue({ data: { id: 'inv-1', journal_entry_id: 'je-carry' } })
    expect(await resolveInvoiceSettlementSide(supabase as never, 'company-1', 'inv-1'))
      .toEqual(AR_CREDIT_SIDE)
  })

  it('answers the 151x credit when even the fallback read fails', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    enqueue({ data: null, error: { message: 'settings read failed' } })
    enqueue({ data: null })
    expect(await resolveInvoiceSettlementSide(supabase as never, 'company-1', 'inv-1'))
      .toEqual(AR_CREDIT_SIDE)
  })
})

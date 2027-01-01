import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { CashAccount } from '@/types'
import { resolveInvoicePayeeChoice, resolveInvoicePaymentAccount, resolveInvoiceSettlementAccount, readPrintedDefaultPayee, snapshotInvoicePayee } from '../invoice-payee'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const CA_1 = '11111111-1111-4111-8111-111111111111'

function account(overrides: Partial<CashAccount> = {}): CashAccount {
  return {
    id: CA_1,
    company_id: 'company-1',
    bank_connection_id: null,
    external_uid: null,
    iban: null,
    bban: null,
    payee_iban: null,
    bank_name: 'Testbanken',
    clearing_number: null,
    account_number: null,
    bankgiro: '5050-1055',
    plusgiro: null,
    swish: null,
    bic: null,
    bank_code: null,
    foreign_account_number: null,
    invoice_payee: true,
    name: 'Sparkonto',
    currency: 'SEK',
    ledger_account: '1931',
    balance: null,
    available_balance: null,
    balance_updated_at: null,
    enabled: true,
    is_primary: false,
    source: 'manual',
    voucher_series: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('resolveInvoicePayeeChoice', () => {
  it('no choice clears both columns without touching the database', async () => {
    const result = await resolveInvoicePayeeChoice(supabase as never, 'company-1', 'SEK', null)
    expect(result).toEqual({ ok: true, fields: { payment_cash_account_id: null, payment_details: null } })
    expect(findCalls('cash_accounts', 'select')).toHaveLength(0)
  })

  it('rejects an account that is not the company\'s, disabled, not a payee, or unusable for the currency', async () => {
    enqueue({ data: null })
    expect(await resolveInvoicePayeeChoice(supabase as never, 'company-1', 'SEK', CA_1)).toMatchObject({
      ok: false, code: 'INVOICE_PAYEE_ACCOUNT_INVALID', details: { reason: 'not_found' },
    })
    enqueue({ data: account({ enabled: false }) })
    expect(await resolveInvoicePayeeChoice(supabase as never, 'company-1', 'SEK', CA_1)).toMatchObject({
      ok: false, details: { reason: 'disabled' },
    })
    enqueue({ data: account({ invoice_payee: false }) })
    expect(await resolveInvoicePayeeChoice(supabase as never, 'company-1', 'SEK', CA_1)).toMatchObject({
      ok: false, details: { reason: 'not_payee' },
    })
    // A PSP clearing row (Stripe 1686) is never a payee, whatever its flags say.
    enqueue({ data: account({ ledger_account: '1686' }) })
    expect(await resolveInvoicePayeeChoice(supabase as never, 'company-1', 'SEK', CA_1)).toMatchObject({
      ok: false, details: { reason: 'not_bank_account' },
    })
    // Bankgiro only: fine for SEK, not for EUR (needs an IBAN).
    enqueue({ data: account() })
    expect(await resolveInvoicePayeeChoice(supabase as never, 'company-1', 'EUR', CA_1)).toMatchObject({
      ok: false, details: { reason: 'unusable_for_currency' },
    })
  })

  it('freezes the account payee fields on a valid choice', async () => {
    enqueue({ data: account({ payee_iban: 'se45 5000 0000 0583 9825 7466' }) })
    const result = await resolveInvoicePayeeChoice(supabase as never, 'company-1', 'SEK', CA_1)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.fields.payment_cash_account_id).toBe(CA_1)
    expect(result.fields.payment_details).toMatchObject({
      bank_name: 'Testbanken',
      bankgiro: '5050-1055',
      iban: 'SE4550000000058398257466',
      plusgiro: null,
    })
    const eqCalls = findCalls('cash_accounts', 'eq')
    expect(eqCalls).toContainEqual(['company_id', 'company-1'])
    expect(eqCalls).toContainEqual(['id', CA_1])
  })
})

describe('snapshotInvoicePayee', () => {
  it('leaves an invoice without a chosen account alone', async () => {
    const result = await snapshotInvoicePayee(supabase as never, 'company-1', {
      id: 'inv-1', currency: 'SEK', payment_cash_account_id: null, payment_details: null,
    })
    expect(result).toEqual({ ok: true, payee: null })
    expect(findCalls('cash_accounts', 'select')).toHaveLength(0)
  })

  it('skips credit notes and quotes even when they carry a stale account', async () => {
    const result = await snapshotInvoicePayee(supabase as never, 'company-1', {
      id: 'kr-1', currency: 'SEK', payment_cash_account_id: CA_1, credited_invoice_id: 'inv-1',
      payment_details: { bankgiro: '5050-1055' } as never,
    })
    expect(result).toMatchObject({ ok: true, payee: { bankgiro: '5050-1055' } })
    expect(findCalls('cash_accounts', 'select')).toHaveLength(0)
  })

  it('skips a credit note imported without a link: its total says what it is', async () => {
    const result = await snapshotInvoicePayee(supabase as never, 'company-1', {
      id: 'kr-2', currency: 'SEK', payment_cash_account_id: CA_1, credited_invoice_id: null, total: -500,
      payment_details: null,
    })
    expect(result).toEqual({ ok: true, payee: null })
    expect(findCalls('cash_accounts', 'select')).toHaveLength(0)
  })

  it('refreshes and persists the payee from the account as it is at issue', async () => {
    enqueue({ data: account({ plusgiro: '123456-7' }) })
    enqueue({ data: [{ id: 'inv-1' }] }) // update
    const result = await snapshotInvoicePayee(supabase as never, 'company-1', {
      id: 'inv-1', currency: 'SEK', payment_cash_account_id: CA_1,
      payment_details: { bankgiro: '5050-1055' } as never,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payee).toMatchObject({ bankgiro: '5050-1055', plusgiro: '123456-7' })
    const [update] = findCalls('invoices', 'update')
    expect((update[0] as { payment_details: { plusgiro: string } }).payment_details.plusgiro).toBe('123456-7')
    expect(findCalls('invoices', 'eq')).toContainEqual(['id', 'inv-1'])
    // Never onto a draft that was saved with another account since.
    expect(findCalls('invoices', 'eq')).toContainEqual(['payment_cash_account_id', CA_1])
  })

  it('does not issue a draft that was saved with another account since it was read', async () => {
    enqueue({ data: account({ plusgiro: '123456-7' }) })
    enqueue({ data: [] }) // update: no row on that account any more
    const result = await snapshotInvoicePayee(supabase as never, 'company-1', {
      id: 'inv-1', currency: 'SEK', payment_cash_account_id: CA_1, payment_details: null,
    })
    expect(result).toEqual({
      ok: false,
      code: 'INVOICE_CHANGED_DURING_ISSUE',
      details: { cash_account_id: CA_1, invoice_id: 'inv-1' },
    })
  })

  it('refuses a snapshot if removal already cleared the account selection', async () => {
    enqueue({ data: account() })
    enqueue({ data: [] })
    const result = await snapshotInvoicePayee(supabase as never, 'company-1', {
      id: 'inv-1', currency: 'SEK', payment_cash_account_id: CA_1, payment_details: null,
    })
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CHANGED_DURING_ISSUE' })
    expect(findCalls('invoices', 'eq')).toContainEqual(['payment_cash_account_id', CA_1])
  })

  it('does not rewrite an unchanged snapshot', async () => {
    const payee = {
      bank_name: 'Testbanken', clearing_number: null, account_number: null, bankgiro: '5050-1055',
      plusgiro: null, swish: null, iban: null, bic: null, bank_code: null, foreign_account_number: null,
    }
    enqueue({ data: account() })
    const result = await snapshotInvoicePayee(supabase as never, 'company-1', {
      id: 'inv-1', currency: 'SEK', payment_cash_account_id: CA_1, payment_details: payee,
    })
    expect(result.ok).toBe(true)
    expect(findCalls('invoices', 'update')).toHaveLength(0)
  })

  it('blocks issue when the chosen account can no longer be used', async () => {
    enqueue({ data: account({ invoice_payee: false }) })
    const result = await snapshotInvoicePayee(supabase as never, 'company-1', {
      id: 'inv-1', currency: 'SEK', payment_cash_account_id: CA_1, payment_details: null,
    })
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_SEND_PAYMENT_ACCOUNT_INVALID' })
    expect(findCalls('invoices', 'update')).toHaveLength(0)
  })
})

describe('readPrintedDefaultPayee', () => {
  beforeEach(() => reset())

  it('reads the default of the invoice currency and names its account', async () => {
    enqueue({ data: { cash_account_id: CA_1 } })
    enqueue({
      data: {
        id: CA_1, company_id: 'co', ledger_account: '1930', currency: 'SEK', enabled: true,
        invoice_payee: true, bankgiro: '123-4567', name: 'Företagskonto',
      },
    })

    const result = await readPrintedDefaultPayee(supabase as never, 'co', { currency: 'SEK', total: 100 })

    expect(result).toMatchObject({ cashAccountId: CA_1, payee: { bankgiro: '123-4567' } })
    expect(findCalls('invoice_payee_defaults', 'eq')).toContainEqual(['currency', 'SEK'])
  })

  it('reads nothing for an invoice that chose its account', async () => {
    await expect(
      readPrintedDefaultPayee(supabase as never, 'co', { currency: 'SEK', total: 100, payment_cash_account_id: CA_1 }),
    ).resolves.toBeNull()
  })
})

describe('resolveInvoiceSettlementAccount', () => {
  // The first primary read: the is_primary row. A usable one ends it; without
  // one the second read lists the enabled SEK bank accounts.
  const primaryOn1931 = { data: { id: 'ca-primary', ledger_account: '1931', enabled: true, currency: 'SEK' } }

  it('books on the primary bank account without a chosen account', async () => {
    enqueue(primaryOn1931)
    expect(await resolveInvoiceSettlementAccount(supabase as never, 'company-1', { payment_cash_account_id: null })).toBe('1931')
    expect(findCalls('cash_accounts', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['is_primary', true],
    ])
  })

  it('books on the only enabled SEK bank account when no primary is usable', async () => {
    enqueue({ data: null })
    enqueue({ data: [{ id: 'ca-only', ledger_account: '1940' }] })
    expect(await resolveInvoiceSettlementAccount(supabase as never, 'company-1', { payment_cash_account_id: null })).toBe('1940')
  })

  it('debits the chosen account\'s ledger account', async () => {
    enqueue({ data: { ledger_account: '1940', enabled: true } })
    expect(await resolveInvoiceSettlementAccount(supabase as never, 'company-1', { payment_cash_account_id: CA_1 })).toBe('1940')
    expect(findCalls('cash_accounts', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['id', CA_1],
    ])
  })

  it('falls back to the primary when the chosen row is gone, disabled, or not a bank account', async () => {
    enqueue({ data: null })
    enqueue(primaryOn1931)
    expect(await resolveInvoiceSettlementAccount(supabase as never, 'company-1', { payment_cash_account_id: CA_1 })).toBe('1931')
    enqueue({ data: { ledger_account: '1940', enabled: false } })
    enqueue(primaryOn1931)
    expect(await resolveInvoiceSettlementAccount(supabase as never, 'company-1', { payment_cash_account_id: CA_1 })).toBe('1931')
    // Stripe clearing (1686) is cleared by the payout, never by a bank transfer.
    enqueue({ data: { ledger_account: '1686', enabled: true } })
    enqueue(primaryOn1931)
    expect(await resolveInvoiceSettlementAccount(supabase as never, 'company-1', { payment_cash_account_id: CA_1 })).toBe('1931')
  })

  it('a failed read throws: a retry is cheap, a verifikat on the wrong account is a storno', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(resolveInvoiceSettlementAccount(supabase as never, 'company-1', { payment_cash_account_id: CA_1 })).rejects.toMatchObject({
      name: 'BookkeepingDatabaseError',
    })
    enqueue({ error: { message: 'boom' } })
    await expect(resolveInvoiceSettlementAccount(supabase as never, 'company-1', { payment_cash_account_id: null })).rejects.toMatchObject({
      name: 'BookkeepingDatabaseError',
    })
  })
})

// crm#1823: a company with one account for customer receipts and another for
// expenses names the account a manual payment landed on.
describe('resolveInvoicePaymentAccount', () => {
  const ACCOUNTS = {
    data: [
      { ledger_account: '1930', enabled: true },
      { ledger_account: '1931', enabled: true },
      { ledger_account: '1935', enabled: true },
      { ledger_account: '1940', enabled: false },
      { ledger_account: '1686', enabled: true },
    ],
  }

  it('without a named account answers exactly what resolveInvoiceSettlementAccount answers', async () => {
    enqueue({ data: { id: 'ca-primary', ledger_account: '1935', enabled: true, currency: 'SEK' } })
    expect(await resolveInvoicePaymentAccount(supabase as never, 'company-1', { payment_cash_account_id: null }, undefined))
      .toEqual({ ok: true, account: '1935' })
    expect(findCalls('cash_accounts', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['is_primary', true],
    ])
    reset()
    enqueue({ data: { ledger_account: '1940', enabled: true } })
    expect(await resolveInvoicePaymentAccount(supabase as never, 'company-1', { payment_cash_account_id: CA_1 }, null))
      .toEqual({ ok: true, account: '1940' })
  })

  it('a named enabled cash account wins over the invoice payee and the primary', async () => {
    enqueue(ACCOUNTS)
    expect(await resolveInvoicePaymentAccount(supabase as never, 'company-1', { payment_cash_account_id: CA_1 }, '1931'))
      .toEqual({ ok: true, account: '1931' })
    // One read, scoped to the company: neither the payee row nor the primary is asked.
    expect(findCalls('cash_accounts', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('refuses an account the company holds no cash account for, and lists the ones it can name', async () => {
    enqueue(ACCOUNTS)
    expect(await resolveInvoicePaymentAccount(supabase as never, 'company-1', {}, '1932')).toEqual({
      ok: false,
      code: 'INVOICE_PAID_PAYMENT_ACCOUNT_INVALID',
      details: { payment_account: '1932', reason: 'not_found', available_payment_accounts: ['1930', '1931', '1935'] },
    })
  })

  it('refuses a disabled account', async () => {
    enqueue(ACCOUNTS)
    expect(await resolveInvoicePaymentAccount(supabase as never, 'company-1', {}, '1940')).toMatchObject({
      ok: false,
      code: 'INVOICE_PAID_PAYMENT_ACCOUNT_INVALID',
      details: { reason: 'disabled' },
    })
  })

  it('refuses a PSP clearing account even when the company has one enabled', async () => {
    enqueue(ACCOUNTS)
    expect(await resolveInvoicePaymentAccount(supabase as never, 'company-1', {}, '1686')).toMatchObject({
      ok: false,
      details: { reason: 'not_cash_ledger', available_payment_accounts: ['1930', '1931', '1935'] },
    })
  })

  it('a failed read throws instead of booking on a guess', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(resolveInvoicePaymentAccount(supabase as never, 'company-1', {}, '1931')).rejects.toMatchObject({
      name: 'BookkeepingDatabaseError',
    })
  })
})

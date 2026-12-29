import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requireCompanyAdmin } = vi.hoisted(() => ({ requireCompanyAdmin: vi.fn() }))
vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: (...a: unknown[]) => requireCompanyAdmin(...a) }))

import type { OperationContext } from '@/lib/operations/types'
import { refuseNewCard, refuseNewCardAtConnect, requireCardDecision, type CardDecisionRow } from '../card-decision'

const ctx = {} as OperationContext
const IBAN = 'SE00 0000 0000 0000 0000 0082'
const row = (overrides: Partial<CardDecisionRow> = {}): CardDecisionRow => ({
  id: 'cash-1', iban: IBAN.replace(/ /g, ''), currency: 'SEK', ledger_account: '1935', bank_connection_id: 'conn-1', external_uid: 'a', created_at: null, ...overrides,
})

beforeEach(() => vi.clearAllMocks())

describe('requireCardDecision', () => {
  it('lets an owner or admin through, and tells anyone else who can, in both languages', async () => {
    requireCompanyAdmin.mockResolvedValueOnce(null)
    expect(await requireCardDecision(ctx)).toBeNull()
    requireCompanyAdmin.mockImplementationOnce(async (_ctx: unknown, messageSv: string) => ({ ok: false, code: 'FORBIDDEN', messageSv }))
    expect(await requireCardDecision(ctx)).toMatchObject({
      ok: false, code: 'FORBIDDEN', messageSv: expect.stringContaining('ägare'), messageEn: expect.stringContaining('owner'),
    })
  })
})

describe('refuseNewCard', () => {
  it.each([
    [{ hasIban: true }, null],
    [{ hasIban: false }, 'card_without_iban'],
    [{ hasIban: true, is_primary: true }, 'card_primary'],
    [{ hasIban: true, invoice_payee: true }, 'card_invoice_payee'],
  ])('%j gives %s', (account, reason) => {
    expect(refuseNewCard(account, '2890')?.details?.reason ?? null).toBe(reason)
  })
})

describe('refuseNewCardAtConnect', () => {
  const ask = (rows: CardDecisionRow[], account: { uid: string; iban?: string | null; currency?: string | null } = { uid: 'a', iban: IBAN, currency: 'SEK' }) =>
    refuseNewCardAtConnect({ connectionId: 'conn-1', account, ledger: '2890', rows })?.details?.reason ?? null

  it('lets an account the company has no row for, and the connection\'s own row, become a card', () => {
    expect(ask([])).toBeNull()
    expect(ask([row()])).toBeNull()
  })

  it('refuses a liability account another row holds, whoever holds it', () => {
    expect(ask([row(), row({ id: 'cash-2', external_uid: null, bank_connection_id: null, iban: null, ledger_account: '2890' })])).toBe('card_ledger_taken')
  })

  it('refuses an account the company books on another row, unless this connection binds one of its own', () => {
    const elsewhere = row({ id: 'cash-3', ledger_account: '1930', bank_connection_id: 'conn-old' })
    expect(ask([elsewhere])).toBe('card_account_known')
    expect(ask([elsewhere, row()])).toBeNull()
    // The same IBAN in another currency is another account.
    expect(ask([row({ ...elsewhere, currency: 'EUR' })])).toBeNull()
  })

  it('reads the primary and invoice flags of the connection\'s own row, and asks for an IBAN', () => {
    expect(ask([row({ is_primary: true })])).toBe('card_primary')
    expect(ask([row({ invoice_payee: true })])).toBe('card_invoice_payee')
    expect(ask([], { uid: 'a', iban: null, currency: 'SEK' })).toBe('card_without_iban')
  })

  it('refuses an account the invoices print on a row that has no IBAN of its own (the seeded 1930)', () => {
    const seeded = row({ id: 'cash-0', iban: null, ledger_account: '1930', bank_connection_id: null, external_uid: null, is_primary: true, invoice_payee: true })
    expect(ask([seeded])).toBeNull()
    expect(ask([{ ...seeded, payee_iban: IBAN }])).toBe('card_invoice_payee')
    const account = { uid: 'a', iban: 'SE0050000000012345678901', currency: 'SEK' }
    expect(ask([{ ...seeded, clearing_number: '1234', account_number: '5678901' }], account)).toBe('card_invoice_payee')
    // Details nobody prints, and those of another account, say nothing about this one.
    expect(ask([{ ...seeded, payee_iban: IBAN, invoice_payee: false }])).toBeNull()
    expect(ask([{ ...seeded, clearing_number: '1234', account_number: '9999999' }], account)).toBeNull()
  })
})

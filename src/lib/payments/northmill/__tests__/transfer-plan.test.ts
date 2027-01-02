import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
const { pots } = vi.hoisted(() => ({ pots: vi.fn() }))
vi.mock('../payout-pots', () => ({ payoutPots: pots }))
import { planNorthmillTransfer, revalidateNorthmillTransfer } from '../transfer-plan'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const fromId = '11111111-1111-4111-8111-111111111111'
const toId = '22222222-2222-4222-8222-222222222222'
const today = '2026-12-09'
const input = () => ({ kind: 'internal', from_cash_account_id: fromId, to_cash_account_id: toId, amount_ore: 100001, execution_date: '2026-12-15', message: 'Till sparkontot' })
const source = () => ({ id: fromId, name: 'Företagskonto', bank_name: 'Northmill Bank', ledger_account: '1930', enabled: true,
  updated_at: '2026-12-09T12:00:00Z', currency: 'SEK', kind: 'bank', iban: null, bban: null, bank_connection_id: null, bank_connection: null, clearing_number: '9751', account_number: '1234567', external_uid: null })
const target = () => ({ ...source(), id: toId, name: 'Sparkonto', ledger_account: '1931', clearing_number: null, account_number: null, external_uid: 'ocr:1234567890' })
function seed(rows: unknown[] = [source(), target()], ledgers = ['1930', '1931']) {
  enqueue({ data: rows, error: null })
  enqueue({ data: ledgers.map(account_number => ({ account_number })), error: null })
}
const plan = (body: unknown = input()) => planNorthmillTransfer(supabase as never, 'company-1', body, today)
const held = (available_ore: number) => [{ type: 'expense', available_ore }, { type: 'dividend', available_ore: 0 }, { type: 'salary', available_ore: 0 }]
beforeEach(() => { reset(); pots.mockReset().mockResolvedValue(held(1_000_000)) })

describe('Northmill transfer review planning', () => {
  it('keeps an own note in the review, and leaves an empty one out', async () => {
    seed(); seed(); seed()
    const without = await plan(), noted = await plan({ ...input(), own_note: ' Lön december ' }), empty = await plan({ ...input(), own_note: ' ' })
    if (!without.ok || !noted.ok || !empty.ok) throw new Error('refused')
    expect(noted.plan.own_note).toBe('Lön december')
    expect(noted.plan.digest).not.toBe(without.plan.digest)
    expect(empty.plan).toEqual(without.plan); expect(without.plan).not.toHaveProperty('own_note')
    for (const own_note of ['a-b', 'x'.repeat(121)]) expect(await plan({ ...input(), own_note })).toEqual({ ok: false, reason: 'invalid_input' })
  })
  it('resolves both own accounts and their active mappings from the same company', async () => {
    seed()
    const result = await plan()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.from.ledger_account).toBe('1930')
    expect(result.plan.to?.ledger_account).toBe('1931')
    expect(result.plan.to?.native_ocr).toBe('1234567890')
    expect(result.plan.amount_ore).toBe(100001)
    expect(supabase.from).toHaveBeenCalledWith('cash_accounts')
    expect(supabase.from).toHaveBeenCalledWith('chart_of_accounts')
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
  it('restricts a savings source to an immediate mapped own-account withdrawal', async () => {
    const savings = { ...source(), external_uid: 'ocr:1234567890', clearing_number: null, account_number: null }
    const business = { ...target(), external_uid: null, clearing_number: '9751', account_number: '7654321' }
    seed([savings, business])
    expect(await plan()).toEqual({ ok: false, reason: 'savings_immediate_only' })
    reset(); seed([savings, business])
    expect((await plan({ ...input(), message: 'Till företag', execution_date: today })).ok).toBe(true)
    for (const patch of [{ bank_name: 'Avanza Bank' }, { bank_name: null }, { external_uid: 'ocr:9876543210' }]) {
      reset(); seed([savings, { ...business, ...patch }])
      expect(await plan({ ...input(), message: 'Till företag', execution_date: today })).toEqual({ ok: false, reason: 'savings_own_destination_required' })
    }
    reset(); seed([savings])
    expect(await plan({ kind: 'external', payout_type: 'other', from_cash_account_id: fromId, amount_ore: 1000, execution_date: today, message: 'Fixture transfer', recipient: { name: 'Other', clearing: '1234', account: '1234567' } }))
      .toEqual({ ok: false, reason: 'savings_own_destination_required' })
    reset(); seed([savings, business])
    expect(await plan({ ...input(), message: 'Till företage', execution_date: today })).toEqual({ ok: false, reason: 'savings_message_too_long' })
  })
  it('refuses either missing mapping and accounts outside the company', async () => {
    for (const ledgers of [['1930'], ['1931'], []]) {
      reset(); seed([source(), target()], ledgers)
      expect(await plan()).toEqual({ ok: false, reason: 'mapping_required' })
    }
    for (const rows of [[source()], [target()], []]) {
      reset(); seed(rows)
      expect(await plan()).toEqual({ ok: false, reason: 'account_not_found' })
    }
  })
  it('refuses a disabled, non-bank or non-SEK account', async () => {
    for (const [patch, reason] of [[{ enabled: false }, 'account_disabled'], [{ kind: 'card' }, 'mapping_required'],
      [{ currency: 'EUR' }, 'not_sek'], [{ ledger_account: '2990' }, 'mapping_required']] as const) {
      reset(); seed([source(), { ...target(), ...patch }])
      expect(await plan()).toEqual({ ok: false, reason })
    }
  })
  it('refuses self transfers through row, ledger, physical bank details or IBAN aliases', async () => {
    expect(await plan({ ...input(), to_cash_account_id: fromId })).toEqual({ ok: false, reason: 'same_account' })
    for (const rows of [[source(), { ...target(), ledger_account: '1930' }], [source(), { ...target(), clearing_number: '9751', account_number: '1234567' }],
      [{ ...source(), iban: 'SE00-identity-fixture' }, { ...target(), iban: 'SE00-identity-fixture' }]]) {
      reset(); seed(rows)
      expect(await plan()).toEqual({ ok: false, reason: 'same_account' })
    }
  })
  it('validates external bank routing without requiring a destination mapping', async () => {
    seed([source()], ['1930'])
    const result = await plan({ kind: 'external', payout_type: 'other', from_cash_account_id: fromId, amount_ore: 125050, execution_date: '2026-12-15', message: 'Ersättning',
      recipient: { name: 'Mottagaren', clearing: '1234', account: '123 4567' } })
    expect(result.ok).toBe(true)
    if (result.ok) { expect(result.plan.to).toBeNull(); expect(result.plan.recipient).toEqual({ name: 'Mottagaren', clearing: '1234', account: '1234567' }) }
    reset(); seed([source()], ['1930'])
    expect(await plan({ kind: 'external', payout_type: 'other', from_cash_account_id: fromId, amount_ore: 125050, execution_date: '2026-12-15', message: 'Ersättning',
      recipient: { name: 'Mottagaren', clearing: 'xx', account: '1234567' } })).toEqual({ ok: false, reason: 'recipient_invalid' })
  })
  it('supports a mapped own account in another bank when physical routing is known', async () => {
    seed([source(), { ...target(), bank_name: 'Another bank', clearing_number: '1234', account_number: '1234567', external_uid: null }])
    const result = await plan()
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.plan.to?.clearing).toBe('1234')
  })
  it('never sends to a connected accounts printable payee when it differs from its physical BBAN', async () => {
    seed([source(), { ...target(), bank_name: 'Northmill Bank', bank_connection_id: 'connected', bank_connection: { bank_name: 'Another bank' },
      bban: '43219999999', clearing_number: '1234', account_number: '1234567', external_uid: null }])
    expect(await plan()).toEqual({ ok: false, reason: 'routing_missing' })
  })
  it('allows connected bank details only when their exact routing matches the physical BBAN', async () => {
    seed([source(), { ...target(), bank_connection_id: 'connected', bank_connection: { bank_name: 'Another bank' },
      bban: '12341234567', clearing_number: '1234', account_number: '1234567', external_uid: null }])
    const result = await plan()
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.plan.to?.bank_name).toBe('Another bank')
  })
  it('invalidates a review when a mapping changes before signing', async () => {
    seed(); const first = await plan()
    expect(first.ok).toBe(true)
    if (!first.ok) return
    seed([source(), { ...target(), ledger_account: '1940' }], ['1930', '1940'])
    expect(await revalidateNorthmillTransfer(supabase as never, 'company-1', input(), first.plan.digest, today)).toEqual({ ok: false, reason: 'mapping_changed' })
  })
  it('rejects invalid input and past dates without reading any account', async () => {
    expect(await plan({ ...input(), amount_ore: 1.1 })).toEqual({ ok: false, reason: 'invalid_input' })
    expect(await plan({ ...input(), execution_date: '2026-12-08' })).toEqual({ ok: false, reason: 'past_date' })
    expect(await plan({ ...input(), recipient: { account: 'arbitrary' } })).toEqual({ ok: false, reason: 'invalid_input' })
  })
  it('fails visibly on database read failures', async () => {
    enqueue({ data: null, error: { code: 'database_unavailable' } })
    await expect(plan()).rejects.toMatchObject({ code: 'database_unavailable' })
  })
  describe('payouts', () => {
    const payout = (patch: Record<string, unknown> = {}) => ({ kind: 'external', payout_type: 'expense', from_cash_account_id: fromId, amount_ore: 125050,
      execution_date: '2026-12-15', message: 'Payout', recipient: { name: 'Anna', clearing: '1234', account: '1234567' }, ...patch })
    const employee = { first_name: 'Anna', last_name: 'Test', clearing_number: '1234', bank_account_number: '123 4567' }
    const run = (patch?: Record<string, unknown>) => { reset(); seed([source()], ['1930']); enqueue({ data: [employee] }); return plan(payout(patch)) }
    it('requires a type for every external transfer and refuses one on an internal transfer', async () => {
      expect(await run({ payout_type: undefined })).toEqual({ ok: false, reason: 'payout_type_required' })
      expect(await run({ payout_type: 'bonus' })).toEqual({ ok: false, reason: 'invalid_input' })
      expect(await plan({ ...input(), payout_type: 'expense' })).toEqual({ ok: false, reason: 'invalid_input' })
    })
    it('pays up to exactly what the chosen pot has left, never from another pot', async () => {
      pots.mockResolvedValue(held(125050))
      expect(await run()).toMatchObject({ ok: true, plan: { payout_type: 'expense' } })
      expect(await run({ amount_ore: 125051 })).toEqual({ ok: false, reason: 'payout_not_covered' })
      expect(await run({ payout_type: 'dividend', amount_ore: 1 })).toEqual({ ok: false, reason: 'payout_not_covered' })
    })
    it('refuses rather than pays when the books cannot be read', async () => {
      pots.mockRejectedValue(new Error('unreadable'))
      await expect(run()).rejects.toThrow('unreadable')
    })
    it('makes the type part of the reviewed digest', async () => {
      const a = await run(); pots.mockResolvedValue([{ type: 'salary', available_ore: 1_000_000 }]); const b = await run({ payout_type: 'salary' })
      expect(a.ok && b.ok && a.plan.digest !== b.plan.digest).toBe(true)
    })
    it('pays a pot only to an employee', async () => {
      for (const payout_type of ['expense', 'dividend', 'salary']) {
        reset(); seed([source()], ['1930']); enqueue({ data: [{ ...employee, bank_account_number: '7654321' }] })
        expect(await plan(payout({ payout_type }))).toEqual({ ok: false, reason: 'payout_employee_required' })
      }
    })
    it('refuses another payment to the account of an employee', async () => {
      expect(await run({ payout_type: 'other' })).toEqual({ ok: false, reason: 'payout_type_employee' })
      reset(); seed([source()], ['1930']); enqueue({ data: [] })
      expect((await plan(payout({ payout_type: 'other' }))).ok).toBe(true)
    })
  })
})

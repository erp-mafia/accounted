import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { StoredDeductionBuyer } from '@/types'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { decryptPersonnummer, encryptPersonnummer } from '@/lib/salary/personnummer'
import { DEDUCTION_BUYER_ERRORS } from '../deduction-buyers'
import {
  apiDeductionBuyers,
  editedDeductionBuyers,
  resolveDeductionBuyers,
  sealDeductionBuyers,
  shownDeductionBuyers,
  storedDeductionBuyers,
  typedDeductionBuyers,
  withDeductionBuyers,
  withoutSealedNumbers,
} from '../deduction-buyers-stored'

const A = '199001012385'
const B = '199604102393'
const C = '198406012388'

const stored = (id: string, name: string, number: string, share_bp: number | null = null): StoredDeductionBuyer => ({
  id,
  name,
  personnummer_encrypted: encryptPersonnummer(number),
  personnummer_last4: number.slice(-4),
  share_bp,
})
const pair = () => [stored('b1', 'Kim', A, 6000), stored('b2', 'Alex', B, 4000)]
const rot = {
  line_type: 'product' as const,
  deduction_type: 'rot' as const,
  work_type: 'BYGG',
  line_total: 10000,
  vat_amount: 2500,
  deduction_amount: 3750,
}
const context = { currency: 'SEK', existing: null, customer: { name: 'Kim', encrypted: null as string | null } }

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const db = supabase as unknown as SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('resolveDeductionBuyers', () => {
  it('seals every number and never keeps the digits', () => {
    const result = resolveDeductionBuyers(
      [
        { name: ' Kim ', personnummer: '900101-2385', share_percent: 60 },
        { name: 'Alex', personnummer: B, share_percent: 40 },
      ],
      context,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.buyers.map((b) => [b.name, b.personnummer_last4, b.share_bp])).toEqual([
      ['Kim', '2385', 6000],
      ['Alex', '2393', 4000],
    ])
    expect(result.buyers.map((b) => decryptPersonnummer(b.personnummer_encrypted))).toEqual([A, B])
    expect(JSON.stringify(result.buyers)).not.toContain(B)
  })

  it('keeps the stored number of a buyer named by id, and only of that draft', () => {
    const existing = pair()
    const kept = resolveDeductionBuyers([{ id: 'b2', name: 'Alexandra' }, { name: 'Sam', personnummer: C }], { ...context, existing })
    expect(kept.ok && kept.buyers[0]).toMatchObject({ id: 'b2', name: 'Alexandra', personnummer_encrypted: existing[1].personnummer_encrypted })
    expect(resolveDeductionBuyers([{ name: 'Kim', personnummer: A }, { id: 'other', name: 'Sam' }], { ...context, existing })).toEqual({
      ok: false,
      error: DEDUCTION_BUYER_ERRORS.personnummerMissing('Sam'),
    })
  })

  describe('the number the draft or the customer card has', () => {
    const customer = { name: 'Kim  Testsson', encrypted: encryptPersonnummer(A) }

    it('goes to the buyer with the customer\'s name, wherever they stand', () => {
      for (const input of [
        [{ name: 'kim testsson' }, { name: 'Alex', personnummer: B }],
        [{ name: 'Alex', personnummer: B }, { name: 'Kim Testsson' }],
      ]) {
        const result = resolveDeductionBuyers(input, { ...context, customer })
        expect(result.ok && result.buyers.find((b) => b.name !== 'Alex')?.personnummer_last4).toBe('2385')
      }
    })

    it.each([
      ['the first of several', [{ name: 'Anna' }, { name: 'Alex', personnummer: B }], 'Anna'],
      ['one whose id the draft does not have', [{ id: 'other', name: 'Anna' }, { name: 'Alex', personnummer: B }], 'Anna'],
      ['the only one', [{ name: 'Anna' }], 'Anna'],
    ])('is never given to another person: %s', (_what, input, name) => {
      expect(resolveDeductionBuyers(input, { ...context, customer })).toEqual({
        ok: false,
        error: DEDUCTION_BUYER_ERRORS.personnummerMissing(name),
      })
    })

    it('goes to one buyer without a name, as when the one field is empty', () => {
      const result = resolveDeductionBuyers([{}], { ...context, customer })
      expect(result.ok && result.buyers[0].personnummer_last4).toBe('2385')
      expect(resolveDeductionBuyers([{}], context).ok).toBe(false)
    })
  })

  it.each([
    ['a nameless buyer', [{ name: ' ', personnummer: A }, { name: 'Alex', personnummer: B }], DEDUCTION_BUYER_ERRORS.nameMissing],
    ['a wrong check digit', [{ name: 'Kim', personnummer: '199001012380' }, { name: 'Alex', personnummer: B }], DEDUCTION_BUYER_ERRORS.personnummerInvalid('Kim')],
    ['one person twice', [{ name: 'Kim', personnummer: A }, { name: 'Kim J', personnummer: '9001012385' }], DEDUCTION_BUYER_ERRORS.personnummerRepeated],
    ['shares that are not 100', [{ name: 'Kim', personnummer: A, share_percent: 60 }, { name: 'Alex', personnummer: B, share_percent: 60 }], DEDUCTION_BUYER_ERRORS.sharesSum],
  ])('refuses %s', (_what, input, error) => {
    expect(resolveDeductionBuyers(input, context)).toEqual({ ok: false, error })
  })

  it('refuses another currency than kronor', () => {
    const input = [{ name: 'Kim', personnummer: A }, { name: 'Alex', personnummer: B }]
    expect(resolveDeductionBuyers(input, { ...context, currency: 'EUR' })).toEqual({ ok: false, error: DEDUCTION_BUYER_ERRORS.currency })
  })
})

describe('what is shown of the buyers', () => {
  const invoice = () => ({ deduction_buyers: pair(), deduction_total: 3750 })

  it('masks the number and states the kronor', () => {
    expect(shownDeductionBuyers(invoice(), [rot])).toEqual([
      { id: 'b1', name: 'Kim', personnummer_masked: '19900101-XXXX', share_percent: 60, amount: 2250 },
      { id: 'b2', name: 'Alex', personnummer_masked: '19960410-XXXX', share_percent: 40, amount: 1500 },
    ])
    expect(shownDeductionBuyers({ deduction_buyers: null, deduction_total: 3750 }, [rot])).toBeNull()
  })

  it('gives the API the last four digits, as for a single buyer, and never the ciphertext', () => {
    expect(apiDeductionBuyers(invoice(), [rot])).toEqual([
      { id: 'b1', name: 'Kim', personnummer_last4: '2385', share_percent: 60, amount: 2250 },
      { id: 'b2', name: 'Alex', personnummer_last4: '2393', share_percent: 40, amount: 1500 },
    ])
    const preview = withoutSealedNumbers({ ...invoice(), deduction_personnummer_encrypted: null, total: 12500 }, [rot])
    expect(JSON.stringify(preview)).not.toContain('encrypted')
    expect(preview).toMatchObject({ total: 12500, deduction_buyers: [{ amount: 2250 }, { amount: 1500 }] })
    expect(withoutSealedNumbers({ deduction_personnummer_encrypted: 'x', total: 1 }, [])).toEqual({ total: 1 })
  })

  it('credits the same split on a credit note, whose rows are negative', () => {
    const credit = { ...rot, line_total: -10000, vat_amount: -2500, deduction_amount: -3750 }
    expect(shownDeductionBuyers({ ...invoice(), deduction_total: -3750 }, [credit])?.map((b) => b.amount)).toEqual([2250, 1500])
  })

  it('states no amount rather than one that does not add up to the invoice', () => {
    expect(shownDeductionBuyers({ ...invoice(), deduction_total: 3751 }, [rot])?.map((b) => b.amount)).toEqual([null, null])
  })

  it('states ROT and RUT apart only when the invoice has both', () => {
    const rut = { ...rot, deduction_type: 'rut' as const, work_type: 'STAD', line_total: 1600, vat_amount: 400, deduction_amount: 1000 }
    expect(shownDeductionBuyers({ ...invoice(), deduction_total: 4750 }, [rot, rut])?.[0]).toMatchObject({
      amount: 2850,
      amount_by_type: { rot: 2250, rut: 600 },
    })
  })

  it('previews what is typed so far without refusing it', () => {
    const rows = typedDeductionBuyers([{ name: 'Kim' }, { name: '', personnummer: '1996' }], { deduction_total: 3750 }, [rot], { name: 'Kim', masked: '19900101-XXXX' })
    expect(rows).toEqual([
      { name: 'Kim', personnummer_masked: '19900101-XXXX', share_percent: null, amount: 1875 },
      { name: '', personnummer_masked: null, share_percent: null, amount: 1875 },
    ])
    expect(typedDeductionBuyers([{ name: 'Kim' }], { deduction_total: 3750 }, [rot], { name: 'Kim', masked: null })).toBeNull()
    // Another person's row never shows the customer's number, and a share that cannot be read shows none.
    const other = typedDeductionBuyers([{ name: 'Anna', share_percent: 0 }, { name: 'Alex', share_percent: 0 }], { deduction_total: 3750 }, [rot], { name: 'Kim', masked: '19900101-XXXX' })
    expect(other?.[0]).toEqual({ name: 'Anna', personnummer_masked: null, share_percent: null, amount: null })
  })
})

describe('withDeductionBuyers', () => {
  const row = { id: 'inv-1', deduction_total: 3750, deduction_personnummer_encrypted: null, deduction_personnummer_last4: null }

  it('reads the list for an invoice with a deduction and no single buyer', async () => {
    const buyers = pair()
    enqueue({ data: { deduction_buyers: buyers }, error: null })
    expect(storedDeductionBuyers(await withDeductionBuyers(db, 'company-1', row))).toEqual(buyers)
    expect(findCalls('invoices', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('asks nothing when the invoice cannot have one', async () => {
    await withDeductionBuyers(db, 'company-1', { ...row, deduction_personnummer_last4: '2385' })
    await withDeductionBuyers(db, 'company-1', { ...row, deduction_total: 0 })
    await withDeductionBuyers(db, 'company-1', { ...row, deduction_buyers: null })
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('reads as no list while the column is not in the database yet, and throws on any other error', async () => {
    enqueue({ data: null, error: { code: '42703', message: 'column invoices.deduction_buyers does not exist' } })
    expect(await withDeductionBuyers(db, 'company-1', row)).toEqual({ ...row, deduction_buyers: null })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    await expect(withDeductionBuyers(db, 'company-1', row)).rejects.toMatchObject({ code: '57014' })
  })
})

describe('sealDeductionBuyers', () => {
  it('hands on ciphertext in place of digits, and nothing a caller claims is already sealed', () => {
    const result = sealDeductionBuyers([
      { name: 'Kim', personnummer: A, share_percent: 50 },
      { id: 'b2', name: 'Alex', personnummer_encrypted: 'forged', share_percent: 50 },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.buyers[0]).not.toHaveProperty('personnummer')
    expect(decryptPersonnummer(result.buyers[0].personnummer_encrypted!)).toBe(A)
    expect(result.buyers[1]).toEqual({ id: 'b2', name: 'Alex', share_percent: 50 })
  })

  it('refuses an invalid number before anything is staged', () => {
    expect(sealDeductionBuyers([{ name: 'Kim', personnummer: '199001012380' }])).toEqual({
      ok: false,
      error: DEDUCTION_BUYER_ERRORS.personnummerInvalid('Kim'),
    })
  })
})

describe('editedDeductionBuyers', () => {
  const draft = { currency: 'SEK', existing: null as StoredDeductionBuyer[] | null, customer: context.customer, lines: [rot] }

  it('keeps the stored buyers on an edit that names none, split on the new lines', () => {
    const result = editedDeductionBuyers(undefined, { ...draft, existing: pair(), lines: [{ ...rot, line_total: 5000, vat_amount: 1250, deduction_amount: 1875 }] })
    expect(result.ok && result.buyers.map((b) => b.amount)).toEqual([1125, 750])
  })

  it('refuses buyers on lines without a deduction, and drops the stored ones without a word', () => {
    const lines = [{ ...rot, deduction_type: null, deduction_amount: 0 }]
    expect(editedDeductionBuyers([{ name: 'Kim', personnummer: A }], { ...draft, lines })).toEqual({ ok: false, error: DEDUCTION_BUYER_ERRORS.noDeduction })
    expect(editedDeductionBuyers(undefined, { ...draft, existing: pair(), lines })).toEqual({ ok: true, buyers: [] })
  })

  it('refuses to share a deduction of 0 kr, where a read would not look for the list', () => {
    const lines = [{ ...rot, line_total: 0, vat_amount: 0, deduction_amount: 0 }]
    const refused = { ok: false, error: DEDUCTION_BUYER_ERRORS.noAmount }
    expect(editedDeductionBuyers([{ name: 'Kim', personnummer: A }, { name: 'Alex', personnummer: B }], { ...draft, lines })).toEqual(refused)
    expect(editedDeductionBuyers(undefined, { ...draft, existing: pair(), lines })).toEqual(refused)
  })

  it('refuses a split that leaves a buyer without a krona', () => {
    const given = [{ name: 'Kim', personnummer: A, share_percent: 99.99 }, { name: 'Alex', personnummer: B, share_percent: 0.01 }]
    expect(editedDeductionBuyers(given, draft)).toEqual({ ok: false, error: DEDUCTION_BUYER_ERRORS.nothingFor('Alex') })
  })
})

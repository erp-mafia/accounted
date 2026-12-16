import { describe, expect, it } from 'vitest'
import { makeTransaction } from '@/tests/helpers'
import { BOOKING_TEMPLATES, buildMappingResultFromTemplate, getTemplateById, type BookingTemplate } from '../booking-templates'
import { buildTransactionEntryLines } from '../transaction-entries'
import { applyVatAmountOverride } from '../vat-amount-override'
import { personbilVatAboveHalf } from '../voucher-plausibility'
import { isPersonbilLeaseOrHireAccount } from '../personbil-accounts'
import { PERSONBIL_HIRE_VAT_SHARE } from '../personbil-hire-vat'

// Leasing or hiring a personbil: half the moms on the hire is ingående moms,
// the rest a cost of the hire (ML 2023:200 13 kap. 22 §). The Billeasing and
// Hyrbil bank templates book it so.

const template = (id: string): BookingTemplate => {
  const t = getTemplateById(id)
  if (!t) throw new Error(`Template not found: ${id}`)
  return t
}

const sum = (lines: ReadonlyArray<{ debit_amount?: number; credit_amount?: number }>, side: 'debit_amount' | 'credit_amount') =>
  Math.round(lines.reduce((total, l) => total + (l[side] ?? 0), 0) * 100)

const sek = (amount: number) => makeTransaction({ amount, currency: 'SEK', amount_sek: null, exchange_rate: null })

describe('personbil leasing and hire templates', () => {
  it('give every personbil leasing or hire template the personbil share', () => {
    const personbil = BOOKING_TEMPLATES.filter((t) => isPersonbilLeaseOrHireAccount(t.debit_account))
    expect(personbil.map((t) => t.id).sort()).toEqual(['vehicle_leasing', 'vehicle_rental'])
    for (const t of personbil) expect(t.input_vat_share).toBe(PERSONBIL_HIRE_VAT_SHARE)
    expect(PERSONBIL_HIRE_VAT_SHARE).toBe(0.5)
  })

  it.each([
    ['vehicle_leasing', '5615'],
    ['vehicle_rental', '5820'],
  ])('%s books half the moms as ingående moms and the rest on %s', (id, costAccount) => {
    const tx = sek(-1250)
    const result = buildMappingResultFromTemplate(template(id), tx, 'aktiebolag', true)

    expect(result.vat_lines).toEqual([
      { account_number: '2641', debit_amount: 125, credit_amount: 0, description: 'Ingående moms 25%, 50 % avdragsgill' },
    ])
    const lines = buildTransactionEntryLines(tx, result)
    expect(lines).toContainEqual(expect.objectContaining({ account_number: costAccount, debit_amount: 1125 }))
    expect(lines).toContainEqual(expect.objectContaining({ account_number: '1930', credit_amount: 1250 }))
    expect(sum(lines, 'debit_amount')).toBe(sum(lines, 'credit_amount'))
  })

  it('rounds an odd öre of the half up with roundOre and keeps the verifikat balanced', () => {
    // 1 250,05 kr incl. moms: moms 250,01, half 125,005, booked 125,01.
    const tx = sek(-1250.05)
    const result = buildMappingResultFromTemplate(template('vehicle_rental'), tx, 'enskild_firma', true)
    const lines = buildTransactionEntryLines(tx, result)

    expect(lines).toContainEqual(expect.objectContaining({ account_number: '2641', debit_amount: 125.01 }))
    expect(lines).toContainEqual(expect.objectContaining({ account_number: '5820', debit_amount: 1125.04 }))
    expect(sum(lines, 'debit_amount')).toBe(125005)
    expect(sum(lines, 'credit_amount')).toBe(125005)
  })

  it('books no moms for a company that is not VAT-registered: the gross is the cost', () => {
    const tx = sek(-1250)
    const result = buildMappingResultFromTemplate(template('vehicle_leasing'), tx, 'aktiebolag', false)
    expect(result.vat_lines).toEqual([])
    expect(buildTransactionEntryLines(tx, result)).toContainEqual(expect.objectContaining({ account_number: '5615', debit_amount: 1250 }))
  })

  it('leaves a template without a share at its whole moms', () => {
    const result = buildMappingResultFromTemplate(template('vehicle_repairs'), sek(-1250), 'aktiebolag', true)
    expect(result.vat_lines[0]).toMatchObject({ account_number: '2641', debit_amount: 250, description: 'Ingående moms 25%' })
  })

  it('books what the personbil warning on a verifikat allows, so it stays quiet', () => {
    for (const id of ['vehicle_leasing', 'vehicle_rental']) {
      const tx = sek(-4999.99)
      const lines = buildTransactionEntryLines(tx, buildMappingResultFromTemplate(template(id), tx, 'aktiebolag', true))
      const plain = lines.map((l) => ({ account_number: l.account_number, debit_amount: l.debit_amount ?? 0, credit_amount: l.credit_amount ?? 0 }))
      expect(personbilVatAboveHalf(plain, isPersonbilLeaseOrHireAccount)).toBeNull()
    }
  })

  it('splits the underlag\'s own moms the same way when it replaces the rate\'s', () => {
    const tx = sek(-1250.05)
    const t = template('vehicle_leasing')
    const result = applyVatAmountOverride(buildMappingResultFromTemplate(t, tx, 'aktiebolag', true), tx, t.vat_treatment, 250.01, t.input_vat_share)
    expect(result.vat_lines).toEqual([
      { account_number: '2641', debit_amount: 125.01, credit_amount: 0, description: 'Ingående moms (enligt underlag), 50 % avdragsgill' },
    ])
    const lines = buildTransactionEntryLines(tx, result)
    expect(lines).toContainEqual(expect.objectContaining({ account_number: '5615', debit_amount: 1125.04 }))
    expect(sum(lines, 'debit_amount')).toBe(sum(lines, 'credit_amount'))
  })

  it('splits a foreign-currency underlag\'s moms after it is scaled to kronor', () => {
    const tx = makeTransaction({ amount: -100, currency: 'EUR', amount_sek: -1100, exchange_rate: 11 })
    const t = template('vehicle_rental')
    const result = applyVatAmountOverride(buildMappingResultFromTemplate(t, tx, 'aktiebolag', true), tx, t.vat_treatment, 20, t.input_vat_share)
    // 20 EUR of moms is 220 kr, half of it 110 kr.
    expect(result.vat_lines[0].debit_amount).toBe(110)
  })
})

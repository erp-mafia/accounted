import { describe, expect, it } from 'vitest'
import { makeSwedishIban } from '@/tests/helpers'
import { needsPlusgiroAccount, nordeaPlusgiroAccount, plusgiroAccountRequiredEn, plusgiroAccountRequiredSv, saysPlusgiroAccountRequired } from '../nordea-giro'

/** Bank code 300: an ordinary account at Nordea. */
const ORDINARY_IBAN = makeSwedishIban('300')
/** Bank code 950: a PlusGiro account. */
const PLUSGIRO_IBAN = makeSwedishIban('950')
const OTHER_PLUSGIRO_IBAN = makeSwedishIban('950', '654321')
/** Not a bank code Nordea has. */
const UNKNOWN_IBAN = makeSwedishIban('310')
const SEB_IBAN = makeSwedishIban('500')

const ordinary = { iban: ORDINARY_IBAN, bic: 'NDEASESS', psu_type: 'business' }

describe('needsPlusgiroAccount', () => {
  it("is true for a giro number from a company's ordinary account at Nordea, however the IBAN and BIC are written", () => {
    expect(needsPlusgiroAccount('bankgiro', ordinary)).toBe(true)
    expect(needsPlusgiroAccount('plusgiro', ordinary)).toBe(true)
    const inGroups = ORDINARY_IBAN.toLowerCase().replace(/(.{4})/g, '$1 ').trim()
    expect(needsPlusgiroAccount('bankgiro', { ...ordinary, iban: inGroups, bic: 'ndeasessxxx' })).toBe(true)
  })

  it('is false for a payee that is not a giro number', () => {
    expect(needsPlusgiroAccount('bank_account', ordinary)).toBe(false)
    expect(needsPlusgiroAccount('iban', ordinary)).toBe(false)
  })

  it('is false for everything the rule is not certain of', () => {
    const passes: Array<[string, Parameters<typeof needsPlusgiroAccount>[1]]> = [
      ['a PlusGiro account', { ...ordinary, iban: PLUSGIRO_IBAN }],
      ['another bank', { iban: SEB_IBAN, bic: 'ESSESESS', psu_type: 'business' }],
      // The bank that answers is the one the BIC names.
      ["another bank's BIC on a Nordea bank code", { ...ordinary, bic: 'ESSESESS' }],
      ["the owner's private agreement", { ...ordinary, psu_type: 'personal' }],
      ['a connection that never said business or private', { ...ordinary, psu_type: null }],
      ['a snapshot from before it was kept', { iban: ORDINARY_IBAN, bic: 'NDEASESS' }],
      ['a Nordea bank code the list does not have', { ...ordinary, iban: UNKNOWN_IBAN }],
      ['an account abroad', { ...ordinary, iban: 'DK5000400440116243' }],
      ['an account without an IBAN', { ...ordinary, iban: null }],
      ['an account without a BIC', { ...ordinary, bic: null }],
      ['no snapshot', null],
    ]
    for (const [name, debtor] of passes) expect(needsPlusgiroAccount('bankgiro', debtor), name).toBe(false)
  })
})

describe('saysPlusgiroAccountRequired', () => {
  it("reads the rule in the provider's answer, and in no other", () => {
    expect(saysPlusgiroAccountRequired('FORMAT_ERROR: PlusGiro account must be specified for DebtorAccount.')).toBe(true)
    for (const detail of [
      'FORMAT_ERROR: Invalid ocrRef',
      'FORMAT_ERROR: Creditor PlusGiro account is invalid',
      'FORMAT_ERROR: A Payment Authorisation already exist for payment 0d1d0000-0000-4000-8000-000000000001.',
      '',
    ]) {
      expect(saysPlusgiroAccountRequired(detail), detail).toBe(false)
    }
  })
})

describe('nordeaPlusgiroAccount', () => {
  const account = (id: string, iban: string | null, overrides: { payable?: boolean; is_primary?: boolean } = {}) => ({ id, iban, payable: true, is_primary: false, ...overrides })

  it('finds the PlusGiro account that can pay: the primary one, else the first', () => {
    const first = account('first', PLUSGIRO_IBAN)
    const primary = account('primary', OTHER_PLUSGIRO_IBAN, { is_primary: true })
    expect(nordeaPlusgiroAccount([account('ordinary', ORDINARY_IBAN), first])).toBe(first)
    expect(nordeaPlusgiroAccount([first, primary])).toBe(primary)
  })

  it('answers null when none is connected, or the one connected cannot pay', () => {
    expect(nordeaPlusgiroAccount([])).toBeNull()
    expect(nordeaPlusgiroAccount([account('ordinary', ORDINARY_IBAN), account('seb', SEB_IBAN), account('none', null)])).toBeNull()
    expect(nordeaPlusgiroAccount([account('disabled', PLUSGIRO_IBAN, { payable: false })])).toBeNull()
  })
})

describe('what a refused payment says', () => {
  it('names the PlusGiro account to pay from, in both languages', () => {
    expect(plusgiroAccountRequiredSv('Plusgirokonto (1920)')).toBe(
      'Via Accounted tar Nordea bara emot betalningar till bankgiro och plusgiro från företagets plusgirokonto. Betala från Plusgirokonto (1920) i stället.',
    )
    expect(plusgiroAccountRequiredEn('Plusgirokonto (1920)')).toBe(
      "Through Accounted, Nordea only accepts payments to bankgiro and plusgiro numbers from the company's PlusGiro account. Pay from Plusgirokonto (1920) instead.",
    )
  })

  it('says to connect it, or to pay in the bank app, when there is none to name', () => {
    expect(plusgiroAccountRequiredSv(null)).toMatch(/Koppla plusgirokontot under Inställningar → Kopplingar, eller betala i Nordeas egen app\.$/)
    expect(plusgiroAccountRequiredEn(null)).toMatch(/Connect the PlusGiro account under Settings → Connections, or pay in Nordea's own app\.$/)
  })

  it('says to cancel a payment already approved before it is made again, with an account to name and without', () => {
    expect(plusgiroAccountRequiredSv('Plusgirokonto (1920)', true)).toMatch(/plusgirokonto\. Avbryt betalningen först\. Betala från Plusgirokonto \(1920\) i stället\.$/)
    expect(plusgiroAccountRequiredEn('Plusgirokonto (1920)', true)).toMatch(/PlusGiro account\. Cancel the payment first\. Pay from Plusgirokonto \(1920\) instead\.$/)
    expect(plusgiroAccountRequiredSv(null, true)).toMatch(/Avbryt betalningen först\. Koppla plusgirokontot under .* eller betala i Nordeas egen app\.$/)
    expect(plusgiroAccountRequiredEn(null, true)).toMatch(/Cancel the payment first\. Connect the PlusGiro account under .* or pay in Nordea's own app\.$/)
  })
})

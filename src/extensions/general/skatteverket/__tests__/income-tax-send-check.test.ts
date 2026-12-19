/**
 * What the send step checks of an INK2 or INK3 before it goes to
 * Skatteverket: that the result is in eget kapital, the year's end, the
 * warnings asked about, and what a confirmation covers.
 */
import { describe, it, expect } from 'vitest'
import { computeInk3Underlag, type Ink3EngineInput } from '@/lib/reports/ink3/ink3-engine'
import { INK3_FIELD_TABLES } from '@/lib/reports/ink3/field-table'
import type { Ink3Underlag } from '@/lib/reports/ink3/types'
import type { INK2Declaration } from '@/lib/reports/ink2/types'
import { sruSubmitterAddressProblem } from '@/lib/reports/sru/submitter-address'
import type { TrialBalanceRow } from '@/types'
import {
  filedQuestion,
  ink2UnderlagCheck,
  ink3UnderlagCheck,
  openSendQuestions,
  resultNotCarriedSv,
  yearNotEndedSv,
} from '../lib/income-tax-send-check'

function ink2(resultNotInEquity: number, { warnings = [] as string[], postalCode = '111 22' as string | null, isClosed = true } = {}) {
  return {
    resultNotInEquity,
    warnings,
    companyInfo: { companyName: 'Testbolaget AB', postalCode, city: 'Stockholm' },
    fiscalYear: { isClosed },
  } as unknown as INK2Declaration
}

function tb(balances: Record<string, number>): TrialBalanceRow[] {
  return Object.entries(balances).map(([account, balance]) => ({
    account_number: account,
    account_name: `Konto ${account}`,
    account_class: Number(account.charAt(0)),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: 0,
    period_credit: 0,
    closing_debit: balance > 0 ? balance : 0,
    closing_credit: balance < 0 ? -balance : 0,
  }))
}

// A förening with 50 000 on the bank, 18 000 of it this year's result.
const BEFORE_CLOSING = { '1930': 50_000, '2068': -20_000, '2440': -12_000, '3010': -120_000, '5010': 102_000 }
const AFTER_CLOSING = { '1930': 50_000, '2068': -20_000, '2069': -18_000, '2440': -12_000 }

function ink3(overrides: Partial<Ink3EngineInput>) {
  const result = computeInk3Underlag({
    table: INK3_FIELD_TABLES['2026P4'],
    inputs: { allmannyttig: false, accountTreatments: { '3010': 'taxable', '5010': 'taxable' }, fieldOverrides: {} },
    closedRows: tb(AFTER_CLOSING),
    preClosingRows: tb(BEFORE_CLOSING),
    closingAccount: '2069',
    fonder: [],
    periodStart: '2026-01-01',
    periodEnd: '2026-12-31',
    isClosed: true,
    hasLinkedClosingEntry: true,
    equityVerifikat: null,
    ...overrides,
  })
  const { isClosed = true } = overrides
  return { ...result, fiscalYear: { start: '2026-01-01', end: '2026-12-31', isClosed } } as unknown as Ink3Underlag
}

describe('the result in eget kapital', () => {
  it.each([
    ['moved', 0],
    // A previous system that moved the result in whole kronor.
    ['moved in whole kronor', 0.5],
  ])('passes an INK2 whose result is %s', (_case, left) => {
    expect(resultNotCarriedSv(ink2UnderlagCheck(ink2(left)))).toBeNull()
  })

  it.each([
    ['a profit', 316_995.5, '316 995,50 kr'],
    ['a loss', -5_000.9, '5 000,90 kr'],
    ['the part a transfer left', 2.4, '2,40 kr'],
  ])('stops an INK2 while %s is not, and says what is left to do', (_case, left, amount) => {
    const said = (isClosed: boolean) => resultNotCarriedSv(ink2UnderlagCheck(ink2(left, { isClosed })))?.replace(/\u00a0/g, ' ')
    const differs = `Årets resultat är inte rätt fört till eget kapital: det skiljer ${amount}, så balansräkningen i deklarationen går inte ihop.`
    expect(said(false)).toBe(`${differs} Gör klart bokslutet, och skicka deklarationen sedan.`)
    // Closed already: the result was moved wrong, and there is no bokslut to finish.
    expect(said(true)).toBe(`${differs} Kontrollera bokslutet, och skicka deklarationen sedan.`)
  })

  it("stops an INK3 before the year's bokslut, and passes it after", () => {
    const open = ink3({ closedRows: tb(BEFORE_CLOSING), isClosed: false, hasLinkedClosingEntry: false })
    // The engine's own check adds the result and is content with the open year.
    expect(open.blockers).toEqual([])
    expect(resultNotCarriedSv(ink3UnderlagCheck(open))).toMatch(/det skiljer 18\s000,00\skr.*Gör klart bokslutet/)

    const closed = ink3({})
    expect(closed.blanketter).toEqual(['INK3R', 'INK3S'])
    expect(resultNotCarriedSv(ink3UnderlagCheck(closed))).toBeNull()
  })

  it('has no balance sheet to check when the förening files INK3SUF alone', () => {
    const suf = ink3({
      inputs: { allmannyttig: true, accountTreatments: { '3010': 'exempt', '5010': 'exempt' }, fieldOverrides: {} },
      closedRows: tb(BEFORE_CLOSING),
      isClosed: false,
      hasLinkedClosingEntry: false,
    })
    expect(suf.blanketter).toEqual(['INK3SUF'])
    expect(suf.resultNotInEquity).toBe(18_000)
    expect(resultNotCarriedSv(ink3UnderlagCheck(suf))).toBeNull()
  })
})

describe('the warnings asked about', () => {
  it("are the declaration's own, all but the one about the SRU file's postal address", () => {
    const address = sruSubmitterAddressProblem({ postalCode: null, city: 'Stockholm' })!
    const other = 'Konto 1110 visar byggnader eller mark.'
    expect(ink2UnderlagCheck(ink2(0, { warnings: [address, other], postalCode: null })).warnings).toEqual([other])
    expect(ink3UnderlagCheck(ink3({ isClosed: false })).warnings).toEqual([
      'Räkenskapsåret är inte stängt; underlaget kan tas fram, men siffrorna kan ändras om fler bokföringar görs.',
    ])
  })
})

describe('yearNotEndedSv', () => {
  it('stops a year until its last day has passed', () => {
    expect(yearNotEndedSv('2026-12-31', '2026-12-17')).toBe(
      'Räkenskapsåret slutar 2026-12-31. Deklarationen kan skickas till Skatteverket när året är slut.',
    )
    expect(yearNotEndedSv('2026-12-31', '2026-12-31')).not.toBeNull()
    expect(yearNotEndedSv('2026-12-31', '2027-01-01')).toBeNull()
  })
})

describe('openSendQuestions', () => {
  const warnings = ['Räkenskapsåret är inte stängt.', 'Konto 1110 visar byggnader eller mark.']

  it('asks nothing when there is nothing to ask', () => {
    expect(openSendQuestions({ filed: null, warnings: [] }, undefined)).toBeNull()
  })

  it('asks everything at once, and is answered by the same texts', () => {
    const asked = { filed: 'filed' as const, warnings }
    expect(openSendQuestions(asked, undefined)).toEqual(asked)
    expect(openSendQuestions(asked, { filed: 'filed', warnings: [] })).toEqual(asked)
    expect(openSendQuestions(asked, { filed: null, warnings })).toEqual(asked)
    expect(openSendQuestions(asked, asked)).toBeNull()
  })

  it('asks again for a warning that was never shown, and for another state at Skatteverket', () => {
    expect(openSendQuestions({ filed: null, warnings }, { filed: null, warnings: [warnings[0]] })).toEqual({ filed: null, warnings })
    expect(openSendQuestions({ filed: 'final_tax', warnings: [] }, { filed: 'filed', warnings: [] })).toEqual({ filed: 'final_tax', warnings: [] })
  })

  it('does not ask again when something confirmed has gone away', () => {
    expect(openSendQuestions({ filed: null, warnings: [warnings[0]] }, { filed: 'filed', warnings })).toBeNull()
  })
})

describe('filedQuestion', () => {
  const sighting = { statusDatum: '2027-05-04', checkedAt: '2027-05-05T06:00:00.000Z' }
  const before = (status: string | null, upToDate: boolean, filed = status === 'Deklaration inlämnad' ? sighting : null) => ({
    status: status === null ? null : { current: { raTom: '2026-12-31', deklarationstyp: 'INK2', status, statusDatum: null }, filed },
    upToDate,
  })

  it("reads Skatteverket's three statuses", () => {
    expect(filedQuestion(before('Deklaration inlämnad', true))).toBe('filed')
    expect(filedQuestion(before('Slutlig skatt fastställd', true))).toBe('final_tax')
    expect(filedQuestion(before('Deklaration utskickad', true))).toBeNull()
    expect(filedQuestion({ status: { current: null, filed: null }, upToDate: true })).toBeNull()
  })

  it('still asks about a return seen as filed when the status no longer shows it', () => {
    expect(filedQuestion(before('Deklaration utskickad', true, sighting))).toBe('filed')
    expect(filedQuestion(before('Slutlig skatt fastställd', true, sighting))).toBe('final_tax')
  })

  it('asks about a status that could not be read, unless an older one already says the year is filed', () => {
    expect(filedQuestion(before(null, false))).toBe('unread')
    expect(filedQuestion(before('Deklaration utskickad', false))).toBe('unread')
    expect(filedQuestion(before('Deklaration inlämnad', false))).toBe('filed')
    expect(filedQuestion(before('Slutlig skatt fastställd', false))).toBe('final_tax')
  })
})

/**
 * The K3 case's answer key and its reader on their own, without a database:
 * a judge that does not balance judges nothing.
 */
import { describe, expect, it } from 'vitest'
import { computeK3AnswerKey, expectedFacts } from './answer-key'
import { generateK3Company, K2_YEAR, K3_COMPANY, K3_YEARS } from './generate'
import { readFacts } from './ixbrl-facts'

const key = computeK3AnswerKey()

describe('the K3 case', () => {
  it('keeps every event in date order inside the company life', () => {
    const dates = generateK3Company().map((event) => event.date)
    expect(dates).toEqual([...dates].sort())
    expect(dates[0]).toBe(K3_COMPANY.firstDay)
    expect(dates.at(-1)! <= K3_COMPANY.lastDay).toBe(true)
  })

  it.each([K2_YEAR, ...K3_YEARS])('balances %i, in whole kronor', (year) => {
    const { balance, equity, totalAssets } = key[year]
    const claims = equity + balance.deferredTax + balance.longTermLoan + balance.payables + balance.currentTax + balance.shortTermLoan + balance.otherLiabilities
    expect(claims).toBeCloseTo(totalAssets, 2)
    for (const amount of Object.values(balance)) expect(Number.isInteger(amount)).toBe(true)
    expect(balance.cash).toBeGreaterThan(0)
  })

  it('opens each year on the equity the year before closed on', () => {
    for (const year of K3_YEARS) {
      const { changes, balance, equity } = key[year]
      expect(equity).toBe(key[year - 1].equity + changes.transition - changes.dividend + balance.result)
      // The stämma disposes of the result the year before closed on.
      expect(changes.previousResult).toBe(key[year - 1].balance.result)
    }
  })

  it('carries the transition, the fund and the deferred tax by hand', () => {
    // 125,000 kr of building the tax plan has written off and the books have not, at 20.6 %.
    expect(key[2024].changes.transition).toBe(-25_750)
    // 119,500 kr written down: two per cent of 5,975,000.
    expect(key[2024].notes.buildingsAndLand.yearsWriteDown).toBe(119_500)
    expect(key[2024].balance.deferredTax).toBe(21_733)
    expect(key[2025].balance.deferredTax).toBe(42_951)
    // The fund is what the own development is carried at.
    for (const year of K3_YEARS) expect(key[year].balance.developmentFund).toBe(key[year].balance.development)
  })

  it('expects figures for both years of each document', () => {
    for (const year of K3_YEARS) {
      const facts = Object.keys(expectedFacts(key, year))
      expect(facts).toContain(`AretsResultat ${year}`)
      expect(facts).toContain(`Tillgangar ${year - 1}-12-31`)
    }
  })
})

describe('readFacts', () => {
  it('reads a figure with its sign, its scale and the period it is for', () => {
    const document = [
      '<xbrli:context id="p"><xbrli:period><xbrli:startDate>2024-01-01</xbrli:startDate><xbrli:endDate>2024-12-31</xbrli:endDate></xbrli:period></xbrli:context>',
      '<xbrli:context id="b"><xbrli:period><xbrli:instant>2024-12-31</xbrli:instant></xbrli:period></xbrli:context>',
      '<ix:nonFraction contextRef="p" name="se-gen-base:FinansiellaPoster" scale="0" sign="-">1 250</ix:nonFraction>',
      '<ix:nonFraction contextRef="b" name="se-gen-base:Soliditet" scale="-2">35,5</ix:nonFraction>',
    ].join('')
    expect(Object.fromEntries(readFacts(document))).toEqual({ 'FinansiellaPoster 2024': [-1250], 'Soliditet 2024-12-31': [0.355] })
  })
})

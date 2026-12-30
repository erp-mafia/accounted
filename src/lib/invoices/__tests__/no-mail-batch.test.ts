/**
 * Which invoices of a batch are emailed to a domain that takes no mail: a
 * domain of one customer is said by invoice, one that every invoice goes to
 * (the company's own fixed copy) is said once.
 */
import { describe, expect, it } from 'vitest'
import { noMailInBatch } from '../no-mail-batch'

const noMail = new Set(['exmaple.se', 'arkviet.se', 'gammal.se'])
const email = (id: string, ...domains: string[]) => ({ id, name: `${id} Kund AB`, domains })

describe('noMailInBatch', () => {
  it('names the invoices with a domain that takes no mail, in the order of the batch', () => {
    const found = noMailInBatch([email('1', 'exmaple.se', 'kund.se'), email('2', 'kund.se'), email('3', 'arkviet.se', 'exmaple.se')], noMail)

    expect(found.all).toEqual([])
    expect(found.some).toEqual([
      { id: '1', name: '1 Kund AB', domains: ['exmaple.se'] },
      { id: '3', name: '3 Kund AB', domains: ['arkviet.se', 'exmaple.se'] },
    ])
  })

  it('says a domain every invoice goes to once, and still names the invoice with one of its own', () => {
    const found = noMailInBatch([email('1', 'kund.se', 'gammal.se'), email('2', 'exmaple.se', 'gammal.se')], noMail)

    expect(found.all).toEqual(['gammal.se'])
    expect(found.some).toEqual([{ id: '2', name: '2 Kund AB', domains: ['exmaple.se'] }])
  })

  it('names the only invoice of a batch', () => {
    expect(noMailInBatch([email('1', 'exmaple.se')], noMail)).toEqual({ all: [], some: [{ id: '1', name: '1 Kund AB', domains: ['exmaple.se'] }] })
  })

  it('finds nothing in an empty batch or while nothing is known', () => {
    expect(noMailInBatch([], noMail)).toEqual({ all: [], some: [] })
    expect(noMailInBatch([email('1', 'exmaple.se'), email('2', 'exmaple.se')], new Set())).toEqual({ all: [], some: [] })
  })
})

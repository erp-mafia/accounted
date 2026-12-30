import { describe, expect, it } from 'vitest'
import { defaultHemBlocks, HEM_BLOCK_IDS, hemBlockRows, moveHemBlock, shownHemBlocks, storedHemBlocks, toggleHemBlock, waitingHemBlocks } from '../blocks'

const COMPANY = '11111111-1111-4111-8111-111111111111'

describe('storedHemBlocks', () => {
  it('is the default until the person chooses for this company', () => {
    expect(storedHemBlocks(null, COMPANY)).toEqual(defaultHemBlocks())
    expect(storedHemBlocks({ hem_blocks: { other: { order: ['vat'], on: ['vat'] } } }, COMPANY)).toEqual(defaultHemBlocks())
    expect(shownHemBlocks(defaultHemBlocks())).toEqual(['month', 'bank', 'result', 'deadlines', 'tax_account'])
  })

  it('keeps an empty choice: a person may show nothing', () => {
    expect(shownHemBlocks(storedHemBlocks({ hem_blocks: { [COMPANY]: { order: [...HEM_BLOCK_IDS], on: [] } } }, COMPANY))).toEqual([])
  })

  it('leaves out a block this build does not know and puts a new one last, off', () => {
    const choice = storedHemBlocks({ hem_blocks: { [COMPANY]: { order: ['costs', 'gone', 'bank', 'bank'], on: ['bank', 'gone'] } } }, COMPANY)
    expect(choice.order.slice(0, 2)).toEqual(['costs', 'bank'])
    expect([...choice.order].sort()).toEqual([...HEM_BLOCK_IDS].sort())
    expect(choice.on).toEqual(['bank'])
  })
})

describe('changing the choice', () => {
  it('switches a block off and on again without moving it', () => {
    const off = toggleHemBlock(defaultHemBlocks(), 'result')
    expect(shownHemBlocks(off)).toEqual(['month', 'bank', 'deadlines', 'tax_account'])
    expect(shownHemBlocks(toggleHemBlock(off, 'result'))).toEqual(['month', 'bank', 'result', 'deadlines', 'tax_account'])
  })

  it('moves a block one step and stops at either end', () => {
    const choice = defaultHemBlocks()
    expect(moveHemBlock(choice, 'result', -1).order.slice(0, 3)).toEqual(['month', 'result', 'bank'])
    expect(moveHemBlock(choice, 'month', -1)).toBe(choice)
    expect(moveHemBlock(choice, HEM_BLOCK_IDS[HEM_BLOCK_IDS.length - 1], 1)).toBe(choice)
  })
})

describe('hemBlockRows', () => {
  const widths = (ids: Parameters<typeof hemBlockRows>[0]) => hemBlockRows(ids).map((row) => (row.full ? 'full' : 'half'))

  it('puts two half blocks side by side', () => {
    expect(widths(['month', 'bank', 'result', 'deadlines', 'tax_account'])).toEqual(['full', 'full', 'full', 'half', 'half'])
  })

  it('gives a half block without a neighbour the whole row', () => {
    expect(widths(['deadlines', 'bank', 'tax_account', 'vat', 'payables'])).toEqual(['full', 'full', 'half', 'half', 'full'])
    expect(widths(['deadlines'])).toEqual(['full'])
    expect(widths([])).toEqual([])
  })
})

describe('waitingHemBlocks', () => {
  it('holds back the blocks nothing fills yet, and none that has something to show', () => {
    expect(waitingHemBlocks({ bank: false, books: false, skatteverket: false })).toEqual(['month', 'bank', 'result', 'tax_account'])
    expect(waitingHemBlocks({ bank: true, books: false, skatteverket: false })).toEqual(['result', 'tax_account'])
    // Imported books hold the bank account's money too.
    expect(waitingHemBlocks({ bank: false, books: true, skatteverket: false })).toEqual(['tax_account'])
    expect(waitingHemBlocks({ bank: true, books: true, skatteverket: true })).toEqual([])
  })
})

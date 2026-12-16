import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { POPULAR_BANKS } from '../popular-banks'

describe('POPULAR_BANKS', () => {
  it('names each bank as the bank list does, most connected first, with a logo file under public/', () => {
    expect(POPULAR_BANKS.map((bank) => [bank.bic, bank.name])).toEqual([
      ['ESSESESS', 'SEB'],
      ['HANDSESS', 'Handelsbanken'],
      ['LUNADK2B', 'Lunar'],
      ['SWEDSESS', 'Swedbank'],
      ['NDEASESS', 'Nordea'],
    ])
    for (const bank of POPULAR_BANKS) {
      expect(bank.bic, bank.name).toMatch(/^[A-Z0-9]{8}([A-Z0-9]{3})?$/)
      expect(existsSync(join(process.cwd(), 'public', bank.logo)), bank.logo).toBe(true)
      expect(bank.height).toBeGreaterThan(0)
    }
  })
})

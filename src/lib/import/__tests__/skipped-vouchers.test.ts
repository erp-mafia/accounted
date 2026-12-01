import { describe, it, expect } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { skippedVouchersAdjusted, skippedVouchersSentence } from '../skipped-vouchers'
import type { ImportResultDetails } from '../types'

const ADJUSTMENT_CLAIM = /justerats/

function details(
  skipped: Partial<NonNullable<ImportResultDetails['skippedVouchers']>>,
  migrationAdjustment?: ImportResultDetails['migrationAdjustment'],
): ImportResultDetails {
  const counts = { empty: 0, unbalanced: 0, singleLine: 0, unmapped: 0, ...skipped }
  return {
    skippedVouchers: {
      ...counts,
      total: counts.empty + counts.unbalanced + counts.singleLine + counts.unmapped,
    },
    migrationAdjustment,
    retriedBatches: 0,
    failedBatches: 0,
  }
}

describe('skippedVouchersSentence', () => {
  it('says nothing when no voucher was skipped', () => {
    expect(skippedVouchersSentence(details({}))).toBeNull()
    expect(skippedVouchersSentence(undefined)).toBeNull()
  })

  it('claims no adjustment for an empty voucher, which no adjustment covers', () => {
    // The job result of a file whose only skipped voucher had no lines: the
    // worker records the adjustment as not created.
    const sentence = skippedVouchersSentence(
      details({ empty: 1 }, { created: false, accountsAdjusted: 0 }),
    )
    expect(sentence).toBe('1 verifikationer hoppades över (1 tomma).')
    expect(sentence).not.toMatch(ADJUSTMENT_CLAIM)
  })

  it('claims no adjustment when skipped vouchers left none (no #UB/#RES, or no difference)', () => {
    const sentence = skippedVouchersSentence(
      details({ unbalanced: 2 }, { created: false, accountsAdjusted: 0 }),
    )
    expect(sentence).toBe('2 verifikationer hoppades över (2 obalanserade).')
  })

  it('claims no adjustment on a result recorded without the adjustment field', () => {
    expect(skippedVouchersSentence(details({ unbalanced: 1 }))).not.toMatch(ADJUSTMENT_CLAIM)
  })

  it('says balances were adjusted when the adjustment voucher was booked', () => {
    const sentence = skippedVouchersSentence(
      details(
        { unbalanced: 1, unmapped: 2, unmappedAccounts: [{ account: '9999', vouchers: 2 }] },
        { created: true, accountsAdjusted: 3 },
      ),
    )
    expect(sentence).toBe(
      '3 verifikationer hoppades över (1 obalanserade, 2 med ej kopplade konton (konto 9999: 2)): saldon har justerats automatiskt via omföringsverifikation.',
    )
  })
})

describe('skippedVouchersAdjusted', () => {
  it('is true only when the adjustment voucher was booked', () => {
    expect(skippedVouchersAdjusted(details({ unbalanced: 1 }, { created: true, accountsAdjusted: 1 }))).toBe(true)
    expect(skippedVouchersAdjusted(details({ empty: 1 }, { created: false, accountsAdjusted: 0 }))).toBe(false)
    expect(skippedVouchersAdjusted(details({ unbalanced: 1 }))).toBe(false)
    expect(skippedVouchersAdjusted(undefined)).toBe(false)
  })

  it('the import result step says it in its own line, and no per-kind line claims it', () => {
    for (const [catalog, claim] of [
      [sv, /justera/i],
      [en, /adjusted/i],
    ] as const) {
      const lines = catalog.import.sie_result
      expect(lines.skipped_adjusted).toMatch(claim)
      for (const key of ['skipped_empty', 'skipped_unbalanced', 'skipped_single_line', 'skipped_unmapped'] as const) {
        expect(lines[key]).not.toMatch(claim)
      }
    }
  })
})

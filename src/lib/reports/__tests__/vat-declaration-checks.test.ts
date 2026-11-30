import { describe, it, expect } from 'vitest'
import type { VatDeclarationRutor } from '@/types'
import { passedVatDeclarationChecks, runVatDeclarationChecks } from '../vat-declaration-checks'
import { isFilingBlocked } from '../vat-filing-gate'

const emptyRutor: VatDeclarationRutor = {
  ruta05: 0, ruta06: 0, ruta07: 0, ruta08: 0,
  ruta10: 0, ruta11: 0, ruta12: 0,
  ruta20: 0, ruta21: 0, ruta22: 0, ruta23: 0, ruta24: 0,
  ruta30: 0, ruta31: 0, ruta32: 0,
  ruta35: 0, ruta36: 0, ruta37: 0, ruta38: 0,
  ruta39: 0, ruta40: 0, ruta41: 0, ruta42: 0,
  ruta48: 0, ruta49: 0,
  ruta50: 0, ruta60: 0, ruta61: 0, ruta62: 0,
}

describe('runVatDeclarationChecks', () => {
  it('returns empty findings for a balanced sales-only declaration', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta05: 100000,
      ruta10: 25000,
      ruta49: 25000,
    }
    expect(runVatDeclarationChecks(rutor)).toEqual([])
  })

  it('returns empty findings for a balanced declaration with RC basis + output VAT', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta21: 10000, // EU services basis
      ruta30: 2500,  // RC output VAT
      ruta48: 2500,  // matching input VAT
      ruta49: 0,
    }
    expect(runVatDeclarationChecks(rutor)).toEqual([])
  })

  // FK004 mirror: SKV's primary rejection signal we want to catch locally.
  it('flags ERROR when ruta 30-32 populated but ruta 20-24 is empty', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta05: 78852,
      ruta10: 19713,
      ruta30: 2500,
      ruta48: 2500,
      ruta49: 19713,
    }
    const findings = runVatDeclarationChecks(rutor)
    const fk004 = findings.find((f) => f.code === 'RC_BASIS_MISSING')
    expect(fk004).toBeDefined()
    expect(fk004?.status).toBe('ERROR')
    expect(fk004?.message).toMatch(/ruta 30-32/)
    expect(fk004?.message).toMatch(/ruta 20-24/)
  })

  // Regression (2026-07-24): the check compared presence, not proportion, so
  // correcting ONE voucher out of ~39 cleared the error while ~51 tkr of
  // basis was still missing and the declaration claimed to be ready.
  it('flags ERROR when RC basis is only partially reported', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta21: 2109.16,   // one corrected voucher
      ruta30: 13446.18,  // fiktiv moms for ~39 vouchers → expects ~53 785 kr basis
      ruta48: 13446.18,
      ruta49: 0,
    }
    const finding = runVatDeclarationChecks(rutor).find((f) => f.code === 'RC_BASIS_MISSING')
    expect(finding?.status).toBe('ERROR')
    expect(finding?.message).toMatch(/saknas/)
  })

  it('does not flag RC basis inside the per-voucher rounding tolerance', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta21: 9990, // expected 10000, tolerance max(1, 0.5%) = 50
      ruta30: 2500,
      ruta48: 2500,
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'RC_BASIS_MISSING')).toBeUndefined()
    expect(findings.find((f) => f.code === 'RC_OUTPUT_MISSING')).toBeUndefined()
  })

  it('flags ERROR when a whole voucher of basis is missing beyond the tolerance', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta21: 9000, // expected 10000: one ~1000 kr voucher missing
      ruta30: 2500,
      ruta48: 2500,
      ruta49: 0,
    }
    expect(
      runVatDeclarationChecks(rutor).find((f) => f.code === 'RC_BASIS_MISSING')?.status,
    ).toBe('ERROR')
  })

  it('flags ERROR when basis exceeds what the output VAT accounts for', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta21: 60000, // expected only 10000 from ruta30: fiktiv moms missing
      ruta30: 2500,
      ruta48: 2500,
      ruta49: 0,
    }
    expect(
      runVatDeclarationChecks(rutor).find((f) => f.code === 'RC_OUTPUT_MISSING')?.status,
    ).toBe('ERROR')
  })

  it('flags ERROR when basis is present but no output RC VAT', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta21: 10000,
      ruta48: 2500,
      ruta49: -2500,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'RC_OUTPUT_MISSING')?.status).toBe('ERROR')
  })

  it('warns when input VAT is materially smaller than RC output VAT', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta21: 10000,
      ruta30: 2500,
      ruta48: 100, // Calculated input VAT missing: should be ~2500
      ruta49: 2400,
    }
    const findings = runVatDeclarationChecks(rutor)
    const mismatch = findings.find((f) => f.code === 'RC_INPUT_VAT_MISMATCH')
    expect(mismatch?.status).toBe('WARNING')
  })

  // The finding this pair of tests exists for: ruta 48 aggregates 2641 + 2642 +
  // 2645 + 2646 + 2647 + 2649, so ordinary debiterad ingående moms masked a
  // completely missing RC input. 50 000 kr of RC output with nothing on 2645,
  // next to 60 000 kr of ordinary 2641, left ruta 48 (60 000) above the RC
  // output (50 000) and the aggregate comparison silent, while the company paid
  // in 50 000 kr it was entitled to deduct.
  describe('RC_INPUT_VAT_MISMATCH against the RC input accounts', () => {
    const rcTotals = (accounts: Record<string, number>) =>
      new Map(Object.entries(accounts).map(([acc, debit]) => [acc, { debit, credit: 0 }]))

    it('warns when RC output has no 2645/2647 behind it even though ruta 48 is larger', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta21: 200000, // 50 000 / 0.25: basis correctly booked, so no FK004
        ruta30: 50000,  // fiktiv utgående moms
        ruta48: 60000,  // ordinary 2641 only: no RC input at all
        ruta49: -10000,
      }
      const totals = rcTotals({ '2641': 60000 })

      // Aggregate-only comparison: silent, which is the bug.
      expect(
        runVatDeclarationChecks(rutor).find((f) => f.code === 'RC_INPUT_VAT_MISMATCH'),
      ).toBeUndefined()

      const finding = runVatDeclarationChecks(rutor, totals)
        .find((f) => f.code === 'RC_INPUT_VAT_MISMATCH')
      expect(finding?.status).toBe('WARNING')
      // \s, not a literal space: sv-SE groups thousands with a no-break space.
      expect(finding?.message).toMatch(/50\s000 kr/)
      expect(finding?.message).toMatch(/saknas/)
    })

    it('does not warn for a correct RC declaration where 2645 mirrors the output', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta21: 200000,
        ruta30: 50000,
        ruta48: 110000, // 60 000 ordinary 2641 + 50 000 RC input
        ruta49: -60000,
      }
      const totals = rcTotals({ '2641': 60000, '2645': 50000 })
      expect(
        runVatDeclarationChecks(rutor, totals).find((f) => f.code === 'RC_INPUT_VAT_MISMATCH'),
      ).toBeUndefined()
    })

    it('accepts 2647 (domestic reverse charge) as the mirror', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta24: 200000, // domestic RC services, ML 16 kap
        ruta30: 50000,
        ruta48: 50000,
        ruta49: 0,
      }
      expect(
        runVatDeclarationChecks(rutor, rcTotals({ '2647': 50000 }))
          .find((f) => f.code === 'RC_INPUT_VAT_MISMATCH'),
      ).toBeUndefined()
    })

    it('warns on a partial RC input shortfall the aggregate cannot see', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta21: 200000,
        ruta30: 50000,
        ruta48: 80000, // 60 000 ordinary + only 20 000 of the 50 000 RC input
        ruta49: -30000,
      }
      const totals = rcTotals({ '2641': 60000, '2645': 20000 })
      expect(
        runVatDeclarationChecks(rutor).find((f) => f.code === 'RC_INPUT_VAT_MISMATCH'),
      ).toBeUndefined()
      const finding = runVatDeclarationChecks(rutor, totals)
        .find((f) => f.code === 'RC_INPUT_VAT_MISMATCH')
      expect(finding?.status).toBe('WARNING')
      expect(finding?.message).toMatch(/30\s000 kr saknas/)
    })

    it('leaves a declaration with no reverse charge at all untouched', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta05: 400000,
        ruta10: 100000,
        ruta48: 60000, // ordinary input VAT only, no rutor 30-32
        ruta49: 40000,
      }
      const totals = rcTotals({ '2641': 60000 })
      expect(runVatDeclarationChecks(rutor, totals)).toEqual([])
      expect(runVatDeclarationChecks(rutor)).toEqual([])
    })

    // 2649 carries the deductible portion of shared costs in general, not RC
    // input; counting it would put the masking back.
    it('does not count 2649 (blandad verksamhet) as reverse-charge input', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta21: 200000,
        ruta30: 50000,
        ruta48: 50000,
        ruta49: 0,
      }
      expect(
        runVatDeclarationChecks(rutor, rcTotals({ '2649': 50000 }))
          .find((f) => f.code === 'RC_INPUT_VAT_MISMATCH')?.status,
      ).toBe('WARNING')
    })

    // A credit on 2645 (e.g. a storno of the fiktiv-moms pair) must reduce the
    // RC input, not be ignored: the debit balance is what ruta 48 receives.
    it('nets credits on the RC input accounts against their debits', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta21: 200000,
        ruta30: 50000,
        ruta48: 20000,
        ruta49: 30000,
      }
      const totals = new Map([['2645', { debit: 50000, credit: 30000 }]])
      const finding = runVatDeclarationChecks(rutor, totals)
        .find((f) => f.code === 'RC_INPUT_VAT_MISMATCH')
      expect(finding?.status).toBe('WARNING')
      expect(finding?.message).toMatch(/30\s000 kr saknas/)
    })
  })

  // FK009 detection: if our calculator and SKV's recomputed sum disagree
  // we flag locally so we never submit a drift.
  it('flags ERROR when ruta49 drifts from the canonical formula', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta10: 100,
      ruta48: 20,
      ruta49: 99, // wrong: should be 80
    }
    const findings = runVatDeclarationChecks(rutor)
    const drift = findings.find((f) => f.code === 'SUMMA_MOMS_DRIFT')
    expect(drift?.status).toBe('ERROR')
  })

  it('ignores fractional-öre drift (≤ 0.5 SEK)', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta10: 100.30,
      ruta48: 20.10,
      ruta49: 80.20, // canonical formula exactly, only fractional öre
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'SUMMA_MOMS_DRIFT')).toBeUndefined()
  })

  // SKV §4.1.1.4 rule 1: taxable sales base without output VAT.
  it('flags ERROR when taxable sales (ruta 05) booked without output VAT', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta05: 10000,
      // ruta 10/11/12 all zero: SKV rule 1 violation
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    const finding = findings.find((f) => f.code === 'TAXABLE_SALES_WITHOUT_OUTPUT')
    expect(finding?.status).toBe('ERROR')
    expect(finding?.message).toMatch(/försäljning/)
    expect(finding?.message).toMatch(/utgående moms/)
  })

  it('flags ERROR for ruta 06 (uttag) without output VAT', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta06: 5000,
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'TAXABLE_SALES_WITHOUT_OUTPUT')?.status).toBe('ERROR')
  })

  it('does not flag taxable sales without output VAT when output VAT is present', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta05: 10000,
      ruta10: 2500,
      ruta49: 2500,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'TAXABLE_SALES_WITHOUT_OUTPUT')).toBeUndefined()
    expect(findings.find((f) => f.code === 'SALES_OUTPUT_VAT_SHORTFALL')).toBeUndefined()
  })

  // Regression (2026-07-27): the binary sales check cleared as soon as ANY
  // output VAT existed, so 2 000 kr of missing utgående moms on a 400 000 kr
  // base rendered "Inga fel hittades" with Skicka enabled. The proportional
  // form warns (never blocks: periodisering legitimately drifts this way).
  describe('SALES_OUTPUT_VAT_SHORTFALL (proportional, warning tier)', () => {
    it('warns when the sales base implies more output VAT than declared', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta05: 400000,
        ruta10: 98000, // 100 000 kr expected at 25%: 2 000 kr moms missing
        ruta49: 98000,
      }
      const findings = runVatDeclarationChecks(rutor)
      const finding = findings.find((f) => f.code === 'SALES_OUTPUT_VAT_SHORTFALL')
      expect(finding?.status).toBe('WARNING')
      expect(finding?.message).toMatch(/saknar/)
      expect(finding?.message).toMatch(/periodisering/)
      // Never a filing blocker: no ERROR may fire on this declaration, so
      // isFilingBlocked (ERROR-only) keeps Skicka enabled while the banner
      // stops claiming "Inga fel hittades".
      expect(findings.find((f) => f.code === 'TAXABLE_SALES_WITHOUT_OUTPUT')).toBeUndefined()
      expect(findings.every((f) => f.status === 'WARNING')).toBe(true)
    })

    it('stays green for an exact mixed-rate declaration', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta05: 170000, // 100 000 @25% + 50 000 @12% + 20 000 @6%
        ruta10: 25000,
        ruta11: 6000,
        ruta12: 1200,
        ruta49: 32200,
      }
      expect(runVatDeclarationChecks(rutor)).toEqual([])
    })

    it('absorbs drift inside the 0.5% tolerance', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta05: 100040, // implied base 100 000, tolerance 500
        ruta10: 25000,
        ruta49: 25000,
      }
      expect(
        runVatDeclarationChecks(rutor).find((f) => f.code === 'SALES_OUTPUT_VAT_SHORTFALL'),
      ).toBeUndefined()
    })

    it('warns just outside the 0.5% tolerance', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta05: 100600, // implied base 100 000, tolerance 500
        ruta10: 25000,
        ruta49: 25000,
      }
      expect(
        runVatDeclarationChecks(rutor).find((f) => f.code === 'SALES_OUTPUT_VAT_SHORTFALL')?.status,
      ).toBe('WARNING')
    })

    it('applies the 1 kr tolerance floor at a small base', () => {
      const inside: VatDeclarationRutor = {
        ...emptyRutor,
        ruta05: 100.8, // implied 100, floor tolerance 1 kr
        ruta10: 25,
        ruta49: 25,
      }
      expect(
        runVatDeclarationChecks(inside).find((f) => f.code === 'SALES_OUTPUT_VAT_SHORTFALL'),
      ).toBeUndefined()

      const outside: VatDeclarationRutor = {
        ...emptyRutor,
        ruta05: 104,
        ruta10: 25,
        ruta49: 25,
      }
      expect(
        runVatDeclarationChecks(outside).find((f) => f.code === 'SALES_OUTPUT_VAT_SHORTFALL')?.status,
      ).toBe('WARNING')
    })

    it('does not fire when output VAT is absent entirely (binary ERROR owns that case)', () => {
      const rutor: VatDeclarationRutor = {
        ...emptyRutor,
        ruta05: 10000,
        ruta49: 0,
      }
      const findings = runVatDeclarationChecks(rutor)
      expect(findings.find((f) => f.code === 'TAXABLE_SALES_WITHOUT_OUTPUT')?.status).toBe('ERROR')
      expect(findings.find((f) => f.code === 'SALES_OUTPUT_VAT_SHORTFALL')).toBeUndefined()
    })
  })

  // Mirror: output VAT without taxable sales base.
  it('flags ERROR when output VAT booked without taxable sales base', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      // No ruta 05/06/07/08
      ruta10: 2500,
      ruta49: 2500,
    }
    const findings = runVatDeclarationChecks(rutor)
    const finding = findings.find((f) => f.code === 'OUTPUT_VAT_WITHOUT_SALES_BASE')
    expect(finding?.status).toBe('ERROR')
    expect(finding?.message).toContain('momspliktiga intäktskonton')
    expect(finding?.message).toContain('Standard moms')
    expect(finding?.message).not.toContain('3001/3002/3003')
  })

  // SKV §4.1.1.4 rule 5: import base without import output VAT.
  it('flags ERROR when import base (ruta 50) without import output VAT', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 10000,
      // ruta 60/61/62 all zero
      ruta48: 0,
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT')?.status).toBe('ERROR')
  })

  // SKV §4.1.1.4 rule 6: import output VAT without import base.
  it('flags ERROR when import output VAT (ruta 60) without ruta 50', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta60: 2500,
      ruta48: 2500,
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'IMPORT_OUTPUT_WITHOUT_BASE')?.status).toBe('ERROR')
  })

  it('does not flag import checks when both base and output VAT are present', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 10000,
      ruta60: 2500,
      ruta48: 2500,
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT')).toBeUndefined()
    expect(findings.find((f) => f.code === 'IMPORT_OUTPUT_WITHOUT_BASE')).toBeUndefined()
  })

  it('does not flag import checks for a mixed-rate import declaration', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 170000, // 100 000 @ 25% + 50 000 @ 12% + 20 000 @ 6%
      ruta60: 25000,
      ruta61: 6000,
      ruta62: 1200,
      ruta48: 32200,
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT')).toBeUndefined()
    expect(findings.find((f) => f.code === 'IMPORT_OUTPUT_WITHOUT_BASE')).toBeUndefined()
  })

  // The binary presence test passed this: SOME import output VAT existed, so
  // 100 000 kr of tullvärdesunderlag went out without its 25 000 kr importmoms.
  it('flags ERROR when only part of the import base carries output VAT', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 500000, // declared base
      ruta60: 100000, // only accounts for 400 000 kr of it
      ruta48: 100000,
      ruta49: 0,
    }
    const finding = runVatDeclarationChecks(rutor)
      .find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT')
    expect(finding?.status).toBe('ERROR')
    expect(finding?.message).toMatch(/saknar utgående moms/)
  })

  // Mirror shape, also passed by the old binary test: ruta 50 was non-zero.
  it('flags ERROR when the import base is only partially reported', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 400000,
      ruta60: 125000, // implies a 500 000 kr base: 100 000 kr missing
      ruta48: 125000,
      ruta49: 0,
    }
    const finding = runVatDeclarationChecks(rutor)
      .find((f) => f.code === 'IMPORT_OUTPUT_WITHOUT_BASE')
    expect(finding?.status).toBe('ERROR')
    expect(finding?.message).toMatch(/saknas/)
  })

  // Tolerance boundary: max(1, 0.5% of the implied base) = 2 500 kr at 500 000.
  it('does not flag import base inside the per-voucher rounding tolerance', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 497501, // 2 499 kr short of the implied 500 000
      ruta60: 125000,
      ruta48: 125000,
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'IMPORT_OUTPUT_WITHOUT_BASE')).toBeUndefined()
    expect(findings.find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT')).toBeUndefined()
  })

  it('flags ERROR just outside the import tolerance', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 497000, // 3 000 kr short: beyond the 2 500 kr tolerance
      ruta60: 125000,
      ruta48: 125000,
      ruta49: 0,
    }
    expect(
      runVatDeclarationChecks(rutor).find((f) => f.code === 'IMPORT_OUTPUT_WITHOUT_BASE')?.status,
    ).toBe('ERROR')
  })

  it('does not flag an import base excess inside the tolerance', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 502499, // 2 499 kr above the implied 500 000
      ruta60: 125000,
      ruta48: 125000,
      ruta49: 0,
    }
    expect(
      runVatDeclarationChecks(rutor).find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT'),
    ).toBeUndefined()
  })

  it('flags ERROR just outside the import base excess tolerance', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 503000, // 3 000 kr above the implied 500 000: beyond the 2 500 kr tolerance
      ruta60: 125000,
      ruta48: 125000,
      ruta49: 0,
    }
    expect(
      runVatDeclarationChecks(rutor).find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT')?.status,
    ).toBe('ERROR')
  })

  // crm#1348: an earlier period's import moved off 4545 to a cost account in a
  // later period, its importmoms left where it was. Ruta 50 goes negative with
  // rutor 60-62 empty; the proportional rule only saw positive bases, so the
  // period read as clean while Skatteverket refused it (FK005 tests presence).
  it('flags ERROR for a negative import base with rutor 60-62 empty (FK005)', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta21: 4000,
      ruta30: 1000,
      ruta48: 1500,
      ruta49: -500,
      ruta50: -1200.5,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.map((f) => f.code)).toEqual(['IMPORT_BASE_WITHOUT_OUTPUT'])
    const finding = findings[0]
    expect(finding.status).toBe('ERROR')
    expect(finding.message).toMatch(/1[\s ]?200 kr/)
    expect(finding.message).toContain('FK005')
    expect(finding.message).toContain('storno')
    expect(isFilingBlocked(findings)).toBe(true)
  })

  it('flags ERROR for negative importmoms with ruta 50 empty (FK006)', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta60: -250,
      ruta48: -250,
      ruta49: 0,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.map((f) => f.code)).toEqual(['IMPORT_OUTPUT_WITHOUT_BASE'])
    expect(findings[0].status).toBe('ERROR')
    expect(findings[0].message).toContain('FK006')
  })

  it('does not flag an import credited in full, base and importmoms together', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: -1000,
      ruta60: -250,
      ruta48: -250,
      ruta49: 0,
    }
    expect(runVatDeclarationChecks(rutor)).toEqual([])
  })

  // Presence is per ruta, as Skatteverket reads it: two rutor that net to zero
  // are still two amounts in 60-62.
  it('flags importmoms rutor that net to zero when ruta 50 is empty', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta60: 100, ruta61: -100 }
    expect(
      runVatDeclarationChecks(rutor).find((f) => f.code === 'IMPORT_OUTPUT_WITHOUT_BASE')?.status,
    ).toBe('ERROR')
  })

  // Presence is read on whole kronor as filed: öre alone file as 0, so
  // Skatteverket sees no amount and neither does the check.
  it('does not flag an öre-only ruta 50 without importmoms', () => {
    for (const ruta50 of [0.8, -0.8]) {
      expect(runVatDeclarationChecks({ ...emptyRutor, ruta50 })).toEqual([])
    }
  })

  // A 1 kr base sits exactly on the proportional rule's 1 kr floor, so only the
  // presence rule sees it; Skatteverket files it as 1 and refuses (FK005).
  it('flags a whole-krona import base the tolerance floor would absorb', () => {
    const finding = runVatDeclarationChecks({ ...emptyRutor, ruta50: 1 })
      .find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT')
    expect(finding?.status).toBe('ERROR')
    expect(finding?.message).toContain('2615/2625/2635')
  })

  // At a small import base the tolerance is the 1 kr floor, not 0.5% (which
  // would be 0.50 kr on a 100 kr base). Every other import case above has a
  // basis large enough that the percentage branch wins, so the floor branch of
  // Math.max would otherwise go untested.
  it('applies the 1 kr tolerance floor at a small import base', () => {
    const withinFloor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta50: 100.5, // 0.50 kr over the implied 100 kr: inside the 1 kr floor
      ruta60: 25,
      ruta48: 25,
      ruta49: 0,
    }
    expect(
      runVatDeclarationChecks(withinFloor).find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT'),
    ).toBeUndefined()

    const outsideFloor: VatDeclarationRutor = { ...withinFloor, ruta50: 102 }
    expect(
      runVatDeclarationChecks(outsideFloor).find((f) => f.code === 'IMPORT_BASE_WITHOUT_OUTPUT')
        ?.status,
    ).toBe('ERROR')
  })

  // The sales pair stays binary on purpose: ruta 07 has no source account in
  // ACCOUNT_RUTA and ruta 08 only 3913, while their output VAT (2613/2616
  // etc.) still feeds ruta 10, and periodiserade invoice lines credit 29xx
  // with the moms left on 2611. A proportional check would block filing on
  // correct declarations.
  it('does not flag the sales pair when output VAT exceeds what ruta 05-08 implies', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta05: 100000,
      ruta10: 125000, // e.g. VMB (2616) or frivillig uthyrning (2613) on top
      ruta48: 0,
      ruta49: 125000,
    }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.find((f) => f.code === 'TAXABLE_SALES_WITHOUT_OUTPUT')).toBeUndefined()
    expect(findings.find((f) => f.code === 'OUTPUT_VAT_WITHOUT_SALES_BASE')).toBeUndefined()
    // The proportional warning checks the OPPOSITE direction only: excess
    // output (VMB, uthyrning, overrides) must never trigger it either.
    expect(findings.find((f) => f.code === 'SALES_OUTPUT_VAT_SHORTFALL')).toBeUndefined()
  })

  // Multiple findings should surface together so the user sees the whole picture.
  it('reports multiple distinct findings for a deeply broken declaration', () => {
    const rutor: VatDeclarationRutor = {
      ...emptyRutor,
      ruta05: 10000,    // taxable sales but no output VAT
      ruta30: 2500,     // RC output but no RC basis
      ruta50: 5000,     // import base but no import output
      ruta48: 0,
      ruta49: 2500,
    }
    const findings = runVatDeclarationChecks(rutor)
    const codes = findings.map((f) => f.code).sort()
    expect(codes).toContain('TAXABLE_SALES_WITHOUT_OUTPUT')
    expect(codes).toContain('RC_BASIS_MISSING')
    expect(codes).toContain('IMPORT_BASE_WITHOUT_OUTPUT')
  })
})

// #83: Skatteverket's FK001-FK004 test presence ("om belopp anges", any filed
// whole-krona amount, negative included), the same as FK005/FK006 (crm#1348).
// The proportional and binary checks only see a positive side, so a credit
// that moved one half of a sale or a reverse-charge purchase read as clean.
describe('FK001-FK004 presence (#83)', () => {
  // The messages format kronor as sv-SE does (minus sign, no-break space).
  const kr = (amount: number) => `${amount.toLocaleString('sv-SE')} kr`

  it('flags ERROR for a negative sales base with rutor 10-12 empty (FK001)', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta05: -2000.4 }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.map((f) => f.code)).toEqual(['TAXABLE_SALES_WITHOUT_OUTPUT'])
    const [finding] = findings
    expect(finding.status).toBe('ERROR')
    expect(finding.message).toContain('FK001')
    expect(finding.message).toContain(`ruta 05 ${kr(-2000)}`)
    expect(finding.message).toContain('kreditfaktura')
    expect(finding.detail).toContain('4.1.1.5')
    expect(isFilingBlocked(findings)).toBe(true)
  })

  it('flags ERROR for negative output VAT with rutor 05-08 empty (FK002)', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta10: -500, ruta49: -500 }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.map((f) => f.code)).toEqual(['OUTPUT_VAT_WITHOUT_SALES_BASE'])
    expect(findings[0].status).toBe('ERROR')
    expect(findings[0].message).toContain('FK002')
    expect(findings[0].message).toContain(`ruta 10 ${kr(-500)}`)
  })

  it('flags ERROR for a negative reverse-charge basis with rutor 30-32 empty (FK003)', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta21: -4000 }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.map((f) => f.code)).toEqual(['RC_OUTPUT_MISSING'])
    expect(findings[0].status).toBe('ERROR')
    expect(findings[0].message).toContain('FK003')
    expect(findings[0].message).toContain('storno')
    expect(isFilingBlocked(findings)).toBe(true)
  })

  it('flags ERROR for negative fiktiv moms with rutor 20-24 empty (FK004)', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta30: -1000, ruta48: -1000, ruta49: 0 }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.map((f) => f.code)).toEqual(['RC_BASIS_MISSING'])
    expect(findings[0].status).toBe('ERROR')
    expect(findings[0].message).toContain('FK004')
    expect(findings[0].message).toContain(`ruta 30 ${kr(-1000)}`)
  })

  it('does not flag a sale or a reverse-charge purchase credited in full, both halves together', () => {
    expect(runVatDeclarationChecks({ ...emptyRutor, ruta05: -1000, ruta10: -250, ruta49: -250 })).toEqual([])
    expect(runVatDeclarationChecks({
      ...emptyRutor, ruta21: -4000, ruta30: -1000, ruta48: -1000, ruta49: 0,
    })).toEqual([])
  })

  // Presence is per ruta: two rutor of one side that net to zero still file
  // two amounts, while the proportional rule sees a zero sum.
  it('flags fiktiv moms rutor that net to zero when rutor 20-24 are empty', () => {
    const findings = runVatDeclarationChecks({ ...emptyRutor, ruta30: 120, ruta31: -120 })
    const finding = findings.find((f) => f.code === 'RC_BASIS_MISSING')
    expect(finding?.status).toBe('ERROR')
    expect(finding?.message).toContain('FK004')
    expect(finding?.message).toContain(`ruta 30 ${kr(120)}, ruta 31 ${kr(-120)}`)
  })

  // A counterpart of öre only files as 0 kr, so Skatteverket sees no amount:
  // 4 kr of sales with 0.90 kr of moms is refused (FK001), while the binary
  // check reads the 0.90 as output VAT and the proportional one stays inside
  // its 1 kr tolerance.
  it('flags a whole-krona sales base whose output VAT is öre only (FK001)', () => {
    const findings = runVatDeclarationChecks({ ...emptyRutor, ruta05: 4, ruta10: 0.9, ruta49: 0.9 })
    expect(findings.map((f) => f.code)).toEqual(['TAXABLE_SALES_WITHOUT_OUTPUT'])
    expect(findings[0].message).toContain('FK001')
  })

  // crm#1822: the moms is booked, it is only under a krona. The finding
  // still blocks (Skatteverket refuses the rutor), but it must say that the
  // whole-krona rule empties the moms rutor, not that the books are short.
  describe('moms booked but under a krona', () => {
    it('FK003: names the booked fiktiv moms and tells the user not to correct the books', () => {
      const findings = runVatDeclarationChecks({ ...emptyRutor, ruta21: 3, ruta30: 0.75, ruta48: 0.75 })
      expect(findings.map((f) => f.code)).toEqual(['RC_OUTPUT_MISSING'])
      const [finding] = findings
      expect(finding.status).toBe('ERROR')
      expect(isFilingBlocked(findings)).toBe(true)
      expect(finding.belowOneKrona).toBe(true)
      expect(finding.message).toContain('FK003')
      expect(finding.message).toContain(`ruta 21 ${kr(3)}`)
      expect(finding.message).toContain('ruta 30 0,75 kr')
      expect(finding.message).toContain('under en krona')
      expect(finding.message).toContain('hela kronor')
      expect(finding.message).toContain('momsen saknas inte i bokföringen')
      expect(finding.message).toContain('inget verifikat ska rättas')
      expect(finding.message).toContain('Kontakta Skatteverket')
      // The old cause read as if 2614 were empty.
      expect(finding.message).not.toContain('Kontrollera att fiktiv moms är bokförd')
      expect(finding.message).not.toContain('är tomma.')
      expect(finding.detail).toContain('4.1.1.5')
    })

    it('FK003: the same at 12 % and 6 %, and for a credited purchase of the same size', () => {
      const at12 = runVatDeclarationChecks({ ...emptyRutor, ruta21: 8, ruta31: 0.96, ruta48: 0.96 })
      expect(at12[0].belowOneKrona).toBe(true)
      expect(at12[0].message).toContain('ruta 31 0,96 kr')
      const at6 = runVatDeclarationChecks({ ...emptyRutor, ruta20: 16, ruta32: 0.96, ruta48: 0.96 })
      expect(at6[0].belowOneKrona).toBe(true)
      const credited = runVatDeclarationChecks({ ...emptyRutor, ruta21: -3, ruta30: -0.75, ruta48: -0.75 })
      expect(credited.map((f) => f.code)).toEqual(['RC_OUTPUT_MISSING'])
      expect(credited[0].belowOneKrona).toBe(true)
      expect(credited[0].message).not.toContain('storno')
    })

    it('FK001: output VAT of öre only on a sale of a few kronor', () => {
      const [finding] = runVatDeclarationChecks({ ...emptyRutor, ruta05: 4, ruta10: 0.9, ruta49: 0.9 })
      expect(finding.code).toBe('TAXABLE_SALES_WITHOUT_OUTPUT')
      expect(finding.belowOneKrona).toBe(true)
      expect(finding.message).toContain('ruta 10 0,90 kr')
      expect(finding.message).toContain('momsen saknas inte i bokföringen')
      expect(finding.message).not.toContain('Kontrollera att utgående moms är bokförd')
    })

    it('FK005: importmoms of öre only on an import of a few kronor', () => {
      const findings = runVatDeclarationChecks({ ...emptyRutor, ruta50: 3, ruta60: 0.75, ruta48: 0.75 })
      expect(findings.map((f) => f.code)).toEqual(['IMPORT_BASE_WITHOUT_OUTPUT'])
      expect(findings[0].status).toBe('ERROR')
      expect(findings[0].belowOneKrona).toBe(true)
      expect(findings[0].message).toContain('FK005')
      expect(findings[0].message).toContain('ruta 60 0,75 kr')
      expect(findings[0].message).toContain('momsen saknas inte i bokföringen')
      expect(findings[0].message).not.toContain('Kontrollera att importmoms är bokförd')
    })

    // Moms that is absent, or of the wrong sign, is still a bookkeeping
    // matter and keeps the cause it had.
    it('keeps the ordinary cause when no moms is booked at all', () => {
      const [finding] = runVatDeclarationChecks({ ...emptyRutor, ruta21: -4000 })
      expect(finding.belowOneKrona).toBeUndefined()
      expect(finding.message).toContain('är tomma')
      expect(finding.message).toContain('storno')
    })

    it('keeps the ordinary cause when the öre do not belong to the basis', () => {
      // A credited purchase whose fiktiv moms is öre only: far too little.
      const [far] = runVatDeclarationChecks({ ...emptyRutor, ruta21: -4000, ruta30: -0.75, ruta48: -0.75 })
      expect(far.code).toBe('RC_OUTPUT_MISSING')
      expect(far.belowOneKrona).toBeUndefined()
      expect(far.message).toContain('storno')
      // Basis and öre of opposite sign.
      const [opposite] = runVatDeclarationChecks({ ...emptyRutor, ruta21: -3, ruta30: 0.4, ruta48: 0.4 })
      expect(opposite.code).toBe('RC_OUTPUT_MISSING')
      expect(opposite.belowOneKrona).toBeUndefined()
    })

    it('never marks the mirror direction: moms of a whole krona beside a basis of öre', () => {
      const findings = runVatDeclarationChecks({ ...emptyRutor, ruta21: 0.8, ruta30: 1, ruta48: 1 })
      expect(findings.every((f) => f.belowOneKrona === undefined)).toBe(true)
    })
  })

  // A negative side of öre only files as 0 kr. (A positive one above the
  // 0.50 kr epsilon is the existing checks' to judge, as before.)
  it('does not flag a negative side that holds öre only', () => {
    expect(runVatDeclarationChecks({ ...emptyRutor, ruta05: -0.8 })).toEqual([])
    expect(runVatDeclarationChecks({ ...emptyRutor, ruta10: -0.8, ruta49: -0.8 })).toEqual([])
    expect(runVatDeclarationChecks({ ...emptyRutor, ruta21: -0.8 })).toEqual([])
    expect(runVatDeclarationChecks({ ...emptyRutor, ruta30: -0.8, ruta48: -0.8 })).toEqual([])
    expect(runVatDeclarationChecks({ ...emptyRutor, ruta21: 0.8 })).toEqual([])
  })

  // The positive cases keep the findings and messages they had: the presence
  // rule only adds what they missed.
  it('keeps the proportional and binary messages for positive sides', () => {
    const [rcBasis] = runVatDeclarationChecks({ ...emptyRutor, ruta30: 2500, ruta48: 2500 })
    expect(rcBasis.code).toBe('RC_BASIS_MISSING')
    expect(rcBasis.message).toMatch(/^Omvänd moms utan underlag/)
    const [sales] = runVatDeclarationChecks({ ...emptyRutor, ruta05: 10000 })
    expect(sales.code).toBe('TAXABLE_SALES_WITHOUT_OUTPUT')
    expect(sales.message).toMatch(/^Du har redovisat momspliktig försäljning/)
  })
})

// #3387: revenue on a class 3 account the declaration cannot classify reaches
// no ruta, while its output VAT on 2611 still reaches ruta 10. With other
// ruta 05 sales in the period every rutor-level check stays green, so the
// finding needs the account list the declaration carries.
describe('REVENUE_ACCOUNT_WITHOUT_RUTA', () => {
  // 10 000 kr on 3001 with its 2 500 kr moms, plus 1 250 kr of moms on 2611 for
  // sales booked on an unconfigured account: rutor-consistent on their own.
  const rutor: VatDeclarationRutor = {
    ...emptyRutor,
    ruta05: 10000,
    ruta10: 2812.5,
    ruta49: 2812.5,
  }

  it('is silent without the account list, which is exactly the hole', () => {
    expect(runVatDeclarationChecks(rutor)).toEqual([])
    expect(runVatDeclarationChecks(rutor, undefined, { revenueAccountsWithoutRuta: [] })).toEqual([])
  })

  it('warns, naming the account and its amount, and does not block filing', () => {
    const findings = runVatDeclarationChecks(rutor, undefined, {
      revenueAccountsWithoutRuta: [
        { account_number: '3543', account_name: 'Faktureringsavgift', amount: 1250 },
      ],
    })

    expect(findings).toHaveLength(1)
    const [finding] = findings
    expect(finding.code).toBe('REVENUE_ACCOUNT_WITHOUT_RUTA')
    expect(finding.status).toBe('WARNING')
    // \s, not a literal space: sv-SE groups thousands with a no-break space.
    expect(finding.message).toMatch(/Intäktskontot 3543 Faktureringsavgift \(1\s250,00 kr\)/)
    expect(finding.message).toMatch(/Kontoplanen/)
    expect(finding.message).toMatch(/momskod/)
    expect(finding.message).toMatch(/ruta 05/)
    expect(finding.detail).toMatch(/hindrar inte inlämning/)
    expect(finding.rutor).toEqual(['ruta05', 'ruta42'])
    expect(isFilingBlocked(findings)).toBe(false)
  })

  it('names at most five accounts and counts the rest', () => {
    const accounts = ['3510', '3520', '3530', '3540', '3550', '3560', '3570'].map((n) => ({
      account_number: n,
      account_name: `Konto ${n}`,
      amount: 100,
    }))
    const [finding] = runVatDeclarationChecks(rutor, undefined, {
      revenueAccountsWithoutRuta: accounts,
    })

    expect(finding.message).toMatch(/^7 intäktskonton/)
    expect(finding.message).toContain('3550 Konto 3550')
    expect(finding.message).not.toContain('3560 Konto 3560')
    expect(finding.message).toMatch(/och 2 till/)
  })

  it('keeps a net debit balance (a rabatt) visible with its sign', () => {
    const [finding] = runVatDeclarationChecks(rutor, undefined, {
      revenueAccountsWithoutRuta: [{ account_number: '3731', account_name: '', amount: -500 }],
    })

    expect(finding.message).toMatch(/Intäktskontot 3731 \(.500,00 kr\)/)
  })

  it('sits with the sales checks and leaves their order intact', () => {
    const codes = runVatDeclarationChecks(
      { ...emptyRutor, ruta05: 10000, ruta49: 0 },
      undefined,
      { revenueAccountsWithoutRuta: [{ account_number: '3543', account_name: 'X', amount: 1 }] },
    ).map((f) => f.code)

    expect(codes).toEqual(['TAXABLE_SALES_WITHOUT_OUTPUT', 'REVENUE_ACCOUNT_WITHOUT_RUTA'])
  })
})

// Moms on a moms account no ruta reads (2617/2644 from a chart before BAS
// 2026, no momsruta set) is missing from the rutor and ruta 49 alike, so no
// rutor-level check can see it: the finding needs the account list.
describe('VAT_ACCOUNT_WITHOUT_RUTA', () => {
  const rutor: VatDeclarationRutor = { ...emptyRutor, ruta48: 500, ruta49: -500 }

  it('is silent without the account list', () => {
    expect(runVatDeclarationChecks(rutor)).toEqual([])
    expect(runVatDeclarationChecks(rutor, undefined, { vatAccountsWithoutRuta: [] })).toEqual([])
  })

  it('warns, naming the account and its amount, and does not block filing', () => {
    const findings = runVatDeclarationChecks(rutor, undefined, {
      vatAccountsWithoutRuta: [
        { account_number: '2617', account_name: 'Utg moms omvänd skattskyldighet', amount: 2500 },
      ],
    })

    expect(findings).toHaveLength(1)
    const [finding] = findings
    expect(finding.code).toBe('VAT_ACCOUNT_WITHOUT_RUTA')
    expect(finding.status).toBe('WARNING')
    expect(finding.message).toMatch(/Momskontot 2617 Utg moms omvänd skattskyldighet \(2\s500,00 kr\)/)
    expect(finding.message).toMatch(/momsruta/)
    expect(finding.message).toMatch(/OSS/)
    expect(finding.detail).toMatch(/hindrar inte inlämning/)
    expect(finding.rutor).toEqual(['ruta49'])
    expect(isFilingBlocked(findings)).toBe(false)
  })

  it('names several accounts in one finding', () => {
    const [finding] = runVatDeclarationChecks(rutor, undefined, {
      vatAccountsWithoutRuta: [
        { account_number: '2617', account_name: 'A', amount: 2500 },
        { account_number: '2644', account_name: 'B', amount: 2000 },
      ],
    })

    expect(finding.message).toMatch(/^2 momskonton/)
    expect(finding.message).toContain('2644 B')
  })

  it('follows REVENUE_ACCOUNT_WITHOUT_RUTA', () => {
    const codes = runVatDeclarationChecks(rutor, undefined, {
      revenueAccountsWithoutRuta: [{ account_number: '3543', account_name: 'X', amount: 1 }],
      vatAccountsWithoutRuta: [{ account_number: '2617', account_name: 'Y', amount: 1 }],
    }).map((f) => f.code)

    expect(codes).toEqual(['REVENUE_ACCOUNT_WITHOUT_RUTA', 'VAT_ACCOUNT_WITHOUT_RUTA'])
  })
})

// #3440: under kontantmetoden the moms on invoices unpaid at the fiscal year
// end belongs to the VAT period containing the year end. A WARNING while the
// cut-off is incomplete, never a gate (product decision 2026-10-03).
describe('KONTANTMETOD_CUTOFF_INCOMPLETE and LEGACY_KONTANTMETOD_VANDNING', () => {
  const facts = (over: Partial<{
    incompleteYearEnds: Array<{ fiscal_period_id: string; period_end: string }>
    legacyCutoffPeriodEnds: string[]
    unavailable: boolean
  }> = {}) => ({ incompleteYearEnds: [], legacyCutoffPeriodEnds: [], ...over })

  it('stays silent without facts (not a cash company, or not checked) and when the cut-off is complete', () => {
    expect(runVatDeclarationChecks(emptyRutor)).toEqual([])
    expect(runVatDeclarationChecks(emptyRutor, undefined, { kontantmetodCutoff: facts() })).toEqual([])
  })

  it('warns for each fiscal year ending inside the period whose cut-off is incomplete, without blocking', () => {
    const checks = runVatDeclarationChecks(emptyRutor, undefined, {
      kontantmetodCutoff: facts({ incompleteYearEnds: [{ fiscal_period_id: 'fp-1', period_end: '2026-12-31' }] }),
    })
    expect(checks).toEqual([expect.objectContaining({
      code: 'KONTANTMETOD_CUTOFF_INCOMPLETE',
      status: 'WARNING',
      message: expect.stringContaining('2026-12-31'),
    })])
    expect(isFilingBlocked(checks)).toBe(false)
  })

  it('says so when the check could not run, rather than passing for complete', () => {
    const checks = runVatDeclarationChecks(emptyRutor, undefined, { kontantmetodCutoff: facts({ unavailable: true }) })
    expect(checks).toEqual([expect.objectContaining({ code: 'KONTANTMETOD_CUTOFF_INCOMPLETE', status: 'WARNING' })])
    expect(checks[0]!.message).toMatch(/kunde inte köras/)
  })

  it('warns not to storno legacy vändningar in a period holding a legacy cut-off', () => {
    const checks = runVatDeclarationChecks(emptyRutor, undefined, {
      kontantmetodCutoff: facts({ legacyCutoffPeriodEnds: ['2025-12-31'] }),
    })
    expect(checks).toEqual([expect.objectContaining({
      code: 'LEGACY_KONTANTMETOD_VANDNING',
      status: 'WARNING',
      message: expect.stringContaining('Makulera inte vändningarna'),
    })])
    expect(isFilingBlocked(checks)).toBe(false)
  })
})

describe('passedVatDeclarationChecks', () => {
  const ran = { ledger: true, rcBasisScanned: true }

  it('lists ruta 49, the sales pair and the ledger for a clean sales-only period', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta05: 100000, ruta10: 25000, ruta49: 25000 }
    const findings = runVatDeclarationChecks(rutor, undefined, { revenueAccountsWithoutRuta: [], vatAccountsWithoutRuta: [] })
    expect(findings).toEqual([])
    expect(passedVatDeclarationChecks(rutor, findings, ran)).toEqual(['ruta49', 'sales', 'ledger'])
  })

  it('lists a pair only when one of its sides files an amount', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta21: 10000, ruta30: 2500, ruta48: 2500, ruta49: 0 }
    expect(passedVatDeclarationChecks(rutor, runVatDeclarationChecks(rutor), ran)).toEqual([
      'ruta49',
      'reverse_charge',
      'ledger',
    ])
    const imported: VatDeclarationRutor = { ...emptyRutor, ruta50: 10000, ruta60: 2500, ruta48: 2500, ruta49: 0 }
    expect(passedVatDeclarationChecks(imported, runVatDeclarationChecks(imported), ran)).toContain('import')
    // Öre only files as nothing.
    const ore: VatDeclarationRutor = { ...emptyRutor, ruta05: 0.8 }
    expect(passedVatDeclarationChecks(ore, [], ran)).not.toContain('sales')
  })

  it('holds the reverse-charge pair back until the per-verifikat scan has answered', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta21: 10000, ruta30: 2500, ruta48: 2500, ruta49: 0 }
    expect(passedVatDeclarationChecks(rutor, [], { ledger: true, rcBasisScanned: false })).not.toContain('reverse_charge')
  })

  it('leaves out the ledger group when the declaration did not carry its accounts', () => {
    expect(passedVatDeclarationChecks(emptyRutor, [], { ledger: false, rcBasisScanned: true })).toEqual(['ruta49'])
  })

  it('drops a group when any of its checks has a finding, reviewed or not', () => {
    const rutor: VatDeclarationRutor = { ...emptyRutor, ruta05: 100000, ruta10: 25000, ruta49: 0 }
    const findings = runVatDeclarationChecks(rutor)
    expect(findings.map((f) => f.code)).toEqual(['SUMMA_MOMS_DRIFT'])
    expect(passedVatDeclarationChecks(rutor, findings, ran)).toEqual(['sales', 'ledger'])
    expect(
      passedVatDeclarationChecks(rutor, [{ code: 'SALES_OUTPUT_VAT_SHORTFALL' }, { code: 'VAT_ACCOUNT_WITHOUT_RUTA' }], ran),
    ).toEqual(['ruta49'])
  })
})

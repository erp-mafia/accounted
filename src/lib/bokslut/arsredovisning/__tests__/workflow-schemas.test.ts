import { describe, expect, it } from 'vitest'
import { certificateRole } from '../../ixbrl/certificate-role'
import { NarrativeUpdateSchema, SIGNER_ROLE_CHOICES, SIGNER_ROLES, SignatoryCreateSchema } from '../workflow-schemas'

const NAME_MESSAGE = 'Ange undertecknarens för- och efternamn, så som de är registrerade hos Bolagsverket.'

function nameIssues(signerName: string): string[] {
  const parsed = SignatoryCreateSchema.safeParse({ role: 'Styrelseledamot', signer_name: signerName })
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)
}

describe('the signer name on the roster', () => {
  it.each(['Anna Andersson', 'Anna Maria Andersson', 'Anna Svensson-Berg', '  Anna   Andersson  '])(
    'takes a first and a last name (%s)',
    (name) => {
      expect(nameIssues(name)).toEqual([])
    },
  )

  it.each(['Anna', '  Anna  ', 'Anna-Lena'])('refuses a single word (%s)', (name) => {
    // Filed as "Anna Anna" and never matched by a BankID signature.
    expect(nameIssues(name)).toEqual([NAME_MESSAGE])
  })

  it('stores the name trimmed', () => {
    const parsed = SignatoryCreateSchema.parse({ role: 'Verkställande direktör', signer_name: '  Anna Andersson ' })
    expect(parsed.signer_name).toBe('Anna Andersson')
  })

  it('leaves an empty name to the length rule alone', () => {
    const issues = nameIssues('   ')
    expect(issues).toHaveLength(1)
    expect(issues).not.toContain(NAME_MESSAGE)
  })

  it('still refuses a personnummer', () => {
    expect(nameIssues('19850101-1234')).toContain('Ange namnet, inte personnummer.')
  })
})

describe('the roles the roster offers', () => {
  it('offers the verkställande direktör once, not also as VD', () => {
    const offeredAsVd = SIGNER_ROLE_CHOICES.filter((role) => certificateRole(role) === 'Verkställande direktör')
    expect(offeredAsVd).toEqual(['Verkställande direktör'])
  })

  it('offers only roles the roster accepts', () => {
    for (const role of SIGNER_ROLE_CHOICES) expect(SIGNER_ROLES).toContain(role)
  })

  it('still accepts VD, so rosters and API callers that use it keep working', () => {
    expect(SignatoryCreateSchema.safeParse({ role: 'VD', signer_name: 'Anna Andersson' }).success).toBe(true)
  })
})

describe('the dates of a stated year', () => {
  const stated = (period_start: string) =>
    NarrativeUpdateSchema.safeParse({
      flerarsoversikt_years: {
        '2023-12-31': { period_start, net_revenue: 0, result_after_financial: 0, soliditet_pct: 100 },
      },
    }).success

  it('take a first year of one day, and no start after the end', () => {
    expect(stated('2023-01-01')).toBe(true)
    expect(stated('2023-12-31')).toBe(true)
    expect(stated('2024-01-01')).toBe(false)
  })
})

describe('the free texts', () => {
  it('lose the characters that corrupt the PDF or that the database refuses, and keep their line breaks', () => {
    const parsed = NarrativeUpdateSchema.parse({ description: 'Bolaget\u0000 bedriver\u001b handel.\nSäte i Åre.\t\uD83D' })
    expect(parsed.description).toBe('Bolaget bedriver handel.\nSäte i Åre.\t\uFFFD')
  })
})

describe('the ekonomisk förening amounts', () => {
  it.each([
    ['insatser_repayable_next_year', 1.005, 1.01],
    ['insatser_repayable_next_year', 10.075, 10.08],
    ['forlagsinsatser_redeemable_two_years', 8.575, 8.58],
    ['forlagsinsatser_redeemable_two_years', 1200, 1200],
  ] as const)('rounds %s %s to %s öre with roundOre, exact halves away from zero', (field, value, rounded) => {
    // Math.round(value * 100) / 100 gave 1.00, 10.07 and 8.57.
    expect(NarrativeUpdateSchema.parse({ [field]: value })[field]).toBe(rounded)
  })

  it('keeps a null amount null', () => {
    expect(NarrativeUpdateSchema.parse({ insatser_repayable_next_year: null }).insatser_repayable_next_year).toBeNull()
  })
})

describe('the amounts of a K3 disclosure answer', () => {
  const parse = (amounts: unknown) =>
    NarrativeUpdateSchema.safeParse({ disclosure_answers: { 'not.operationella_leasingavtal': { applies: true, amounts } } })

  it('takes kronor of zero or more by the key of the amount field', () => {
    const parsed = parse({ inom_ett_ar: 120_000, mellan_ett_och_fem_ar: 360_000.5, senare_an_fem_ar: 0 })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.disclosure_answers?.['not.operationella_leasingavtal']?.amounts).toEqual({
      inom_ett_ar: 120_000,
      mellan_ett_och_fem_ar: 360_000.5,
      senare_an_fem_ar: 0,
    })
    expect(parse(null).success).toBe(true)
  })

  it('refuses a negative amount, text for an amount and a key that is no field name', () => {
    expect(parse({ inom_ett_ar: -1 }).success).toBe(false)
    expect(parse({ inom_ett_ar: '120000' }).success).toBe(false)
    expect(parse({ 'Inom ett år': 1 }).success).toBe(false)
  })
})

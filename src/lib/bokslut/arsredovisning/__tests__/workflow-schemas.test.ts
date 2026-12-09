import { describe, expect, it } from 'vitest'
import { NarrativeUpdateSchema, SignatoryCreateSchema } from '../workflow-schemas'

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

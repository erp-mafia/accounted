/**
 * The journey-company-line guard catches an org number formatted for display
 * inside the onboarding journey and leaves a call to companyLine, which
 * decides whether the number may be shown at all.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/journey-company-line.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('journey-company-line', () => {
  it.each([
    '      : formatOrgNumberDisplay(orgNumber)',
    '  const ident = formatOrgNumberDisplay(s.orgNumber)',
    '<span>{formatOrgNumberDisplay(preview.orgNumber)}</span>',
    '<span className="jny-rorg">{role.companyRegistrationNumber}</span>',
    '                {role?.companyRegistrationNumber}',
    '  {s.org_number}',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'companyLine({ legalEntityType: s.legalEntityType, orgNumber: s.orgNumber, city: s.city })',
    "import { companyLine } from '@/lib/onboarding-journey/company-line'",
    '// formatOrgNumberDisplay(orgNumber) printed the number whatever its shape',
    '{companyLineNumber({ legalEntityType: role.legalEntityType, orgNumber: role.companyRegistrationNumber })}',
    '  key={s.orgNumber}',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })

  it('reads the journey and its BankID list only: the settings page shows a locked number in full', () => {
    expect(rule.scan).toEqual(['components/onboarding/journey/', 'components/onboarding/BankIdCompanyPicker.tsx'])
  })
})

import { describe, expect, it } from 'vitest'
import { ENTITY_TYPES } from '@/lib/company/entity-type'
import type { EntityType } from '@/types'
import { isEmploymentTypeAllowedForEntity } from '../employment-rules'

describe('isEmploymentTypeAllowedForEntity', () => {
  it.each(ENTITY_TYPES)('%s: owner and board employment refused only for an enskild firma', (form) => {
    const refused = form === 'enskild_firma'
    expect(isEmploymentTypeAllowedForEntity(form, 'company_owner')).toBe(!refused)
    expect(isEmploymentTypeAllowedForEntity(form, 'board_member')).toBe(!refused)
    expect(isEmploymentTypeAllowedForEntity(form, 'employee')).toBe(true)
  })

  it('allows everything for an unset or unknown form instead of throwing', () => {
    for (const value of [null, undefined, 'ab', 'unknown']) {
      expect(isEmploymentTypeAllowedForEntity(value as EntityType | null | undefined, 'company_owner')).toBe(true)
    }
  })
})

import { describe, expect, it } from 'vitest'
import { counterpartyTitle } from '../rule-text'

describe('counterpartyTitle', () => {
  it('reads short words as acronyms but never a joining word', () => {
    expect(counterpartyTitle('aws emea')).toBe('AWS Emea')
    expect(counterpartyTitle('berg och söner ab')).toBe('Berg och Söner AB')
  })
})

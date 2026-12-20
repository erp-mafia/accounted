import { describe, expect, it } from 'vitest'
import type { CompanyBankState } from '@/lib/bank-sync/company-bank-state'
import { offersClientLink } from '../offer'

const reader = { company: { team_id: 'byra-1' }, role: 'owner', byraTeam: { id: 'byra-1' }, isSandbox: false }

describe('offersClientLink', () => {
  it.each(['owner', 'admin'])("offers the link to the byrå's %s of the client", (role) => {
    expect(offersClientLink({ ...reader, role })).toBe(true)
  })

  it.each(['member', 'viewer', 'invoicer', null])('not to the role %s, whose link may not ask for the bank', (role) => {
    expect(offersClientLink({ ...reader, role })).toBe(false)
  })

  it('not to someone outside a byrå, such as the company itself', () => {
    expect(offersClientLink({ ...reader, byraTeam: null })).toBe(false)
    expect(offersClientLink({ ...reader, byraTeam: undefined })).toBe(false)
  })

  it("not in a company that is no client of the person's byrå", () => {
    expect(offersClientLink({ ...reader, company: { team_id: 'own-team' } })).toBe(false)
    expect(offersClientLink({ ...reader, company: { team_id: null } })).toBe(false)
    expect(offersClientLink({ ...reader, company: null })).toBe(false)
  })

  it.each<CompanyBankState>([
    { kind: 'none' },
    { kind: 'refused', bankName: 'Banken', failureCode: null },
    { kind: 'abandoned', bankName: null },
    { kind: 'attention', bankName: null },
  ])('where the bank is connected from the start: $kind', (bankState) => {
    expect(offersClientLink({ ...reader, bankState })).toBe(true)
  })

  it.each<CompanyBankState>([
    { kind: 'choose_accounts', bankName: null, connection: { id: 'bank-1', aggregator: null } },
    { kind: 'signing', bankName: null, connection: { id: 'bank-1', aggregator: null } },
  ])('not beside a connection under way: $kind', (bankState) => {
    expect(offersClientLink({ ...reader, bankState })).toBe(false)
  })

  it('not in the sandbox', () => {
    expect(offersClientLink({ ...reader, isSandbox: true })).toBe(false)
  })
})

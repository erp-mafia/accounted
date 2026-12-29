import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { bankIdSignatoryOrgNumbers, bankIdSignatoryProof, holdsSignatoryPosition, rolesConcerning } from '../signatory'

// Synthetic identifiers only: the org number used across the test suite and a
// made-up 55699999xx number for another company.
const ORG = '5560125790'
const ELSEWHERE = '5569999990'

function role(positionTypes: string[], overrides: Record<string, unknown> = {}) {
  return { companyRegistrationNumber: ORG, positionTypes, positionDescriptions: [], positionEnd: null, ...overrides }
}

describe('holdsSignatoryPosition', () => {
  it.each(['LE', 'OF', 'VD', 'EVD', 'VVD', 'EVVD', 'EFT', 'LI', 'BO', 'KP'])('counts %s', (code) => {
    expect(holdsSignatoryPosition([role([code])], ORG)).toBe(true)
  })

  it.each(['SU', 'REV', 'REVH', 'REVS', 'KD', 'DELG', 'PO', 'LS', 'IN'])('does not count %s', (code) => {
    expect(holdsSignatoryPosition([role([code])], ORG)).toBe(false)
  })

  // Bolagsverket's own wording, ">" before each entry or "/" where a line ended, clauses run together.
  it.each([
    ['one deputy', 'Firman tecknas av styrelsen Firman tecknas var för sig av >ledamoten >suppleanten'],
    ['several deputies', 'Firman tecknas av styrelsen. Firman tecknas var för sig av >ledamöterna >suppleanterna.'],
    ['a clause after it', 'Firman tecknas var för sig av > ledamoten > suppleanten Firman tecknas av styrelsen'],
    ['the VD sentence after it', 'Firman tecknas var för sig av >ledamoten >suppleanten Dessutom har verkställande direktören rätt att teckna firman'],
    ['an external signatory beside it', 'Firman tecknas var för sig av >ledamoten >suppleanten >externa firmatecknaren'],
    ['the deputies only', 'Firman tecknas av styrelsen Firman tecknas var för sig av >suppleanterna'],
    ['line ends for marks', 'Firman tecknas av styrelsen / Firman tecknas var för sig av / ledamoten / suppleanten'],
    ['line ends, one last and the VD sentence', 'Firman tecknas var för sig av / ledamöterna / suppleanterna / Dessutom har verkställande direktören rätt att teckna firman / beträffande löpande förvaltningsåtgärder'],
  ])('counts a deputy the firmateckning lets sign alone: %s', (_, signatureDescription) => {
    expect(holdsSignatoryPosition([role(['SU'], { signatureDescription })], ORG)).toBe(true)
  })

  it.each([
    ['the board only', 'Firman tecknas av styrelsen'],
    ['the board members alone', 'Firman tecknas av styrelsen Firman tecknas var för sig av >ledamöterna'],
    ['jointly', 'Firman tecknas av styrelsen Firman tecknas i förening av >ledamoten >suppleanten'],
    ['two together', 'Firman tecknas två i förening av >ledamöterna >suppleanterna'],
    ['alone for the member, jointly for the deputy', 'Firman tecknas var för sig av >ledamoten Firman tecknas i förening av >ledamoten >suppleanten'],
    ['a deputy bound to another signer', 'Firman tecknas var för sig av >ledamoten >suppleanten i förening med ledamoten'],
    ['a deputy bound to the signer before', 'Firman tecknas var för sig av >ledamoten i förening med >suppleanten'],
    ['members alone, or one with the deputy', 'Firman tecknas av styrelsen Firman tecknas var för sig av >ledamöterna eller en av dem i förening med >suppleanten'],
    ['the same with one of several deputies', 'Firman tecknas var för sig av >ledamöterna >eller en av dem >i förening med en av >suppleanterna'],
    ['bound over a line end', 'Firman tecknas var för sig av / ledamöterna eller en av dem i förening med / suppleanten'],
    ['bound on the line after', 'Firman tecknas var för sig av / ledamoten / suppleanten / i förening med ledamoten'],
    ['two together over line ends', 'Firman tecknas två i förening av / ledamöterna / suppleanten /'],
    ['a remark on the size of the board', 'Firman tecknas var för sig av / ledamöterna / Styrelsen ska bestå av 2 styrelseledamöter och 1 / styrelsesuppleant.'],
    ['one deputy by name', 'Firman tecknas var för sig av >ledamoten >suppleanten Ek, Anna'],
    ['the auditor deputy', 'Firman tecknas var för sig av >ledamoten >revisorssuppleanten'],
    ['no text', undefined],
    ['not a text', { text: 'Firman tecknas var för sig av >suppleanten' }],
  ])('does not count a deputy otherwise: %s', (_, signatureDescription) => {
    expect(holdsSignatoryPosition([role(['SU'], { signatureDescription })], ORG)).toBe(false)
  })

  it('counts the text for the deputy alone, and only in a role still held in that company', () => {
    const signatureDescription = 'Firman tecknas var för sig av >ledamoten >suppleanten'
    expect(holdsSignatoryPosition([role(['REV'], { signatureDescription })], ORG)).toBe(false)
    expect(holdsSignatoryPosition([role(['SU'], { signatureDescription, positionEnd: '2025-06-30' })], ORG)).toBe(false)
    expect(holdsSignatoryPosition([role(['SU'], { signatureDescription, companyStatus: 'CompanyStruckOff' })], ORG)).toBe(false)
    expect(holdsSignatoryPosition([role(['SU'], { signatureDescription, companyRegistrationNumber: ELSEWHERE }), role(['SU'])], ORG)).toBe(false)
  })

  it('reads the org number in any written form on either side', () => {
    expect(holdsSignatoryPosition([role(['LE'], { companyRegistrationNumber: '165560125790' })], '556012-5790')).toBe(true)
  })

  it('counts only a position in that company, still held, in a company that still exists', () => {
    expect(holdsSignatoryPosition([role(['LE'], { companyRegistrationNumber: ELSEWHERE })], ORG)).toBe(false)
    expect(holdsSignatoryPosition([role(['LE'], { positionEnd: '2025-06-30' })], ORG)).toBe(false)
    expect(holdsSignatoryPosition([role(['LE'], { companyStatus: 'CompanyStruckOff' })], ORG)).toBe(false)
    expect(holdsSignatoryPosition([role(['LI'], { companyStatus: 'LiquidationDecided' })], ORG)).toBe(true)
  })

  it('reads anything that is not a list of roles as no position', () => {
    expect(holdsSignatoryPosition(null, ORG)).toBe(false)
    expect(holdsSignatoryPosition({ positionTypes: ['LE'] }, ORG)).toBe(false)
    expect(holdsSignatoryPosition([null, role(['LE'], { companyRegistrationNumber: 42 })], ORG)).toBe(false)
    expect(holdsSignatoryPosition([role(['LE'])], 'not a number')).toBe(false)
  })
})

describe('bankIdSignatoryProof', () => {
  const identity = (userId: string, extra: Record<string, unknown> = {}) => ({
    user_id: userId,
    email_verified_at: '2026-09-01T10:00:00Z',
    linked_at: '2026-09-01T10:00:00Z',
    ...extra,
  })
  const enrichment = (userId: string, positionTypes: string[], updatedAt = '2026-11-01T10:00:00Z') => ({
    user_id: userId,
    updated_at: updatedAt,
    company_roles: [role(positionTypes)],
  })
  const service = (identities: Record<string, unknown>[], enrichments: Record<string, unknown>[]) =>
    createRowsMockSupabase({ bankid_identities: identities, bankid_enrichment: enrichments }).supabase as unknown as SupabaseClient

  it('is proven when one of the people is a firmatecknare', async () => {
    const svc = service([identity('a'), identity('b')], [enrichment('a', ['SU']), enrichment('b', ['VD'])])
    await expect(bankIdSignatoryProof(svc, ['a', 'b'], ORG)).resolves.toBe('proven')
  })

  it('is not_signatory when the register was read and lists none of them', async () => {
    const svc = service([identity('a')], [enrichment('a', ['SU'])])
    await expect(bankIdSignatoryProof(svc, ['a'], ORG)).resolves.toBe('not_signatory')
  })

  it('is no_bankid without a proven link, or with roles older than the link', async () => {
    await expect(bankIdSignatoryProof(service([], [enrichment('a', ['LE'])]), ['a'], ORG)).resolves.toBe('no_bankid')
    await expect(
      bankIdSignatoryProof(service([identity('a', { email_verified_at: null })], [enrichment('a', ['LE'])]), ['a'], ORG),
    ).resolves.toBe('no_bankid')
    await expect(
      bankIdSignatoryProof(service([identity('a')], [enrichment('a', ['LE'], '2026-08-31T10:00:00Z')]), ['a'], ORG),
    ).resolves.toBe('no_bankid')
    await expect(bankIdSignatoryProof(service([], []), [], ORG)).resolves.toBe('no_bankid')
  })

  it('throws when a read fails: not knowing is no proof', async () => {
    const { supabase } = createTableMockSupabase({
      bankid_identities: { data: null, error: { message: 'boom' } },
      bankid_enrichment: { data: [] },
    })
    await expect(bankIdSignatoryProof(supabase as unknown as SupabaseClient, ['a'], ORG)).rejects.toThrow('bankid identity read failed')
  })
})

describe('bankIdSignatoryOrgNumbers', () => {
  const identity = { user_id: 'a', email_verified_at: '2026-09-01T10:00:00Z', linked_at: '2026-09-01T10:00:00Z' }
  const enrichment = (roles: Record<string, unknown>[], updatedAt = '2026-11-01T10:00:00Z') => ({
    user_id: 'a',
    updated_at: updatedAt,
    company_roles: roles,
  })

  it('keeps the numbers the person signs for, from one read of their roles', async () => {
    const { supabase } = createRowsMockSupabase({
      bankid_identities: [identity],
      bankid_enrichment: [enrichment([role(['LE']), role(['SU'], { companyRegistrationNumber: ELSEWHERE })])],
    })
    await expect(
      bankIdSignatoryOrgNumbers(supabase as unknown as SupabaseClient, ['a'], [ELSEWHERE, ORG]),
    ).resolves.toEqual([ORG])
    expect(supabase.from.mock.calls.map(([table]) => table).sort()).toEqual(['bankid_enrichment', 'bankid_identities'])
  })

  it('keeps none without a proven link, with roles older than the link, or for no numbers', async () => {
    const svc = (identities: Record<string, unknown>[], updatedAt?: string) =>
      createRowsMockSupabase({ bankid_identities: identities, bankid_enrichment: [enrichment([role(['LE'])], updatedAt)] })
        .supabase as unknown as SupabaseClient
    await expect(bankIdSignatoryOrgNumbers(svc([]), ['a'], [ORG])).resolves.toEqual([])
    await expect(bankIdSignatoryOrgNumbers(svc([identity], '2026-08-31T10:00:00Z'), ['a'], [ORG])).resolves.toEqual([])
    await expect(bankIdSignatoryOrgNumbers(svc([identity]), ['a'], [])).resolves.toEqual([])
  })

  it('throws when a read fails: not knowing is no proof', async () => {
    const { supabase } = createTableMockSupabase({
      bankid_identities: { data: [identity] },
      bankid_enrichment: { data: null, error: { message: 'boom' } },
    })
    await expect(bankIdSignatoryOrgNumbers(supabase as unknown as SupabaseClient, ['a'], [ORG])).rejects.toThrow(
      'bankid enrichment read failed',
    )
  })
})

describe('rolesConcerning', () => {
  it('keeps only the roles of the org number, whatever form it is written in', () => {
    const roles = [
      { companyRegistrationNumber: '556012-5790', positionTypes: ['LE'] },
      { companyRegistrationNumber: '5560125791', positionTypes: ['VD'] },
      { companyRegistrationNumber: 16556012579, positionTypes: ['VD'] },
      null,
    ]
    expect(rolesConcerning(roles, '5560125790')).toEqual([{ companyRegistrationNumber: '556012-5790', positionTypes: ['LE'] }])
    expect(rolesConcerning('not an array', '5560125790')).toEqual([])
    expect(rolesConcerning(roles, '')).toEqual([])
  })
})


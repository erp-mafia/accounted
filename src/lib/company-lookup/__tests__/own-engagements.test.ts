import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { hashPersonalNumber } from '@/lib/auth/bankid'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { ownEngagementRoles, readOwnEngagements } from '../own-engagements'

// Published test numbers, in TIC's shape for an enskild firma.
const OWN_NUMBER = '199001012385'
const OWN_FIRM = `${OWN_NUMBER}0001`
const OTHER_FIRM = '1985071623890001'
const READ_AT = '2026-11-01T10:00:00Z'

const company = { companyId: 111, companyRegistrationNumber: '5560125790', legalName: 'Exempel AB', legalEntityType: 'Aktiebolag' }
const soleTrader = (companyId: number, companyRegistrationNumber: string) => ({
  companyId,
  companyRegistrationNumber,
  legalName: 'Exempel Firma',
  legalEntityType: 'Enskild näringsidkare',
})

const stored = (userId: string, roles: unknown[]) => ({ user_id: userId, company_roles: roles, updated_at: READ_AT })
const identity = (userId: string, extra: Record<string, unknown> = {}) => ({
  user_id: userId,
  personal_number_hash: hashPersonalNumber(OWN_NUMBER),
  email_verified_at: '2026-01-01T00:00:00Z',
  ...extra,
})

const service = (rows: Record<string, unknown>[], identities: Record<string, unknown>[]) =>
  createRowsMockSupabase({ bankid_enrichment: rows, bankid_identities: identities }).supabase as unknown as SupabaseClient

const idsOf = async (client: SupabaseClient, userId: string) =>
  (await readOwnEngagements(client, userId)).roles.map((role) => role.companyId)

describe('readOwnEngagements', () => {
  it("reads the person's own engagements and nobody else's", async () => {
    const client = service([stored('a', [company]), stored('b', [{ ...company, companyId: 999 }])], [identity('a'), identity('b')])

    await expect(idsOf(client, 'a')).resolves.toEqual([111])
    await expect(idsOf(client, 'b')).resolves.toEqual([999])
    expect((await readOwnEngagements(client, 'a')).readAt).toBe(READ_AT)
  })

  it('follows the own-firm rule', async () => {
    const rows = [stored('a', [company, soleTrader(222, OWN_FIRM), soleTrader(333, OTHER_FIRM)])]

    await expect(idsOf(service(rows, [identity('a')]), 'a')).resolves.toEqual([111, 222])
  })

  it('gives none without a confirmed BankID link on the account', async () => {
    const rows = [stored('a', [company])]

    await expect(idsOf(service(rows, []), 'a')).resolves.toEqual([])
    await expect(idsOf(service(rows, [identity('a', { email_verified_at: null })]), 'a')).resolves.toEqual([])
  })

  it('gives none when nothing is stored or the read fails', async () => {
    const none = { roles: [], readAt: null }
    await expect(readOwnEngagements(service([], [identity('a')]), 'a')).resolves.toEqual(none)

    const { supabase } = createTableMockSupabase({
      bankid_enrichment: { data: null, error: { message: 'boom' } },
      bankid_identities: { data: null },
    })
    await expect(readOwnEngagements(supabase as unknown as SupabaseClient, 'a')).resolves.toEqual(none)
  })
})

describe('ownEngagementRoles', () => {
  const ownHash = hashPersonalNumber(OWN_NUMBER)
  const ids = (roles: { companyId: number }[]) => roles.map((role) => role.companyId)

  it('follows the own-firm rule on the stored roles', () => {
    expect(ids(ownEngagementRoles([company, soleTrader(222, OWN_FIRM), soleTrader(333, OTHER_FIRM)], ownHash))).toEqual([111, 222])
  })

  it('gives none without a BankID link, or when the stored value is not a list', () => {
    expect(ownEngagementRoles([company], null)).toEqual([])
    expect(ownEngagementRoles(null, ownHash)).toEqual([])
    expect(ownEngagementRoles({ companyId: 111 }, ownHash)).toEqual([])
  })
})

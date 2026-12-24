import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('next/headers', () => ({ cookies: vi.fn(async () => ({ get: () => undefined })) }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`)
  }),
}))
vi.mock('@/lib/company/pending-invites', () => ({
  acceptPendingInviteByToken: vi.fn(),
  hasPendingInviteForEmail: vi.fn(async () => false),
}))
vi.mock('@/components/onboarding/BankIdCompanyPicker', () => ({ default: () => null }))

import { cookies } from 'next/headers'
import { acceptPendingInviteByToken } from '@/lib/company/pending-invites'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import SelectCompanyPage from '../page'

/**
 * /select-company hands the company picker, a client component, the companies
 * the person can add: the fields the picker shows and no others.
 */

const USER = 'user-1'
const DAY_MS = 24 * 60 * 60 * 1000

/** An engagement with more fields than the picker shows. */
function engagement(overrides: Record<string, unknown> = {}) {
  return {
    companyId: 111,
    companyRegistrationNumber: '5560125790',
    legalName: 'Exempel AB',
    legalEntityType: 'Aktiebolag',
    positionTypes: ['LE'],
    positionDescriptions: ['Styrelseledamot'],
    positionStart: '2020-01-01',
    companyStatus: 'LiquidationDecided',
    signatureDescription: 'Firman tecknas av styrelsen.',
    notShown: { deeper: ['not shown either'] },
    ...overrides,
  }
}

function setup(options: { engagements?: unknown[]; readAt?: string; memberOf?: string[]; linked?: boolean } = {}) {
  const session = createRowsMockSupabase({
    company_members: (options.memberOf ?? []).map((org_number, i) => ({
      user_id: USER,
      company: { id: `company-${i}`, org_number, archived_at: null },
    })),
    profiles: [{ id: USER, full_name: 'Anna Andersson' }],
    // The engagements are the server's to read: a session finds none.
    bankid_enrichment: [],
  }).supabase
  const service = createRowsMockSupabase({
    bankid_enrichment: options.engagements
      ? [{ user_id: USER, company_roles: options.engagements, updated_at: options.readAt ?? new Date().toISOString() }]
      : [],
    bankid_identities:
      options.linked === false
        ? []
        : [{ user_id: USER, personal_number_hash: 'a hash', email_verified_at: '2026-01-01T00:00:00Z' }],
  }).supabase
  vi.mocked(createClient).mockResolvedValue({
    ...session,
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: USER, email: 'anna@example.com' } } })) },
  } as never)
  vi.mocked(createServiceClient).mockReturnValue(service as never)
}

const openPage = (query: { choose?: string } = {}) => SelectCompanyPage({ searchParams: Promise.resolve(query) })

describe('/select-company', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['unread', '/invite/gnubok_inv_x'],
    [true, '/'],
  ] as const)('sends an invitee whose invitation came to %s to %s', async (outcome, path) => {
    setup({ engagements: [engagement()] })
    vi.mocked(cookies).mockResolvedValueOnce({ get: () => ({ value: 'gnubok_inv_x' }) } as never)
    vi.mocked(acceptPendingInviteByToken).mockResolvedValueOnce(outcome)

    await expect(openPage()).rejects.toThrow(`NEXT_REDIRECT:${path}`)
  })

  it('passes the picker only the fields it shows', async () => {
    setup({ engagements: [engagement()] })

    const element = await openPage()

    expect(element.props).toStrictEqual({
      firstName: 'Anna',
      roles: [
        {
          companyId: 111,
          companyRegistrationNumber: '5560125790',
          legalName: 'Exempel AB',
          legalEntityType: 'Aktiebolag',
          positionTypes: ['LE'],
          positionDescriptions: ['Styrelseledamot'],
        },
      ],
      enrichmentStale: false,
      hasPendingInvite: false,
    })
  })

  it('says so when the register was read more than a week ago', async () => {
    setup({ engagements: [engagement()], readAt: new Date(Date.now() - 8 * DAY_MS).toISOString() })

    expect((await openPage()).props.enrichmentStale).toBe(true)
  })

  it('opens the journey, or the company the person has, when there is nothing to pick', async () => {
    setup()
    await expect(openPage()).rejects.toThrow('NEXT_REDIRECT:/onboarding')

    setup({ engagements: [engagement()], memberOf: ['5560125790'] })
    await expect(openPage()).rejects.toThrow(/^NEXT_REDIRECT:\/$/)
    await expect(openPage({ choose: '1' })).rejects.toThrow('NEXT_REDIRECT:/onboarding')

    setup({ engagements: [engagement()], linked: false })
    await expect(openPage()).rejects.toThrow('NEXT_REDIRECT:/onboarding')
  })
})

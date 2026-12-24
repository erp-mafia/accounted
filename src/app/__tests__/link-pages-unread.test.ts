import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setBankFeedConnectForTests, type BankFeedConnect } from '@/lib/bank-feed/connect'
import { generateInviteToken } from '@/lib/bank-feed/invites'
import { generatePayslipToken } from '@/lib/salary/payslips/links'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'
import { createQueuedMockSupabase } from '@/tests/helpers'

// A public link opened while the database does not answer. The page used to
// say that the link was no longer valid and send the person off to ask for a
// new one, for a link that works a minute later.

const db = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => db.current }))
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) => (key: string) => `${namespace}.${key}`,
}))
vi.mock('@/components/bank-feed/SignatoryConnectPage', () => ({ SignatoryConnectPage: () => null }))
vi.mock('@/components/payments/PaymentSigningLinkPage', () => ({ PaymentSigningLinkPage: () => null }))
vi.mock('@/components/supplier-invoices/AttestLinkPage', () => ({ AttestLinkPage: () => null }))
vi.mock('@/components/supplier-invoices/AttestBatchPage', () => ({ AttestBatchPage: () => null }))

import { StandaloneLinkUnread } from '@/components/standalone/StandaloneLinkUnread'
import AttestListPage from '../attest/lista/[token]/page'
import AttestPage from '../attest/[token]/page'
import BetalaPage from '../betala/[token]/page'
import KopplaPage from '../koppla/[token]/page'
import PayslipPage from '../payslip/[token]/page'

type Page = (props: { params: Promise<{ token: string }>; searchParams: Promise<Record<string, never>> }) => Promise<ReactElement>

const PAGES: ReadonlyArray<readonly [string, Page, () => string]> = [
  ['/koppla', KopplaPage, () => generateInviteToken().token],
  ['/betala', BetalaPage, () => generateInviteToken().token],
  ['/attest', AttestPage, () => generateInviteToken().token],
  ['/attest/lista', AttestListPage, () => generateInviteToken().token],
  ['/payslip', PayslipPage, () => generatePayslipToken().token],
]

let mock: ReturnType<typeof createQueuedMockSupabase>

beforeEach(() => {
  mock = createQueuedMockSupabase()
  db.current = mock.supabase
})

describe.each(PAGES)('%s', (_path, page, token) => {
  const open = () => page({ params: Promise.resolve({ token: token() }), searchParams: Promise.resolve({}) })

  it.each(RESOLVER_FAILURES)('asks for a reload, and calls the link neither used nor invalid: %s', async (_case, error) => {
    mock.enqueue({ data: null, error })
    expect((await open()).type).toBe(StandaloneLinkUnread)
  })

  it('still says that a link nobody made opens nothing', async () => {
    mock.enqueue({ data: null })
    expect((await open()).type).not.toBe(StandaloneLinkUnread)
  })
})

describe('/koppla with a link that works', () => {
  it("asks for a reload when the company's plan could not be read, and does not say that it lacks one", async () => {
    setBankFeedConnectForTests({} as BankFeedConnect)
    vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '*')
    try {
      mock.enqueueMany([
        { data: { id: 'invite-1', company_id: '11111111-1111-4111-8111-111111111111', expires_at: new Date(Date.now() + 86_400_000).toISOString(), consumed_at: null } },
        { data: { is_sandbox: false } },
        { error: RESOLVER_FAILURES[0][1] }, // the grants
      ])
      expect((await KopplaPage({ params: Promise.resolve({ token: generateInviteToken().token }) })).type).toBe(StandaloneLinkUnread)
    } finally {
      vi.unstubAllEnvs()
      setBankFeedConnectForTests(undefined)
    }
  })
})

describe('/payslip with a link that works', () => {
  it('asks for a reload when the payslip behind it could not be read', async () => {
    mock.enqueueMany([
      {
        data: {
          id: 'link-1',
          company_id: 'company-1',
          salary_run_id: 'run-1',
          employee_id: 'employee-1',
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          revoked_at: null,
          access_count: 0,
        },
      },
      {}, // the access count
      ...Array.from({ length: 6 }, () => ({ error: RESOLVER_FAILURES[0][1] })),
    ])
    const { token } = generatePayslipToken()
    expect((await PayslipPage({ params: Promise.resolve({ token }) })).type).toBe(StandaloneLinkUnread)
  })
})

describe('StandaloneLinkUnread', () => {
  it('shows its own title and body', async () => {
    const shown = (await StandaloneLinkUnread()) as ReactElement<{ title: string; body: string }>
    expect(shown.props).toEqual({ title: 'link_unread.title', body: 'link_unread.body' })
  })
})

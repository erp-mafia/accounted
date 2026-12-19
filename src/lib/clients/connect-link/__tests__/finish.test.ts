import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({ mail: vi.fn(), person: vi.fn() }))
vi.mock('../mail', () => ({ sendClientLinkDoneMail: (...a: unknown[]) => mocks.mail(...a) }))
vi.mock('../sitting', () => ({ linkPerson: (...a: unknown[]) => mocks.person(...a), linkAnswered: vi.fn() }))

import { finishClientLink } from '../view'

const service = createTableMockSupabase()
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
const LINK = { id: 'link-1', team_id: 'team-1', company_id: 'company-1', created_by: 'user-1', steps: ['kyc' as const, 'bank' as const], finished_at: null }
const ENDED = {
  companyName: 'Exempel AB',
  steps: [{ step: 'kyc' as const, state: 'done' as const }, { step: 'bank' as const, state: 'done' as const }],
  connections: { bank: 'connected' as const, skatteverket: 'unavailable' as const, kivra: 'unavailable' as const },
}
const finish = (link: Partial<typeof LINK> | { steps: ['bank'] } = {}) => finishClientLink(service.supabase as unknown as SupabaseClient, { ...LINK, ...link } as never, ENDED, log)
const left = () => (mocks.mail.mock.lastCall![1] as { assessmentLeft: boolean }).assessmentLeft

beforeEach(() => {
  vi.clearAllMocks()
  service.reset()
  service.setTable('client_connect_links', { data: [{ id: 'link-1' }] })
  service.setTable('byra_client_kyc', { data: null, count: 0 })
  mocks.person.mockResolvedValue({ given_name: 'Anna', surname: 'Ägare', signatory: true, answered_at: '2026-12-19T10:00:00Z' })
})

describe("the mail that ends a link, and the byrå's own assessment", () => {
  it('says the assessment is left when the client answered and no record was made after', async () => {
    expect(await finish()).toBe(true)
    expect(left()).toBe(true)
    expect(service.findCall('byra_client_kyc', 'gt')).toEqual(['created_at', '2026-12-19T10:00:00Z'])
  })

  it('does not when a record was made since, when the link did not ask, or when nobody answered', async () => {
    service.setTable('byra_client_kyc', { data: null, count: 1 })
    await finish()
    expect(left()).toBe(false)
    service.setTable('byra_client_kyc', { data: null, count: 0 })
    await finish({ steps: ['bank'] })
    expect(left()).toBe(false)
    mocks.person.mockResolvedValue(null)
    await finish()
    expect(left()).toBe(false)
  })

  it('still sends the mail, without the assessment, when the records cannot be read', async () => {
    service.setTable('byra_client_kyc', { data: null, error: { message: 'down' } })
    expect(await finish()).toBe(true)
    expect(left()).toBe(false)
  })
})

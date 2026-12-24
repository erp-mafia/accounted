/**
 * The signing link page's poll against the real token route: the link
 * client's fetch is answered by POST /api/betala/:token/signing/:id/poll
 * itself (the database and the signing service are stand-ins), and the
 * client's own pollEnds decides. A link that is gone ends the poll; a failed
 * read of the link is asked again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const db = createTableMockSupabase()
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => db.supabase }))
vi.mock('@/lib/domains/trusted-app-origin', () => ({ resolveRequestAppOrigin: vi.fn().mockResolvedValue('https://app.accounted.se') }))
const signing = vi.hoisted(() => ({ pollPaymentSigning: vi.fn() }))
vi.mock('@/lib/payments/orders/signing', () => signing)

import { POST as poll } from '../[token]/signing/[id]/poll/route'
import { createSigningLinkClient } from '@/components/payments/signing-links-client'

const COMPANY = '33333333-3333-4333-8333-333333333333'
const SENDER = '44444444-4444-4444-8444-444444444444'
const BATCH = '55555555-5555-4555-8555-555555555555'
const OTHER_BATCH = '77777777-7777-4777-8777-777777777777'
const O1 = '11111111-1111-4111-8111-111111111111'
const PN = '199001011239'
const HOUR = 60 * 60 * 1000

let tokenCounter = 0
function freshToken(): string {
  tokenCounter += 1
  return `${String(tokenCounter).padStart(6, '0')}${'q'.repeat(37)}`
}

function link(overrides: Record<string, unknown> = {}) {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    company_id: COMPANY,
    created_by: SENDER,
    recipient_email: null,
    note: null,
    order_ids: [O1],
    total_amount: 100,
    currency: 'SEK',
    expires_at: new Date(Date.now() + 72 * HOUR).toISOString(),
    mail_sent_at: null,
    batch_id: BATCH,
    consumed_at: null,
    cancelled_at: null,
    created_at: new Date().toISOString(),
    ...overrides,
  }
}

/** The client's poll, answered by the route: what it resolves to, or whether pollEnds ends the polling at its failure. */
async function pollThroughRoute(batchId = BATCH): Promise<{ ok: true } | { ok: false; status: number; ends: boolean }> {
  const token = freshToken()
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const id = input.split('/signing/')[1]!.split('/')[0]!
    return poll(new Request(`http://localhost${input}`, { ...init, headers: { ...(init.headers as Record<string, string>), 'x-forwarded-for': '203.0.113.9' } }), { params: Promise.resolve({ token, id }) })
  })
  const client = createSigningLinkClient(token)
  try {
    await client.poll({ batchId, personalNumber: PN })
    return { ok: true }
  } catch (error) {
    return { ok: false, status: (error as { status: number }).status, ends: client.pollEnds?.(error) ?? false }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  db.reset()
  signing.pollPaymentSigning.mockResolvedValue({ ok: true, data: { batch_id: BATCH, status: 'awaiting_signature', challenge: null, failure_code: null, step: null, orders: [] } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the signing link poll ends where asking again cannot change the answer', () => {
  it('keeps polling a link that answers', async () => {
    db.setTable('payment_signing_links', { data: link() })
    expect(await pollThroughRoute()).toEqual({ ok: true })
  })

  it.each([
    ['expired', { expires_at: new Date(Date.now() - 1000).toISOString() }],
    ['cancelled', { cancelled_at: new Date().toISOString() }],
    ['consumed past its grace', { consumed_at: new Date(Date.now() - 2 * HOUR).toISOString() }],
  ])('ends at a link that is %s (404)', async (_name, overrides) => {
    db.setTable('payment_signing_links', { data: link(overrides) })
    expect(await pollThroughRoute()).toEqual({ ok: false, status: 404, ends: true })
  })

  it('ends at an unknown link and at a signing that is not the link\'s (404)', async () => {
    db.setTable('payment_signing_links', { data: null })
    expect(await pollThroughRoute()).toEqual({ ok: false, status: 404, ends: true })
    db.setTable('payment_signing_links', { data: link() })
    db.setTable('payment_orders', { data: [{ id: '99999999-9999-4999-8999-999999999999' }] })
    expect(await pollThroughRoute(OTHER_BATCH)).toEqual({ ok: false, status: 404, ends: true })
  })

  it('asks again after a failed read of the link', async () => {
    db.setTable('payment_signing_links', { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const answer = await pollThroughRoute()
    expect(answer).toMatchObject({ ok: false, ends: false })
    expect(answer.ok === false && answer.status >= 500).toBe(true)
  })

  it('asks again after a database error that reads as not found (a missing table)', async () => {
    db.setTable('payment_signing_links', { data: null, error: { code: '42P01', message: 'relation "payment_signing_links" does not exist' } })
    expect(await pollThroughRoute()).toEqual({ ok: false, status: 500, ends: false })
    db.setTable('payment_signing_links', { data: link() })
    signing.pollPaymentSigning.mockRejectedValue({ code: 'P0002', message: 'no data found' })
    expect(await pollThroughRoute()).toEqual({ ok: false, status: 500, ends: false })
  })

  it('asks again when the signing service throws (a failed read of the signing throws there: signing.test.ts)', async () => {
    db.setTable('payment_signing_links', { data: link() })
    signing.pollPaymentSigning.mockRejectedValue({ code: '57014', message: 'canceling statement due to statement timeout' })
    const answer = await pollThroughRoute()
    expect(answer).toMatchObject({ ok: false, ends: false })
    expect(answer.ok === false && answer.status >= 500).toBe(true)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const requireAuthMock = vi.fn()
const isCompanyAdminMock = vi.fn()

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
  isCompanyAdmin: (...args: unknown[]) => isCompanyAdminMock(...args),
  companyAdminRequiredResponse: () => NextResponse.json({ error: 'Bara ägare eller administratör' }, { status: 403 }),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { GET as listRules } from '../route'
import { requireWritePermission } from '@/lib/auth/require-write'
import { DELETE as deleteRule, GET as getRule, PATCH as patchRule } from '../[id]/route'

const RULE_ID = '11111111-1111-4111-8111-111111111111'
const rule = {
  id: RULE_ID,
  counterparty_name: 'google cloud emea',
  counterparty_aliases: ['GOOGLE CLOUD EMEA'],
  debit_account: '6540',
  credit_account: '1930',
  vat_treatment: 'reverse_charge',
  vat_account: null,
  category: 'expense_software',
  occurrence_count: 14,
  corrections: 0,
  confidence: 0.9,
  last_seen_date: '2026-09-04',
  source: 'auto_learned',
  mode: 'propose',
  paused_at: null,
  always_review: false,
  created_at: '2026-06-01T00:00:00Z',
  updated_at: '2026-09-04T00:00:00Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  isCompanyAdminMock.mockResolvedValue(true)
})

/** A decided bank line whose first suggestion was the rule, as the gate's read returns it. */
function decision(asProposed: boolean, amount = -412.5, templateVersion = 1) {
  return {
    top: { source_id: `counterparty:${RULE_ID}`, matches_final: asProposed, evidence: { template_version: templateVersion } },
    transaction: { amount },
  }
}

describe('GET /api/rules', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    const res = await listRules(createMockRequest('/api/rules'), { params: Promise.resolve({}) })
    expect(res.status).toBe(401)
  })

  it('lists the company rules most used first, with the one-click switch they are read under', async () => {
    enqueue({ data: [rule] })
    enqueue({ data: { direct_booking_enabled: false } })
    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string; mode: string }>; direct_booking: { enabled: boolean } }>(
      await listRules(createMockRequest('/api/rules'), { params: Promise.resolve({}) }),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual([rule])
    expect(body.direct_booking).toEqual({ enabled: false })
    expect(findCalls('categorization_templates', 'order')[0]).toEqual(['occurrence_count', { ascending: false }])
    expect(findCalls('categorization_templates', 'select')[0]?.[0]).toContain('always_review')
    expect(findCalls('company_settings', 'eq')[0]).toEqual(['company_id', 'company-1'])
  })

  type ListBody = { data: Array<{ id: string }>; autopilot_offered: string[]; autopilot_box_unconfirmed: string[] }
  const OTHER_ID = '22222222-2222-4222-8222-222222222222'
  /** One decided bank line, as the list's one read of every rule's decisions returns it. */
  const head = (id: string, asProposed = true) => ({ source_id: `counterparty:${id}`, matches_final: asProposed, evidence: { template_version: 1 } as Record<string, unknown> })

  it('names the rules an owner or admin can let book on their own', async () => {
    enqueue({ data: [{ ...rule, version: 1 }, { ...rule, id: OTHER_ID, version: 1 }] })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: [...Array.from({ length: 6 }, () => head(RULE_ID)), head(OTHER_ID, false), ...Array.from({ length: 6 }, () => head(OTHER_ID))] })
    const { status, body } = await parseJsonResponse<ListBody>(await listRules(createMockRequest('/api/rules'), { params: Promise.resolve({}) }))
    expect(status).toBe(200)
    expect(body.autopilot_offered).toEqual([RULE_ID])
    expect(findCalls('suggestion_log', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('names one a person set to always ask, since the choice lifts that, but none held to a review or on its own already', async () => {
    const HELD_ID = '33333333-3333-4333-8333-333333333333'
    enqueue({
      data: [
        { ...rule, version: 1, always_review: true },
        { ...rule, id: OTHER_ID, version: 1, mode: 'auto' },
        { ...rule, id: HELD_ID, version: 1, vat_treatment: 'unknown' },
      ],
    })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: [RULE_ID, OTHER_ID, HELD_ID].flatMap((id) => Array.from({ length: 6 }, () => head(id))) })
    const { body } = await parseJsonResponse<ListBody>(await listRules(createMockRequest('/api/rules'), { params: Promise.resolve({}) }))
    expect(body.autopilot_offered).toEqual([RULE_ID])
  })

  it('offers no rule whose reverse-charge box is unconfirmed, and names it as waiting for that', async () => {
    const waiting = { ...head(RULE_ID), evidence: { template_version: 1, reverse_charge_box_unconfirmed: true } }
    enqueue({ data: [{ ...rule, version: 1 }, { ...rule, id: OTHER_ID, version: 1 }] })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: [waiting, ...Array.from({ length: 6 }, () => head(RULE_ID)), ...Array.from({ length: 6 }, () => head(OTHER_ID))] })
    const { body } = await parseJsonResponse<ListBody>(await listRules(createMockRequest('/api/rules'), { params: Promise.resolve({}) }))
    expect(body.autopilot_offered).toEqual([OTHER_ID])
    expect(body.autopilot_box_unconfirmed).toEqual([RULE_ID])
  })

  it('names none to a member who may not, and reads no decisions for them', async () => {
    isCompanyAdminMock.mockResolvedValue(false)
    enqueue({ data: [{ ...rule, version: 1 }] })
    enqueue({ data: { direct_booking_enabled: true } })
    const { status, body } = await parseJsonResponse<ListBody>(await listRules(createMockRequest('/api/rules'), { params: Promise.resolve({}) }))
    expect(status).toBe(200)
    expect(body.autopilot_offered).toEqual([])
    expect(body.autopilot_box_unconfirmed).toEqual([])
    expect(findCalls('suggestion_log', 'select')).toEqual([])
  })

  it('still lists the rules when the decisions or the role cannot be read', async () => {
    enqueue({ data: [{ ...rule, version: 1 }] })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ error: { message: 'boom' } })
    const failedRead = await parseJsonResponse<ListBody>(await listRules(createMockRequest('/api/rules'), { params: Promise.resolve({}) }))
    expect(failedRead.status).toBe(200)
    expect(failedRead.body.data).toHaveLength(1)
    expect(failedRead.body.autopilot_offered).toEqual([])

    isCompanyAdminMock.mockRejectedValue(new Error('no role'))
    enqueue({ data: [{ ...rule, version: 1 }] })
    enqueue({ data: { direct_booking_enabled: true } })
    const failedRole = await parseJsonResponse<ListBody>(await listRules(createMockRequest('/api/rules'), { params: Promise.resolve({}) }))
    expect(failedRole.status).toBe(200)
    expect(failedRole.body.autopilot_offered).toEqual([])
  })
})

describe('GET /api/rules/[id]', () => {
  it('says whether the caller may let the rule book on its own, and still answers when that is unread', async () => {
    const read = async () => {
      enqueue({ data: rule })
      return parseJsonResponse<{ data: { can_manage: boolean } }>(
        await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
      )
    }
    expect((await read()).body.data.can_manage).toBe(true)
    isCompanyAdminMock.mockResolvedValue(false)
    expect((await read()).body.data.can_manage).toBe(false)
    isCompanyAdminMock.mockRejectedValue(new Error('no role'))
    const unread = await read()
    expect(unread.status).toBe(200)
    expect(unread.body.data.can_manage).toBe(false)
  })

  it('rejects a malformed id', async () => {
    const res = await getRule(createMockRequest('/api/rules/nope'), { params: Promise.resolve({ id: 'nope' }) })
    expect(res.status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('returns 404 for a rule of another company', async () => {
    enqueue({ data: null })
    const res = await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) })
    expect(res.status).toBe(404)
  })

  it('returns the rule with this year’s matches by bank text', async () => {
    enqueue({ data: rule })
    enqueue({ data: [{ id: 'tx-1', date: '2026-09-04', description: 'GOOGLE CLOUD EMEA', amount: -412.5, currency: 'SEK', journal_entry_id: 'je-1' }] })
    const { status, body } = await parseJsonResponse<{ data: { rule: { id: string }; matches: Array<{ id: string }> } }>(
      await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
    )
    expect(status).toBe(200)
    expect(body.data.rule.id).toBe(RULE_ID)
    expect(body.data.matches.map((m) => m.id)).toEqual(['tx-1'])
    // The alias filter is built from sanitised names only, each value quoted
    // so a comma or a parenthesis in a name cannot reshape the filter.
    expect(findCalls('transactions', 'or')[0]).toEqual(['description.ilike."%google cloud emea%"'])
  })

  it('returns the rule’s track record from the decision receipts', async () => {
    enqueue({ data: rule })
    enqueue({ data: [] })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { version: 2 } })
    enqueue({
      data: [
        { top: { source_id: `counterparty:${RULE_ID}`, matches_final: true, evidence: { template_version: 2 } } },
        { top: { source_id: `counterparty:${RULE_ID}`, matches_final: false, evidence: { template_version: 1 } } },
      ],
    })
    const { status, body } = await parseJsonResponse<{ data: { track_record: unknown } }>(
      await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
    )
    expect(status).toBe(200)
    expect(body.data.track_record).toEqual({
      decided: 2,
      as_proposed: 1,
      version: 2,
      current: { decided: 1, as_proposed: 1 },
      capped: false,
    })
  })

  it('returns whether the rule has earned booking on its own, from its newest decisions', async () => {
    enqueue({ data: rule })
    enqueue({ data: [] })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { version: 1 } })
    enqueue({ data: [] })
    enqueue({ data: Array.from({ length: 7 }, () => decision(true)) })
    const { status, body } = await parseJsonResponse<{ data: { autopilot: unknown } }>(
      await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
    )
    expect(status).toBe(200)
    expect(body.data.autopilot).toEqual({ earned: true, decided: 7, window: 10 })
  })

  it('marks the matches the rule booked on its own', async () => {
    enqueue({ data: rule })
    enqueue({
      data: [
        { id: 'tx-1', date: '2026-09-04', description: 'GOOGLE CLOUD EMEA', amount: -412.5, currency: 'SEK', journal_entry_id: 'je-1' },
        { id: 'tx-2', date: '2026-08-04', description: 'GOOGLE CLOUD EMEA', amount: -410, currency: 'SEK', journal_entry_id: 'je-2' },
      ],
    })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { version: 1 } })
    enqueue({ data: [] })
    enqueue({ data: [] })
    enqueue({
      data: [
        { id: 'je-1', committed_actor_type: 'system', committed_actor_label: 'Regel som bokför själv' },
        { id: 'je-2', committed_actor_type: 'user', committed_actor_label: null },
      ],
    })
    const { body } = await parseJsonResponse<{ data: { matches: Array<{ id: string; booked_by_rule?: boolean }> } }>(
      await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
    )
    expect(body.data.matches.map((m) => [m.id, m.booked_by_rule ?? false])).toEqual([
      ['tx-1', true],
      ['tx-2', false],
    ])
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('still returns the rule when its track record cannot be read', async () => {
    enqueue({ data: rule })
    enqueue({ data: [] })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { version: 1 } })
    enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const { status, body } = await parseJsonResponse<{ data: { rule: { id: string }; track_record: unknown } }>(
      await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
    )
    expect(status).toBe(200)
    expect(body.data.rule.id).toBe(RULE_ID)
    expect(body.data.track_record).toBeNull()
  })

  it('returns a paused rule with why it was paused', async () => {
    enqueue({ data: { ...rule, mode: 'paused', paused_at: '2026-11-03T09:00:00Z' } })
    enqueue({ data: [] })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { version: 1 } })
    enqueue({ data: [] })
    enqueue({ data: { paused_reason: 'Fel konto efter leverantörsbytet' } })
    const { status, body } = await parseJsonResponse<{ data: { rule: { mode: string; paused_reason: string | null } } }>(
      await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
    )
    expect(status).toBe(200)
    expect(body.data.rule).toMatchObject({ mode: 'paused', paused_reason: 'Fel konto efter leverantörsbytet' })
    expect(findCalls('categorization_templates', 'select')).toContainEqual(['paused_reason'])
  })

  it('reads no reason for a rule that is not paused', async () => {
    enqueue({ data: rule })
    const { body } = await parseJsonResponse<{ data: { rule: { paused_reason: string | null } } }>(
      await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
    )
    expect(body.data.rule.paused_reason).toBeNull()
    expect(findCalls('categorization_templates', 'select')).not.toContainEqual(['paused_reason'])
  })

  it('reads a paused rule as paused without a reason before the column exists', async () => {
    enqueue({ data: { ...rule, mode: 'paused' } })
    enqueue({ data: [] })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { version: 1 } })
    enqueue({ data: [] })
    enqueue({ error: { code: '42703', message: 'column categorization_templates.paused_reason does not exist' } })
    const { status, body } = await parseJsonResponse<{ data: { rule: { paused_reason: string | null } } }>(
      await getRule(createMockRequest(`/api/rules/${RULE_ID}`), { params: Promise.resolve({ id: RULE_ID }) }),
    )
    expect(status).toBe(200)
    expect(body.data.rule.paused_reason).toBeNull()
  })
})

describe('PATCH /api/rules/[id]', () => {
  const patch = (body: unknown) =>
    patchRule(createMockRequest(`/api/rules/${RULE_ID}`, { method: 'PATCH', body }), {
      params: Promise.resolve({ id: RULE_ID }),
    })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    const res = await patch({ always_review: true })
    expect(res.status).toBe(401)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('rejects a body that changes nothing, or an always_review that is not a boolean', async () => {
    expect((await patch({})).status).toBe(400)
    expect((await patch({ always_review: 'yes' })).status).toBe(400)
    expect((await patch({ always_review: true, extra: 1 })).status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('sets a rule to always ask for a review, scoped to the company, and nothing else', async () => {
    enqueue({ data: { ...rule, always_review: true } })
    const { status, body } = await parseJsonResponse<{ data: { always_review: boolean; mode: string } }>(await patch({ always_review: true }))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ always_review: true, mode: 'propose' })
    // Only the flag: the audit trigger logs it as a rule change, the ladder is untouched.
    expect(findCalls('categorization_templates', 'update')[0]).toEqual([{ always_review: true }])
    expect(findCalls('categorization_templates', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['id', RULE_ID],
    ])
  })

  it('lets a rule book with one click again', async () => {
    enqueue({ data: rule })
    const res = await patch({ always_review: false })
    expect(res.status).toBe(200)
    expect(findCalls('categorization_templates', 'update')[0]).toEqual([{ always_review: false }])
  })

  it('returns 404 when the rule to set is not the company’s', async () => {
    enqueue({ data: null })
    expect((await patch({ always_review: true })).status).toBe(404)
  })

  it('rejects an unknown mode', async () => {
    const res = await patch({ mode: 'sideways' })
    expect(res.status).toBe(400)
  })

  it('lets an owner or admin set an earned rule to book on its own', async () => {
    enqueue({ data: rule })
    enqueue({ data: Array.from({ length: 6 }, () => decision(true)) })
    enqueue({ data: { version: 1 } })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { ...rule, mode: 'auto' } })
    const { status, body } = await parseJsonResponse<{ data: { mode: string } }>(await patch({ mode: 'auto' }))
    expect(status).toBe(200)
    expect(body.data.mode).toBe('auto')
    expect(isCompanyAdminMock).toHaveBeenCalledWith(supabase, 'company-1')
    expect(findCalls('categorization_templates', 'update')[0]).toEqual([{ mode: 'auto' }])
    // The gate reads the rule's own decisions, never the ones it booked itself.
    expect(findCalls('suggestion_log', 'neq')).toEqual([
      ['outcome', 'dismissed'],
      ['actor_type', 'system'],
    ])
    expect(findCalls('suggestion_log', 'eq')).toContainEqual(['suggestions->0->>source_id', `counterparty:${RULE_ID}`])
  })

  it('takes the amount limit with the auto step', async () => {
    enqueue({ data: rule })
    enqueue({ data: Array.from({ length: 6 }, () => decision(true)) })
    enqueue({ data: { version: 1 } })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { ...rule, mode: 'auto' } })
    expect((await patch({ mode: 'auto', auto_amount_limit: 0 })).status).toBe(200)
    expect(findCalls('categorization_templates', 'update')[0]).toEqual([{ mode: 'auto', auto_amount_limit: 0 }])
  })

  it('rejects an amount limit that is none of the three', async () => {
    for (const auto_amount_limit of [5, 100, -1, '10', null]) expect((await patch({ auto_amount_limit })).status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('widens the limit of a rule that books on its own for an owner or admin only', async () => {
    isCompanyAdminMock.mockResolvedValue(false)
    enqueue({ data: { ...rule, mode: 'auto', auto_amount_limit: 0 } })
    expect((await patch({ auto_amount_limit: 25 })).status).toBe(403)
    expect(findCalls('categorization_templates', 'update')).toEqual([])
    isCompanyAdminMock.mockResolvedValue(true)
    enqueue({ data: { ...rule, mode: 'auto', auto_amount_limit: 0 } })
    enqueue({ data: { ...rule, mode: 'auto' } })
    expect((await patch({ auto_amount_limit: 25 })).status).toBe(200)
    expect(findCalls('categorization_templates', 'update')[0]).toEqual([{ auto_amount_limit: 25 }])
  })

  it('lets a member narrow the limit, and set any on a rule that only proposes', async () => {
    isCompanyAdminMock.mockResolvedValue(false)
    enqueue({ data: { ...rule, mode: 'auto', auto_amount_limit: 25 } })
    enqueue({ data: { ...rule, mode: 'auto' } })
    expect((await patch({ auto_amount_limit: 10 })).status).toBe(200)
    enqueue({ data: { ...rule, auto_amount_limit: 0 } })
    enqueue({ data: rule })
    expect((await patch({ auto_amount_limit: 25 })).status).toBe(200)
  })

  it('returns 404 when the rule to limit is not the company’s', async () => {
    enqueue({ data: null })
    expect((await patch({ auto_amount_limit: 0 })).status).toBe(404)
    expect(findCalls('categorization_templates', 'update')).toEqual([])
  })

  it('refuses the auto step to a member who is not an owner or admin', async () => {
    isCompanyAdminMock.mockResolvedValue(false)
    const res = await patch({ mode: 'auto' })
    expect(res.status).toBe(403)
    expect(findCalls('categorization_templates', 'update')).toEqual([])
  })

  it('refuses the auto step to a rule that does not propose today', async () => {
    enqueue({ data: { ...rule, mode: 'paused' } })
    const { status, body } = await parseJsonResponse<{ code: string }>(await patch({ mode: 'auto' }))
    expect(status).toBe(409)
    expect(body.code).toBe('RULE_AUTOPILOT_NOT_FROM_MODE')
    expect(findCalls('categorization_templates', 'update')).toEqual([])
  })

  it('refuses the auto step to a rule whose newest decisions were not all booked as it proposed', async () => {
    enqueue({ data: rule })
    enqueue({ data: [decision(true), decision(false), decision(true), decision(true), decision(true), decision(true)] })
    enqueue({ data: { version: 1 } })
    const { status, body } = await parseJsonResponse<{ code: string; details: { earned: boolean; reason: string; clean: number; needed: number } }>(
      await patch({ mode: 'auto' }),
    )
    expect(status).toBe(409)
    expect(body.code).toBe('RULE_AUTOPILOT_NOT_EARNED')
    expect(body.details).toMatchObject({ earned: false, reason: 'not_clean', clean: 1, needed: 9 })
    expect(findCalls('categorization_templates', 'update')).toEqual([])
  })

  it('refuses the auto step to a rule whose reverse-charge box is unconfirmed, and says so', async () => {
    const [newest, ...rest] = Array.from({ length: 10 }, () => decision(true))
    enqueue({ data: rule })
    enqueue({ data: [{ ...newest, top: { ...newest.top, evidence: { template_version: 1, reverse_charge_box_unconfirmed: true } } }, ...rest] })
    enqueue({ data: { version: 1 } })
    enqueue({ data: { direct_booking_enabled: true } })
    const { status, body } = await parseJsonResponse<{ error: string; code: string; details: unknown }>(await patch({ mode: 'auto' }))
    expect(status).toBe(409)
    expect(body.code).toBe('RULE_AUTOPILOT_NOT_EARNED')
    expect(body.details).toEqual({ earned: false, reason: 'box_unconfirmed' })
    expect(body.error).toMatch(/Rutan för omvänd moms/)
    expect(findCalls('categorization_templates', 'update')).toEqual([])
  })

  it('refuses the auto step to a rule with too few decisions', async () => {
    enqueue({ data: rule })
    enqueue({ data: [decision(true), decision(true)] })
    enqueue({ data: { version: 1 } })
    const { status, body } = await parseJsonResponse<{ code: string; details: { reason: string; needed: number } }>(await patch({ mode: 'auto' }))
    expect(status).toBe(409)
    expect(body.details).toMatchObject({ reason: 'too_few', needed: 3 })
  })

  it.each([
    ['a rule set to always ask', { always_review: true }, true, 'always_review'],
    ['a rule whose moms is unknown', { vat_treatment: 'unknown' }, true, 'vat_unknown'],
    ['a company that switched one click off', {}, false, 'company_off'],
  ])('refuses the auto step to %s, however much it has earned', async (_what, overrides, enabled, reason) => {
    enqueue({ data: { ...rule, ...overrides } })
    enqueue({ data: Array.from({ length: 10 }, () => decision(true)) })
    enqueue({ data: { version: 1 } })
    enqueue({ data: { direct_booking_enabled: enabled } })
    const { status, body } = await parseJsonResponse<{ code: string; details: { reason: string } }>(await patch({ mode: 'auto' }))
    expect(status).toBe(409)
    expect(body.code).toBe('RULE_AUTOPILOT_ALWAYS_REVIEWED')
    expect(body.details).toEqual({ reason })
    expect(findCalls('categorization_templates', 'update')).toEqual([])
  })

  it('lets a rule set to always ask book on its own when the same press lifts the review', async () => {
    enqueue({ data: { ...rule, always_review: true } })
    enqueue({ data: Array.from({ length: 6 }, () => decision(true)) })
    enqueue({ data: { version: 1 } })
    enqueue({ data: { direct_booking_enabled: true } })
    enqueue({ data: { ...rule, mode: 'auto' } })
    const res = await patch({ mode: 'auto', always_review: false })
    expect(res.status).toBe(200)
    expect(findCalls('categorization_templates', 'update')[0]).toEqual([{ mode: 'auto', always_review: false }])
  })

  it('refuses the auto step together with a review of every hit', async () => {
    enqueue({ data: rule })
    enqueue({ data: Array.from({ length: 6 }, () => decision(true)) })
    enqueue({ data: { version: 1 } })
    enqueue({ data: { direct_booking_enabled: true } })
    const { status, body } = await parseJsonResponse<{ code: string }>(await patch({ mode: 'auto', always_review: true }))
    expect(status).toBe(409)
    expect(body.code).toBe('RULE_AUTOPILOT_ALWAYS_REVIEWED')
    expect(findCalls('categorization_templates', 'update')).toEqual([])
  })

  it('returns 404 for the auto step on a rule that is not the company’s', async () => {
    enqueue({ data: null })
    expect((await patch({ mode: 'auto' })).status).toBe(404)
  })

  it('pauses a rule with why, trimmed', async () => {
    enqueue({ data: { ...rule, mode: 'paused', paused_at: '2026-09-07T10:00:00Z' } })
    const { status, body } = await parseJsonResponse<{ data: { mode: string } }>(
      await patch({ mode: 'paused', paused_reason: '  Fel konto efter leverantörsbytet ' }),
    )
    expect(status).toBe(200)
    expect(body.data.mode).toBe('paused')
    expect(findCalls('categorization_templates', 'update')[0]).toEqual([
      { mode: 'paused', paused_reason: 'Fel konto efter leverantörsbytet' },
    ])
  })

  it('refuses a pause without a reason, with an empty one or with one over 200 characters', async () => {
    expect((await patch({ mode: 'paused' })).status).toBe(400)
    expect((await patch({ mode: 'paused', paused_reason: '   ' })).status).toBe(400)
    expect((await patch({ mode: 'paused', paused_reason: 'x'.repeat(201) })).status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('takes a reason of exactly 200 characters', async () => {
    enqueue({ data: { ...rule, mode: 'paused' } })
    expect((await patch({ mode: 'paused', paused_reason: 'x'.repeat(200) })).status).toBe(200)
  })

  it('refuses a reason without a pause', async () => {
    expect((await patch({ mode: 'propose', paused_reason: 'Fel konto' })).status).toBe(400)
    expect((await patch({ always_review: true, paused_reason: 'Fel konto' })).status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('still pauses before the reason column exists, without the reason', async () => {
    enqueue({ error: { code: 'PGRST204', message: "Could not find the 'paused_reason' column" } })
    enqueue({ data: { ...rule, mode: 'paused' } })
    const res = await patch({ mode: 'paused', paused_reason: 'Fel konto' })
    expect(res.status).toBe(200)
    expect(findCalls('categorization_templates', 'update')).toEqual([
      [{ mode: 'paused', paused_reason: 'Fel konto' }],
      [{ mode: 'paused' }],
    ])
  })

  it('resumes a rule without a reason', async () => {
    enqueue({ data: rule })
    expect((await patch({ mode: 'propose' })).status).toBe(200)
    expect(findCalls('categorization_templates', 'update')[0]).toEqual([{ mode: 'propose' }])
  })

  it('returns 404 when the rule is not the company’s', async () => {
    enqueue({ data: null })
    const res = await patch({ mode: 'propose' })
    expect(res.status).toBe(404)
  })
})

describe('DELETE /api/rules/[id]', () => {
  const remove = (id = RULE_ID) =>
    deleteRule(createMockRequest(`/api/rules/${id}`, { method: 'DELETE' }), { params: Promise.resolve({ id }) })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await remove()).status).toBe(401)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('returns 403 for a member who may only read', async () => {
    vi.mocked(requireWritePermission).mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    expect((await remove()).status).toBe(403)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('rejects a malformed id', async () => {
    expect((await remove('nope')).status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('returns 404 when the rule is not the company’s', async () => {
    enqueue({ data: null })
    expect((await remove()).status).toBe(404)
  })

  it('deletes the one rule, scoped to the company', async () => {
    enqueue({ data: rule })
    enqueue({ data: [] }) // no auto-learned rows
    enqueue({ data: { id: RULE_ID } })
    const { status, body } = await parseJsonResponse<{ data: { id: string } }>(await remove())
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: RULE_ID })
    expect(findCalls('categorization_templates', 'delete')).toHaveLength(1)
    expect(findCalls('categorization_templates', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['id', RULE_ID],
      ['company_id', 'company-1'],
      ['id', RULE_ID],
    ])
    expect(findCalls('mapping_rules', 'delete')).toHaveLength(0)
  })

  it('takes the auto-learned rows of the rule with it, and no other row', async () => {
    const row = { id: 'learned-1', company_id: 'company-1', source: 'auto', merchant_pattern: 'Google Cloud EMEA', debit_account: '6540', credit_account: '1930' }
    enqueue({ data: rule })
    enqueue({
      data: [
        row,
        { ...row, id: 'refund', debit_account: '1930', credit_account: '3001' },
        { ...row, id: 'other-merchant', merchant_pattern: 'Clas Ohlson' },
      ],
    })
    enqueue({}) // the learned rows' delete
    enqueue({ data: { id: RULE_ID } })
    expect((await remove()).status).toBe(200)
    expect(findCalls('mapping_rules', 'delete')).toHaveLength(1)
    expect(findCalls('mapping_rules', 'in')).toEqual([['id', ['learned-1']]])
    expect(findCalls('mapping_rules', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['source', 'auto'],
      ['company_id', 'company-1'],
    ])
  })

  it('keeps the rule when its auto-learned rows could not be deleted', async () => {
    enqueue({ data: rule })
    enqueue({ data: [{ id: 'learned-1', company_id: 'company-1', source: 'auto', merchant_pattern: 'Google Cloud EMEA', debit_account: '6540', credit_account: '1930' }] })
    enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    expect((await remove()).status).toBe(500)
    expect(findCalls('categorization_templates', 'delete')).toHaveLength(0)
  })

  it('answers a failed delete as an error, never as deleted', async () => {
    enqueue({ data: rule })
    enqueue({ data: [] })
    enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const { status, body } = await parseJsonResponse<{ data?: unknown; error?: string }>(await remove())
    expect(status).toBe(500)
    expect(body.data).toBeUndefined()
    expect(body.error).toBeTruthy()
  })
})

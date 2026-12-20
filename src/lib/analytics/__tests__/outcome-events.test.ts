import { describe, expect, it, vi, beforeEach } from 'vitest'

const capture = vi.fn()
const posthog = { capture }
let enabled = true
vi.mock('@/lib/analytics/posthog-server', () => ({ getPostHogServer: () => (enabled ? posthog : null) }))

const { captureOutcome, entryOutcome, postedBy, proposalOutcome } = await import('../outcome-events')

beforeEach(() => {
  vi.clearAllMocks()
  enabled = true
})

describe('a posted verifikat as an outcome', () => {
  it('counts the daily work, with who posted it', () => {
    expect(entryOutcome({ source_type: 'bank_transaction', committed_actor_type: null })).toEqual({
      event: 'outcome_entry_posted',
      properties: { source_type: 'bank_transaction', posted_by: 'person' },
    })
    expect(entryOutcome({ source_type: 'supplier_invoice_registered', committed_actor_type: 'mcp_oauth' })?.properties.posted_by).toBe('agent')
    expect(entryOutcome({ source_type: 'manual', committed_actor_type: 'cron' })?.properties.posted_by).toBe('system')
  })

  it('leaves out imports, the year’s opening and closing, a storno’s reversing half and what the system books itself', () => {
    for (const source_type of ['import', 'opening_balance', 'year_end', 'result_appropriation', 'storno', 'system', 'currency_revaluation'] as const) {
      expect(entryOutcome({ source_type, committed_actor_type: null })).toBeNull()
    }
    expect(entryOutcome({ source_type: 'correction', committed_actor_type: null })).not.toBeNull()
  })

  it('reads an unknown actor as an agent, a person and the system by name', () => {
    expect(postedBy('user')).toBe('person')
    expect(postedBy('system')).toBe('system')
    expect(postedBy('service_account')).toBe('agent')
  })
})

describe('a decided proposal as an outcome', () => {
  const payload = { operationType: 'categorize_transaction', actorType: 'mcp_oauth' as const, riskLevel: 'low' as const, rejectionCategory: 'wrong_account' as never }

  it('says approved or rejected, what kind and who staged it, and the reason only for a rejection', () => {
    expect(proposalOutcome('approved', payload)).toEqual({
      event: 'outcome_proposal_decided',
      properties: { decision: 'approved', operation_type: 'categorize_transaction', staged_by: 'mcp_oauth', risk_level: 'low', rejection_category: null },
    })
    expect(proposalOutcome('rejected', payload).properties.rejection_category).toBe('wrong_account')
  })
})

describe('sending an outcome', () => {
  it('sends it per company, never per person, with kinds only', () => {
    captureOutcome('company-1', entryOutcome({ source_type: 'bank_transaction', committed_actor_type: null }))
    expect(capture).toHaveBeenCalledWith({
      distinctId: 'company:company-1',
      event: 'outcome_entry_posted',
      properties: { source_type: 'bank_transaction', posted_by: 'person', company_id: 'company-1' },
      groups: { company: 'company-1' },
    })
  })

  it('does nothing for no outcome or without analytics, and never throws', () => {
    captureOutcome('company-1', null)
    enabled = false
    captureOutcome('company-1', entryOutcome({ source_type: 'manual', committed_actor_type: null }))
    expect(capture).not.toHaveBeenCalled()
    enabled = true
    capture.mockImplementationOnce(() => { throw new Error('down') })
    expect(() => captureOutcome('company-1', entryOutcome({ source_type: 'manual', committed_actor_type: null }))).not.toThrow()
  })
})

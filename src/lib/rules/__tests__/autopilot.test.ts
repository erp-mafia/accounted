import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BookingProposal } from '@/lib/bookkeeping/proposal'
import type { CommitActor } from '@/lib/bookkeeping/actor-context'
import type { RuleDecision } from '../autopilot-gate'

const snapshotSuggestionsMock = vi.fn()
const readRuleRecentDecisionsMock = vi.fn()
const readRuleAmountLimitMock = vi.fn()
const categorizeTransactionMock = vi.fn()
const filedWarningMock = vi.fn()
const bookedInvoiceMock = vi.fn()
const actors: CommitActor[] = []

vi.mock('@/lib/suggestion-log/record', () => ({
  snapshotSuggestions: (...args: unknown[]) => snapshotSuggestionsMock(...args),
}))
vi.mock('../track-record', async (original) => ({
  ...(await original<typeof import('../track-record')>()),
  readRuleRecentDecisions: (...args: unknown[]) => readRuleRecentDecisionsMock(...args),
}))
vi.mock('../service', () => ({
  readRuleAmountLimit: (...args: unknown[]) => readRuleAmountLimitMock(...args),
}))
vi.mock('@/lib/transactions/categorize-core', () => ({
  categorizeTransaction: (...args: unknown[]) => categorizeTransactionMock(...args),
}))
vi.mock('@/lib/transactions/filed-vat-categorize', () => ({
  filedPeriodOfCategorize: (...args: unknown[]) => filedWarningMock(...args),
}))
vi.mock('@/lib/operations/booked-invoice-warning', () => ({
  bookedInvoicesOf: (...args: unknown[]) => bookedInvoiceMock(...args),
}))
/** Who asks right now: null is the caller of the sync, such as an API key. */
let acting: CommitActor | null = null
vi.mock('@/lib/bookkeeping/actor-context-node', () => ({
  runWithActor: async (actor: CommitActor, fn: () => Promise<unknown>) => {
    actors.push(actor)
    acting = actor
    try {
      return await fn()
    } finally {
      acting = null
    }
  },
}))

import { autoBookByRule, companyHasAutoRule, ruleAutopilotEnabled } from '../autopilot'
import { RULE_AUTOPILOT_ACTOR_LABEL } from '../model'
import { createQueuedMockSupabase } from '@/tests/helpers'

const RULE = '11111111-1111-4111-8111-111111111111'
const TX = { id: 'tx-1', amount: -499, merchant_name: 'Google Cloud' }

function ruleProposal(overrides: Partial<BookingProposal> = {}): BookingProposal {
  return {
    template_id: `counterparty:${RULE}`,
    source: 'counterparty',
    booking: { kind: 'counterparty', counterparty_template_id: RULE },
    name_sv: 'Google Cloud',
    name_en: 'Google Cloud',
    group: 'counterparty',
    debit_account: '6540',
    credit_account: '1930',
    confidence: 0.9,
    description_sv: '',
    risk_level: 'LOW',
    requires_review: false,
    vat_treatment: 'standard_25',
    seen_count: 12,
    rule_mode: 'auto',
    template_version: 2,
    rule_own: true,
    ...overrides,
  } as BookingProposal
}

function snapshotWith(proposals: BookingProposal[], directBooking: { enabled: boolean } | null = { enabled: true }) {
  return { companyId: 'company-1', directBooking: directBooking ?? undefined, byTransaction: new Map([[TX.id, { proposals, read: null, documentId: null, inputHash: null }]]) }
}

const clean = (n: number, amount = -499, version: number | null = 2): RuleDecision[] =>
  Array.from({ length: n }, () => ({ asProposed: true, boxUnconfirmed: false, amount, counterparty: 'google cloud', version }))

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const book = () => autoBookByRule(supabase as never, 'company-1', 'user-1', TX)

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  actors.length = 0
  snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal()]))
  readRuleRecentDecisionsMock.mockResolvedValue(clean(6))
  readRuleAmountLimitMock.mockResolvedValue(25)
  filedWarningMock.mockResolvedValue(null)
  bookedInvoiceMock.mockResolvedValue([])
  categorizeTransactionMock.mockResolvedValue({ ok: true, dryRun: false, booked: { journal_entry_id: 'je-1', journal_entry_created: true } })
})

describe('autoBookByRule', () => {
  it('books the line exactly as its one click would, as the system actor under the rule’s label', async () => {
    expect(await book()).toEqual({ booked: true, journalEntryId: 'je-1', templateId: RULE })
    const [, userId, companyId, txId, input, options] = categorizeTransactionMock.mock.calls[0]
    expect([userId, companyId, txId]).toEqual(['user-1', 'company-1', 'tx-1'])
    expect(input).toEqual({ is_business: true, counterparty_template_id: RULE, proposal_id: `counterparty:${RULE}`, review_shown: false })
    expect(options).toMatchObject({ onBooked: 'refuse', withoutReview: true })
    // Nobody chose it: no decision receipt, nothing learnt, and the link names the rule.
    expect(options.unattended).toEqual({ basis: 'system_derived', evidence: { rule_id: `counterparty:${RULE}` } })
    // The snapshot the decision was made on is the one the booking records.
    expect(options.suggestionSnapshot).toBe(await snapshotSuggestionsMock.mock.results[0].value)
    // The questions before it are asked as the same actor.
    expect(new Set(actors.map((actor) => JSON.stringify(actor)))).toEqual(
      new Set([JSON.stringify({ type: 'system', label: RULE_AUTOPILOT_ACTOR_LABEL, userId: 'user-1', withoutReview: true })]),
    )
    expect(readRuleRecentDecisionsMock).toHaveBeenCalledWith(supabase, 'company-1', RULE)
  })

  it('carries the rule’s dimensions', async () => {
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ default_dimensions: { '1': 'ST' } })]))
    await book()
    expect(categorizeTransactionMock.mock.calls[0][4]).toMatchObject({ dimensions: { '1': 'ST' } })
  })

  it('leaves a line whose first suggestion is not a rule on auto', async () => {
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ rule_mode: 'propose' })]))
    expect(await book()).toEqual({ booked: false, reason: 'no_auto_rule' })
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ source: 'catalog' }), ruleProposal()]))
    expect(await book()).toEqual({ booked: false, reason: 'no_auto_rule' })
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([]))
    expect(await book()).toEqual({ booked: false, reason: 'no_auto_rule' })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })

  it('leaves a line whose snapshot failed', async () => {
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal()], null))
    expect(await book()).toEqual({ booked: false, reason: 'no_snapshot' })
  })

  it('honours the company’s and the rule’s say before any evidence', async () => {
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal()], { enabled: false }))
    expect(await book()).toMatchObject({ booked: false, reason: 'review_company_off' })
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ rule_always_review: true })]))
    expect(await book()).toMatchObject({ booked: false, reason: 'review_rule_always_review' })
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ review_blocked: true })]))
    expect(await book()).toMatchObject({ booked: false, reason: 'review_booking_blocked' })
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ contested: true })]))
    expect(await book()).toMatchObject({ booked: false, reason: 'review_evidence' })
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ remembered_reverse_charge_kind: 'non_eu_services' })]))
    expect(await book()).toMatchObject({ booked: false, reason: 'review_evidence' })
    snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ vat_unknown: true })]))
    expect(await book()).toMatchObject({ booked: false, reason: 'review_evidence' })
    expect(readRuleRecentDecisionsMock).not.toHaveBeenCalled()
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })

  it('leaves a line when the rule has not earned it', async () => {
    readRuleRecentDecisionsMock.mockResolvedValue([{ ...clean(1)[0], asProposed: false }, ...clean(6)])
    expect(await book()).toEqual({ booked: false, reason: 'not_earned_not_clean', templateId: RULE })
    readRuleRecentDecisionsMock.mockResolvedValue(clean(3))
    expect(await book()).toEqual({ booked: false, reason: 'not_earned_too_few', templateId: RULE })
    // Decisions on an earlier version of the rule do not vouch for this one.
    readRuleRecentDecisionsMock.mockResolvedValue(clean(6, -499, 1))
    expect(await book()).toMatchObject({ booked: false, reason: 'not_earned_not_clean' })
    // The newest decision had its reverse-charge box unconfirmed.
    readRuleRecentDecisionsMock.mockResolvedValue([{ ...clean(1)[0], boxUnconfirmed: true }, ...clean(9)])
    expect(await book()).toEqual({ booked: false, reason: 'not_earned_box_unconfirmed', templateId: RULE })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })

  it('leaves a line that does not look like the ones it earned it on', async () => {
    readRuleRecentDecisionsMock.mockResolvedValue(clean(6, -100))
    expect(await book()).toEqual({ booked: false, reason: 'line_amount', templateId: RULE })
    readRuleRecentDecisionsMock.mockResolvedValue(clean(6, 499))
    expect(await book()).toEqual({ booked: false, reason: 'line_direction', templateId: RULE })
    // An alias, or a name a few letters off, matched a line the rule was never proven on.
    readRuleRecentDecisionsMock.mockResolvedValue(clean(6))
    expect(await autoBookByRule(supabase as never, 'company-1', 'user-1', { ...TX, merchant_name: 'Acme AB' })).toEqual({
      booked: false, reason: 'line_counterparty', templateId: RULE,
    })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })

  it('holds the line to the limit chosen for the rule', async () => {
    // Booked at 419 so far: 499 is 19 percent more.
    readRuleRecentDecisionsMock.mockResolvedValue(clean(6, -419))
    expect(await book()).toMatchObject({ booked: true })
    for (const limit of [10, 0]) {
      readRuleAmountLimitMock.mockResolvedValue(limit)
      expect(await book()).toEqual({ booked: false, reason: 'line_amount', templateId: RULE })
    }
    expect(readRuleAmountLimitMock).toHaveBeenCalledWith(supabase, 'company-1', RULE)
    expect(categorizeTransactionMock).toHaveBeenCalledTimes(1)
  })

  it('leaves a line whose rule’s limit cannot be read', async () => {
    readRuleAmountLimitMock.mockRejectedValue(new Error('canceling statement due to statement timeout'))
    expect(await book()).toEqual({ booked: false, reason: 'failed' })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })

  it('leaves a line dated in a momsperiod whose declaration is filed', async () => {
    filedWarningMock.mockResolvedValue({ code: 'VAT_PERIOD_FILED' })
    expect(await book()).toEqual({ booked: false, reason: 'filed_vat_period', templateId: RULE })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })

  it('leaves a line when the filed momsperiod cannot be judged: a failed check, or a dry run without lines', async () => {
    filedWarningMock.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
    expect(await book()).toEqual({ booked: false, reason: 'failed' })
    filedWarningMock.mockResolvedValueOnce('no_lines')
    expect(await book()).toEqual({ booked: false, reason: 'filed_vat_period_unread', templateId: RULE })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()
  })

  it('leaves a line when it cannot be told whether its invoice is booked already', async () => {
    bookedInvoiceMock.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
    expect(await book()).toEqual({ booked: false, reason: 'failed' })
    expect(categorizeTransactionMock).not.toHaveBeenCalled()

    // A copy is found, and what this line would post is not known: the dry run was refused.
    categorizeTransactionMock.mockImplementation(async (...args: unknown[]) =>
      (args[5] as { dryRun?: boolean }).dryRun
        ? { ok: false, code: 'PERIOD_LOCKED', details: { reason: 'lookup_failed' } }
        : { ok: true, dryRun: false, booked: { journal_entry_id: 'je-1', journal_entry_created: true } },
    )
    bookedInvoiceMock.mockImplementationOnce(async (_supabase, _companyId, asked) => {
      await asked.lines()
      return []
    })
    expect(await book()).toEqual({ booked: false, reason: 'failed' })
    expect(categorizeTransactionMock.mock.calls.every(([, , , , , options]) => options.dryRun)).toBe(true)
  })

  it('leaves a line whose invoice is on a verifikat already, asked as the actor that books and with the lines it would post', async () => {
    const preview = [{ account_number: '6540', debit_amount: 499, credit_amount: 0 }]
    categorizeTransactionMock.mockResolvedValue({ ok: true, dryRun: true, preview: { would_create_journal_entry: true, lines: preview } })
    bookedInvoiceMock.mockImplementationOnce(async (_supabase, companyId, asked) => {
      expect([companyId, asked.transactionIds, await asked.lines(), acting?.type]).toEqual(['company-1', ['tx-1'], preview, 'system'])
      return [{ code: 'INVOICE_ALREADY_BOOKED' }]
    })
    expect(await book()).toEqual({ booked: false, reason: 'invoice_already_booked', templateId: RULE })
    expect(categorizeTransactionMock.mock.calls.every(([, , , , , options]) => options.dryRun)).toBe(true)
  })

  describe('a rule on the leasing or hire of a personbil', () => {
    /** What the rule would post of 1 000 kr: its dry run, then the booking itself. */
    function posts(inputVat: number) {
      snapshotSuggestionsMock.mockResolvedValue(snapshotWith([ruleProposal({ debit_account: '5615' })]))
      readRuleRecentDecisionsMock.mockResolvedValue(clean(6))
      enqueue({ data: { debit_account: '5615', credit_account: '1930', line_pattern: null } })
      const line = (account_number: string, debit_amount: number, credit_amount = 0) => ({ account_number, debit_amount, credit_amount })
      categorizeTransactionMock.mockImplementation(async (...args: unknown[]) =>
        (args[5] as { dryRun?: boolean }).dryRun
          ? {
              ok: true,
              dryRun: true,
              preview: { would_create_journal_entry: true, lines: [line('5615', 1000 - inputVat), line('2641', inputVat), line('1930', 0, 1000)] },
            }
          : { ok: true, dryRun: false, booked: { journal_entry_id: 'je-1', journal_entry_created: true } },
      )
    }
    const bookings = () => categorizeTransactionMock.mock.calls.filter(([, , , , , options]) => !(options as { dryRun?: boolean }).dryRun)

    it('leaves a line that would deduct more than half its moms: that is a person’s to confirm', async () => {
      posts(200)
      expect(await book()).toEqual({ booked: false, reason: 'personbil_vat', templateId: RULE })
      expect(bookings()).toHaveLength(0)
    })

    it('judges the lines the booking would post: the dry run gets the booking’s own options', async () => {
      posts(100)
      await book()
      const [dry, live] = categorizeTransactionMock.mock.calls.map(([, , , , input, options]) => ({ input, options: options as Record<string, unknown> }))
      expect(dry.input).toEqual(live.input)
      for (const option of ['onBooked', 'withoutReview', 'unattended']) expect(dry.options[option]).toEqual(live.options[option])
    })

    it('leaves a line whose check fails: nobody is there to notice', async () => {
      posts(200)
      reset()
      enqueue({ data: null, error: { message: 'canceling statement due to statement timeout' } })
      expect(await book()).toEqual({ booked: false, reason: 'failed' })
      expect(bookings()).toHaveLength(0)
    })

    it('leaves a line whose dry run is refused: nobody has seen what it would deduct', async () => {
      posts(200)
      const answer = categorizeTransactionMock.getMockImplementation()!
      categorizeTransactionMock.mockImplementation(async (...args: unknown[]) =>
        (args[5] as { dryRun?: boolean }).dryRun ? { ok: false, code: 'PERIOD_LOCKED', details: { reason: 'lookup_failed' } } : answer(...args),
      )
      expect(await book()).toEqual({ booked: false, reason: 'personbil_vat_unread', templateId: RULE })
      expect(bookings()).toHaveLength(0)
    })

    it('asks both questions as the actor that books, not as the API key whose sync brought the line', async () => {
      posts(200)
      const asked: (string | undefined)[] = []
      const answer = categorizeTransactionMock.getMockImplementation()!
      categorizeTransactionMock.mockImplementation(async (...args: unknown[]) => {
        asked.push(acting?.type)
        return answer(...args)
      })
      filedWarningMock.mockImplementation(async () => {
        asked.push(acting?.type)
        return null
      })
      expect(await book()).toEqual({ booked: false, reason: 'personbil_vat', templateId: RULE })
      expect(asked).toEqual(['system', 'system'])
    })

    it('books one that deducts half, as the same actor', async () => {
      posts(100)
      const asked: (string | undefined)[] = []
      const answer = categorizeTransactionMock.getMockImplementation()!
      categorizeTransactionMock.mockImplementation(async (...args: unknown[]) => {
        asked.push(acting?.type)
        return answer(...args)
      })
      expect(await book()).toEqual({ booked: true, journalEntryId: 'je-1', templateId: RULE })
      expect(asked).toEqual(['system', 'system'])
    })
  })

  it('reports a refusal of the booking path as a line left alone', async () => {
    categorizeTransactionMock.mockResolvedValue({ ok: false, code: 'TX_CATEGORIZE_POSSIBLE_DUPLICATE' })
    expect(await book()).toEqual({ booked: false, reason: 'refused_TX_CATEGORIZE_POSSIBLE_DUPLICATE', templateId: RULE })
  })

  it('never throws: a failure is a line that keeps its suggestion', async () => {
    readRuleRecentDecisionsMock.mockRejectedValue(new Error('timeout'))
    expect(await book()).toEqual({ booked: false, reason: 'failed' })
  })
})

describe('companyHasAutoRule', () => {
  const queued = createQueuedMockSupabase()
  beforeEach(() => queued.reset())

  it('asks for one active rule on auto of the company', async () => {
    queued.enqueue({ data: [{ id: RULE }] })
    expect(await companyHasAutoRule(queued.supabase as never, 'company-1')).toBe(true)
    expect(queued.findCalls('categorization_templates', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['mode', 'auto'],
      ['is_active', true],
    ])
  })

  it('answers no when there is none, and when it cannot tell', async () => {
    queued.enqueue({ data: [] })
    expect(await companyHasAutoRule(queued.supabase as never, 'company-1')).toBe(false)
    queued.enqueue({ error: { message: 'timeout' } })
    expect(await companyHasAutoRule(queued.supabase as never, 'company-1')).toBe(false)
  })

  it('never throws into the sync around it: a client that cannot run the read is no', async () => {
    const broken = { from: () => ({ select: () => { throw new TypeError('not a function') } }) }
    await expect(companyHasAutoRule(broken as never, 'company-1')).resolves.toBe(false)
  })
})

describe('ruleAutopilotEnabled', () => {
  it('is on unless switched off', () => {
    const before = process.env.RULE_AUTOPILOT
    try {
      delete process.env.RULE_AUTOPILOT
      expect(ruleAutopilotEnabled()).toBe(true)
      for (const off of ['off', '0', 'false', ' OFF ']) {
        process.env.RULE_AUTOPILOT = off
        expect(ruleAutopilotEnabled()).toBe(false)
      }
      process.env.RULE_AUTOPILOT = 'on'
      expect(ruleAutopilotEnabled()).toBe(true)
    } finally {
      if (before === undefined) delete process.env.RULE_AUTOPILOT
      else process.env.RULE_AUTOPILOT = before
    }
  })
})

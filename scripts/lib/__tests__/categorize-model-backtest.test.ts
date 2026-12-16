import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { StructuredAnswerError } from '@/lib/ai/structured-answer-error'
import type { GenerateStructuredRequest, GenerateStructuredResult } from '@/lib/ai/types'
import type { AccountCandidate, AccountSelection, SelectAccountInput } from '@/lib/agent/categorize/select-account'
import { LEGAL_PROVIDER } from '@/lib/legal/documents'
import type { LoggedSuggestion } from '@/lib/suggestion-log/classify'
import {
  answeredVatCase,
  answeredVatRate,
  bookedVatCase,
  bookedVatRate,
  Budget,
  callCeilingUsd,
  callEstimateUsd,
  chanceOf,
  costUsd,
  draw,
  estimateRow,
  failureCode,
  merchantsNeeded,
  MODELS,
  ownCompanyId,
  plannedHeader,
  questionFor,
  readOnlyFetch,
  report,
  runModels,
  scoreDraws,
  slateBeforeBooking,
  testRows,
  vatCaseIsRight,
  whatRowsCanShow,
  type Asker,
  type BankRow,
  type BookedLine,
  type Books,
  type Entry,
  type LoggedDecision,
  type Run,
  type Score,
  type ScoredRow,
  type TestRow,
} from '../categorize-model-backtest'

const COMPANY = '11111111-1111-4111-8111-111111111111'

/** A client whose company has this org number. */
function companyWith(orgNumber: string | null): SupabaseClient {
  const chain: Record<string, unknown> = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: { org_number: orgNumber, entity_type: 'aktiebolag' }, error: null }) }
  return { from: () => chain } as unknown as SupabaseClient
}

const debit = (account: string, amount: number): BookedLine => ({ account, debit: amount, credit: 0 })
const credit = (account: string, amount: number): BookedLine => ({ account, debit: 0, credit: amount })
const NO_CHART = new Map()

const CAND: AccountCandidate = { account: '5410', label: 'Förbrukningsinventarier', vatTreatment: 'standard_25', source: 'counterparty_template', confidence: 0.9 }

function question(over: Partial<SelectAccountInput> = {}): SelectAccountInput {
  return {
    transaction: { merchantName: 'Exempelbutiken', description: 'Kortköp', amount: -125, date: '2026-11-02', currency: 'SEK' },
    underlag: '',
    candidates: [CAND],
    entityType: 'aktiebolag',
    vatRegistered: true,
    ...over,
  }
}

const answer = (choice: string, moms = 'sverige', usage = { inputTokens: 2000, outputTokens: 100 }): GenerateStructuredResult => ({
  value: { reasoning: 'r', choice, moms, confidence: 'high' },
  model: 'm',
  usage: { ...usage, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
})
const always = (choice: string, moms?: string): Asker => ({ generateStructured: async () => answer(choice, moms) })

function suggestion(over: Partial<LoggedSuggestion> & { account: string }): LoggedSuggestion {
  const { account, ...rest } = over
  return {
    source: 'counterparty_template',
    source_id: 'cp:1',
    rank: 0,
    proposal: { booking: { kind: 'counterparty', counterparty_template_id: '1' }, debit_account: account, credit_account: '1930', vat_treatment: 'standard_25' },
    confidence: 0.8,
    model: null,
    prompt_sha256: null,
    matches_final: false,
    ...rest,
  }
}

const ENTRY: Entry = { id: 'e1', status: 'posted', source_type: 'bank_transaction', correction_of_id: null, created_at: '2026-11-10T10:00:00.000Z' }
const decision = (over: Partial<LoggedDecision> = {}): LoggedDecision => ({
  created_at: '2026-11-10T10:00:01.000Z',
  outcome: 'manual',
  rule_version: 'bank-proposals.12',
  final: { journal_entry_id: 'e1' },
  suggestions: [suggestion({ account: '5420' })],
  ...over,
})

describe('whose books', () => {
  it('reads only the company that runs the service, and refuses an unset, malformed or other id', async () => {
    const own = companyWith(LEGAL_PROVIDER.orgNumber)
    await expect(ownCompanyId(own, ` ${COMPANY} `)).resolves.toBe(COMPANY)
    await expect(ownCompanyId(own, undefined)).rejects.toThrow(/Set BACKTEST_OWN_COMPANY_ID/)
    await expect(ownCompanyId(own, `${COMPANY},${COMPANY}`)).rejects.toThrow(/exactly one/)
    await expect(ownCompanyId(companyWith('556000-0000'), COMPANY)).rejects.toThrow(/Refused/)
    await expect(ownCompanyId(companyWith(null), COMPANY)).rejects.toThrow(/Refused/)
  })

  it('never sends a request that could write', async () => {
    const send = vi.fn().mockResolvedValue(new Response('[]'))
    const read = readOnlyFetch(send as unknown as typeof fetch)
    await read('https://db.example/rest/v1/transactions')
    await read('https://db.example/rest/v1/transactions', { method: 'head' })
    expect(send).toHaveBeenCalledTimes(2)
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      await expect(read('https://db.example/rest/v1/ai_usage_events', { method })).rejects.toThrow(/only reads/)
    }
    await expect(read(new Request('https://db.example/x', { method: 'POST' }))).rejects.toThrow(/only reads/)
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe('the VAT case the books hold', () => {
  it('reads Swedish VAT, both reverse-charge boxes and no VAT off the lines', () => {
    expect(bookedVatCase([debit('5410', 100), debit('2641', 25), credit('1930', 125)], NO_CHART)).toBe('domestic')
    expect(bookedVatCase([debit('6570', 45), credit('1930', 45)], NO_CHART)).toBe('none')
    const reverseCharge = (basis: string) => [debit('5420', 100), debit(basis, 100), credit('4598', 100), debit('2645', 25), credit('2614', 25), credit('1930', 100)]
    expect(bookedVatCase(reverseCharge('4535'), NO_CHART)).toBe('reverse_charge_eu')
    expect(bookedVatCase(reverseCharge('4531'), NO_CHART)).toBe('reverse_charge_non_eu')
  })

  it('has no case for a reverse charge without its box, one within Sweden, or two cases at once', () => {
    expect(bookedVatCase([debit('5420', 100), debit('2645', 25), credit('2614', 25), credit('1930', 100)], NO_CHART)).toBeNull()
    expect(bookedVatCase([debit('4425', 100), debit('2647', 25), credit('2614', 25), credit('1930', 100)], NO_CHART)).toBeNull()
    expect(bookedVatCase([debit('4535', 100), debit('2645', 25), credit('2614', 25), debit('2641', 5), credit('1930', 105)], NO_CHART)).toBeNull()
  })

  it('takes abroad and no VAT as the same booking, and nothing else', () => {
    expect(vatCaseIsRight('abroad', 'none')).toBe(true)
    expect(vatCaseIsRight('none', 'none')).toBe(true)
    expect(vatCaseIsRight('abroad', 'domestic')).toBe(false)
    expect(vatCaseIsRight('reverse_charge_eu', 'reverse_charge_non_eu')).toBe(false)
    expect(vatCaseIsRight('unknown', 'none')).toBe(false)
  })

  it('reads the answer as it would be booked', () => {
    const selection = (over: Partial<AccountSelection>) =>
      ({ account: '5410', fromCandidate: false, vatTreatment: 'standard_25', vatCase: 'domestic', reverseChargeKind: null, ...over }) as AccountSelection
    expect(answeredVatCase(selection({}), [])).toBe('domestic')
    expect(answeredVatCase(selection({ vatTreatment: 'exempt', vatCase: 'abroad' }), [])).toBe('abroad')
    expect(answeredVatCase(selection({ vatTreatment: 'exempt' }), [])).toBe('none')
    expect(answeredVatCase(selection({ vatTreatment: 'reverse_charge', reverseChargeKind: 'non_eu_services' }), [])).toBe('reverse_charge_non_eu')
    expect(answeredVatCase(selection({ vatTreatment: 'reverse_charge' }), [])).toBe('reverse_charge_eu')
    expect(answeredVatCase(selection({ fromCandidate: true, vatTreatment: null }), [{ ...CAND, vatTreatment: null, vatUnknown: true }])).toBe('unknown')
  })
})

describe('the VAT rate', () => {
  const withMoms = (net: number, moms: number) => [debit('5810', net), debit('2641', moms), credit('1930', net + moms)]

  it('is read off the booked lines, and is not guessed where they state none', () => {
    expect(bookedVatRate(withMoms(100, 25), 'domestic', '5810')).toBe(0.25)
    expect(bookedVatRate(withMoms(1000, 120), 'domestic', '5810')).toBe(0.12)
    expect(bookedVatRate(withMoms(1000, 60), 'domestic', '5810')).toBe(0.06)
    // Two rates on one receipt, or moms deducted in part.
    expect(bookedVatRate(withMoms(1000, 180), 'domestic', '5810')).toBeNull()
    expect(bookedVatRate([debit('6570', 45), credit('1930', 45)], 'none', '6570')).toBe(0)
    const reverseCharge = (output: string) => [debit('5420', 1000), debit('4535', 1000), credit('4598', 1000), debit('2645', 120), credit(output, 120), credit('1930', 1000)]
    expect(bookedVatRate(reverseCharge('2614'), 'reverse_charge_eu', '5420')).toBe(0.25)
    expect(bookedVatRate(reverseCharge('2624'), 'reverse_charge_eu', '5420')).toBe(0.12)
  })

  it('is what the answer would book', () => {
    expect(answeredVatRate('domestic', { account: '5831', vatTreatment: 'reduced_12' })).toBe(0.12)
    expect(answeredVatRate('reverse_charge_non_eu', { account: '5420', vatTreatment: 'reverse_charge' })).toBe(0.25)
    expect(answeredVatRate('reverse_charge_eu', { account: '4536', vatTreatment: 'reverse_charge' })).toBe(0.12)
    expect(answeredVatRate('abroad', { account: '5831', vatTreatment: 'exempt' })).toBe(0)
    expect(answeredVatRate('unknown', { account: '5010', vatTreatment: null })).toBeNull()
  })
})

describe('the candidates from before the booking', () => {
  const read = { candidates: [CAND], updated_at: '2026-11-10T09:00:00.000Z' }

  it('takes the stored read when it was written before the booking', () => {
    expect(slateBeforeBooking(ENTRY, read, [])).toEqual({ candidates: [CAND], source: 'read', suggestionShown: true })
  })

  it('never takes a read written after the booking: the decision log stands in, or the row is left out', () => {
    const late = { ...read, updated_at: '2026-11-10T10:00:00.500Z' }
    expect(slateBeforeBooking(ENTRY, late, [])).toBeNull()
    const slate = slateBeforeBooking(ENTRY, late, [decision()])
    expect(slate).toMatchObject({ source: 'log', suggestionShown: false })
    expect(slate!.candidates).toMatchObject([{ account: '5420', source: 'counterparty_template', vatTreatment: 'standard_25', confidence: 0.8 }])
  })

  it('leaves the model\'s own suggestion out of the candidates, and says it was shown', () => {
    const slate = slateBeforeBooking(ENTRY, undefined, [
      decision({ suggestions: [suggestion({ account: '6540', source: 'assistant' }), suggestion({ account: '5420', source: 'catalog', confidence: 0.4 })] }),
    ])
    expect(slate!.candidates.map((c) => [c.account, c.source])).toEqual([['5420', 'pattern']])
    expect(slate!.suggestionShown).toBe(true)
  })

  it('takes the first decision, never one made after the row had been booked once', () => {
    const again = decision({ created_at: '2026-11-12T10:00:00.000Z', final: { journal_entry_id: 'e2' }, suggestions: [suggestion({ account: '5410' })] })
    expect(slateBeforeBooking(ENTRY, undefined, [again, decision()])!.candidates[0].account).toBe('5420')
    expect(slateBeforeBooking(ENTRY, undefined, [again])).toBeNull()
    expect(slateBeforeBooking(ENTRY, undefined, [decision({ outcome: 'dismissed' })])).toBeNull()
  })

  it('tells a list that could not be read from one with nothing in it', () => {
    expect(slateBeforeBooking(ENTRY, undefined, [decision({ suggestions: [], rule_version: null })])).toBeNull()
    expect(slateBeforeBooking(ENTRY, undefined, [decision({ suggestions: [] })])!.candidates).toEqual([])
  })
})

const ROW: BankRow = {
  id: 't1', date: '2026-11-02', amount: -125, currency: 'SEK', merchant_name: 'Exempelbutiken', description: 'Kortköp', original_description: 'KORTKÖP 1102',
  title_edited_at: null, document_id: null, cash_account_id: null, journal_entry_id: 'e1',
}
const books = (over: Partial<Books> = {}): Books => ({
  entries: new Map([['e1', ENTRY]]),
  linesByEntry: new Map([['e1', [debit('5420', 100), debit('2641', 25), credit('1930', 125)]]]),
  reads: new Map(),
  decisions: new Map([['t1', [decision()]]]),
  ledgers: new Map(),
  chart: NO_CHART,
  ...over,
})

describe('the rows', () => {
  it('scores a purchase booked from the bank line against its account and VAT', () => {
    const { rows, leftOut } = testRows([ROW], books())
    expect(rows).toMatchObject([{ account: '5420', vat: 'domestic', rate: 0.25, slate: { source: 'log' } }])
    expect(leftOut.size).toBe(0)
  })

  it('takes the answer from the correction and the candidates from before the original', () => {
    const corrected: Entry = { ...ENTRY, id: 'e9', source_type: 'correction', correction_of_id: 'e1', created_at: '2026-11-20T10:00:00.000Z' }
    const read = { candidates: [CAND], updated_at: '2026-11-15T10:00:00.000Z' }
    const { rows } = testRows(
      [{ ...ROW, journal_entry_id: 'e9' }],
      books({
        entries: new Map([['e1', { ...ENTRY, status: 'reversed' }], ['e9', corrected]]),
        linesByEntry: new Map([['e9', [debit('6540', 100), debit('2641', 25), credit('1930', 125)]]]),
        reads: new Map([['t1', read]]),
      }),
    )
    // The read was made between the two: the first booking had already taught its account.
    expect(rows).toMatchObject([{ account: '6540', slate: { source: 'log', candidates: [{ account: '5420' }] } }])
  })

  it('counts why a row is left out', () => {
    const entries = new Map<string, Entry>([
      ['paid', { ...ENTRY, id: 'paid', source_type: 'supplier_invoice_paid' }],
      ['draft', { ...ENTRY, id: 'draft', status: 'draft' }],
      ['split', { ...ENTRY, id: 'split' }],
      ['odd', { ...ENTRY, id: 'odd' }],
      ['mixed', { ...ENTRY, id: 'mixed' }],
      ['e1', ENTRY],
    ])
    const linesByEntry = new Map([
      ['split', [debit('5420', 50), debit('6110', 50), credit('1930', 100)]],
      ['odd', [debit('5420', 100), debit('2645', 25), credit('2614', 25), credit('1930', 100)]],
      ['mixed', [debit('4010', 1000), debit('2641', 180), credit('1930', 1180)]],
      ['e1', [debit('5420', 100), credit('1930', 100)]],
    ])
    const { rows, leftOut } = testRows(
      ['paid', 'draft', 'split', 'odd', 'mixed', 'e1'].map((id) => ({ ...ROW, id, journal_entry_id: id })),
      books({ entries, linesByEntry, decisions: new Map() }),
    )
    expect(rows).toEqual([])
    expect([...leftOut]).toEqual([
      ['not a purchase booked from the bank line', 2],
      ['booked on several accounts', 1],
      ['a VAT case the assistant has no answer for', 1],
      ['the booked lines do not state one VAT rate', 1],
      ['no candidates recorded before the booking', 1],
    ])
  })

  it('gives one key to a merchant however the bank wrote it, and its own to a row that names no one', () => {
    const named = (id: string, merchant_name: string | null) => ({ ...ROW, id, merchant_name, description: null, original_description: null })
    const rows = [named('a', 'Exempelbutiken AB'), named('b', 'EXEMPELBUTIKEN'), named('c', null), named('d', null)]
    const tests = testRows(rows, books({ decisions: new Map(rows.map((r) => [r.id, [decision()]])) })).rows
    expect(new Set(tests.map((t) => t.merchant)).size).toBe(3)
  })

  it('asks about the bank\'s own text when a person rewrote the title', () => {
    const [test] = testRows([{ ...ROW, description: 'Programvara', title_edited_at: '2026-11-09T10:00:00Z' }], books()).rows
    expect(questionFor(test, 'u', { entityType: 'aktiebolag', vatRegistered: true })).toMatchObject({
      transaction: { description: 'KORTKÖP 1102', merchantName: 'Exempelbutiken', amount: -125 },
      underlag: 'u',
      candidates: [{ account: '5420' }],
    })
  })
})

const request = (over: Partial<GenerateStructuredRequest> = {}): GenerateStructuredRequest => ({
  tier: 'assistant', system: 's'.repeat(3000), prompt: 'p'.repeat(3000), maxTokens: 700, schema: { name: 'n', jsonSchema: { type: 'object' } }, ...over,
})

describe('price and budget', () => {
  it('prices a call from its own usage, with the regional tenth on top', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheCreationInputTokens: null, cacheReadInputTokens: 1_000_000 }
    expect(costUsd('claude-sonnet-5', usage)).toBeCloseTo(13.42)
    expect(costUsd('claude-opus-5-5', usage)).toBeCloseTo(26.62)
    expect(costUsd('claude-haiku-5-5', usage)).toBeCloseTo(0.671)
    expect(() => costUsd('claude-other', usage)).toThrow(/No price/)
  })

  it('holds more than a call is likely to cost, the room to think included', () => {
    for (const model of MODELS) expect(callCeilingUsd(model, request())).toBeGreaterThan(callEstimateUsd(model, request()))
    // 8 700 tokens of output on Opus, 700 on Sonnet.
    expect(callCeilingUsd('claude-opus-5-5', request())).toBeGreaterThan(0.19)
    expect(callCeilingUsd('claude-sonnet-5-5', request())).toBeLessThan(0.03)
  })

  it('refuses a call that could pass the limit, counting the calls still out', () => {
    const budget = new Budget(1)
    expect(budget.hold(0.6)).toBe(true)
    expect(budget.hold(0.6)).toBe(false)
    budget.settle(0.6, 0.1)
    expect(budget.hold(0.6)).toBe(true)
    budget.settle(0.6, 0.5)
    expect(budget.spent).toBeCloseTo(0.6)
    expect(budget.hold(0.5)).toBe(false)
  })
})

describe('asking', () => {
  it('makes no call the budget refuses', async () => {
    const generateStructured = vi.fn(async () => answer('cand:0'))
    expect(await draw('claude-sonnet-5', { generateStructured }, question(), 3, new Budget(0.001), 'low')).toBeNull()
    expect(generateStructured).not.toHaveBeenCalled()
  })

  it('sends today\'s models what production sends, and an effort only to the ones that need the other request', async () => {
    const asked: GenerateStructuredRequest[] = []
    const asker: Asker = { generateStructured: async (req) => { asked.push(req); return answer('cand:0') } }
    for (const model of MODELS) await draw(model, asker, question(), 1, new Budget(20), 'medium')
    expect(asked.map((req) => req.effort)).toEqual(MODELS.map((m) => (/(sonnet|opus)-5-5/.test(m) ? 'medium' : undefined)))
    const said = asked.map(({ system, prompt, schema, maxTokens }) => JSON.stringify({ system, prompt, schema, maxTokens }))
    expect(new Set(said).size).toBe(1)
  })

  it('charges a refusal its own usage, a refused request nothing, and a lost call the most it could be', async () => {
    const usage = { inputTokens: 1000, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }
    const spend = async (err: unknown) => {
      const budget = new Budget(20)
      const [sample] = (await draw('claude-sonnet-5', { generateStructured: async () => { throw err } }, question(), 1, budget, 'low'))!
      expect(sample.result).toBeNull()
      return { code: sample.failure, unreached: sample.unreached, spent: budget.spent }
    }
    expect(await spend(new StructuredAnswerError('x', 'm', usage, 'refusal'))).toEqual({ code: 'stopped: refusal', unreached: false, spent: costUsd('claude-sonnet-5', usage) })
    expect(await spend(Object.assign(new Error('secret text'), { status: 429 }))).toEqual({ code: 'HTTP 429', unreached: true, spent: 0 })
    const lost = await spend(new TypeError('secret text'))
    expect(lost.code).toBe('TypeError')
    expect(lost.spent).toBeGreaterThan(0.01)
    expect(failureCode('secret text')).toBe('error')
  })

  it('scores every sample count on the same draws', async () => {
    const order = ['cat:expense_software', 'cand:0', 'cand:0']
    let next = 0
    let clock = 0
    const asker: Asker = { generateStructured: async () => answer(order[next++]) }
    const draws = (await draw('claude-sonnet-5', asker, question(), 3, new Budget(20), 'low', () => (clock += 1000)))!
    const truth = { account: '5410', vat: 'domestic' as const, rate: 0.25 }
    const one = await scoreDraws(draws, 1, question(), truth)
    const three = await scoreDraws(draws, 3, question(), truth)
    expect(one.outcome).toBe('wrong')
    expect(three).toMatchObject({ outcome: 'right', account: true, vatCase: true, vatRate: true, vatAnswer: 'domestic' })
    expect(three.costUsd).toBeCloseTo(3 * one.costUsd)
    expect(three.ms).toBe(Math.max(...draws.map((d) => d.ms)))
    expect(next).toBe(3)
  })

  const scoreOf = async (asker: Asker, samples = 1, over: Partial<SelectAccountInput> = {}, rate = 0.25) =>
    scoreDraws((await draw('claude-sonnet-5', asker, question(over), samples, new Budget(20), 'low'))!, samples, question(over), { account: '5410', vat: 'domestic', rate })

  it('tells the wrong VAT case, the wrong rate and an answer for review apart', async () => {
    expect(await scoreOf(always('cand:0', 'omvand_utanfor_eu'))).toMatchObject({ account: true, vatCase: false, vatRate: false, outcome: 'wrong', vatAnswer: 'reverse_charge_non_eu' })
    expect(await scoreOf(always('cand:0'), 1, {}, 0.12)).toMatchObject({ account: true, vatCase: true, vatRate: false, outcome: 'wrong' })
    expect(await scoreOf(always('needs_review'))).toMatchObject({ account: false, vatCase: false, outcome: 'review', sure: false })
  })

  it('tells a model that stopped from a service that gave no answer', async () => {
    const failing = (err: Error): Asker => {
      let n = 0
      return { generateStructured: async () => { if (n++ === 1) throw err; return answer('cand:0') } }
    }
    const usage = { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }
    expect(await scoreOf(failing(new StructuredAnswerError('x', 'm', usage, 'refusal')), 2)).toMatchObject({ outcome: 'stopped' })
    expect(await scoreOf(failing(Object.assign(new Error('x'), { status: 429 })), 2)).toMatchObject({ outcome: 'unreached' })
  })

  it('calls an answer sure where the row\'s one click would book it: a document, a candidate behind it, and samples that agree', async () => {
    const document = { underlag: 'Kvitto: Exempelbutiken, totalt 125 SEK.' }
    expect((await scoreOf(always('cand:0'), 2, document)).sure).toBe(true)
    expect((await scoreOf(always('cand:0'), 2)).sure).toBe(false)
    const order = ['cand:0', 'cat:expense_software']
    let n = 0
    const split = await scoreOf({ generateStructured: async () => answer(order[n++]) }, 2, document)
    expect(split).toMatchObject({ outcome: 'right', sure: false })
  })
})

describe('how large a difference must be', () => {
  const merchants = (only: number, onlyOther: number) => [...Array<number>(only).fill(1), ...Array<number>(onlyOther).fill(-1), 0, 0]

  it('is the sign test when every merchant is seen once', () => {
    expect(chanceOf(merchants(9, 1))).toBeCloseTo(0.0215, 4)
    expect(chanceOf(merchants(15, 5))).toBeCloseTo(0.0414, 4)
    expect(chanceOf(merchants(21, 9))).toBeCloseTo(0.0428, 4)
    expect(chanceOf(merchants(16, 4))).toBeLessThan(0.05 / 3)
    expect(chanceOf(merchants(5, 5))).toBeCloseTo(1)
    expect(chanceOf([])).toBe(1)
  })

  it('counts ten rows from one merchant as one decision', () => {
    expect(chanceOf([10])).toBe(1)
    expect(chanceOf([10, 1, 1, 1])).toBeGreaterThan(0.1)
  })

  it('says what the rows can show and how many more a 10-point difference needs', () => {
    expect(merchantsNeeded(0.1, 0.2)).toBe(207)
    expect(merchantsNeeded(0.2, 0.2)).toBeLessThan(merchantsNeeded(0.1, 0.2))
    const few = whatRowsCanShow(100, 50)
    expect(few.enough).toBe(false)
    expect(few.text).toMatch(/^100 rows from 50 different merchants .*about 207 merchants are needed, roughly 314 more rows like these\.$/)
    expect(whatRowsCanShow(400, 210)).toMatchObject({ enough: true })
    expect(whatRowsCanShow(3, 3).text).toContain('too few to show any difference')
    expect(whatRowsCanShow(0, 0).text).toBe('There is no row to ask about.')
  })
})

describe('a run', () => {
  const tests: TestRow[] = testRows(['Alfa Handel', 'Beta Bygg', 'Gamma Foto'].map((name) => ({ ...ROW, id: name, merchant_name: name })), books({ decisions: new Map(['Alfa Handel', 'Beta Bygg', 'Gamma Foto'].map((id) => [id, [decision()]])) })).rows
  const questionOf = async (test: TestRow) => questionFor(test, '', { entityType: 'aktiebolag', vatRegistered: true })
  const askersWith = (over: Record<string, Asker> = {}) => new Map(MODELS.map((m) => [m, over[m] ?? always('cand:0')]))

  it('scores every model on every row and prints shares, never a row', async () => {
    const run = await runModels({ askers: askersWith({ 'claude-haiku-5-5': always('needs_review') }), rows: tests, questionOf, sampleCounts: [1, 2], budget: new Budget(20), effort: 'low' })
    expect(run).toMatchObject({ stopped: null, rows: [{ hasCandidate: true, hasDocument: false, reachable: true, booked: 'domestic' }, {}, {}] })
    const text = report(run, MODELS, [1, 2]).join('\n')
    expect(text).toMatch(/claude-sonnet-5 +100% +100% +100% +100% +0% +0% +0%/)
    expect(text).toMatch(/claude-haiku-5-5 +0% +0% +0% +0% +0% +100% +0% .* 0 \/ 3 +0\.250/)
    expect(text).toContain('2 samples per row, rows: 3')
    for (const leak of ['Alfa', 'alfa', 'KORTKÖP', 'Kortköp', '5420', '125']) expect(text).not.toContain(leak)
  })

  it('stops before the budget is passed and drops the row it was in', async () => {
    const usage = { inputTokens: 2000, outputTokens: 500 }
    const askers = new Map(MODELS.map((m) => [m, { generateStructured: async () => answer('cand:0', 'sverige', usage) }]))
    const run = await runModels({ askers, rows: tests, questionOf, sampleCounts: [1], budget: new Budget(0.3), effort: 'low' })
    expect(run.stopped).toBe('budget')
    expect(run.rows.length).toBeGreaterThan(0)
    expect(run.rows.length).toBeLessThan(3)
    expect(run.spentUsd).toBeLessThanOrEqual(0.3)
    for (const row of run.rows) expect(row.scores.get(1)!.size).toBe(MODELS.length)
  })

  it('ends when a model fails on row after row, and counts the failures by code', async () => {
    const down: Asker = { generateStructured: async () => { throw Object.assign(new Error('secret text'), { status: 503 }) } }
    const many = Array.from({ length: 8 }, () => tests[0])
    const run = await runModels({ askers: askersWith({ 'claude-opus-5-5': down }), rows: many, questionOf, sampleCounts: [1, 2], budget: new Budget(20), effort: 'low' })
    expect(run.stopped).toBe('failures')
    expect(run.rows).toHaveLength(5)
    const text = report(run, MODELS, [1, 2]).join('\n')
    expect(text).toContain('No verdict: no row was answered by every model.')
    expect(text).toContain('claude-opus-5-5: HTTP 503 (10)')
    expect(text).not.toContain('secret')
  })

  it('estimates a row for every model without asking one, and says when nothing was scored', async () => {
    const estimate = await estimateRow(MODELS, question(), 3)
    expect([...estimate.keys()]).toEqual(MODELS)
    expect(estimate.get('claude-opus-5-5')!).toBeGreaterThan(estimate.get('claude-sonnet-5')!)
    expect(estimate.get('claude-haiku-5-5')!).toBeLessThan(0.01)
    expect(report({ rows: [], spentUsd: 0, stopped: 'budget' }, MODELS, [1]).at(-1)).toBe('No verdict: no row was scored.')
  })
})

describe('the answer in words', () => {
  const [TODAY, SONNET, OPUS, HAIKU] = MODELS
  const score = (right: boolean, over: Partial<Score> = {}): Score => ({ account: right, vatCase: right, vatRate: right, outcome: right ? 'right' : 'wrong', sure: false, vatAnswer: 'domestic', costUsd: 0.01, ms: 1000, ...over })
  /** A row every model is wrong on, the ones named in `right` aside. */
  const scoredRow = (merchant: string, right: string[], over: Partial<ScoredRow> = {}, scores: Record<string, Score> = {}): ScoredRow => ({
    merchant, hasDocument: true, hasCandidate: true, suggestionShown: false, reachable: true, booked: 'domestic', failures: new Map(),
    scores: new Map([1, 2, 3].map((n) => [n, new Map(MODELS.map((m) => [m, scores[m] ?? score(right.includes(m))]))])),
    ...over,
  })
  const rowsOf = (count: number, name: string, right: string[], over: Partial<ScoredRow> = {}) => Array.from({ length: count }, (_, i) => scoredRow(`${name}${i}`, right, over))
  const runOf = (...rows: ScoredRow[][]): Run => ({ rows: rows.flat(), spentUsd: 1, stopped: null })
  const header = (run: Run) => report(run, MODELS, [1, 2, 3]).slice(0, 8)

  it('names the model that was right most often, when chance does not explain it', () => {
    const lines = header(runOf(rowsOf(30, 'both', [TODAY, OPUS]), rowsOf(16, 'opus', [OPUS]), rowsOf(4, 'today', [TODAY])))
    expect(lines[0]).toBe('Which model is right most often on the account and the VAT together?')
    expect(lines[1]).toBe(`${OPUS}, by more than chance.`)
    expect(lines[2]).toContain(`${OPUS}, on 46 of 50 rows (92%). Today's model, ${TODAY}: 34 of 50 rows (68%).`)
    expect(lines[3]).toContain(`Only ${OPUS} was right on 16 rows, only ${TODAY} on 4.`)
    expect(lines[3]).toContain('(p 0.012; it must be under 0.017 to count, since 3 models are tried)')
    expect(lines[5]).toContain(`400 rows a day, 2 samples each: ${TODAY} $4.00, ${SONNET} $4.00, ${OPUS} $4.00, ${HAIKU} $4.00 a day`)
  })

  it('gives no verdict on too few rows, and says how many more are needed', () => {
    const lines = header(runOf(rowsOf(30, 'both', [TODAY, OPUS]), rowsOf(9, 'opus', [OPUS]), rowsOf(1, 'today', [TODAY])))
    expect(lines[1]).toBe('No verdict: too few rows to tell the difference from chance.')
    expect(lines[4]).toMatch(/^40 rows from 40 different merchants .* roughly \d+ more rows like these\.$/)
  })

  it('calls it no clear winner when enough rows still show no difference', () => {
    expect(header(runOf(rowsOf(250, 'both', [TODAY, SONNET, OPUS])))[1]).toMatch(/^No clear winner/)
  })

  it('says when today\'s model wins with its own suggestion on the rows, and counts the rows without one', () => {
    const lines = header(runOf(rowsOf(20, 'shown', [TODAY], { suggestionShown: true }), rowsOf(3, 'bare', [OPUS]), rowsOf(2, 'plain', [TODAY])))
    expect(lines[1]).toBe(`Today's model, ${TODAY}, by more than chance, but it had an edge (below).`)
    expect(lines[7]).toContain(`on 20 of the rows`)
    expect(lines[7]).toContain(`On the other 5, only ${OPUS} was right on 3 and only ${TODAY} on 2.`)
  })

  it('counts an answer that was wrong while shown as sure', () => {
    const sureWrong = scoredRow('a', [], {}, { [TODAY]: score(false, { sure: true }), [OPUS]: score(true, { sure: true }) })
    expect(header(runOf([sureWrong], rowsOf(3, 'b', MODELS.slice())))[6]).toContain(`${TODAY} 1 of 1, ${SONNET} 0 of 0, ${OPUS} 0 of 1, ${HAIKU} 0 of 0.`)
  })

  it('leaves a row out for every model when one could not be reached, and keeps one a model refused', () => {
    const throttled = scoredRow('a', [TODAY], {}, { [OPUS]: score(false, { outcome: 'unreached' }) })
    const refused = scoredRow('b', [TODAY], {}, { [OPUS]: score(false, { outcome: 'stopped' }) })
    const text = report(runOf([throttled, refused]), MODELS, [2]).join('\n')
    expect(text).toContain('2 samples per row, rows: 1')
    expect(text).toMatch(/Rows left out for every model, .*: 1\./)
    expect(text).toContain(`Only ${SONNET} was right on 0 rows, only ${TODAY} on 1.`)
  })

  it('tells a dry run what its rows can show before anything is paid', () => {
    expect(plannedHeader(['a', 'a', 'b'].map((merchant) => ({ merchant })))).toEqual([
      'Which model is right most often on the account and the VAT together?',
      'Not answered: no model was called.',
      expect.stringMatching(/^3 rows from 2 different merchants/),
    ])
  })
})

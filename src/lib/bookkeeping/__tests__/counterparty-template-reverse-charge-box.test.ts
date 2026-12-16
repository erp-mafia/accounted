import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import {
  buildMappingResultFromCounterpartyTemplate,
  insertOrUpdateTemplate,
  unlearnCounterpartyTemplate,
  upsertCounterpartyTemplate,
  type TemplateUpsertParams,
  type UpsertCounterpartyOptions,
} from '../counterparty-templates'
import { buildMappingResultFromCategory } from '../category-mapping'
import { learnedReverseChargeKind, rememberedReverseChargeKind } from '../learned-reverse-charge-box'
import { DEFAULT_REVERSE_CHARGE_KIND, type ReverseChargeKind } from '../vat-entries'
import { reconcileRcBasisWithCostLines } from '../rc-basis-reconcile'
import { buildTransactionEntryLines } from '../transaction-entries'
import { roundOre } from '@/lib/money'
import { buildCounterpartySuggestion } from '@/lib/transactions/category-suggestions'
import { DIRECT_BOOKING_ON, reviewReason } from '@/lib/transactions/direct-booking'
import type { CategorizationTemplate, LinePatternEntry } from '@/types'

/**
 * A learned counterpart of one pair remembers the reverse-charge box its last
 * booking used: ruta 20 (goods from another EU country, 4515), ruta 21 (a
 * service from another EU country, 4535) or ruta 22 (a service from outside
 * the EU, 4531). Without a box it books as an EU service, as every pair
 * learned before the column does.
 */

const BOXES: ReadonlyArray<[ReverseChargeKind, string]> = [
  ['eu_goods', '4515'],
  ['eu_services', '4535'],
  ['non_eu_services', '4531'],
]

const pair = (over: Partial<CategorizationTemplate> = {}) =>
  makeCategorizationTemplate({
    id: 'tpl-cloud',
    counterparty_name: 'cloudvendor',
    counterparty_aliases: ['cloudvendor'],
    debit_account: '5420',
    credit_account: '1930',
    vat_treatment: 'reverse_charge',
    vat_account: '2645',
    occurrence_count: 4,
    corrections: 0,
    ...over,
  })

/** The same purchase as a learned pattern: the cost line and its basis pair. */
const pattern = (basis: string, cost = '5420'): LinePatternEntry[] => [
  { account: cost, type: 'business', side: 'debit', ratio: 1 },
  { account: basis, type: 'business', side: 'debit', ratio: 1 },
  { account: '4598', type: 'business', side: 'credit', ratio: 1 },
]

const row = (amount = -250) => makeTransaction({ merchant_name: 'Cloudvendor', amount, date: '2026-11-03' })

/** The purchase booked by category in a box the person named. */
function purchase(kind: ReverseChargeKind, costAccount = '5420') {
  const tx = row()
  const booked = buildMappingResultFromCategory('expense_software', tx, true, 'aktiebolag', 'reverse_charge', null, null, kind)
  booked.debit_account = costAccount
  return { tx, booked }
}

async function learn(
  kind: ReverseChargeKind,
  existing: CategorizationTemplate | null,
  { cost = '5420', options }: { cost?: string; options?: UpsertCounterpartyOptions } = {},
) {
  const { tx, booked } = purchase(kind, cost)
  const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
  enqueue({ data: existing }) // by name
  if (!existing) enqueue({ data: null }) // by alias
  enqueue({ data: null }) // the write
  await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved', options)
  const payloads = (method: 'insert' | 'update') =>
    findCalls('categorization_templates', method).map((args) => args[0] as Record<string, unknown>)
  return { inserted: payloads('insert'), updated: payloads('update') }
}

const replay = (template: CategorizationTemplate, amount = -250) =>
  buildMappingResultFromCounterpartyTemplate({ template, matchMethod: 'exact_alias', confidence: 0.8 }, row(amount), 'aktiebolag')

describe('the box a learned pair holds', () => {
  it('is another than the default only for a reverse-charge pair that names one', () => {
    expect(rememberedReverseChargeKind(pair({ reverse_charge_kind: 'non_eu_services' }))).toBe('non_eu_services')
    expect(rememberedReverseChargeKind(pair({ reverse_charge_kind: 'eu_goods' }))).toBe('eu_goods')
    expect(rememberedReverseChargeKind(pair({ reverse_charge_kind: DEFAULT_REVERSE_CHARGE_KIND }))).toBeNull()
    expect(learnedReverseChargeKind(pair({ reverse_charge_kind: DEFAULT_REVERSE_CHARGE_KIND }))).toBe('eu_services')
    expect(learnedReverseChargeKind(pair())).toBeNull()
    expect(learnedReverseChargeKind(pair({ reverse_charge_kind: null }))).toBeNull()
  })

  it('says nothing once the pair books other moms, or is a pattern', () => {
    // What code from before the column leaves when it corrects the moms.
    expect(learnedReverseChargeKind(pair({ vat_treatment: 'standard_25', vat_account: '2641', reverse_charge_kind: 'non_eu_services' }))).toBeNull()
    expect(learnedReverseChargeKind(pair({ line_pattern: pattern('4535'), reverse_charge_kind: 'non_eu_services' }))).toBeNull()
  })
})

describe('a booking teaches its box, and the pair replays it', () => {
  it.each(BOXES)('%s: learned from a new counterpart and replayed on %s', async (kind, basis) => {
    const { inserted, updated } = await learn(kind, null)
    expect(updated).toEqual([])
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ debit_account: '5420', vat_treatment: 'reverse_charge', reverse_charge_kind: kind, occurrence_count: 1 })

    const next = replay(makeCategorizationTemplate(inserted[0] as Partial<CategorizationTemplate>))
    expect(next.vat_lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['2645', 62.5, 0],
      ['2614', 0, 62.5],
      [basis, 250, 0],
      ['4598', 0, 250],
    ])
    const lines = buildTransactionEntryLines(row(), next)
    expect(roundOre(lines.reduce((s, l) => s + l.debit_amount, 0))).toBe(roundOre(lines.reduce((s, l) => s + l.credit_amount, 0)))
  })

  it('a pair without a box books exactly what it always has', () => {
    const before = replay(pair())
    expect(before.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614', '4535', '4598'])
    expect(replay(pair({ reverse_charge_kind: null }))).toEqual(before)
    expect(replay(pair({ reverse_charge_kind: 'eu_services' }))).toEqual(before)
    expect(before.requires_review).toBe(false)
  })

  it('a pair in another box than the default asks for a review wherever it is replayed', () => {
    expect(replay(pair({ reverse_charge_kind: 'non_eu_services' })).requires_review).toBe(true)
    expect(replay(pair({ reverse_charge_kind: 'eu_goods', mode: 'auto' })).requires_review).toBe(true)
  })

  it('a refund takes the basis back in the same box', () => {
    const refund = replay(pair({ reverse_charge_kind: 'non_eu_services' }), 250)
    expect(refund.direction_mismatch).toBe(true)
    expect(refund.vat_lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['2645', 0, 62.5],
      ['2614', 62.5, 0],
      ['4531', 0, 250],
      ['4598', 250, 0],
    ])
  })

  it('a cost account that reports its own box still decides it', () => {
    const chart = new Map([['5420', { default_vat_treatment: 'reverse_charge_eu_services', default_vat_rate: 0.25 }]])
    const settled = reconcileRcBasisWithCostLines(replay(pair({ reverse_charge_kind: 'non_eu_services' })), chart)
    expect(settled.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])
  })
})

describe('a booking in another box corrects the pair', () => {
  it('replaces the remembered box, whichever it was, and starts the count over', async () => {
    const changes: Array<[ReverseChargeKind | null, ReverseChargeKind]> = [
      [null, 'non_eu_services'],
      ['eu_services', 'non_eu_services'],
      ['non_eu_services', 'eu_services'],
      ['non_eu_services', 'eu_goods'],
    ]
    for (const [held, booked] of changes) {
      const { updated } = await learn(booked, pair({ reverse_charge_kind: held }))
      expect(updated).toHaveLength(1)
      expect(updated[0]).toMatchObject({ vat_treatment: 'reverse_charge', reverse_charge_kind: booked, occurrence_count: 1, corrections: 1 })
    }
  })

  it('counts the same box as one more booking, and writes no box', async () => {
    const same: Array<[ReverseChargeKind | null, ReverseChargeKind]> = [
      [null, 'eu_services'],
      ['eu_services', 'eu_services'],
      ['non_eu_services', 'non_eu_services'],
    ]
    for (const [held, booked] of same) {
      const { updated } = await learn(booked, pair({ reverse_charge_kind: held }))
      expect(updated).toHaveLength(1)
      expect(updated[0]).toMatchObject({ occurrence_count: 5 })
      expect(updated[0]).not.toHaveProperty('corrections')
      expect(updated[0]).not.toHaveProperty('reverse_charge_kind')
    }
  })

  it('clears the box when the booking carries other moms', async () => {
    const tx = row()
    const booked = buildMappingResultFromCategory('expense_software', tx, true, 'aktiebolag', 'standard_25')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: pair({ debit_account: booked.debit_account, reverse_charge_kind: 'non_eu_services' }) })
    enqueue({ data: null }) // update
    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')
    const [payload] = findCalls('categorization_templates', 'update')[0] as [Record<string, unknown>]
    expect(payload).toMatchObject({ vat_treatment: 'standard_25', reverse_charge_kind: null, corrections: 1 })
  })

  it('keeps the box when the booking names none: its cost account reports the box itself', async () => {
    const { tx, booked } = purchase('non_eu_services')
    booked.vat_lines = booked.vat_lines.filter((l) => l.account_number.startsWith('26'))
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: pair({ reverse_charge_kind: 'non_eu_services' }) })
    enqueue({ data: null }) // update
    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')
    const [payload] = findCalls('categorization_templates', 'update')[0] as [Record<string, unknown>]
    expect(payload).toMatchObject({ occurrence_count: 5 })
    expect(payload).not.toHaveProperty('reverse_charge_kind')
  })
})

describe('a learned pattern beside the box', () => {
  it('that already books the purchase in its box learns nothing from it, as before', async () => {
    const held = pair({ vat_treatment: null, vat_account: null, line_pattern: pattern('4531') })
    expect((await learn('non_eu_services', held)).updated).toEqual([])
    const twoCosts = pair({ vat_treatment: null, line_pattern: [{ account: '6540', type: 'business', side: 'debit', ratio: 0.5 }, ...pattern('4531')] })
    expect((await learn('non_eu_services', twoCosts, { options: { bookedOnTemplateId: twoCosts.id } })).updated).toEqual([])
  })

  it('in another box is corrected to a pair in the booked one', async () => {
    const held = pair({ vat_treatment: null, vat_account: null, line_pattern: pattern('4535') })
    const { updated } = await learn('non_eu_services', held)
    expect(updated[0]).toMatchObject({ line_pattern: null, reverse_charge_kind: 'non_eu_services', occurrence_count: 1, corrections: 1 })
  })

  const linked = (over: Partial<TemplateUpsertParams> = {}): TemplateUpsertParams => ({
    counterpartyName: 'cloudvendor',
    aliases: ['cloudvendor'],
    debitAccount: '5420',
    creditAccount: '1930',
    vatTreatment: null,
    vatAccount: null,
    category: null,
    occurrenceCount: 1,
    confidence: 0.45,
    lastSeenDate: '2026-11-03',
    source: 'user_approved',
    linePattern: pattern('4531'),
    ...over,
  })
  async function link(existing: CategorizationTemplate, params: TemplateUpsertParams) {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null }) // update
    await insertOrUpdateTemplate(supabase as never, 'company-1', params, existing)
    return (findCalls('categorization_templates', 'update')[0] as [Record<string, unknown>])[0]
  }

  it('taught by a linked verifikat in the remembered box leaves the pair, so its count never books from one click', async () => {
    const payload = await link(pair({ reverse_charge_kind: 'non_eu_services' }), linked())
    expect(payload).toMatchObject({ occurrence_count: 5 })
    for (const key of ['line_pattern', 'vat_treatment', 'reverse_charge_kind']) expect(payload).not.toHaveProperty(key)
  })

  /** Software with its bank fee, in ruta 22: one purchase on two cost lines. */
  const split = (basis = '4531'): LinePatternEntry[] => [
    { account: '5420', type: 'business', side: 'debit', ratio: 0.9 },
    { account: '6570', type: 'business', side: 'debit', ratio: 0.1 },
    { account: basis, type: 'business', side: 'debit', ratio: 1 },
    { account: '4598', type: 'business', side: 'credit', ratio: 1 },
  ]

  it('with several cost lines, imported: three bookings in a row in its box neither count on it nor confirm it', async () => {
    let held = pair({ vat_treatment: null, vat_account: null, line_pattern: split(), source: 'sie_import', occurrence_count: 1 })
    for (const cost of ['5420', '5420', '6570']) {
      const { inserted, updated } = await learn('non_eu_services', held, { cost })
      expect([...inserted, ...updated]).toEqual([])
      held = { ...held, ...updated[0] } as CategorizationTemplate
    }
    expect(held).toMatchObject({ occurrence_count: 1, source: 'sie_import' })
    expect(reviewReason(buildCounterpartySuggestion(held, 0.9, { amount: -250 }), DIRECT_BOOKING_ON)).toBe('rule_import_unconfirmed')
  })

  it('with several cost lines, taught by a linked verifikat: a correction of the pair, which then does not book from one click', async () => {
    const held = pair({ reverse_charge_kind: 'non_eu_services', occurrence_count: 9 })
    const payload = await link(held, linked({ linePattern: split() }))
    expect(payload).toMatchObject({ line_pattern: split(), reverse_charge_kind: null, occurrence_count: 1, corrections: 1 })
    const after = { ...held, ...payload } as CategorizationTemplate
    expect(reviewReason(buildCounterpartySuggestion(after, 0.9, { amount: -250 }), DIRECT_BOOKING_ON)).toBe('evidence')
  })

  it('taught by an imported history over the pair waits for a review, whatever its count', async () => {
    const held = pair({ reverse_charge_kind: 'non_eu_services', occurrence_count: 9 })
    for (const over of [
      { linePattern: split() },
      { linePattern: pattern('4535') },
      { linePattern: null, vatTreatment: 'standard_25', vatAccount: '2641' },
    ]) {
      const payload = await link(held, linked({ ...over, source: 'sie_import', occurrenceCount: 12 }))
      const after = { ...held, ...payload } as CategorizationTemplate
      expect(after).toMatchObject({ occurrence_count: 12, source: 'sie_import' })
      expect(reviewReason(buildCounterpartySuggestion(after, 0.9, { amount: -250 }), DIRECT_BOOKING_ON)).toBe('rule_import_unconfirmed')
    }
  })

  it('taught by a linked verifikat in another box is a correction, never one more approval', async () => {
    const payload = await link(pair({ reverse_charge_kind: 'non_eu_services' }), linked({ linePattern: pattern('4535') }))
    expect(payload).toMatchObject({ line_pattern: pattern('4535'), reverse_charge_kind: null, occurrence_count: 1, corrections: 1 })
  })
})

describe('a booking without a box never names the column', () => {
  async function learnSwedish(existing: CategorizationTemplate | null) {
    const tx = row()
    const booked = buildMappingResultFromCategory('expense_software', tx, true, 'aktiebolag', 'standard_25')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: existing }) // by name
    if (!existing) enqueue({ data: null }) // by alias
    enqueue({ data: null }) // the write
    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')
    return [...findCalls('categorization_templates', 'insert'), ...findCalls('categorization_templates', 'update')].map(
      (args) => args[0] as Record<string, unknown>,
    )
  }

  it('an ordinary Swedish purchase: not on a new counterpart, a correction or one more booking', async () => {
    const swedish = { vat_treatment: 'standard_25' as const, vat_account: '2641' }
    for (const existing of [null, pair({ ...swedish, debit_account: '6110' }), pair({ ...swedish, vat_treatment: 'reduced_12' }), pair(swedish)]) {
      const writes = await learnSwedish(existing)
      expect(writes).toHaveLength(1)
      expect(writes[0]).not.toHaveProperty('reverse_charge_kind')
    }
  })
})

describe('a reversed or corrected verifikat takes back only what it taught', () => {
  const verifikat = (basis: string | null) => [
    { account_number: '5420', debit_amount: 250, credit_amount: 0 },
    ...(basis
      ? [
          { account_number: basis, debit_amount: 250, credit_amount: 0 },
          { account_number: '4598', debit_amount: 0, credit_amount: 250 },
        ]
      : []),
    { account_number: '2645', debit_amount: 62.5, credit_amount: 0 },
    { account_number: '2614', debit_amount: 0, credit_amount: 62.5 },
    { account_number: '1930', debit_amount: 0, credit_amount: 250 },
  ]
  async function unlearn(template: CategorizationTemplate, basis: string | null) {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: template })
    enqueue({ data: null }) // update
    const outcome = await unlearnCounterpartyTemplate(supabase as never, 'company-1', row(), verifikat(basis))
    return { outcome, updated: findCalls('categorization_templates', 'update').map((args) => args[0] as Record<string, unknown>) }
  }

  it('in the remembered box: the only booking behind it switches the pair off', async () => {
    const { outcome, updated } = await unlearn(pair({ reverse_charge_kind: 'non_eu_services', occurrence_count: 1 }), '4531')
    expect(outcome).toBe('deactivated')
    expect(updated).toEqual([{ is_active: false }])
  })

  it('in another box than the pair holds now: leaves it alone', async () => {
    expect((await unlearn(pair({ reverse_charge_kind: 'non_eu_services', occurrence_count: 1 }), '4535')).outcome).toBeNull()
    expect((await unlearn(pair({ occurrence_count: 1 }), '4531')).outcome).toBeNull()
  })

  it('never writes a box: a rättelse into another box is not a booking', async () => {
    const { outcome, updated } = await unlearn(pair({ occurrence_count: 4 }), '4535')
    expect(outcome).toBe('decremented')
    expect(updated[0]).not.toHaveProperty('reverse_charge_kind')
  })

  it('without a basis pair, the cost account reporting the box itself, as before', async () => {
    expect((await unlearn(pair({ reverse_charge_kind: 'non_eu_services', occurrence_count: 4 }), null)).outcome).toBe('decremented')
  })
})

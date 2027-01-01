import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from './fake-db'
import { BY_THE_PERSON, lookupsOver, opened, OPENED, PERSON, TODAY, unopenedYear } from '@/lib/bookkeeping/__tests__/unopened-year'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { eventBus } from '@/lib/events'
import type { SpendExpenseModel } from '../types'
import { formatCurrency } from '@/lib/utils'

const h = vi.hoisted(() => {
  const state = {
    db: null as unknown as FakeDb,
    /** The service-role client: the same tables, with the tables it touched recorded. */
    adminClient: null as unknown as { from: (table: string) => unknown },
    adminTables: [] as string[],
    admin: vi.fn(),
    createDraftEntry: vi.fn(),
    commitEntry: vi.fn(),
    findFiscalPeriod: vi.fn(),
    checkPeriodLock: vi.fn(),
    linkToJournalEntry: vi.fn(),
  }
  state.admin.mockImplementation(() => state.adminClient)
  return state
})

vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: h.admin }))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  createDraftEntry: h.createDraftEntry,
  commitEntry: h.commitEntry,
  findFiscalPeriod: h.findFiscalPeriod,
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: h.checkPeriodLock }))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  linkToJournalEntry: h.linkToJournalEntry,
}))
// The momskoder only shape reverse-charge basis lines, which these expenses do not carry.
vi.mock('@/lib/bookkeeping/chart-vat-treatments', () => ({ fetchChartVatTreatments: vi.fn(async () => ({})) }))

import { bookSpendItem, bookSpendItems, spendItemBusinessEvent, spendLinesSha256 } from '../book-item'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { linkBasisColumns } from '@/lib/links/stamp'
import { spendItemBook, spendItemsBook } from '@/lib/operations/spend'

const COMPANY = 'company-1'
const SHA = 'a'.repeat(64)
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

function ctx(companyId = COMPANY) {
  return { supabase: h.db.client as never, companyId, userId: 'user-1', log }
}

function expenseModel(overrides: Partial<SpendExpenseModel> = {}): SpendExpenseModel {
  return {
    externalId: 'exp-1',
    batchRef: null,
    kind: 'card_purchase',
    subKind: null,
    date: '2026-10-05',
    currency: 'SEK',
    amount: 125,
    original: null,
    walletAccount: null,
    lines: [{ account: '5410', amount: 125, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 25 }, dimensions: {}, description: null }],
    merchant: { name: 'Kontorsbolaget AB', country: 'SE', taxId: null, categoryCode: null },
    person: { name: 'Kim Exempel', ref: null },
    note: null,
    attendees: [],
    reference: 'P-1001',
    settles: [],
    files: [
      {
        fileRef: 'file-1',
        name: 'kvitto.pdf',
        contentType: 'application/pdf',
        size: 2048,
        sha256: 'b'.repeat(64),
        downloadUrl: 'https://files.connect.example.se/file-1',
        downloadExpiresAt: '2026-10-06T00:00:00Z',
      },
    ],
    providerUrl: null,
    issues: [],
    ...overrides,
  }
}

function itemRow(overrides: Record<string, unknown> = {}, model: SpendExpenseModel = expenseModel()): Record<string, unknown> {
  return {
    id: 'item-1',
    company_id: COMPANY,
    connection_id: 'conn-1',
    provider: 'pleo',
    external_id: model.externalId,
    batch_ref: null,
    kind: model.kind,
    expense_date: model.date,
    currency: model.currency,
    amount: model.amount,
    merchant_name: model.merchant?.name ?? null,
    person_name: model.person?.name ?? null,
    status: 'ready',
    reasons: [],
    raw_sha256: SHA,
    document_ids: model.files.length > 0 ? ['doc-1'] : [],
    received_at: '2026-10-05T12:00:00Z',
    receive_count: 1,
    ack_outcome: 'received',
    acknowledged_at: '2026-10-05T12:00:01Z',
    changed_after_booking: false,
    latest_raw_sha256: null,
    latest_received_at: null,
    journal_entry_id: null,
    booked_at: null,
    booked_by: null,
    created_at: '2026-10-05T12:00:00Z',
    updated_at: '2026-10-05T12:00:00Z',
    expense: model,
    ...overrides,
  }
}

function seed(itemOverrides: Record<string, unknown> = {}, model: SpendExpenseModel = expenseModel(), more: Record<string, unknown>[] = []) {
  h.db = createFakeDb({
    company_settings: [{ company_id: COMPANY, org_number: '556677-8899', vat_registered: true, dimensions_enabled: false }],
    spend_connections: [
      { id: 'conn-1', company_id: COMPANY, provider: 'pleo', provider_name: 'Pleo', status: 'active', settings: { wallet_account: '1940' } },
    ],
    spend_items: [itemRow(itemOverrides, model), ...more],
    chart_of_accounts: [],
    journal_entries: [],
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  seed()
  h.adminTables = []
  h.adminClient = {
    from: (table: string) => {
      h.adminTables.push(table)
      return h.db.client.from(table)
    },
  }
  h.checkPeriodLock.mockResolvedValue({ locked: false, fiscal_period_id: 'fp-2026' })
  h.findFiscalPeriod.mockResolvedValue('fp-2026')
  let drafts = 0
  h.createDraftEntry.mockImplementation(async () => {
    drafts += 1
    const id = `je-${drafts}`
    h.db.tables.journal_entries.push({ id, status: 'draft' })
    return { id }
  })
  h.commitEntry.mockImplementation(async (_supabase: unknown, _companyId: string, _userId: string, entryId: string) => {
    const entry = h.db.tables.journal_entries.find((row) => row.id === entryId)!
    Object.assign(entry, { status: 'posted', voucher_series: 'A', voucher_number: 6 + Number(entryId.slice(3)) })
    return { ...entry }
  })
  h.linkToJournalEntry.mockResolvedValue(undefined)
})

describe('bookSpendItem', () => {
  it('books the expense as its own verifikat through the engine, claims it before the commit, and links the receipt', async () => {
    h.commitEntry.mockImplementationOnce(async (_supabase: unknown, _companyId: string, _userId: string, entryId: string) => {
      // The claim holds the expense before the voucher number is taken.
      expect(h.db.tables.spend_items[0].journal_entry_id).toBe(entryId)
      const entry = h.db.tables.journal_entries.find((row) => row.id === entryId)!
      Object.assign(entry, { status: 'posted', voucher_series: 'A', voucher_number: 7 })
      return { ...entry }
    })
    const outcome = await bookSpendItem(ctx(), { item_id: 'item-1', expected_raw_sha256: SHA })
    expect(outcome).toEqual({
      ok: true,
      created: true,
      data: { journal_entry_id: 'je-1', voucher_series: 'A', voucher_number: 7, entry_date: '2026-10-05', amount: 125, linked_documents: 1 },
    })
    const [client, companyId, userId, input] = h.createDraftEntry.mock.calls[0]
    expect(client).toBe(h.db.client)
    expect([companyId, userId]).toEqual([COMPANY, 'user-1'])
    expect(input).toEqual({
      fiscal_period_id: 'fp-2026',
      entry_date: '2026-10-05',
      description: 'Kortköp Kontorsbolaget AB (Kim Exempel), Pleo',
      source_type: 'spend_item',
      source_id: 'item-1',
      notes: 'Pleo P-1001',
      lines: [
        { account_number: '5410', debit_amount: 100, credit_amount: 0, line_description: 'Kontorsbolaget AB' },
        { account_number: '2641', debit_amount: 25, credit_amount: 0, line_description: 'Ingående moms 25 %' },
        { account_number: '1940', debit_amount: 0, credit_amount: 125, line_description: 'Betalt med företagskort' },
      ],
    })
    expect(h.db.tables.spend_items[0]).toMatchObject({ journal_entry_id: 'je-1', status: 'booked', booked_by: 'user-1' })
    expect(h.db.tables.spend_items[0].booked_at).toEqual(expect.any(String))
    expect(h.linkToJournalEntry).toHaveBeenCalledWith(h.adminClient, COMPANY, 'doc-1', 'je-1', linkBasisColumns('import_carried_over'))
    // The claim and the booked mark are the server's writes; the reads went through the member's client.
    expect(new Set(h.adminTables)).toEqual(new Set(['spend_items']))
  })

  it('previews the verifikat on a dry run without the service role, and writes nothing', async () => {
    const outcome = await bookSpendItem(ctx(), { item_id: 'item-1' }, { dryRun: true })
    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        item_id: 'item-1',
        expense_date: '2026-10-05',
        provider_name: 'Pleo',
        raw_sha256: SHA,
        acknowledged_reasons: [],
        receipts: 1,
        journal_entry: { entry_date: '2026-10-05', total_debit: 125, total_credit: 125, balanced: true },
      },
    })
    expect(h.admin).not.toHaveBeenCalled()
    expect(h.createDraftEntry).not.toHaveBeenCalled()
    expect(h.db.updates).toEqual([])
  })

  it('refuses an unknown, booked, rejected or not yet received expense, and one that changed since review', async () => {
    expect(await bookSpendItem(ctx(), { item_id: 'nope' })).toEqual({ ok: false, code: 'SPEND_ITEM_NOT_FOUND', details: { item_id: 'nope' } })
    expect(await bookSpendItem(ctx('company-2'), { item_id: 'item-1' })).toMatchObject({ ok: false, code: 'SPEND_ITEM_NOT_FOUND' })
    seed({ journal_entry_id: 'je-0', status: 'booked' })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_ALREADY_BOOKED',
      details: { journal_entry_id: 'je-0' },
    })
    seed({ status: 'rejected' })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toMatchObject({ ok: false, code: 'SPEND_ITEM_NOT_BOOKABLE' })
    seed({ status: 'no_entry' }, expenseModel({ kind: 'wallet_topup', lines: [], merchant: null }))
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toMatchObject({ ok: false, code: 'SPEND_ITEM_NOT_BOOKABLE' })
    for (const ackOutcome of [null, 'rejected']) {
      seed({ ack_outcome: ackOutcome })
      expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({ ok: false, code: 'SPEND_ITEM_NOT_RECEIVED', details: { item_id: 'item-1' } })
    }
    seed()
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', expected_raw_sha256: 'c'.repeat(64) })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_CHANGED',
      details: { raw_sha256: SHA },
    })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  it('books an expense waiting for review only once a person says they looked', async () => {
    seed(
      { status: 'review', amount: 500 },
      expenseModel({
        amount: 500,
        lines: [{ account: '6071', amount: 500, vat: { code: 'SE12', type: 'standard', rate: 0.12, amount: 53.57 }, dimensions: {}, description: 'Lunch med kund' }],
        attendees: [
          { name: 'Kim Exempel', company: null, internal: true },
          { name: 'Alex Kund', company: 'Kund AB', internal: false },
        ],
        // No receipt: no VAT is deducted, so the cap on representation VAT is not reached.
        files: [],
      }),
    )
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_NEEDS_REVIEW',
      details: { reasons: [{ code: 'vat_without_receipt', params: {} }, { code: 'representation', params: { attendees: 2 } }] },
    })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true })).toMatchObject({ ok: true, data: { amount: 500 } })
    expect(h.createDraftEntry.mock.calls[0][3].notes).toBe('Pleo P-1001. Deltagare: Kim Exempel, Alex Kund (Kund AB). Inget kvitto från utgiftsplattformen.')
    expect(h.createDraftEntry.mock.calls[0][3].lines).toEqual([
      { account_number: '6071', debit_amount: 500, credit_amount: 0, line_description: 'Lunch med kund' },
      { account_number: '1940', debit_amount: 0, credit_amount: 500, line_description: 'Betalt med företagskort' },
    ])
  })

  describe('representation with Swedish VAT on its receipt', () => {
    // 446,43 kr excl. VAT at 12 % for one person: at most 36 kr of the 53,57 kr is deducted.
    const lunch = (overrides: Partial<SpendExpenseModel> = {}) =>
      expenseModel({
        amount: 500,
        lines: [{ account: '6071', amount: 500, vat: { code: 'SE12', type: 'standard', rate: 0.12, amount: 53.57 }, dimensions: {}, description: 'Lunch med kund' }],
        merchant: { name: 'Restaurang Kajen', country: 'SE', taxId: null, categoryCode: null },
        note: 'Avtalsmöte',
        attendees: [{ name: 'Alex Kund', company: 'Kund AB', internal: false }],
        ...overrides,
      })

    it('books once a person gives the head count and confirms the meal, deducting only what the cap allows', async () => {
      seed({ status: 'review', amount: 500 }, lunch())
      expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true })).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_PARTICIPANTS_REQUIRED',
        details: {
          reasons: [
            { code: 'representation_participants_needed', params: { suggested: 1 } },
            { code: 'representation_meal_unconfirmed', params: {} },
          ],
        },
      })
      expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true, representation_participants: 1 })).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_MEAL_UNCONFIRMED',
        details: { reasons: [{ code: 'representation_meal_unconfirmed', params: {} }] },
      })
      // The look at the review reasons is still asked for.
      expect(await bookSpendItem(ctx(), { item_id: 'item-1', representation_participants: 1, confirm_representation_meal: true })).toMatchObject({
        ok: false,
        code: 'SPEND_ITEM_NEEDS_REVIEW',
      })
      expect(h.createDraftEntry).not.toHaveBeenCalled()

      expect(
        await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true, representation_participants: 1, confirm_representation_meal: true }),
      ).toMatchObject({ ok: true, data: { amount: 500 } })
      const input = h.createDraftEntry.mock.calls[0][3]
      expect(input.lines).toEqual([
        { account_number: '6071', debit_amount: 464, credit_amount: 0, line_description: 'Lunch med kund' },
        { account_number: '2641', debit_amount: 36, credit_amount: 0, line_description: 'Ingående moms representation, 1 deltagare' },
        { account_number: '1940', debit_amount: 0, credit_amount: 500, line_description: 'Betalt med företagskort' },
      ])
      expect(input.notes).toBe(
        `Pleo P-1001. Representation, 1 deltagare: ${formatCurrency(36)} av momsen ${formatCurrency(53.57)} dras av, högst ${formatCurrency(36)} per person, ` +
          `och ${formatCurrency(17.57)} bokförs som kostnad (ML 13 kap 24-25 §§). Syfte: Avtalsmöte. Deltagare: Alex Kund (Kund AB)`,
      )
    })

    it('previews the head count and the deduction on a dry run, and pins the head count with the lines', async () => {
      seed({ status: 'review', amount: 500 }, lunch())
      const base = { item_id: 'item-1', acknowledge_review: true, confirm_representation_meal: true, representation_participant_names: ['Sara Holm'] }
      const one = await bookSpendItem(ctx(), { ...base, representation_participants: 1 }, { dryRun: true })
      if (!one.ok || !one.dryRun) throw new Error('expected a preview')
      expect(one.preview.representation).toEqual({
        participants: 1,
        participants_suggested: 1,
        meal_confirmed: true,
        participant_names: ['Sara Holm'],
        unnamed: 0,
        names_fit: true,
        same_day: [],
        separate_occasion: false,
        deduction: { rule: 'cap_single_rate', vat: 53.57, deductible_vat: 36, non_deductible_vat: 17.57, per_person_cap: 36 },
      })
      // Within the cap one more person books the same amounts; the approver still saw one head count.
      const twelve = await bookSpendItem(ctx(), { ...base, representation_participants: 2 }, { dryRun: true })
      const thirteen = await bookSpendItem(ctx(), { ...base, representation_participants: 3 }, { dryRun: true })
      if (!twelve.ok || !twelve.dryRun || !thirteen.ok || !thirteen.dryRun) throw new Error('expected previews')
      expect(thirteen.preview.journal_entry).toMatchObject({ total_debit: 500, total_credit: 500, balanced: true })
      expect(twelve.preview.journal_entry).toMatchObject({ total_debit: 500, total_credit: 500, balanced: true })
      expect(thirteen.preview.lines_sha256).not.toBe(twelve.preview.lines_sha256)
      expect(
        await bookSpendItem(ctx(), { ...base, representation_participants: 3, expected_lines_sha256: String(twelve.preview.lines_sha256) }),
      ).toMatchObject({ ok: false, code: 'SPEND_ITEM_CHANGED', details: { lines_sha256: thirteen.preview.lines_sha256 } })
      // Other names are another verifikat for the approver too.
      const renamed = await bookSpendItem(ctx(), { ...base, representation_participants: 3, representation_participant_names: ['Per Ek'] }, { dryRun: true })
      if (!renamed.ok || !renamed.dryRun) throw new Error('expected a preview')
      expect(renamed.preview.lines_sha256).not.toBe(thirteen.preview.lines_sha256)
      expect(h.createDraftEntry).not.toHaveBeenCalled()
      expect(
        await bookSpendItem(ctx(), { ...base, representation_participants: 3, expected_lines_sha256: String(thirteen.preview.lines_sha256) }),
      ).toMatchObject({ ok: true })
      expect(h.createDraftEntry.mock.calls[0][3].notes).toContain('Deltagare: Alex Kund (Kund AB), Sara Holm, Kim Exempel')
    })

    it('needs the names of everyone in the head count beyond the attendees and the card holder', async () => {
      seed({ status: 'review', amount: 500 }, lunch())
      const asked = { item_id: 'item-1', acknowledge_review: true, representation_participants: 4, confirm_representation_meal: true }
      expect(await bookSpendItem(ctx(), asked)).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_NAMES_REQUIRED',
        details: { reasons: [{ code: 'representation_names_needed', params: { unnamed: 2 } }] },
      })
      expect(h.createDraftEntry).not.toHaveBeenCalled()
      expect(await bookSpendItem(ctx(), { ...asked, representation_participant_names: ['Sara Holm', 'Per Ek'] })).toMatchObject({ ok: true })
      expect(h.createDraftEntry.mock.calls[0][3].notes).toContain('Syfte: Avtalsmöte. Deltagare: Alex Kund (Kund AB), Sara Holm, Per Ek, Kim Exempel')
    })

    it("books one receipt of a day with the card holder's other representation only as an occasion of its own, and shows and pins the others", async () => {
      // One dinner for two on two receipts: booked one by one, 72 + 75 kr would be deducted where the meal deducts 98 kr.
      const dinner = (externalId: string, gross: number, vat: number, code: 'SE12' | 'SE25') =>
        lunch({
          externalId,
          amount: gross,
          lines: [{ account: '6071', amount: gross, vat: { code, type: 'standard', rate: code === 'SE12' ? 0.12 : 0.25, amount: vat }, dimensions: {}, description: 'Middag' }],
        })
      seed({ status: 'review', amount: 672 }, dinner('exp-1', 672, 72, 'SE12'), [
        itemRow({ id: 'item-2', external_id: 'exp-2', status: 'review', amount: 375 }, dinner('exp-2', 375, 75, 'SE25')),
      ])
      const asked = { item_id: 'item-1', acknowledge_review: true, representation_participants: 2, confirm_representation_meal: true }
      expect(await bookSpendItem(ctx(), asked)).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED',
        details: { reasons: [{ code: 'representation_occasion_unconfirmed', params: { same_day: 1, booked: 0 } }] },
      })
      expect(await bookSpendItem(ctx(), asked, { dryRun: true })).toMatchObject({ ok: false, code: 'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED' })
      expect(h.createDraftEntry).not.toHaveBeenCalled()

      const separate = { ...asked, confirm_separate_occasion: true }
      const preview = await bookSpendItem(ctx(), separate, { dryRun: true })
      if (!preview.ok || !preview.dryRun) throw new Error('expected a preview')
      expect(preview.preview.representation).toMatchObject({ same_day: [{ item_id: 'item-2', status: 'review', journal_entry_id: null }], separate_occasion: true })
      // The other receipts of the day are part of what the approver saw: without item-2 it is another verifikat.
      h.db.tables.spend_items = h.db.tables.spend_items.filter((row) => row.id !== 'item-2')
      const alone = await bookSpendItem(ctx(), separate, { dryRun: true })
      if (!alone.ok || !alone.dryRun) throw new Error('expected a preview')
      expect(alone.preview.lines_sha256).not.toBe(preview.preview.lines_sha256)
      expect(await bookSpendItem(ctx(), { ...separate, expected_lines_sha256: String(preview.preview.lines_sha256) })).toMatchObject({
        ok: false,
        code: 'SPEND_ITEM_CHANGED',
      })
      expect(await bookSpendItem(ctx(), { ...separate, expected_lines_sha256: String(alone.preview.lines_sha256) })).toMatchObject({ ok: true })
    })

    it("finds the day's other representation among every expense of the card holder that day, however many", async () => {
      // Twenty other expenses that day, then the wine of the same dinner: a read cut short before the representation is picked out misses it.
      const ordinary = Array.from({ length: 20 }, (_, i) =>
        itemRow({ id: `item-o${String(i).padStart(2, '0')}`, external_id: `exp-o${i}`, amount: 125 }, expenseModel({ externalId: `exp-o${i}` })),
      )
      const wine = itemRow(
        { id: 'item-wine', external_id: 'exp-wine', status: 'review', amount: 375 },
        lunch({
          externalId: 'exp-wine',
          amount: 375,
          lines: [{ account: '6071', amount: 375, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 75 }, dimensions: {}, description: 'Vin' }],
        }),
      )
      seed({ status: 'review', amount: 500 }, lunch(), [...ordinary, wine])
      const asked = {
        item_id: 'item-1',
        acknowledge_review: true,
        representation_participants: 2,
        confirm_representation_meal: true,
        representation_participant_names: ['Sara Holm'],
      }
      expect(await bookSpendItem(ctx(), asked)).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED',
        details: { reasons: [{ code: 'representation_occasion_unconfirmed', params: { same_day: 1, booked: 0 } }] },
      })
      expect(h.createDraftEntry).not.toHaveBeenCalled()
    })

    it('finds the wine of a dinner that ran past midnight, paid the day after, and nothing two days away', async () => {
      // The dinner on 10-05 at 12 %, the wine at 25 % on 10-06: one occasion on two dates, never each capped on its own.
      const wine = (date: string) =>
        itemRow(
          { id: 'item-wine', external_id: 'exp-wine', status: 'review', amount: 375 },
          lunch({
            externalId: 'exp-wine',
            date,
            amount: 375,
            lines: [{ account: '6071', amount: 375, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 75 }, dimensions: {}, description: 'Vin' }],
          }),
        )
      const asked = {
        item_id: 'item-1',
        acknowledge_review: true,
        representation_participants: 2,
        confirm_representation_meal: true,
        representation_participant_names: ['Sara Holm'],
      }
      for (const date of ['2026-10-06', '2026-10-04']) {
        seed({ status: 'review', amount: 500 }, lunch(), [wine(date)])
        expect(await bookSpendItem(ctx(), asked), date).toEqual({
          ok: false,
          code: 'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED',
          details: { reasons: [{ code: 'representation_occasion_unconfirmed', params: { same_day: 1, booked: 0 } }] },
        })
      }
      expect(h.createDraftEntry).not.toHaveBeenCalled()
      // Two days away is another occasion: it books.
      seed({ status: 'review', amount: 500 }, lunch(), [wine('2026-10-07')])
      expect(await bookSpendItem(ctx(), asked)).toMatchObject({ ok: true })
    })

    it('names the verifikat of a receipt that day booked on its own, to be reversed first, and not one a storno already reversed', async () => {
      const wine = (id: string, entryId: string) =>
        itemRow(
          { id, external_id: `exp-${id}`, status: 'booked', amount: 375, journal_entry_id: entryId },
          lunch({
            externalId: `exp-${id}`,
            amount: 375,
            lines: [{ account: '6071', amount: 375, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 75 }, dimensions: {}, description: 'Vin' }],
          }),
        )
      seed({ status: 'review', amount: 500 }, lunch(), [wine('item-2', 'je-2'), wine('item-3', 'je-3')])
      h.db.tables.journal_entries.push(
        { id: 'je-2', company_id: COMPANY, status: 'posted', entry_date: '2026-10-05', voucher_series: 'A', voucher_number: 12 },
        { id: 'je-3', company_id: COMPANY, status: 'reversed', entry_date: '2026-10-05', voucher_series: 'A', voucher_number: 13 },
      )
      h.db.tables.journal_entry_lines = [{ id: 'jel-2', journal_entry_id: 'je-2', account_number: '6071' }]
      const asked = {
        item_id: 'item-1',
        acknowledge_review: true,
        representation_participants: 2,
        confirm_representation_meal: true,
        representation_participant_names: ['Sara Holm'],
      }
      expect(await bookSpendItem(ctx(), asked)).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED',
        details: { reasons: [{ code: 'representation_occasion_unconfirmed', params: { same_day: 2, booked: 1 } }] },
      })
      const preview = await bookSpendItem(ctx(), { ...asked, confirm_separate_occasion: true }, { dryRun: true })
      if (!preview.ok || !preview.dryRun) throw new Error('expected a preview')
      expect(preview.preview.representation).toMatchObject({
        same_day: [
          { item_id: 'item-2', status: 'booked', journal_entry_id: 'je-2', voucher_series: 'A', voucher_number: 12 },
          { item_id: 'item-3', status: 'booked', journal_entry_id: 'je-3', voucher_series: null, voucher_number: null },
        ],
      })
    })

    it('judges a booked receipt on the verifikat that books it now, and names the rättelse a storno put in its place', async () => {
      const booked = (id: string, entryId: string, account: string) =>
        itemRow(
          { id, external_id: `exp-${id}`, status: 'booked', amount: 375, journal_entry_id: entryId },
          lunch({
            externalId: `exp-${id}`,
            amount: 375,
            lines: [{ account, amount: 375, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 75 }, dimensions: {}, description: 'Vin' }],
          }),
        )
      seed({ status: 'review', amount: 500 }, lunch(), [
        // Coded 5410 by the provider, its verifikat corrected inline to 6071: representation on the books.
        booked('item-2', 'je-2', '5410'),
        // Coded 6071, its verifikat corrected inline to 5410: no longer representation.
        booked('item-3', 'je-3', '6071'),
        // Coded 6071, its verifikat's date corrected inline to three days later: another occasion.
        booked('item-4', 'je-4', '6071'),
        // Reversed with storno and a rättelse in its place: the rättelse is the verifikat named.
        booked('item-5', 'je-5', '6071'),
      ])
      const entry = (id: string, status: string, entryDate: string, voucher: number, more: Record<string, unknown> = {}) => ({
        id,
        company_id: COMPANY,
        status,
        entry_date: entryDate,
        voucher_series: 'A',
        voucher_number: voucher,
        ...more,
      })
      h.db.tables.journal_entries.push(
        entry('je-2', 'posted', '2026-10-05', 12),
        entry('je-3', 'posted', '2026-10-05', 13),
        entry('je-4', 'posted', '2026-10-08', 14),
        entry('je-5', 'reversed', '2026-10-05', 15),
        entry('je-6', 'posted', '2026-10-05', 16, { source_type: 'storno', reverses_id: 'je-5' }),
        entry('je-7', 'posted', '2026-10-05', 17, { source_type: 'correction', correction_of_id: 'je-5' }),
      )
      h.db.tables.journal_entry_lines = [
        { id: 'jel-2', journal_entry_id: 'je-2', account_number: '6071' },
        { id: 'jel-3', journal_entry_id: 'je-3', account_number: '5410' },
        { id: 'jel-4', journal_entry_id: 'je-4', account_number: '6071' },
        { id: 'jel-5', journal_entry_id: 'je-5', account_number: '6071' },
        { id: 'jel-6', journal_entry_id: 'je-6', account_number: '6071' },
        { id: 'jel-7', journal_entry_id: 'je-7', account_number: '6072' },
      ]
      const asked = {
        item_id: 'item-1',
        acknowledge_review: true,
        representation_participants: 2,
        confirm_representation_meal: true,
        representation_participant_names: ['Sara Holm'],
      }
      expect(await bookSpendItem(ctx(), asked)).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED',
        details: { reasons: [{ code: 'representation_occasion_unconfirmed', params: { same_day: 2, booked: 2 } }] },
      })
      const preview = await bookSpendItem(ctx(), { ...asked, confirm_separate_occasion: true }, { dryRun: true })
      if (!preview.ok || !preview.dryRun) throw new Error('expected a preview')
      expect(preview.preview.representation).toMatchObject({
        same_day: [
          { item_id: 'item-2', status: 'booked', journal_entry_id: 'je-2', voucher_series: 'A', voucher_number: 12 },
          { item_id: 'item-5', status: 'booked', journal_entry_id: 'je-7', voucher_series: 'A', voucher_number: 17 },
        ],
      })
      expect((preview.preview.representation as { same_day: unknown[] }).same_day).toHaveLength(2)
    })

    it('reads nothing as an occasion when the verifikat behind a booked receipt cannot be read', async () => {
      seed({ status: 'review', amount: 500 }, lunch(), [
        itemRow({ id: 'item-2', external_id: 'exp-2', status: 'booked', journal_entry_id: 'je-2' }, lunch({ externalId: 'exp-2' })),
      ])
      h.db.tables.journal_entries.push({ id: 'je-2', company_id: COMPANY, status: 'reversed', entry_date: '2026-10-05', voucher_series: 'A', voucher_number: 12 })
      const client = h.db.client
      const failing: Record<string, unknown> = {}
      for (const method of ['select', 'eq', 'neq', 'is', 'in', 'lt', 'lte', 'gte', 'order', 'range', 'limit', 'maybeSingle', 'single']) failing[method] = () => failing
      failing.then = (resolve: (value: unknown) => void) => resolve({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
      // The chain read behind the reversed verifikat (liveEntryOf) fails: the occasion is unread, never taken as none.
      h.db.client = {
        ...client,
        from: (name: string) => {
          const chain = client.from(name) as { select: (columns: string) => unknown }
          if (name === 'journal_entries') {
            const select = chain.select
            chain.select = (columns: string) => (columns === 'id, status' ? failing : select(columns))
          }
          return chain
        },
      }
      const outcome = await bookSpendItem(ctx(), {
        item_id: 'item-1',
        acknowledge_review: true,
        representation_participants: 2,
        confirm_representation_meal: true,
        representation_participant_names: ['Sara Holm'],
      })
      expect(outcome).toMatchObject({ ok: false, code: 'SPEND_READ_FAILED' })
      expect(h.createDraftEntry).not.toHaveBeenCalled()
    })

    it('holds representation whose names and purpose do not fit on the verifikat, for booking by hand with the list attached', async () => {
      seed({ status: 'review', amount: 500 }, lunch())
      const names = Array.from({ length: 48 }, (_, i) => `Gäst nummer ${i + 1} från Kund och Partner i Sverige AB`)
      const asked = { item_id: 'item-1', acknowledge_review: true, representation_participants: 50, confirm_representation_meal: true }
      expect(await bookSpendItem(ctx(), { ...asked, representation_participant_names: names })).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_NAMES_TOO_LONG',
        details: { reasons: [{ code: 'representation_names_too_long', params: { max: 2000 } }] },
      })
      expect(h.createDraftEntry).not.toHaveBeenCalled()
    })

    it('holds reverse charge on a representation account for booking by hand', async () => {
      seed(
        { status: 'review', amount: 4000 },
        lunch({
          amount: 4000,
          lines: [{ account: '6071', amount: 4000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null }, dimensions: {}, description: 'Konferensmiddag' }],
          merchant: { name: 'Restaurant Nyhavn', country: 'DK', taxId: null, categoryCode: null },
        }),
      )
      expect(
        await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true, representation_participants: 2, confirm_representation_meal: true }),
      ).toEqual({
        ok: false,
        code: 'SPEND_ITEM_REPRESENTATION_VAT',
        details: { reasons: [{ code: 'representation_vat', params: { account: '6071', cause: 'reverse_charge' } }] },
      })
      expect(h.createDraftEntry).not.toHaveBeenCalled()
    })

    it('holds representation the cap here does not decide, also with a head count and the meal confirmed', async () => {
      const confirmed = { item_id: 'item-1', acknowledge_review: true, representation_participants: 2, confirm_representation_meal: true }
      for (const [model, cause] of [
        [lunch({ merchant: { name: 'Kro i Köpenhamn', country: 'DK', taxId: null, categoryCode: null } }), 'vat_not_swedish'],
        [
          lunch({
            kind: 'refund',
            amount: -500,
            lines: [{ account: '6071', amount: -500, vat: { code: 'SE12', type: 'standard', rate: 0.12, amount: -53.57 }, dimensions: {}, description: 'Återbetald lunch' }],
          }),
          'invalid_input',
        ],
      ] as const) {
        seed({ status: 'review', amount: model.amount, kind: model.kind }, model)
        expect(await bookSpendItem(ctx(), confirmed), cause).toEqual({
          ok: false,
          code: 'SPEND_ITEM_REPRESENTATION_VAT',
          details: { reasons: [{ code: 'representation_vat', params: { account: '6071', cause } }] },
        })
      }
      expect(h.createDraftEntry).not.toHaveBeenCalled()
    })
  })

  it('refuses reverse charge whose receipt has not arrived, also after a look', async () => {
    seed(
      { status: 'review', amount: 1000 },
      expenseModel({
        amount: 1000,
        lines: [{ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null }, dimensions: {}, description: 'Licens' }],
        files: [],
      }),
    )
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_REVERSE_CHARGE_HELD',
      details: { reasons: [{ code: 'reverse_charge_without_receipt', params: {} }] },
    })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses reverse charge for a company that is not VAT registered, also after a look', async () => {
    // EUTJ 1 000 kr on 6540: the set would deduct 250 kr on 2645 for a company that deducts no input VAT.
    seed(
      { status: 'review', amount: 1000 },
      expenseModel({
        amount: 1000,
        lines: [{ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: 250 }, dimensions: {}, description: 'Licens' }],
      }),
    )
    h.db.tables.company_settings[0].vat_registered = false
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_REVERSE_CHARGE_NOT_REGISTERED',
      details: { reasons: [{ code: 'reverse_charge_not_registered', params: {} }] },
    })
    // Without a look it waits for one, so a batch never books it.
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toMatchObject({ ok: false, code: 'SPEND_ITEM_NEEDS_REVIEW' })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  it('books only the lines an approval saw: other lines now answer SPEND_ITEM_CHANGED', async () => {
    seed()
    const preview = await bookSpendItem(ctx(), { item_id: 'item-1' }, { dryRun: true })
    if (!preview.ok || !preview.dryRun) throw new Error('expected a preview')
    const seen = String(preview.preview.lines_sha256)
    expect(seen).toMatch(/^[0-9a-f]{64}$/)
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', expected_lines_sha256: 'd'.repeat(64) })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_CHANGED',
      details: { raw_sha256: SHA, lines_sha256: seen },
    })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', expected_lines_sha256: seen })).toMatchObject({ ok: true })
  })

  it.each([
    ['personal_spend', 'Privat köp', '1685'],
    ['atm_withdrawal', 'Kontantuttag', '1910'],
  ] as const)('books a %s only on the account the person chose', async (kind, label, account) => {
    seed({ status: 'review', kind }, expenseModel({ kind, lines: [], merchant: null, files: [] }))
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toMatchObject({
      ok: false,
      code: 'SPEND_ITEM_NEEDS_REVIEW',
      details: { reasons: [{ code: 'counter_account_needed' }] },
    })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true })).toMatchObject({
      ok: false,
      code: 'SPEND_DEBIT_ACCOUNT_REQUIRED',
    })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true, debit_account: '9999' })).toEqual({
      ok: false,
      code: 'SPEND_DEBIT_ACCOUNT_UNKNOWN',
      details: { account: '9999' },
    })
    expect(h.createDraftEntry).not.toHaveBeenCalled()

    expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true, debit_account: account })).toMatchObject({ ok: true })
    expect(h.createDraftEntry.mock.calls[0][3]).toMatchObject({
      description: `${label} (Kim Exempel), Pleo`,
      notes: 'Pleo P-1001. Inget kvitto från utgiftsplattformen.',
      lines: [
        { account_number: account, debit_amount: 125, credit_amount: 0, line_description: label },
        { account_number: '1940', debit_amount: 0, credit_amount: 125, line_description: label },
      ],
    })
  })

  it('refuses a locked period before drafting anything, also when it locked after the expense was checked', async () => {
    h.checkPeriodLock.mockResolvedValue({ locked: true, reason: 'period_locked_at_set', fiscal_period_id: 'fp-2026' })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({ ok: false, code: 'PERIOD_LOCKED', details: { entry_date: '2026-10-05' } })

    h.checkPeriodLock
      .mockResolvedValueOnce({ locked: false, fiscal_period_id: 'fp-2026' })
      .mockResolvedValueOnce({ locked: true, reason: 'company_lock_date_covers' })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: 'company_lock_date_covers', entry_date: '2026-10-05' },
    })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  it('needs a fiscal year for the date', async () => {
    h.checkPeriodLock.mockResolvedValue({ locked: false, reason: 'no_fiscal_period' })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toMatchObject({
      ok: false,
      code: 'SPEND_ITEM_NEEDS_REVIEW',
      details: { reasons: [{ code: 'no_fiscal_period', params: { date: '2026-10-05' } }] },
    })
    h.findFiscalPeriod.mockResolvedValue(null)
    expect(await bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_NO_FISCAL_PERIOD',
      details: { entry_date: '2026-10-05' },
    })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  describe('dated in a räkenskapsår nobody has opened', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
      dated('2027-01-04')
      const lookups = lookupsOver(() => h.db.tables.fiscal_periods)
      h.findFiscalPeriod.mockImplementation(lookups.findFiscalPeriod)
      h.checkPeriodLock.mockImplementation(lookups.checkPeriodLock)
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    function dated(date: string) {
      seed({}, expenseModel({ date }))
      Object.assign(h.db.tables, unopenedYear(COMPANY))
    }
    const book = (options: { dryRun?: boolean } = {}) => runWithActor(PERSON, () => bookSpendItem(ctx(), { item_id: 'item-1' }, options))

    it('opens the year a person books it in, and asks nobody to review a missing one', async () => {
      expect(await book()).toMatchObject({ ok: true, data: { journal_entry_id: 'je-1', entry_date: '2027-01-04' } })
      expect(opened(h.db.tables.fiscal_periods)).toEqual(BY_THE_PERSON)
      expect(h.createDraftEntry.mock.calls[0][3].fiscal_period_id).toBe(h.db.tables.fiscal_periods[1].id)
    })

    it('previews it with the year it opens, and opens nothing', async () => {
      expect(await book({ dryRun: true })).toMatchObject({
        ok: true,
        dryRun: true,
        preview: { journal_entry: { entry_date: '2027-01-04', opens_fiscal_year: OPENED } },
      })
      expect(h.db.inserts).toEqual([])
    })

    it('is named by the preview of a batch, which opens it when it books', async () => {
      const batch = (options: { dryRun?: boolean } = {}) => runWithActor(PERSON, () => bookSpendItems(ctx(), { item_ids: ['item-1'] }, options))
      expect(await batch({ dryRun: true })).toMatchObject({ preview: { item_ids: ['item-1'], opens_fiscal_year: OPENED } })
      expect(h.db.inserts).toEqual([])
      expect(await batch()).toMatchObject({ data: { booked: [{ item_id: 'item-1' }], failed: [] } })
      expect(opened(h.db.tables.fiscal_periods)).toEqual(BY_THE_PERSON)
    })

    it('opens nothing for an expense it refuses, or for a date past the next year', async () => {
      expect(await runWithActor(PERSON, () => bookSpendItem(ctx(), { item_id: 'item-1', debit_account: '9999' }))).toMatchObject({
        ok: false,
        code: 'SPEND_DEBIT_ACCOUNT_UNKNOWN',
      })
      dated('2028-01-04')
      expect(await book()).toMatchObject({ ok: false, code: 'SPEND_ITEM_NEEDS_REVIEW', details: { reasons: [{ code: 'no_fiscal_period' }] } })
      expect(await runWithActor(PERSON, () => bookSpendItem(ctx(), { item_id: 'item-1', acknowledge_review: true }))).toMatchObject({
        ok: false,
        code: 'SPEND_ITEM_NO_FISCAL_PERIOD',
      })
      expect(h.db.inserts).toEqual([])
      expect(h.createDraftEntry).not.toHaveBeenCalled()
    })
  })

  it('answers already booked when the live-voucher index refuses the draft', async () => {
    h.createDraftEntry.mockRejectedValue(new BookkeepingDatabaseError('create_draft_entry', 'duplicate key', '23505'))
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({ ok: false, code: 'SPEND_ITEM_ALREADY_BOOKED', details: { item_id: 'item-1' } })
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('cancels its draft when another booking claimed the expense first', async () => {
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      // The other request claims between our draft and our claim.
      h.db.tables.spend_items[0].journal_entry_id = 'je-other'
      return { id: 'je-1' }
    })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_ALREADY_BOOKED',
      details: { journal_entry_id: 'je-other' },
    })
    expect(h.db.tables.journal_entries[0].status).toBe('cancelled')
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('cancels its draft when a newer export replaced the expense between the read and the claim', async () => {
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      h.db.tables.spend_items[0].raw_sha256 = 'c'.repeat(64)
      return { id: 'je-1' }
    })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_CHANGED',
      details: { raw_sha256: 'c'.repeat(64) },
    })
    expect(h.db.tables.journal_entries[0].status).toBe('cancelled')
    expect(h.db.tables.spend_items[0].journal_entry_id).toBeNull()
  })

  it('unlinks the expense and cancels the draft when the commit fails', async () => {
    h.commitEntry.mockRejectedValue(new Error('commit_journal_entry failed'))
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({ ok: false, code: 'SPEND_ITEM_BOOKING_FAILED' })
    expect(h.db.tables.spend_items[0]).toMatchObject({ journal_entry_id: null, status: 'ready' })
    expect(h.db.tables.journal_entries[0].status).toBe('cancelled')
    expect(h.linkToJournalEntry).not.toHaveBeenCalled()
  })

  it('finishes the booking when the commit posted but its answer was lost', async () => {
    h.commitEntry.mockImplementation(async () => {
      Object.assign(h.db.tables.journal_entries[0], { status: 'posted', voucher_series: 'A', voucher_number: 9 })
      throw new Error('fetch failed')
    })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toMatchObject({
      ok: true,
      data: { journal_entry_id: 'je-1', voucher_series: 'A', voucher_number: 9 },
    })
    expect(h.db.tables.spend_items[0]).toMatchObject({ journal_entry_id: 'je-1', status: 'booked' })
    expect(h.db.tables.journal_entries[0].status).toBe('posted')
  })

  it('keeps the booking when a receipt cannot be linked, and says so', async () => {
    h.linkToJournalEntry.mockRejectedValue(new Error('storage down'))
    const outcome = await bookSpendItem(ctx(), { item_id: 'item-1' })
    expect(outcome).toMatchObject({
      ok: true,
      data: { journal_entry_id: 'je-1', linked_documents: 0 },
      warnings: [{ code: 'SPEND_ITEM_RECEIPT_NOT_LINKED' }],
    })
    expect(h.db.tables.spend_items[0]).toMatchObject({ status: 'booked' })
  })

  it('answers an expense or a connection that cannot be read as a read failure, not as missing', async () => {
    for (const table of ['spend_items', 'spend_connections']) {
      const failing: Record<string, unknown> = {}
      for (const method of ['select', 'eq', 'maybeSingle']) failing[method] = () => failing
      failing.then = (resolve: (value: unknown) => void) => resolve({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
      const supabase = { from: (name: string) => (name === table ? failing : h.db.client.from(name)) }
      expect(await bookSpendItem({ ...ctx(), supabase: supabase as never }, { item_id: 'item-1' })).toEqual({ ok: false, code: 'SPEND_READ_FAILED' })
    }
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  it('books an expense whose link names a draft a failed booking cancelled, and clears that link first', async () => {
    seed({ journal_entry_id: 'je-stale' })
    h.db.tables.journal_entries.push({ id: 'je-stale', company_id: COMPANY, status: 'cancelled' })
    // A preview reads it as free without writing.
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' }, { dryRun: true })).toMatchObject({ ok: true, dryRun: true })
    expect(h.db.tables.spend_items[0].journal_entry_id).toBe('je-stale')

    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toMatchObject({ ok: true, data: { journal_entry_id: 'je-1' } })
    expect(h.db.tables.spend_items[0]).toMatchObject({ journal_entry_id: 'je-1', status: 'booked' })
  })

  it('still refuses an expense whose link names a draft that is not cancelled: a booking is on its way', async () => {
    seed({ journal_entry_id: 'je-busy' })
    h.db.tables.journal_entries.push({ id: 'je-busy', company_id: COMPANY, status: 'draft' })
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_ALREADY_BOOKED',
      details: { journal_entry_id: 'je-busy' },
    })
    expect(h.createDraftEntry).not.toHaveBeenCalled()
  })

  it('unlinks its draft before cancelling it when the claim applied but its answer was lost', async () => {
    h.adminClient = {
      from: (table: string) => {
        const builder = h.db.client.from(table) as Record<string, (...args: unknown[]) => unknown>
        if (table !== 'spend_items') return builder
        const update = builder.update
        builder.update = (value: unknown) => {
          const chain = update(value) as Record<string, unknown>
          if (typeof (value as Record<string, unknown>).journal_entry_id !== 'string') return chain
          // The claim applies, but its answer is lost on the way back.
          const then = chain.then as (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => void
          chain.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
            then(() => resolve({ data: null, error: { message: 'fetch failed', code: '' } }), reject)
          return chain
        }
        return builder
      },
    }
    expect(await bookSpendItem(ctx(), { item_id: 'item-1' })).toEqual({ ok: false, code: 'SPEND_ITEM_BOOKING_FAILED' })
    // Not pointing at a cancelled draft: it can be booked again.
    expect(h.db.tables.spend_items[0].journal_entry_id).toBeNull()
    expect(h.db.tables.journal_entries[0].status).toBe('cancelled')
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('tries the cancel of its draft again, so a live draft does not hold the expense', async () => {
    h.createDraftEntry.mockImplementation(async () => {
      h.db.tables.journal_entries.push({ id: 'je-1', status: 'draft' })
      h.db.tables.spend_items[0].journal_entry_id = 'je-other'
      return { id: 'je-1' }
    })
    let failOnce = true
    const supabase = {
      from: (name: string) => {
        const builder = h.db.client.from(name) as Record<string, (...args: unknown[]) => unknown>
        if (name !== 'journal_entries') return builder
        const update = builder.update
        builder.update = (value: unknown) => {
          const chain = update(value) as Record<string, unknown>
          if (!failOnce) return chain
          failOnce = false
          const failing: Record<string, unknown> = {}
          for (const method of ['eq']) failing[method] = () => failing
          failing.then = (resolve: (v: unknown) => void) => resolve({ data: null, error: { message: 'deadlock detected', code: '40P01' } })
          return failing
        }
        return builder
      },
    }
    expect(await bookSpendItem({ ...ctx(), supabase: supabase as never }, { item_id: 'item-1' })).toMatchObject({ ok: false, code: 'SPEND_ITEM_ALREADY_BOOKED' })
    expect(h.db.tables.journal_entries.find((row) => row.id === 'je-1')!.status).toBe('cancelled')
  })
})

describe('bookSpendItems', () => {
  function seedMany() {
    seed({}, expenseModel(), [
      itemRow(
        { id: 'item-2', external_id: 'exp-2', kind: 'fee', amount: 80 },
        expenseModel({
          externalId: 'exp-2',
          kind: 'fee',
          amount: 80,
          merchant: null,
          lines: [{ account: '6570', amount: 80, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null }, dimensions: {}, description: 'Kortavgift' }],
        }),
      ),
      itemRow({ id: 'item-review', external_id: 'exp-3', status: 'review' }, expenseModel({ externalId: 'exp-3' })),
      itemRow({ id: 'item-booked', external_id: 'exp-4', status: 'booked', journal_entry_id: 'je-0' }, expenseModel({ externalId: 'exp-4' })),
    ])
  }

  it('answers a failed lookup as a failure, not as expenses that wait for a look', async () => {
    seedMany()
    const failing = {
      from: (table: string) => {
        const builder = (h.db.client as unknown as { from: (t: string) => Record<string, unknown> }).from(table)
        if (table !== 'spend_items') return builder
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }),
        }
        return chain
      },
    }
    const outcome = await bookSpendItems({ ...ctx(), supabase: failing as never }, { item_ids: ['item-1', 'item-2'] })
    expect(outcome).toEqual({ ok: false, code: 'SPEND_READ_FAILED' })
    expect(h.commitEntry).not.toHaveBeenCalled()
  })

  it('books each ready expense as its own verifikat and reports the rest by code', async () => {
    seedMany()
    const outcome = await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-2', 'item-review', 'item-booked', 'nope'] })
    expect(outcome).toMatchObject({
      ok: true,
      created: true,
      data: {
        booked: [
          { item_id: 'item-1', journal_entry_id: 'je-1', voucher_number: 7, amount: 125 },
          { item_id: 'item-2', journal_entry_id: 'je-2', voucher_number: 8, amount: 80 },
        ],
        failed: [
          { item_id: 'item-review', code: 'SPEND_ITEM_NOT_READY' },
          { item_id: 'item-booked', code: 'SPEND_ITEM_NOT_READY' },
          { item_id: 'nope', code: 'SPEND_ITEM_NOT_READY' },
        ],
      },
    })
    expect(h.createDraftEntry.mock.calls.map((call) => call[3].source_id)).toEqual(['item-1', 'item-2'])
    expect(h.createDraftEntry.mock.calls[1][3].lines).toEqual([
      { account_number: '6570', debit_amount: 80, credit_amount: 0, line_description: 'Kortavgift' },
      { account_number: '1940', debit_amount: 0, credit_amount: 80, line_description: 'Betalt med företagskort' },
    ])
  })

  describe('leasing or hire of a personbil with its moms in full', () => {
    const lease = expenseModel({
      externalId: 'exp-6',
      amount: 1250,
      lines: [{ account: '5615', amount: 1250, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 250 }, dimensions: {}, description: 'Billeasing' }],
    })
    const REASONS = [{ code: 'personbil_vat', params: { accounts: '5615', input_vat_sek: 250 } }]
    const seedLease = (overrides: Record<string, unknown> = {}) =>
      seed({}, expenseModel(), [itemRow({ id: 'item-car', external_id: 'exp-6', status: 'review', reasons: REASONS, ...overrides }, lease)])
    const CAR = '7c1e4b2a-0000-4000-8000-000000000006'
    const WARNING = { code: 'PERSONBIL_VAT_ABOVE_HALF', message_sv: expect.stringContaining('5615'), message_en: expect.stringContaining('5615') }

    it('waits for a person in Kortköp, alone and among the ready ones, and books what they confirm without a warning', async () => {
      seedLease()
      expect(await bookSpendItem(ctx(), { item_id: 'item-car' })).toEqual({ ok: false, code: 'SPEND_ITEM_NEEDS_REVIEW', details: { reasons: REASONS } })
      expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-car'] })).toMatchObject({
        data: { booked: [{ item_id: 'item-1' }], failed: [{ item_id: 'item-car', code: 'SPEND_ITEM_NOT_READY' }] },
      })
      const confirmed = await bookSpendItem(ctx(), { item_id: 'item-car', acknowledge_review: true })
      expect(confirmed).toMatchObject({ ok: true, data: { amount: 1250 } })
      expect(confirmed).not.toHaveProperty('warnings')
    })

    it('leaves one stored as ready before the question existed out of the batch', async () => {
      seedLease({ status: 'ready', reasons: [] })
      expect(await bookSpendItems(ctx(), { item_ids: ['item-car'] })).toMatchObject({
        data: { booked: [], failed: [{ item_id: 'item-car', code: 'SPEND_ITEM_NEEDS_REVIEW' }] },
      })
    })

    it('books for an agent or an integration, with the warning in the dry run and in the answer', async () => {
      seedLease()
      const asWarning = { personbilVatAsWarning: true }
      expect(await bookSpendItem(ctx(), { item_id: 'item-car' }, { ...asWarning, dryRun: true })).toMatchObject({
        ok: true,
        preview: { warnings: [WARNING], acknowledged_reasons: [] },
      })
      expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-car'] }, { ...asWarning, dryRun: true })).toMatchObject({
        ok: true,
        preview: {
          item_ids: ['item-1', 'item-car'],
          skipped: [],
          entries: [{ item_id: 'item-1' }, { item_id: 'item-car', warnings: ['PERSONBIL_VAT_ABOVE_HALF'] }],
          warnings: [WARNING],
        },
      })
      expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-car'] }, asWarning)).toMatchObject({
        ok: true,
        data: { booked: [{ item_id: 'item-1' }, { item_id: 'item-car', warnings: ['PERSONBIL_VAT_ABOVE_HALF'] }], failed: [] },
        warnings: [WARNING],
      })
      seedLease()
      expect(await bookSpendItem(ctx(), { item_id: 'item-car' }, asWarning)).toMatchObject({ ok: true, data: { amount: 1250 }, warnings: [WARNING] })
    })

    it('is booked with the warning by the operations an agent and an integration call, one stored as ready included', async () => {
      seedLease({ id: CAR })
      expect(await spendItemBook.run(ctx(), spendItemBook.input.parse({ item_id: CAR }), { dryRun: false })).toMatchObject({ ok: true, warnings: [WARNING] })
      seedLease({ id: CAR, status: 'ready', reasons: [] })
      expect(await spendItemsBook.run(ctx(), spendItemsBook.input.parse({ item_ids: [CAR] }), { dryRun: false })).toMatchObject({
        ok: true,
        data: { booked: [{ item_id: CAR, warnings: ['PERSONBIL_VAT_ABOVE_HALF'] }], failed: [] },
        warnings: [WARNING],
      })
    })

    it('says it once for several expenses, with how many and their moms together', async () => {
      seed({}, expenseModel(), [
        itemRow({ id: 'item-car', external_id: 'exp-6', status: 'review', reasons: REASONS }, lease),
        itemRow({ id: 'item-car-2', external_id: 'exp-7', status: 'review', reasons: REASONS }, { ...lease, externalId: 'exp-7' }),
      ])
      const several = { code: 'PERSONBIL_VAT_ABOVE_HALF', message_sv: expect.stringMatching(/^2 av utgifterna .*5615/), message_en: expect.stringMatching(/^2 of the expenses .*5615/) }
      const batch = { item_ids: ['item-car', 'item-car-2'] }
      const dry = await bookSpendItems(ctx(), batch, { personbilVatAsWarning: true, dryRun: true })
      expect(dry).toMatchObject({ preview: { warnings: [{ ...several, details: { input_vat: 500, expenses: 2 } }] } })
      expect(await bookSpendItems(ctx(), batch, { personbilVatAsWarning: true })).toMatchObject({ warnings: [several] })
    })

    it('still waits for a person, also for an agent, when something else needs a look', async () => {
      const other = { code: 'foreign_merchant_domestic_vat', params: { country: 'DE' } }
      seed({}, expenseModel(), [
        itemRow({ id: 'item-car', external_id: 'exp-6', status: 'review', reasons: [...REASONS, other] }, { ...lease, merchant: { name: 'Autohaus', country: 'DE', taxId: null, categoryCode: null } }),
      ])
      expect(await bookSpendItem(ctx(), { item_id: 'item-car' }, { personbilVatAsWarning: true })).toMatchObject({
        ok: false,
        code: 'SPEND_ITEM_NEEDS_REVIEW',
        details: { reasons: [REASONS[0], other] },
      })
      expect(await bookSpendItems(ctx(), { item_ids: ['item-car'] }, { personbilVatAsWarning: true })).toMatchObject({
        data: { booked: [], failed: [{ item_id: 'item-car', code: 'SPEND_ITEM_NOT_READY' }] },
      })
    })
  })

  it('never books representation in a batch: a batch gives no head count', async () => {
    const lunch = expenseModel({
      externalId: 'exp-5',
      lines: [{ account: '6071', amount: 125, vat: { code: 'SE12', type: 'standard', rate: 0.12, amount: 13.39 }, dimensions: {}, description: 'Lunch med kund' }],
    })
    // Stored as ready by an older check: the live one asks for a look.
    seed({}, expenseModel(), [itemRow({ id: 'item-lunch', external_id: 'exp-5' }, lunch)])
    const outcome = await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-lunch'] })
    if (!outcome.ok || outcome.dryRun) throw new Error('expected a batch')
    expect(outcome.data.booked.map((b) => b.item_id)).toEqual(['item-1'])
    expect(outcome.data.failed).toEqual([expect.objectContaining({ item_id: 'item-lunch' })])
    expect(h.createDraftEntry.mock.calls.map((call) => call[3].source_id)).toEqual(['item-1'])
  })

  it('keeps the others booked when one booking fails', async () => {
    seedMany()
    h.createDraftEntry.mockImplementationOnce(async () => {
      throw new Error('connection reset')
    })
    expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-2'] })).toMatchObject({
      ok: true,
      created: true,
      data: {
        booked: [{ item_id: 'item-2', journal_entry_id: 'je-1' }],
        failed: [{ item_id: 'item-1', code: 'SPEND_ITEM_BOOKING_FAILED' }],
      },
    })
    expect(h.db.tables.spend_items.find((row) => row.id === 'item-1')).toMatchObject({ status: 'ready', journal_entry_id: null })
  })

  it('reports an expense whose booking throws and books the rest', async () => {
    seedMany()
    h.findFiscalPeriod.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
    expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-2'] })).toMatchObject({
      ok: true,
      created: true,
      data: {
        booked: [{ item_id: 'item-2' }],
        failed: [{ item_id: 'item-1', code: 'SPEND_ITEM_BOOKING_FAILED' }],
      },
    })
  })

  it('takes at most fifty distinct expenses per batch', async () => {
    seedMany()
    const outcome = await bookSpendItems(ctx(), { item_ids: [...Array.from({ length: 55 }, (_, i) => `missing-${i}`), 'item-1'] })
    if (!outcome.ok || outcome.dryRun) throw new Error('expected data')
    expect(outcome.created).toBe(false)
    expect(outcome.data.booked).toEqual([])
    expect(outcome.data.failed).toHaveLength(50)
    expect(h.createDraftEntry).not.toHaveBeenCalled()

    // A repeated id books once.
    expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-1'] })).toMatchObject({
      ok: true,
      data: { booked: [{ item_id: 'item-1' }], failed: [] },
    })
    expect(h.createDraftEntry).toHaveBeenCalledTimes(1)
  })

  it('prices a dry run at what the verifikat post, without the service role, and writes nothing', async () => {
    seedMany()
    expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-2', 'item-review'] }, { dryRun: true })).toEqual({
      ok: true,
      dryRun: true,
      preview: {
        item_ids: ['item-1', 'item-2'],
        skipped: ['item-review'],
        refused: [],
        total_debit: 205,
        entries: [
          { item_id: 'item-1', total_debit: 125, raw_sha256: SHA, lines_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
          { item_id: 'item-2', total_debit: 80, raw_sha256: SHA, lines_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
        ],
      },
    })
    expect(h.admin).not.toHaveBeenCalled()
    expect(h.createDraftEntry).not.toHaveBeenCalled()
    expect(h.db.updates).toEqual([])
  })

  it('names in its preview, with the code, an expense the live checks refuse now or that cannot be read, and previews the rest', async () => {
    seedMany()
    // item-1's period locked after it arrived.
    h.checkPeriodLock.mockResolvedValueOnce({ locked: true, reason: 'period_locked' })
    expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-2'] }, { dryRun: true })).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { item_ids: ['item-2'], refused: [{ item_id: 'item-1', code: 'PERIOD_LOCKED' }], total_debit: 80 },
    })

    h.findFiscalPeriod.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
    expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-2'] }, { dryRun: true })).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { item_ids: ['item-2'], refused: [{ item_id: 'item-1', code: 'SPEND_ITEM_BOOKING_FAILED' }], total_debit: 80 },
    })
  })

  it('keeps a booked expense whose receipt could not be linked booked, and says so with its id', async () => {
    seedMany()
    h.linkToJournalEntry.mockRejectedValue(new Error('storage down'))
    expect(await bookSpendItems(ctx(), { item_ids: ['item-1', 'item-2'] })).toMatchObject({
      ok: true,
      data: { booked: [{ item_id: 'item-1', warnings: ['SPEND_ITEM_RECEIPT_NOT_LINKED'] }, { item_id: 'item-2' }], failed: [] },
      warnings: [{ code: 'SPEND_ITEM_RECEIPT_NOT_LINKED' }],
    })
  })

  it('books a pinned batch exactly as previewed: an expense changed since, or not in the preview, is reported as changed', async () => {
    seedMany()
    // item-2 was replaced by a newer export after the preview; item-3 became ready after it.
    h.db.tables.spend_items.find((row) => row.id === 'item-2')!.raw_sha256 = 'c'.repeat(64)
    h.db.tables.spend_items.find((row) => row.id === 'item-review')!.status = 'ready'
    const outcome = await bookSpendItems(ctx(), {
      item_ids: ['item-1', 'item-2', 'item-review'],
      expected_raw_sha256: { 'item-1': SHA, 'item-2': SHA },
    })
    expect(outcome).toMatchObject({
      ok: true,
      created: true,
      data: {
        booked: [{ item_id: 'item-1' }],
        failed: [
          { item_id: 'item-review', code: 'SPEND_ITEM_CHANGED' },
          { item_id: 'item-2', code: 'SPEND_ITEM_CHANGED' },
        ],
      },
    })
    expect(h.createDraftEntry).toHaveBeenCalledTimes(1)
  })

  it('reads ids and pin keys in any case as the lowercase ids the rows carry', async () => {
    seedMany()
    const outcome = await bookSpendItems(ctx(), { item_ids: ['ITEM-1', 'item-2'], expected_raw_sha256: { 'ITEM-1': SHA, 'Item-2': SHA } })
    expect(outcome).toMatchObject({ ok: true, created: true, data: { booked: [{ item_id: 'item-1' }, { item_id: 'item-2' }], failed: [] } })
    expect(h.createDraftEntry).toHaveBeenCalledTimes(2)
  })
})

describe('spendItemBusinessEvent', () => {
  it('records the purchase in kronor with its deducted VAT, the first receipt and the money going out', () => {
    const row = itemRow({ document_ids: ['doc-1', 'doc-2'] }) as never
    expect(spendItemBusinessEvent(row, 25, linkBasisColumns('user_created'))).toMatchObject({
      kind: 'purchase.spend_expense',
      category: null,
      occurredOn: '2026-10-05',
      currency: 'SEK',
      amount: 125,
      amountSek: 125,
      taxAmounts: [{ tax: 'vat', treatment: null, amount_sek: 25 }],
      evidence: { direction: 'out', document_id: 'doc-1', link_basis: 'user_created' },
      mappingVersion: expect.stringMatching(/^se\.spend-expense@/),
      jurisdiction: 'SE',
    })
  })

  it('records a refund as money coming in, with no VAT line when none was deducted', () => {
    const row = itemRow({ amount: -125, kind: 'refund', document_ids: [] }) as never
    const event = spendItemBusinessEvent(row, 0, linkBasisColumns('user_created'))
    expect(event).toMatchObject({ amount: 125, amountSek: 125, taxAmounts: [], evidence: { direction: 'in' } })
    expect(event.evidence).not.toHaveProperty('document_id')
  })
})

describe('spendLinesSha256', () => {
  const lines = [
    { account_number: '6071', debit_amount: 464, credit_amount: 0, line_description: 'Lunch med kund' },
    { account_number: '1940', debit_amount: 0, credit_amount: 464, line_description: 'Betalt med företagskort' },
  ]

  it('pins what a representation deduction rests on beside the lines, and hashes every other expense as before', () => {
    const plan = { participants: 2, participantNames: [], sameDay: [], separateOccasion: false }
    const plain = spendLinesSha256(lines)
    // An approval staged before representation booked here still matches.
    expect(plain).toBe(
      createHash('sha256')
        .update(JSON.stringify(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.line_description, []])))
        .digest('hex'),
    )
    expect(spendLinesSha256(lines, null)).toBe(plain)
    const pinned = spendLinesSha256(lines, plan)
    expect(pinned).not.toBe(plain)
    expect(spendLinesSha256(lines, { ...plan, participants: 3 })).not.toBe(pinned)
    expect(spendLinesSha256(lines, { ...plan, participantNames: ['Sara Holm'] })).not.toBe(pinned)
    expect(spendLinesSha256(lines, { ...plan, separateOccasion: true })).not.toBe(pinned)
    const other = { item_id: 'item-2', status: 'review', journal_entry_id: null, voucher_series: null, voucher_number: null }
    expect(spendLinesSha256(lines, { ...plan, sameDay: [other] })).not.toBe(pinned)
    // Only which expenses: one booked since is the same occasion question.
    const bookedSince = { ...other, status: 'booked', journal_entry_id: 'je-2', voucher_series: 'A', voucher_number: 12 }
    expect(spendLinesSha256(lines, { ...plan, sameDay: [bookedSince] })).toBe(spendLinesSha256(lines, { ...plan, sameDay: [other] }))
  })
})

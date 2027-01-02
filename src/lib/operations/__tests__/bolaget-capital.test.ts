import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/bolaget/gate', () => ({ bolagetGate: vi.fn() }))
vi.mock('@/lib/bolaget/capital/view', () => ({ loadCapitalView: vi.fn() }))
vi.mock('@/lib/bolaget/capital/ku31', () => ({ loadKu31Status: vi.fn() }))
vi.mock('@/lib/bolaget/capital/dividends', () => ({ createDividend: vi.fn(), bookDividend: vi.fn(), payDividend: vi.fn(), recordLedgerPayout: vi.fn() }))
vi.mock('@/lib/bolaget/capital/contributions', () => ({ createShareholderContribution: vi.fn() }))
vi.mock('@/lib/bolaget/capital/capital-changes', () => ({ createCapitalChange: vi.fn(), bookCapitalChange: vi.fn() }))

import { bolagetGate } from '@/lib/bolaget/gate'
import { loadCapitalView } from '@/lib/bolaget/capital/view'
import { loadKu31Status } from '@/lib/bolaget/capital/ku31'
import { bookDividend, createDividend, recordLedgerPayout } from '@/lib/bolaget/capital/dividends'
import { createShareholderContribution } from '@/lib/bolaget/capital/contributions'
import { operationForPendingType } from '../pending-type'
import {
  BOLAGET_CAPITAL_OPERATIONS,
  capitalChangesBook,
  capitalChangesCreate,
  capitalEventsGet,
  dividendsBook,
  dividendsCreate,
  dividendsPay,
  dividendsRecordFromLedger,
  ku31StatusGet,
  shareholderContributionsCreate,
} from '../bolaget-capital'
import type { OperationContext } from '../types'

const ctx = { supabase: {}, companyId: 'company-1', userId: 'user-1', log: { warn: vi.fn() } } as unknown as OperationContext
const DIVIDEND = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(bolagetGate).mockResolvedValue(null)
})

describe('Bolaget capital operations', () => {
  it('are dark outside the rollout and for a form without an aktiebok', async () => {
    vi.mocked(bolagetGate).mockResolvedValueOnce('BOLAGET_DISABLED')
    expect(await capitalEventsGet.run(ctx, {}, { dryRun: false })).toEqual({ ok: false, code: 'BOLAGET_DISABLED' })
    vi.mocked(bolagetGate).mockResolvedValueOnce('BOLAGET_NOT_FOR_LEGAL_FORM')
    expect(await dividendsCreate.run(ctx, { decided_on: '2026-05-01', decided_by: 'arsstamma', amount_per_share: 1 }, { dryRun: true })).toEqual({
      ok: false,
      code: 'BOLAGET_NOT_FOR_LEGAL_FORM',
    })
    expect(createDividend).not.toHaveBeenCalled()
  })

  it('reads the capital events and the KU31 status in their output shape', async () => {
    vi.mocked(loadCapitalView).mockResolvedValue({ dividends: [], contributions: [], capital_changes: [] })
    const events = await capitalEventsGet.run(ctx, {}, { dryRun: false })
    expect(capitalEventsGet.output.safeParse((events as { data: unknown }).data).success).toBe(true)

    vi.mocked(loadKu31Status).mockResolvedValue({
      income_year: 2026,
      deadline: '2027-01-31',
      schema_version: '12.0',
      file_supported: true,
      dividends: [],
      unbooked_dividends: 0,
      ledger_payouts: [{ journal_entry_id: 'je-1', voucher: 'A12', entry_date: '2026-04-30', description: 'Utdelning', amount: 50_000, account: '2898' }],
      equity_payouts: [{ journal_entry_id: 'je-2', voucher: 'B31', entry_date: '2026-05-20', description: 'Aktieutdelning', amount: 20_000, account: '2091' }],
      recipients: [{ party_id: 'p1', name: 'Anna Ek', kind: 'person', identity: 'XXXXXXXX-1234', amount: 100.5, reported_amount: 100, reported: true, reason: null }],
      withdrawals: [{ id: 'w1', specification_number: 2, identity: 'XXXXXXXX-5678', name: 'Bo Ek', party_id: null, last_in_file_at: '2027-01-10T09:00:00Z', withdrawn_in_file_at: null, never_filed: false }],
      famansforetag: true,
      famansforetag_derivation: { derived: true, top_four_votes_pct: 100, holders: 1 },
      contact: { name: 'Anna Ek', phone: '070', email: 'a@b.se' },
      last_generated_at: null,
      blockers: [],
      warnings: [{ code: 'KU31_REPAYMENT_NOT_INCLUDED', message_sv: 'Bolaget registrerade 2026-09-15 en minskning av aktiekapitalet för återbetalning med 250 000 kr.' }],
      ready: true,
    })
    const status = await ku31StatusGet.run(ctx, ku31StatusGet.input.parse({ income_year: '2026' }), { dryRun: false })
    expect(status).toMatchObject({ ok: true, data: { income_year: 2026, ready: true, warnings: [{ code: 'KU31_REPAYMENT_NOT_INCLUDED' }] } })
    expect(ku31StatusGet.output.safeParse((status as { data: unknown }).data).success).toBe(true)
    expect((status as { data: { equity_payouts: unknown[] } }).data.equity_payouts).toEqual([expect.objectContaining({ voucher: 'B31', account: '2091' })])
    // The withdrawal's row id is the app's alone (the never-filed PATCH is UI only): the machine answer leaves it out.
    expect((status as { data: { withdrawals: unknown[] } }).data.withdrawals).toEqual([
      { specification_number: 2, identity: 'XXXXXXXX-5678', name: 'Bo Ek', party_id: null, last_in_file_at: '2027-01-10T09:00:00Z', withdrawn_in_file_at: null, never_filed: false },
    ])
    expect(vi.mocked(loadKu31Status).mock.calls[0]![1]).toBe(2026)
  })

  it('never takes a personnummer: the inputs are strict', () => {
    expect(dividendsCreate.input.safeParse({ decided_on: '2026-05-01', decided_by: 'arsstamma', amount_per_share: 1, personnummer: '198001011234' }).success).toBe(false)
    expect(shareholderContributionsCreate.input.safeParse({ holder_name: 'Bo', promised_on: '2026-01-01', amount: 1, personnummer: '198001011234' }).success).toBe(false)
    expect(capitalChangesCreate.input.safeParse({ kind: 'nyemission', decided_on: '2026-01-01', decided_by: 'styrelse', share_count: 1, allotments: [{ name: 'Bo', share_count: 1, personnummer: 'x' }] }).success).toBe(false)
  })

  it('only a stämma decides a dividend; only BAS 2098 or 2091 are its source', () => {
    expect(dividendsCreate.input.safeParse({ decided_on: '2026-05-01', decided_by: 'styrelse', amount_per_share: 1 }).success).toBe(false)
    expect(dividendsBook.input.safeParse({ dividend_id: DIVIDEND, source_account: '2099' }).success).toBe(false)
    expect(dividendsBook.input.safeParse({ dividend_id: DIVIDEND, source_account: '2091' }).success).toBe(true)
    expect(dividendsPay.input.safeParse({ dividend_id: DIVIDEND, bank_account: '1930' }).success).toBe(true)
    expect(dividendsPay.input.safeParse({ dividend_id: DIVIDEND, bank_account: '2898' }).success).toBe(false)
  })

  it('stages every write; the ones that post are high risk with a Swedish title', async () => {
    for (const op of BOLAGET_CAPITAL_OPERATIONS.filter((o) => o.kind === 'write')) {
      expect(op.mcp?.stage, op.id).toBeDefined()
      expect(operationForPendingType(op.mcp!.stage!.pendingType)?.id).toBe(op.id)
    }
    expect([dividendsBook, dividendsPay, shareholderContributionsCreate, capitalChangesBook].map((o) => o.risk)).toEqual(['high', 'high', 'high', 'high'])
    expect(dividendsCreate.mcp?.stage?.title({ decided_on: '2026-05-01' })?.text).toBe('Utdelning beslutad 2026-05-01')
    vi.mocked(bookDividend).mockResolvedValueOnce({ ok: true, dryRun: true, preview: {} })
    await dividendsBook.run({ ...ctx, pendingOperationId: 'po-1' }, { dividend_id: DIVIDEND }, { dryRun: true })
    expect(vi.mocked(bookDividend).mock.calls[0]![0]).toMatchObject({ pendingOperationId: 'po-1' })
  })

  it('names the contribution\'s holder by party_id or by name', async () => {
    vi.mocked(createShareholderContribution).mockResolvedValueOnce({ ok: true, dryRun: true, preview: {} })
    await shareholderContributionsCreate.run(ctx, { holder_name: 'Anna Ek', promised_on: '2026-03-01', amount: 500 }, { dryRun: true })
    expect(vi.mocked(createShareholderContribution).mock.calls[0]![1]).toMatchObject({ holder: { party_id: null, name: 'Anna Ek', kind: null, org_number: null }, amount: 500 })
  })

  it('says in the title of a proposal that a tillskott or repayment is booked already', () => {
    const title = (input: Record<string, unknown>) => shareholderContributionsCreate.mcp?.stage?.title({ promised_on: '2026-03-01', amount: 500, ...input } as never)?.text
    expect(title({})).toBe('Aktieägartillskott')
    expect(title({ already_booked: true })).toBe('Aktieägartillskott som redan är bokfört')
    expect(title({ kind: 'repayment', already_booked: true })).toBe('Återbetalning av aktieägartillskott som redan är bokförd')
  })

  describe('who received a dividend already booked (dividends.record-from-ledger)', () => {
    const PAYOUT = '33333333-3333-4333-8333-333333333333'
    const ANNA = '44444444-4444-4444-8444-444444444444'
    const preview = {
      decided_on: '2026-04-30',
      paid_on: '2026-04-30',
      payout_entry_id: PAYOUT,
      total_amount: 50_000,
      voucher: 'A7',
      decided_by: 'extra_stamma',
      recipients: [
        { party_id: ANNA, name: 'Anna Ek', kind: null, org_number: null, share_count: 600, amount: 30_000 },
        { party_id: null, name: 'Bo Ek', kind: 'person', org_number: null, share_count: null, amount: 20_000 },
      ],
      warnings: [],
    }

    it('takes recipients by party or name only, never a personnummer, and needs the stämma', () => {
      const input = dividendsRecordFromLedger.input
      expect(input.safeParse({ payout_entry_id: PAYOUT, decided_by: 'extra_stamma' }).success).toBe(true)
      expect(input.safeParse({ payout_entry_id: PAYOUT }).success).toBe(false)
      expect(input.safeParse({ payout_entry_id: PAYOUT, decided_by: 'styrelse' }).success).toBe(false)
      expect(input.safeParse({ payout_entry_id: PAYOUT, decided_by: 'arsstamma', recipients: [{ name: 'Bo', amount: 1, personnummer: '198001011234' }] }).success).toBe(false)
      expect(input.safeParse({ payout_entry_id: PAYOUT, decided_by: 'arsstamma', recipients: [] }).success).toBe(false)
    })

    it('runs the ledger step behind the Bolaget gate', async () => {
      vi.mocked(recordLedgerPayout).mockResolvedValueOnce({ ok: true, dryRun: true, preview })
      const input = { payout_entry_id: PAYOUT, decided_by: 'extra_stamma' as const }
      expect(await dividendsRecordFromLedger.run(ctx, input, { dryRun: true })).toEqual({ ok: true, dryRun: true, preview })
      expect(recordLedgerPayout).toHaveBeenCalledWith(ctx, input, { dryRun: true })

      vi.mocked(bolagetGate).mockResolvedValueOnce('BOLAGET_NOT_FOR_LEGAL_FORM')
      expect(await dividendsRecordFromLedger.run(ctx, input, { dryRun: true })).toEqual({ ok: false, code: 'BOLAGET_NOT_FOR_LEGAL_FORM' })
      expect(recordLedgerPayout).toHaveBeenCalledTimes(1)
    })

    it('stages a medium-risk proposal that names the voucher and each recipient, and pins what the card showed', () => {
      const stage = dividendsRecordFromLedger.mcp!.stage!
      expect(dividendsRecordFromLedger.risk).toBe('medium')
      expect(stage.pendingType).toBe('record_ledger_dividend')
      expect(operationForPendingType('record_ledger_dividend')?.id).toBe(dividendsRecordFromLedger.id)
      const input = { payout_entry_id: PAYOUT, decided_by: 'extra_stamma' }
      expect(stage.title(input, preview)?.text).toBe('Utdelning som redan är bokförd, A7')
      expect(stage.title(input)?.text).toBe('Utdelning som redan är bokförd')

      const card = stage.preview!(input, preview)
      expect(card).toMatchObject({ voucher: 'A7', decided_on: '2026-04-30', paid_on: '2026-04-30', total_amount: 50_000 })
      expect(card.recipients).toHaveLength(2)
      expect((card.recipients as string[])[0]).toMatch(/^Anna Ek: 30\s000\skr$/)

      // The approval records the recipients the card showed, a valid input on its own.
      const pinned = stage.pinParams!(input, preview)
      expect(pinned).toMatchObject({ decided_on: '2026-04-30', paid_on: '2026-04-30', recipients: preview.recipients })
      expect(dividendsRecordFromLedger.input.safeParse(pinned).success).toBe(true)
    })
  })

  it('has no door for the KU31 file: no operation answers personnummer', () => {
    const ids = BOLAGET_CAPITAL_OPERATIONS.map((o) => o.id)
    expect(ids).not.toContain('ku31.file.get')
    const shape = (ku31StatusGet.output as unknown as { shape: Record<string, unknown> }).shape
    expect(Object.keys(shape)).not.toContain('personnummer')
  })
})

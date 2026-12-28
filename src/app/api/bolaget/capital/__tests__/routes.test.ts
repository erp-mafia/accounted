import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest } from '@/tests/helpers'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
  getCompanyRole: vi.fn().mockResolvedValue({ ok: true, role: 'owner' }),
}))
vi.mock('@/lib/bolaget/gate', () => ({ bolagetGate: vi.fn() }))
vi.mock('@/lib/bolaget/capital/view', () => ({ loadCapitalView: vi.fn() }))
vi.mock('@/lib/bolaget/capital/dividends', () => ({
  createDividend: vi.fn(),
  bookDividend: vi.fn(),
  payDividend: vi.fn(),
  cancelDividend: vi.fn(),
  listPayoutsAwaitingRecipients: vi.fn(),
  recordLedgerDividend: vi.fn(),
  loadDividend: vi.fn(),
  dividendPayoutCandidates: vi.fn(),
  unpostedSteps: vi.fn(async () => new Map()),
}))
vi.mock('@/lib/bolaget/capital/ku31', () => ({ loadKu31Status: vi.fn(), saveKu31Settings: vi.fn(), generateKu31File: vi.fn(), generateKu31Statements: vi.fn() }))
vi.mock('@/lib/bolaget/capital/ku-statements-pdf', () => ({ renderKuStatementsPdf: vi.fn().mockResolvedValue(Buffer.from('%PDF-ku31')) }))
vi.mock('@/lib/bolaget/capital/ku-file-identifiers', () => ({ setKuWithdrawalNeverFiled: vi.fn() }))
vi.mock('@/lib/bolaget/capital/contributions', () => ({ createShareholderContribution: vi.fn(), removeLedgerContribution: vi.fn() }))
vi.mock('@/lib/bolaget/capital/capital-changes', () => ({ createCapitalChange: vi.fn(), bookCapitalChange: vi.fn() }))

import { requireAuth } from '@/lib/auth/require-auth'
import { bolagetGate } from '@/lib/bolaget/gate'
import { loadCapitalView } from '@/lib/bolaget/capital/view'
import { bookDividend, cancelDividend, createDividend, dividendPayoutCandidates, listPayoutsAwaitingRecipients, loadDividend, payDividend, recordLedgerDividend, unpostedSteps } from '@/lib/bolaget/capital/dividends'
import { generateKu31File, generateKu31Statements, loadKu31Status, saveKu31Settings } from '@/lib/bolaget/capital/ku31'
import { renderKuStatementsPdf } from '@/lib/bolaget/capital/ku-statements-pdf'
import { setKuWithdrawalNeverFiled } from '@/lib/bolaget/capital/ku-file-identifiers'
import { createShareholderContribution, removeLedgerContribution } from '@/lib/bolaget/capital/contributions'
import { bookCapitalChange, createCapitalChange } from '@/lib/bolaget/capital/capital-changes'
import { GET as getCapital } from '../route'
import { POST as postDividend } from '../dividends/route'
import { POST as postBook } from '../dividends/[id]/book/route'
import { POST as postPay } from '../dividends/[id]/pay/route'
import { GET as getLedger, POST as postLedger } from '../dividends/ledger/route'
import { GET as getPayouts } from '../dividends/[id]/payouts/route'
import { POST as postCancel } from '../dividends/[id]/cancel/route'
import { GET as getKu31, PUT as putKu31 } from '../ku31/[year]/route'
import { GET as getKu31File } from '../ku31/[year]/file/route'
import { GET as getKu31Statements } from '../ku31/[year]/statements/route'
import { PATCH as patchKuWithdrawal } from '../ku-withdrawals/[id]/route'
import { POST as postContribution } from '../contributions/route'
import { POST as postContributionCancel } from '../contributions/[id]/cancel/route'
import { POST as postChange } from '../changes/route'
import { POST as postChangeBook } from '../changes/[id]/book/route'

const supabase = {}
const noParams = { params: Promise.resolve({}) } as never
const DIVIDEND = '22222222-2222-4222-8222-222222222222'
const CHANGE = '33333333-3333-4333-8333-333333333333'
const ENTRY = '44444444-4444-4444-8444-444444444444'
const idParams = (id: string) => ({ params: Promise.resolve({ id }) }) as never
const yearParams = (year: string) => ({ params: Promise.resolve({ year }) }) as never

function unauthenticated() {
  vi.mocked(requireAuth).mockResolvedValue({ user: null, supabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) } as never)
}

const req = (url: string, body?: unknown, method = 'POST') => createMockRequest(url, body === undefined ? { method } : { method, body })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null } as never)
  vi.mocked(bolagetGate).mockResolvedValue(null)
})

describe('GET /api/bolaget/capital', () => {
  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await getCapital(req('/api/bolaget/capital', undefined, 'GET'), noParams)).status).toBe(401)
    expect(loadCapitalView).not.toHaveBeenCalled()
  })

  it('answers 404 outside the rollout', async () => {
    vi.mocked(bolagetGate).mockResolvedValueOnce('BOLAGET_DISABLED')
    const res = await getCapital(req('/api/bolaget/capital', undefined, 'GET'), noParams)
    expect(res.status).toBe(404)
  })

  it('answers the events, the dividend years and whether KU31 may be downloaded', async () => {
    vi.mocked(loadCapitalView).mockResolvedValue({
      dividends: [{ dividend_id: DIVIDEND, payment_date: '2026-05-15', status: 'paid', holders: [] }, { dividend_id: 'x', payment_date: '2025-05-15', status: 'cancelled', holders: [] }],
      contributions: [],
      capital_changes: [],
    } as never)
    const res = await getCapital(req('/api/bolaget/capital', undefined, 'GET'), noParams)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dividend_years).toEqual([2026])
    expect(body.data.can_download_ku31).toBe(true)
  })
})

describe('POST /api/bolaget/capital/dividends', () => {
  const valid = { decided_on: '2026-05-01', decided_by: 'arsstamma', amount_per_share: 100 }

  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await postDividend(req('/api/bolaget/capital/dividends', valid), noParams)).status).toBe(401)
  })

  it('refuses an unknown body field or a styrelse decision (only a stämma decides a dividend)', async () => {
    expect((await postDividend(req('/api/bolaget/capital/dividends', { ...valid, extra: 1 }), noParams)).status).toBe(400)
    expect((await postDividend(req('/api/bolaget/capital/dividends', { ...valid, decided_by: 'styrelse' }), noParams)).status).toBe(400)
    expect(createDividend).not.toHaveBeenCalled()
  })

  it('previews with dry_run and records with 201', async () => {
    vi.mocked(createDividend).mockResolvedValueOnce({ ok: true, dryRun: true, preview: { total_amount: 100000 } })
    const preview = await postDividend(req('/api/bolaget/capital/dividends?dry_run=true', valid), noParams)
    expect(preview.status).toBe(200)
    expect((await preview.json()).data.total_amount).toBe(100000)
    expect(vi.mocked(createDividend).mock.calls[0]![2]).toEqual({ dryRun: true })

    vi.mocked(createDividend).mockResolvedValueOnce({ ok: true, data: { dividend_id: DIVIDEND, status: 'decided', total_amount: 100000, record_date: '2026-05-01', payment_date: '2026-05-01', distributions: [] }, created: true })
    const created = await postDividend(req('/api/bolaget/capital/dividends', valid), noParams)
    expect(created.status).toBe(201)
  })

  it('maps a refusal to its code', async () => {
    vi.mocked(createDividend).mockResolvedValueOnce({ ok: false, code: 'DIVIDEND_NO_HOLDERS' })
    const res = await postDividend(req('/api/bolaget/capital/dividends', valid), noParams)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('DIVIDEND_NO_HOLDERS')
  })
})

describe('POST /api/bolaget/capital/dividends/{id}/book and /pay', () => {
  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await postBook(req(`/api/bolaget/capital/dividends/${DIVIDEND}/book`, {}), idParams(DIVIDEND))).status).toBe(401)
    expect((await postPay(req(`/api/bolaget/capital/dividends/${DIVIDEND}/pay`, {}), idParams(DIVIDEND))).status).toBe(401)
  })

  it('answers 404 for a malformed id and for a dividend not found', async () => {
    expect((await postBook(req('/api/bolaget/capital/dividends/nope/book', {}), idParams('nope'))).status).toBe(404)
    vi.mocked(bookDividend).mockResolvedValueOnce({ ok: false, code: 'DIVIDEND_NOT_FOUND' })
    expect((await postBook(req(`/api/bolaget/capital/dividends/${DIVIDEND}/book`, {}), idParams(DIVIDEND))).status).toBe(404)
  })

  it('refuses a bad source account or bank account', async () => {
    expect((await postBook(req(`/api/bolaget/capital/dividends/${DIVIDEND}/book`, { source_account: '2099' }), idParams(DIVIDEND))).status).toBe(400)
    expect((await postPay(req(`/api/bolaget/capital/dividends/${DIVIDEND}/pay`, { bank_account: '2898' }), idParams(DIVIDEND))).status).toBe(400)
  })

  it('refuses a dividend above the fritt eget kapital with 409', async () => {
    vi.mocked(bookDividend).mockResolvedValueOnce({ ok: false, code: 'DIVIDEND_EXCEEDS_FREE_EQUITY', details: { available: 10 } })
    const res = await postBook(req(`/api/bolaget/capital/dividends/${DIVIDEND}/book`, {}), idParams(DIVIDEND))
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('DIVIDEND_EXCEEDS_FREE_EQUITY')
  })

  it('books and pays with the id from the path', async () => {
    vi.mocked(bookDividend).mockResolvedValueOnce({ ok: true, data: { dividend_id: DIVIDEND, status: 'booked', decision_entry_id: ENTRY, source_account: '2098', total_amount: 1 } })
    expect((await postBook(req(`/api/bolaget/capital/dividends/${DIVIDEND}/book`, { source_account: '2098' }), idParams(DIVIDEND))).status).toBe(200)
    expect(vi.mocked(bookDividend).mock.calls[0]![1]).toEqual({ source_account: '2098', dividend_id: DIVIDEND })
    vi.mocked(payDividend).mockResolvedValueOnce({ ok: true, data: { dividend_id: DIVIDEND, status: 'paid', payout_entry_id: ENTRY, paid_on: '2026-05-15', linked: true } })
    expect((await postPay(req(`/api/bolaget/capital/dividends/${DIVIDEND}/pay`, { journal_entry_id: ENTRY }), idParams(DIVIDEND))).status).toBe(200)
    expect(vi.mocked(payDividend).mock.calls[0]![1]).toEqual({ journal_entry_id: ENTRY, dividend_id: DIVIDEND })
  })
})

describe('POST /api/bolaget/capital/dividends/{id}/cancel', () => {
  const url = `/api/bolaget/capital/dividends/${DIVIDEND}/cancel`

  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await postCancel(req(url, {}), idParams(DIVIDEND))).status).toBe(401)
    expect(cancelDividend).not.toHaveBeenCalled()
  })

  it('answers 404 for a malformed id and a dividend not found', async () => {
    expect((await postCancel(req('/api/bolaget/capital/dividends/nope/cancel', {}), idParams('nope'))).status).toBe(404)
    vi.mocked(cancelDividend).mockResolvedValueOnce({ ok: false, code: 'DIVIDEND_NOT_FOUND' })
    expect((await postCancel(req(url, {}), idParams(DIVIDEND))).status).toBe(404)
  })

  it('previews the stornos with dry_run and cancels with the id from the path', async () => {
    vi.mocked(cancelDividend).mockResolvedValueOnce({ ok: true, dryRun: true, preview: { reversals: [{ journal_entry_id: ENTRY }] } })
    const preview = await postCancel(req(`${url}?dry_run=true`, {}), idParams(DIVIDEND))
    expect(preview.status).toBe(200)
    expect((await preview.json()).data.reversals).toEqual([{ journal_entry_id: ENTRY }])
    expect(vi.mocked(cancelDividend).mock.calls[0]!.slice(1)).toEqual([{ dividend_id: DIVIDEND }, { dryRun: true }])
    vi.mocked(cancelDividend).mockResolvedValueOnce({ ok: true, data: { dividend_id: DIVIDEND, status: 'cancelled', decision_reversal_entry_id: ENTRY, payout_reversal_entry_id: null } })
    const res = await postCancel(req(url, {}), idParams(DIVIDEND))
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ status: 'cancelled', decision_reversal_entry_id: ENTRY })
  })

  it('maps a rättelse in the way to 409', async () => {
    vi.mocked(cancelDividend).mockResolvedValueOnce({ ok: false, code: 'DIVIDEND_CANCEL_CORRECTED', messageSv: 'Verifikat A7 har rättats.' })
    const res = await postCancel(req(url, {}), idParams(DIVIDEND))
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('DIVIDEND_CANCEL_CORRECTED')
  })
})

describe('GET /api/bolaget/capital/dividends/{id}/payouts', () => {
  const url = `/api/bolaget/capital/dividends/${DIVIDEND}/payouts`
  const payout = { journal_entry_id: ENTRY, voucher: 'B12', entry_date: '2026-05-15', description: 'Utbetald utdelning', amount: 100000, account: '2898' }

  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await getPayouts(req(url, undefined, 'GET'), idParams(DIVIDEND))).status).toBe(401)
    expect(dividendPayoutCandidates).not.toHaveBeenCalled()
  })

  it('answers 404 for a malformed id and a dividend not found', async () => {
    expect((await getPayouts(req('/api/bolaget/capital/dividends/nope/payouts', undefined, 'GET'), idParams('nope'))).status).toBe(404)
    vi.mocked(loadDividend).mockResolvedValueOnce(null)
    expect((await getPayouts(req(url, undefined, 'GET'), idParams(DIVIDEND))).status).toBe(404)
  })

  it('answers the payout verifikat already in the ledger for a booked dividend, none for another status', async () => {
    vi.mocked(loadDividend).mockResolvedValueOnce({ id: DIVIDEND, status: 'booked', decided_on: '2026-05-01', total_amount: 100000 } as never)
    vi.mocked(dividendPayoutCandidates).mockResolvedValueOnce([payout])
    const res = await getPayouts(req(url, undefined, 'GET'), idParams(DIVIDEND))
    expect(res.status).toBe(200)
    expect((await res.json()).data.payouts).toEqual([payout])
    vi.mocked(loadDividend).mockResolvedValueOnce({ id: DIVIDEND, status: 'paid', decided_on: '2026-05-01', total_amount: 100000 } as never)
    expect((await (await getPayouts(req(url, undefined, 'GET'), idParams(DIVIDEND))).json()).data.payouts).toEqual([])
    expect(dividendPayoutCandidates).toHaveBeenCalledTimes(1)
  })

  it('answers them for a dividend marked paid whose payout was never posted', async () => {
    vi.mocked(loadDividend).mockResolvedValueOnce({ id: DIVIDEND, status: 'paid', decided_on: '2026-05-01', total_amount: 100000 } as never)
    vi.mocked(unpostedSteps).mockResolvedValueOnce(new Map([[DIVIDEND, { step: 'payout', draftId: null }]]))
    vi.mocked(dividendPayoutCandidates).mockResolvedValueOnce([payout])
    expect((await (await getPayouts(req(url, undefined, 'GET'), idParams(DIVIDEND))).json()).data.payouts).toEqual([payout])
  })
})

describe('/api/bolaget/capital/dividends/ledger', () => {
  const valid = { decided_on: '2026-04-20', decided_by: 'arsstamma', paid_on: '2026-04-30', payout_entry_id: ENTRY, recipients: [{ name: 'Anna Ek', amount: 100 }] }

  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await postLedger(req('/api/bolaget/capital/dividends/ledger', valid), noParams)).status).toBe(401)
  })

  it('refuses a body without recipients', async () => {
    expect((await postLedger(req('/api/bolaget/capital/dividends/ledger', { ...valid, recipients: [] }), noParams)).status).toBe(400)
  })

  it('records the recipients', async () => {
    vi.mocked(recordLedgerDividend).mockResolvedValueOnce({ ok: true, data: { dividend_id: DIVIDEND, status: 'paid', total_amount: 100, record_date: '2026-04-20', payment_date: '2026-04-30', distributions: [] }, created: true })
    expect((await postLedger(req('/api/bolaget/capital/dividends/ledger', valid), noParams)).status).toBe(201)
  })

  it('GET returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await getLedger(req('/api/bolaget/capital/dividends/ledger?year=2026', undefined, 'GET'), noParams)).status).toBe(401)
    expect(listPayoutsAwaitingRecipients).not.toHaveBeenCalled()
  })

  it('GET refuses a missing or odd year', async () => {
    expect((await getLedger(req('/api/bolaget/capital/dividends/ledger', undefined, 'GET'), noParams)).status).toBe(400)
    expect((await getLedger(req('/api/bolaget/capital/dividends/ledger?year=26', undefined, 'GET'), noParams)).status).toBe(400)
  })

  it('GET answers 404 outside the rollout', async () => {
    vi.mocked(bolagetGate).mockResolvedValueOnce('BOLAGET_DISABLED')
    expect((await getLedger(req('/api/bolaget/capital/dividends/ledger?year=2026', undefined, 'GET'), noParams)).status).toBe(404)
  })

  it('GET answers the payouts awaiting recipients of the year, each with the aktiebok split', async () => {
    const payout = {
      journal_entry_id: ENTRY,
      voucher: 'A12',
      entry_date: '2026-04-30',
      description: 'Utdelning',
      amount: 100,
      account: '2898',
      suggestion: { as_of: '2026-04-30', rows: [{ party_id: 'p1', name: 'Anna Ek', share_count: 100, amount: 100 }] },
    }
    vi.mocked(listPayoutsAwaitingRecipients).mockResolvedValueOnce([payout])
    const res = await getLedger(req('/api/bolaget/capital/dividends/ledger?year=2026', undefined, 'GET'), noParams)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { payouts: [payout] } })
    expect(vi.mocked(listPayoutsAwaitingRecipients).mock.calls[0]![1]).toBe(2026)
  })
})

describe('/api/bolaget/capital/ku31/{year}', () => {
  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await getKu31(req('/api/bolaget/capital/ku31/2026', undefined, 'GET'), yearParams('2026'))).status).toBe(401)
    expect((await getKu31File(req('/api/bolaget/capital/ku31/2026/file', undefined, 'GET'), yearParams('2026'))).status).toBe(401)
  })

  it('refuses a malformed year and a bad answer', async () => {
    expect((await getKu31(req('/api/bolaget/capital/ku31/26', undefined, 'GET'), yearParams('26'))).status).toBe(400)
    expect((await putKu31(req('/api/bolaget/capital/ku31/2026', { famansforetag: 'yes' }, 'PUT'), yearParams('2026'))).status).toBe(400)
  })

  it('answers the status, and saves the answers', async () => {
    vi.mocked(loadKu31Status).mockResolvedValue({ income_year: 2026, ready: false, blockers: [] } as never)
    expect((await getKu31(req('/api/bolaget/capital/ku31/2026', undefined, 'GET'), yearParams('2026'))).status).toBe(200)
    vi.mocked(saveKu31Settings).mockResolvedValueOnce({ ok: true, data: {} as never })
    const res = await putKu31(req('/api/bolaget/capital/ku31/2026', { famansforetag: true, contact_name: 'Anna Ek' }, 'PUT'), yearParams('2026'))
    expect(res.status).toBe(200)
    expect(vi.mocked(saveKu31Settings).mock.calls[0]![1]).toBe(2026)
  })

  it('downloads the file as XML, and refuses with the blockers when not ready', async () => {
    vi.mocked(generateKu31File).mockResolvedValueOnce({ ok: true, data: { filename: 'KU31_2026_5560000001.xml', xml: '<?xml version="1.0"?><Skatteverket/>', recipients: 1, withdrawals: 0, total_reported: 1 } })
    const file = await getKu31File(req('/api/bolaget/capital/ku31/2026/file', undefined, 'GET'), yearParams('2026'))
    expect(file.status).toBe(200)
    expect(file.headers.get('Content-Type')).toContain('application/xml')
    expect(file.headers.get('Content-Disposition')).toContain('KU31_2026_5560000001.xml')
    expect(file.headers.get('Cache-Control')).toBe('private, no-store')

    vi.mocked(generateKu31File).mockResolvedValueOnce({ ok: false, code: 'KU31_NOT_READY', messageSv: 'Anna Ek saknar personnummer.' })
    const refused = await getKu31File(req('/api/bolaget/capital/ku31/2026/file', undefined, 'GET'), yearParams('2026'))
    expect(refused.status).toBe(409)
    expect((await refused.json()).error.code).toBe('KU31_NOT_READY')
  })
})

describe('PATCH /api/bolaget/capital/ku-withdrawals/{id}', () => {
  const WITHDRAWAL = '55555555-5555-4555-8555-555555555555'
  const url = `/api/bolaget/capital/ku-withdrawals/${WITHDRAWAL}`

  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await patchKuWithdrawal(req(url, { never_filed: true }, 'PATCH'), idParams(WITHDRAWAL))).status).toBe(401)
    expect(setKuWithdrawalNeverFiled).not.toHaveBeenCalled()
  })

  it('answers 404 outside the rollout and for an id that is no uuid', async () => {
    vi.mocked(bolagetGate).mockResolvedValueOnce('BOLAGET_DISABLED')
    expect((await patchKuWithdrawal(req(url, { never_filed: true }, 'PATCH'), idParams(WITHDRAWAL))).status).toBe(404)
    expect((await patchKuWithdrawal(req('/api/bolaget/capital/ku-withdrawals/w1', { never_filed: true }, 'PATCH'), idParams('w1'))).status).toBe(404)
    expect(setKuWithdrawalNeverFiled).not.toHaveBeenCalled()
  })

  it('refuses a body that is not one boolean', async () => {
    expect((await patchKuWithdrawal(req(url, { never_filed: 'yes' }, 'PATCH'), idParams(WITHDRAWAL))).status).toBe(400)
    expect((await patchKuWithdrawal(req(url, { never_filed: true, withdrawn: false }, 'PATCH'), idParams(WITHDRAWAL))).status).toBe(400)
    expect(setKuWithdrawalNeverFiled).not.toHaveBeenCalled()
  })

  it('answers 404 for a row of another company, 403 for a member who is no administrator', async () => {
    vi.mocked(setKuWithdrawalNeverFiled).mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND' })
    expect((await patchKuWithdrawal(req(url, { never_filed: true }, 'PATCH'), idParams(WITHDRAWAL))).status).toBe(404)
    vi.mocked(setKuWithdrawalNeverFiled).mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN', messageSv: 'Bara ägare och administratörer kan ändra vad kontrolluppgiftsfilen tar bort.' })
    expect((await patchKuWithdrawal(req(url, { never_filed: true }, 'PATCH'), idParams(WITHDRAWAL))).status).toBe(403)
  })

  it('says the file was never filed, and takes it back', async () => {
    vi.mocked(setKuWithdrawalNeverFiled).mockResolvedValueOnce({ ok: true, data: { id: WITHDRAWAL, never_filed: true } })
    const res = await patchKuWithdrawal(req(url, { never_filed: true }, 'PATCH'), idParams(WITHDRAWAL))
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ id: WITHDRAWAL, never_filed: true })
    expect(vi.mocked(setKuWithdrawalNeverFiled).mock.calls[0]!.slice(1)).toEqual([WITHDRAWAL, true])
  })
})

describe('POST /api/bolaget/capital/contributions and /changes', () => {
  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await postContribution(req('/api/bolaget/capital/contributions', {}), noParams)).status).toBe(401)
    expect((await postChange(req('/api/bolaget/capital/changes', {}), noParams)).status).toBe(401)
    expect((await postChangeBook(req(`/api/bolaget/capital/changes/${CHANGE}/book`, {}), idParams(CHANGE))).status).toBe(401)
  })

  it('refuses invalid bodies', async () => {
    expect((await postContribution(req('/api/bolaget/capital/contributions', { promised_on: '2026-01-01', amount: -5 }), noParams)).status).toBe(400)
    expect((await postChange(req('/api/bolaget/capital/changes', { kind: 'split', decided_on: '2026-01-01', decided_by: 'arsstamma', share_count: 1 }), noParams)).status).toBe(400)
    expect((await postChangeBook(req(`/api/bolaget/capital/changes/${CHANGE}/book`, { step: 'later', date: '2026-01-01' }), idParams(CHANGE))).status).toBe(400)
  })

  it('answers 404 for a capital change not found', async () => {
    expect((await postChangeBook(req('/api/bolaget/capital/changes/nope/book', { step: 'registration', date: '2026-01-01' }), idParams('nope'))).status).toBe(404)
    vi.mocked(bookCapitalChange).mockResolvedValueOnce({ ok: false, code: 'CAPITAL_CHANGE_NOT_FOUND' })
    expect((await postChangeBook(req(`/api/bolaget/capital/changes/${CHANGE}/book`, { step: 'registration', date: '2026-01-01' }), idParams(CHANGE))).status).toBe(404)
  })

  it('books a contribution with the holder named, and records a nyemission', async () => {
    vi.mocked(createShareholderContribution).mockResolvedValueOnce({ ok: true, data: { shareholder_contribution_id: 'c1', kind: 'contribution', party_id: 'p1', amount: 50000, journal_entry_id: ENTRY }, created: true })
    const res = await postContribution(req('/api/bolaget/capital/contributions', { holder_name: 'Anna Ek', promised_on: '2026-03-01', amount: 50000, conditional: true }), noParams)
    expect(res.status).toBe(201)
    expect(vi.mocked(createShareholderContribution).mock.calls[0]![1]).toMatchObject({ holder: { party_id: null, name: 'Anna Ek' }, amount: 50000, conditional: true })

    vi.mocked(createCapitalChange).mockResolvedValueOnce({ ok: true, data: { capital_change_id: CHANGE, kind: 'nyemission', share_capital_amount: 2500, premium_amount: 97500, premium_bound_amount: 0, share_register_event_ids: [] }, created: true })
    const change = await postChange(req('/api/bolaget/capital/changes', { kind: 'nyemission', decided_on: '2026-09-01', decided_by: 'extra_stamma', share_count: 100, price_per_share: 1000 }), noParams)
    expect(change.status).toBe(201)
  })

  it('enters a tillskott that is in the ledger already, and takes it out again', async () => {
    vi.mocked(createShareholderContribution).mockResolvedValueOnce({ ok: true, data: { shareholder_contribution_id: CHANGE, kind: 'contribution', party_id: 'p1', amount: 50000, journal_entry_id: null }, created: true })
    const res = await postContribution(req('/api/bolaget/capital/contributions', { holder_name: 'Anna Ek', promised_on: '2024-03-01', amount: 50000, conditional: true, already_booked: true }), noParams)
    expect(res.status).toBe(201)
    expect(vi.mocked(createShareholderContribution).mock.calls[0]![1]).toMatchObject({ already_booked: true })

    const cancel = (id: string) => postContributionCancel(req(`/api/bolaget/capital/contributions/${id}/cancel`), idParams(id))
    vi.mocked(removeLedgerContribution).mockResolvedValueOnce({ ok: true, data: { shareholder_contribution_id: CHANGE, status: 'cancelled' } })
    const removed = await cancel(CHANGE)
    expect(removed.status).toBe(200)
    expect(await removed.json()).toEqual({ data: { shareholder_contribution_id: CHANGE, status: 'cancelled' } })
    vi.mocked(removeLedgerContribution).mockResolvedValueOnce({ ok: false, code: 'CONTRIBUTION_HAS_REPAYMENTS' })
    expect((await cancel(CHANGE)).status).toBe(409)
    vi.mocked(removeLedgerContribution).mockResolvedValueOnce({ ok: false, code: 'CONTRIBUTION_NOT_FOUND' })
    expect((await cancel(CHANGE)).status).toBe(404)
    expect((await cancel('nope')).status).toBe(404)
    unauthenticated()
    expect((await cancel(CHANGE)).status).toBe(401)
    expect(removeLedgerContribution).toHaveBeenCalledTimes(3)
  })

  it('refuses a registration before the payment (13:28)', async () => {
    vi.mocked(bookCapitalChange).mockResolvedValueOnce({ ok: false, code: 'CAPITAL_CHANGE_NOT_PAID' })
    const res = await postChangeBook(req(`/api/bolaget/capital/changes/${CHANGE}/book`, { step: 'registration', date: '2026-10-01' }), idParams(CHANGE))
    expect(res.status).toBe(409)
  })

  it('answers the warnings of a registration, so the page shows that KU31 or KU32 is not made for a repayment', async () => {
    const warning = { code: 'CAPITAL_REPAYMENT_NOT_REPORTED', message_sv: 'Lämna den själv.', message_en: 'Report it yourself.' }
    vi.mocked(bookCapitalChange).mockResolvedValueOnce({ ok: true, data: { capital_change_id: CHANGE, step: 'registration', journal_entry_id: ENTRY, status: 'registered' }, warnings: [warning] })
    const res = await postChangeBook(req(`/api/bolaget/capital/changes/${CHANGE}/book`, { step: 'registration', date: '2026-10-01' }), idParams(CHANGE))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { capital_change_id: CHANGE, step: 'registration', journal_entry_id: ENTRY, status: 'registered' }, warnings: [warning] })
    vi.mocked(bookCapitalChange).mockResolvedValueOnce({ ok: true, data: { capital_change_id: CHANGE, step: 'payment', journal_entry_id: ENTRY, status: 'decided' } })
    const plain = await postChangeBook(req(`/api/bolaget/capital/changes/${CHANGE}/book`, { step: 'payment', date: '2026-10-01' }), idParams(CHANGE))
    expect((await plain.json()).warnings).toEqual([])
  })
})

// SFL 34 kap. 3 §: each recipient is informed of the kontrolluppgift by 31 January.
describe('GET /api/bolaget/capital/ku31/{year}/statements', () => {
  const url = '/api/bolaget/capital/ku31/2026/statements'

  it('returns 401 when not authenticated', async () => {
    unauthenticated()
    expect((await getKu31Statements(req(url, undefined, 'GET'), yearParams('2026'))).status).toBe(401)
  })

  it('returns 400 for a year that is not one', async () => {
    expect((await getKu31Statements(req(url, undefined, 'GET'), yearParams('1999'))).status).toBe(400)
    expect(generateKu31Statements).not.toHaveBeenCalled()
  })

  it('refuses, with its code, until the KU31 file can be made', async () => {
    vi.mocked(generateKu31Statements).mockResolvedValueOnce({ ok: false, code: 'KU31_NOT_READY', messageSv: 'Anna Ek saknar personnummer.' })
    const res = await getKu31Statements(req(url, undefined, 'GET'), yearParams('2026'))
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('KU31_NOT_READY')
  })

  it('downloads one PDF with a page per recipient', async () => {
    const data = { company: { name: 'Exempel AB', org_number: '5560000001' }, statements: [], generated_at: '2027-01-10' }
    vi.mocked(generateKu31Statements).mockResolvedValueOnce({ ok: true, data })
    const res = await getKu31Statements(req(url, undefined, 'GET'), yearParams('2026'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('application/pdf')
    expect(res.headers.get('Content-Disposition')).toContain('KU31-information_2026.pdf')
    expect(renderKuStatementsPdf).toHaveBeenCalledWith(data)
  })
})

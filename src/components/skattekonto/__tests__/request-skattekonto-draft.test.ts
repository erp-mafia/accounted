import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestSkattekontoDraft } from '../request-skattekonto-draft'

const fetchMock = vi.fn()

const answer = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))

const twin = {
  journal_entry_id: 'je-1',
  voucher_series: 'A',
  voucher_number: 12,
  entry_date: '2026-03-12',
  description: 'Slutlig skatt',
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('requestSkattekontoDraft', () => {
  it('asks the draft door of the row, with no body when nothing is chosen, and never the booking one', async () => {
    answer(200, { data: { entry: { id: 'draft-1' } } })
    expect(await requestSkattekontoDraft('row-1')).toEqual({ kind: 'draft', entryId: 'draft-1' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/extensions/ext/skatteverket/skattekonto/transaktioner/row-1/bokfor', { method: 'POST' })
  })

  it('sends the chosen series, and the override only with its reason', async () => {
    answer(200, { data: { entry: { id: 'draft-1' } } })
    await requestSkattekontoDraft('row-1', { voucherSeries: 'B', duplicateReason: 'Händelsen skedde två gånger' })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      voucher_series: 'B',
      allow_duplicate: true,
      duplicate_reason: 'Händelsen skedde två gånger',
    })

    answer(200, { data: { entry: { id: 'draft-2' } } })
    await requestSkattekontoDraft('row-1', { voucherSeries: 'B', duplicateReason: null })
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ voucher_series: 'B' })
  })

  it('answers what the ledger already holds, so the dialog can open on it', async () => {
    answer(409, { error: 'x', code: 'LEDGER_TWIN_EXISTS', ledger_twins: [twin] })
    expect(await requestSkattekontoDraft('row-1')).toEqual({ kind: 'twin', twins: [twin] })

    answer(409, { error: 'x', code: 'LEDGER_COVER_EXISTS' })
    expect(await requestSkattekontoDraft('row-1')).toEqual({ kind: 'cover', cover: null })

    answer(409, { error: 'x', code: 'LEDGER_DIRECT_EXISTS', ledger_direct: [twin] })
    expect(await requestSkattekontoDraft('row-1')).toEqual({ kind: 'direct', holders: [twin] })
  })

  it("keeps any other refusal's body and status, so its own reason is shown", async () => {
    const body = { error: 'Datumet ligger i en låst räkenskapsperiod.', code: 'PERIOD_LOCKED' }
    answer(423, body)
    expect(await requestSkattekontoDraft('row-1')).toEqual({ kind: 'refused', body, status: 423 })
  })

  it('throws when no answer came', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(requestSkattekontoDraft('row-1')).rejects.toThrow()
  })
})

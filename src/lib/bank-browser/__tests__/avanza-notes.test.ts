import { beforeEach, describe, expect, it, vi } from 'vitest'
const { upload, attach } = vi.hoisted(() => ({ upload: vi.fn(), attach: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: upload }))
vi.mock('@/lib/transactions/document-attach', () => ({ attachDocumentToTransaction: attach }))
import { attachAvanzaNotes } from '../avanza-notes'

const pdf = Buffer.from('%PDF-1.4 nota').toString('base64')
const note = (over = {}) => ({ noteId: '1700000001', accountId: '1234567', type: 'BUY', date: '2026-12-03', amount: -500, currency: 'SEK', description: 'Exempel AB', pdf, ...over })
const row = (id: string, over = {}) => ({ id, date: '2026-12-03', amount: -500, description: 'Exempel AB', document_id: null, merchant_name: null, counterparty_account: null, counterparty_iban: null, journal_entry_id: null, ...over })
const supabase = (rows: unknown[], links: Array<{ transaction_id: string }> = []) => ({
  from: (table: string) => table === 'transaction_voucher_links'
    ? { select: () => ({ in: async () => ({ data: links, error: null }) }) }
    : { select: () => { const q = { eq: () => q, gte: () => q, order: () => q, limit: async () => ({ data: rows, error: null }) }; return q } },
})
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  upload.mockResolvedValue({ id: 'doc-1' })
  attach.mockResolvedValue({ ok: true, data: {} })
})

describe('Avanza notor on the depå rows', () => {
  it('archives the nota of a buy on its row, once per nota', async () => {
    const ctx = { supabase: supabase([row('r1'), row('r2', { date: '2026-12-04', amount: 12.5 })]) as never, companyId: 'c', userId: 'u', log: log as never }
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [note()] })).toBe(1)
    expect(upload.mock.calls[0][3]).toMatchObject({ name: 'Avanza köpnota 2026-12-03 Exempel AB.pdf' })
    expect(upload.mock.calls[0][4]).toMatchObject({ idempotency_key: 'avanza-note:1234567:1700000001', extractionOwner: 'none' })
    expect(attach).toHaveBeenCalledWith(expect.anything(), 'r1', 'doc-1')
  })

  it('leaves a row that has underlag, a nota of another amount and an unreadable answer alone', async () => {
    const ctx = { supabase: supabase([row('r1', { document_id: 'd' })]) as never, companyId: 'c', userId: 'u', log: log as never }
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [note()] })).toBe(0)
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [note({ amount: -50, currency: 'USD' })] })).toBe(0)
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [note({ pdf: Buffer.from('<html>').toString('base64') })] })).toBe(0)
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: 'x' })).toBe(0)
    expect(upload).not.toHaveBeenCalled()
  })

  it("archives Avanza's screenshot of an interest charge as a PNG on its row", async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('bild')]).toString('base64')
    const charge = { noteId: 'interest_20261130_85', accountId: '1234567', type: 'INTEREST', date: '2026-11-30', amount: -0.85, currency: 'SEK', description: 'Utlåningsränta', png }
    const ctx = { supabase: supabase([row('r1', { date: '2026-11-30', amount: -0.85, description: 'Utlåningsränta' })]) as never, companyId: 'c', userId: 'u', log: log as never }
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [charge] })).toBe(1)
    expect(upload.mock.calls[0][3]).toMatchObject({ name: 'Avanza räntedragning 2026-11-30 Utlåningsränta.png', type: 'image/png' })
    expect(upload.mock.calls[0][4]).toMatchObject({ idempotency_key: 'avanza-screenshot:1234567:interest_20261130_85' })
    expect(attach).toHaveBeenCalledWith(expect.anything(), 'r1', 'doc-1')
  })

  it('refuses a screenshot that is not a PNG and a document with neither or both files', async () => {
    const charge = { noteId: 'interest_20261130_85', accountId: '1234567', type: 'INTEREST', date: '2026-11-30', amount: -0.85, currency: 'SEK', description: 'Utlåningsränta' }
    const ctx = { supabase: supabase([row('r1', { date: '2026-11-30', amount: -0.85 })]) as never, companyId: 'c', userId: 'u', log: log as never }
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [{ ...charge, png: pdf }] })).toBe(0)
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [charge] })).toBe(0)
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [{ ...charge, png: pdf, pdf }] })).toBe(0)
    expect(upload).not.toHaveBeenCalled()
  })

  it('brings underlag for unbooked rows only: a booked row, by pointer or by link, gets none', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('bild')]).toString('base64')
    const charge = (date: string, amount: number) => ({ noteId: `interest_${date.replace(/-/g, '')}_${Math.round(Math.abs(amount) * 100)}`, accountId: '1234567', type: 'INTEREST', date, amount, currency: 'SEK', description: 'Utlåningsränta', png })
    const rows = [
      row('r1', { date: '2026-11-30', amount: -0.85 }),
      row('r2', { date: '2026-10-30', amount: -1.7, journal_entry_id: 'je-2' }),
      row('r3', { date: '2026-09-30', amount: -7.04 }),
    ]
    const ctx = { supabase: supabase(rows, [{ transaction_id: 'r3' }]) as never, companyId: 'c', userId: 'u', log: log as never }
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [charge('2026-11-30', -0.85), charge('2026-10-30', -1.7), charge('2026-09-30', -7.04)] })).toBe(1)
    expect(attach).toHaveBeenCalledTimes(1)
    expect(attach).toHaveBeenCalledWith(expect.anything(), 'r1', 'doc-1')
  })
})


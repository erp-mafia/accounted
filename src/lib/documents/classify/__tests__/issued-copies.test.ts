import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { SCHEDULED_JOBS } from '@/lib/cron/scheduled-jobs.generated'
import { createQueuedMockSupabase } from '@/tests/helpers'

const enqueueDocumentJob = vi.fn()
const correctVerdictType = vi.fn()
const isArkivBrainEnabled = vi.fn()
vi.mock('@/lib/documents/jobs/queue', () => ({ enqueueDocumentJob: (...args: unknown[]) => enqueueDocumentJob(...args) }))
vi.mock('../classify', () => ({ correctVerdictType: (...args: unknown[]) => correctVerdictType(...args) }))
vi.mock('@/lib/arkiv/flag', () => ({ isArkivBrainEnabled: (...args: unknown[]) => isArkivBrainEnabled(...args) }))

import { ISSUED_COPY_SLICES, retypeIssuedInvoiceCopies } from '../issued-copies'

const mock = createQueuedMockSupabase()
const { enqueue, reset, findCalls } = mock
const client = mock.supabase as unknown as SupabaseClient
const copy = (id: string) => ({ document_attachment_id: id, company_id: 'co-1' })
/** A deadline no test reaches. */
const LATER = Number.MAX_SAFE_INTEGER
const classified = { status: 'classified', admission: 'admitted' }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  correctVerdictType.mockResolvedValue(classified)
  isArkivBrainEnabled.mockReturnValue(false)
})

describe('retypeIssuedInvoiceCopies', () => {
  it("asks for a model's purchase verdicts on copies of issued invoices, and makes each a customer invoice", async () => {
    // d1 stands on two deliveries: the invoice was sent again.
    enqueue({ data: [copy('d1'), copy('d2'), copy('d1')] })
    expect(await retypeIssuedInvoiceCopies(client, 50, 0, LATER)).toEqual({ found: 2, retyped: 2, left: 0 })
    expect(correctVerdictType.mock.calls.map((c) => c.slice(1))).toEqual([
      ['d1', 'customer_invoice', 'issued_copy'],
      ['d2', 'customer_invoice', 'issued_copy'],
    ])
    expect(findCalls('invoice_deliveries', 'in')).toEqual([['document_attachments.document_classifications.doc_type', ['receipt', 'supplier_invoice', 'credit_note']]])
    expect(findCalls('invoice_deliveries', 'eq')).toEqual([
      ['invoices.document_type', 'invoice'],
      ['document_attachments.document_classifications.is_current', true],
      ['document_attachments.document_classifications.decided_by', 'model'],
    ])
    expect(findCalls('invoice_deliveries', 'is')).toEqual([['companies.archived_at', null]])
    expect(enqueueDocumentJob).not.toHaveBeenCalled()
  })

  it('reads one part of the deliveries a run, and every part once a lap', async () => {
    for (let run = 0; run <= ISSUED_COPY_SLICES; run++) {
      enqueue({ data: [] })
      await retypeIssuedInvoiceCopies(client, 50, 1_700_000_000_000 + run * 5 * 60_000, LATER)
    }
    const from = findCalls('invoice_deliveries', 'gte').map((c) => String(c[1]))
    const to = findCalls('invoice_deliveries', 'lte').map((c) => String(c[1]))
    expect(from[0]).toMatch(/^[0-9a-f]{2}000000-0000-0000-0000-000000000000$/)
    expect(to.map((id) => id.slice(0, 2))).toEqual(from.map((id) => id.slice(0, 2)))
    expect(to[0].slice(2)).toBe('ffffff-ffff-ffff-ffff-ffffffffffff')
    expect(new Set(from).size).toBe(256)
    expect(from[ISSUED_COPY_SLICES]).toBe(from[0])
  })

  it('is scheduled at the pace its parts are picked by: at another some would never be read', () => {
    expect(SCHEDULED_JOBS.find((job) => job.path === '/api/documents/classify/cron')?.schedule).toBe('2-59/5 * * * *')
  })

  it('goes on past a copy it could not retype', async () => {
    enqueue({ data: [copy('d1'), copy('d2')] })
    correctVerdictType.mockResolvedValueOnce({ status: 'error', reason: 'insert failed' })
    expect(await retypeIssuedInvoiceCopies(client, 50, 0, LATER)).toEqual({ found: 2, retyped: 1, left: 1 })
  })

  it('starts no copy past the deadline, and counts the rest as left', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    enqueue({ data: [copy('d1'), copy('d2'), copy('d3')] })
    correctVerdictType.mockImplementationOnce(async () => {
      clock.mockReturnValue(2_000)
      return classified
    })
    try {
      expect(await retypeIssuedInvoiceCopies(client, 50, 0, 2_000)).toEqual({ found: 3, retyped: 1, left: 2 })
    } finally {
      clock.mockRestore()
    }
    expect(correctVerdictType).toHaveBeenCalledTimes(1)
  })

  it('has the brain read a retyped copy again where it runs, and keeps the type when that cannot be queued', async () => {
    isArkivBrainEnabled.mockReturnValue(true)
    enqueue({ data: [copy('d1'), copy('d2')] })
    enqueueDocumentJob.mockRejectedValueOnce(new Error('enqueue extract failed'))
    expect(await retypeIssuedInvoiceCopies(client, 50, 0, LATER)).toEqual({ found: 2, retyped: 2, left: 0 })
    expect(enqueueDocumentJob.mock.calls.map((c) => c.slice(1))).toEqual([
      ['co-1', 'd1', 'extract'],
      ['co-1', 'd2', 'extract'],
    ])
  })

  it('reads nothing without room, and throws when the copies cannot be read', async () => {
    expect(await retypeIssuedInvoiceCopies(client, 0, 0, LATER)).toEqual({ found: 0, retyped: 0, left: 0 })
    enqueue({ error: { code: '57014', message: 'statement timeout' } })
    await expect(retypeIssuedInvoiceCopies(client, 50, 0, LATER)).rejects.toThrow('statement timeout')
  })
})

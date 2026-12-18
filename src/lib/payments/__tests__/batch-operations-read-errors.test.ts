/**
 * A payment batch read that fails for a moment answers { data: null, error }:
 * cancel, detail and download stop on it (INTERNAL_ERROR) instead of reading
 * the failure as "no such batch" or, for a download, serving a file.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import { cancelPaymentBatch, downloadPaymentBatchFile, getPaymentBatch } from '../batch-operations'

const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }
const COMPANY = 'c0000000-0000-0000-0000-000000000001'
const BATCH = 'b0000000-0000-0000-0000-000000000001'
const BATCH_ROW = { id: BATCH, company_id: COMPANY, status: 'created', format: 'pain001', download_count: 0 }

function ctxWith(db: ReturnType<typeof createTableMockSupabase>): OperationContext {
  return {
    supabase: db.supabase as unknown as SupabaseClient,
    companyId: COMPANY,
    userId: 'u-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  }
}

describe('cancelPaymentBatch', () => {
  it('answers INTERNAL_ERROR on a dry run whose batch read fails, not SI_BATCH_NOT_FOUND', async () => {
    const db = createTableMockSupabase({ supplier_payment_batches: { data: null, error: TIMEOUT } })

    expect(await cancelPaymentBatch(ctxWith(db), BATCH, { dryRun: true })).toEqual({ ok: false, code: 'INTERNAL_ERROR', error: TIMEOUT })
  })

  it('answers INTERNAL_ERROR when the re-read after a cancel that matched nothing fails, not SI_BATCH_NOT_FOUND', async () => {
    const db = createTableMockSupabase({
      supplier_payment_batches: [{ data: null }, { data: null, error: TIMEOUT }],
    })

    expect(await cancelPaymentBatch(ctxWith(db), BATCH, { dryRun: false })).toEqual({ ok: false, code: 'INTERNAL_ERROR', error: TIMEOUT })
  })
})

describe('getPaymentBatch', () => {
  it('answers INTERNAL_ERROR when the batch cannot be read', async () => {
    const db = createTableMockSupabase({ supplier_payment_batches: { data: null, error: TIMEOUT } })

    expect(await getPaymentBatch(ctxWith(db), BATCH)).toEqual({ ok: false, code: 'INTERNAL_ERROR', error: TIMEOUT })
  })

  it('answers INTERNAL_ERROR when its items cannot be read, never a batch without lines', async () => {
    const db = createTableMockSupabase({
      supplier_payment_batches: { data: BATCH_ROW },
      supplier_payment_batch_items: { data: null, error: TIMEOUT },
    })

    expect(await getPaymentBatch(ctxWith(db), BATCH)).toEqual({ ok: false, code: 'INTERNAL_ERROR', error: TIMEOUT })
  })
})

describe('downloadPaymentBatchFile', () => {
  it('serves no file and stamps nothing when the batch cannot be read', async () => {
    const db = createTableMockSupabase({ supplier_payment_batches: { data: null, error: TIMEOUT } })

    expect(await downloadPaymentBatchFile(ctxWith(db), BATCH)).toEqual({ ok: false, code: 'INTERNAL_ERROR', error: TIMEOUT })
    expect(db.findCalls('supplier_payment_batches', 'update')).toEqual([])
  })

  it('serves no file and stamps nothing when the items cannot be read', async () => {
    const db = createTableMockSupabase({
      supplier_payment_batches: { data: BATCH_ROW },
      supplier_payment_batch_items: { data: null, error: TIMEOUT },
    })

    expect(await downloadPaymentBatchFile(ctxWith(db), BATCH)).toEqual({ ok: false, code: 'INTERNAL_ERROR', error: TIMEOUT })
    expect(db.findCalls('supplier_payment_batches', 'update')).toEqual([])
  })
})

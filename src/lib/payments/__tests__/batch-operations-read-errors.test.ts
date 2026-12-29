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

  it('serves no file when its stamp is refused or fails: the database refuses it by name while the bank does not find a payment like one of the file', async () => {
    const stamped = (error: unknown) =>
      createTableMockSupabase({
        supplier_payment_batches: [
          {
            data: {
              ...BATCH_ROW,
              currency: 'SEK',
              total_amount: 737.5,
              item_count: 1,
              msg_id: 'ACCOUNTED-5566778899-BB1111111',
              created_at: '2026-12-01T10:00:00Z',
              debtor_snapshot: { name: 'Testbolaget AB', org_number: '556677-8899', iban: 'SE4550000000058398257466', bic: 'ESSESESS' },
            },
          },
          { data: null, error },
        ],
        supplier_payment_batch_items: {
          data: [
            {
              id: 'item-1',
              batch_id: BATCH,
              company_id: COMPANY,
              supplier_invoice_id: 'inv-1',
              amount: 737.5,
              payment_date: '2026-12-04',
              payee_type: 'bankgiro',
              payee_bankgiro: '50501055',
              payee_plusgiro: null,
              payee_clearing: null,
              payee_account: null,
              payee_name: 'Exempel Bygg AB',
              reference_type: 'invoice_number',
              reference: 'F-1001',
              created_at: '2026-12-01T10:00:00Z',
            },
          ],
        },
      })
    const refusal = { code: '23514', message: 'the bank does not find a payment of the same amount to the same payee', hint: 'same_payment_not_found_at_bank' }

    expect(await downloadPaymentBatchFile(ctxWith(stamped(refusal)), BATCH)).toEqual({ ok: false, code: 'SAME_PAYMENT_NOT_FOUND_AT_BANK' })
    expect(await downloadPaymentBatchFile(ctxWith(stamped(TIMEOUT)), BATCH)).toEqual({ ok: false, code: 'INTERNAL_ERROR', error: TIMEOUT })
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

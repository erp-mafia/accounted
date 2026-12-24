import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn() }))
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  const logger = { debug: vi.fn(), info: vi.fn(), warn: log.warn, error: log.error, child: (): unknown => logger }
  return { ...actual, createLogger: () => logger }
})
vi.mock('@/lib/providers/resolve-consent', () => ({ resolveConsent: vi.fn() }))
vi.mock('@/lib/providers/provider-data-fetcher', () => ({ fetchSupplierInvoicesDirect: vi.fn(), hydrateSupplierInvoices: vi.fn() }))

import { BokioApiError } from '@/lib/providers/bokio/client'
import { fetchSupplierInvoicesDirect } from '@/lib/providers/provider-data-fetcher'
import { resolveConsent } from '@/lib/providers/resolve-consent'
import { resumeBokioSupplierCompletion, runBokioSupplierCompletion } from '../lib/complete-bokio-supplier-invoices'

/**
 * The unattended Bokio pass takes the ten companies whose next_attempt_at is
 * oldest. A company whose claim itself failed was never released, so it kept
 * the next_attempt_at it was selected by and its place at the head of the
 * queue, on every run, with a warning that named no error.
 */
const NOW = new Date('2026-11-12T08:00:00.000Z')

const queue = (claim: { data?: unknown; error?: { code: string; message: string } }) =>
  createTableMockSupabase({
    bokio_supplier_completion_work: { data: [{ company_id: 'company-1', consent_id: 'consent-1' }] },
    'rpc:claim_bokio_supplier_completion': claim,
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
})

describe('runBokioSupplierCompletion: a company whose claim fails', () => {
  it('waits an hour behind the others when the claim could not be made, and the warning names why', async () => {
    const mock = queue({ error: { code: '08006', message: 'connection failure' } })

    const results = await runBokioSupplierCompletion(mock.supabase as unknown as SupabaseClient, NOW.getTime() + 60_000)

    expect(results).toEqual([{ failed: 1, partial: true }])
    expect(mock.payloads('bokio_supplier_completion_work', 'update')).toEqual([
      { next_attempt_at: new Date(NOW.getTime() + 3_600_000).toISOString() },
    ])
    // Only a row no run holds and nothing has moved since it was selected:
    // a run that got its claim was released a minute ahead and is left alone.
    expect(mock.findCalls('bokio_supplier_completion_work', 'is')).toContainEqual(['run_id', null])
    expect(mock.findCalls('bokio_supplier_completion_work', 'lte')).toEqual([
      ['next_attempt_at', NOW.toISOString()],
      ['next_attempt_at', NOW.toISOString()],
    ])
    expect(log.warn).toHaveBeenCalledWith('enrolled company completion deferred',
      { companyId: 'company-1', reason: 'claim_bokio_supplier_completion: 08006' })
    expect(log.error).not.toHaveBeenCalled()
  })

  it('is parked, and reported once as an error, when the claim was refused: its connection is gone', async () => {
    const mock = queue({ error: { code: 'P0001', message: 'BOKIO_CONSENT_NOT_FOUND' } })

    await runBokioSupplierCompletion(mock.supabase as unknown as SupabaseClient, NOW.getTime() + 60_000)

    expect(mock.payloads('bokio_supplier_completion_work', 'update')).toEqual([{ next_attempt_at: 'infinity' }])
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(
      'Bokio supplier completion parked: its connection is gone or names another account', undefined,
      { companyId: 'company-1', consentId: 'consent-1', reason: 'claim_bokio_supplier_completion: P0001' })
  })

  // The claim holds and Bokio refuses the first call. The release makes the
  // company due again in a minute, so it was asked every hour for good, as a
  // warning that reached nobody.
  describe('Bokio answers the pass', () => {
    const answer = async (error: Error) => {
      vi.mocked(resolveConsent).mockResolvedValue({ consent: { provider: 'bokio' }, accessToken: 'token', providerCompanyId: 'bokio-company' })
      vi.mocked(fetchSupplierInvoicesDirect).mockRejectedValue(error)
      const mock = queue({ data: { claimed: true } })
      expect(await runBokioSupplierCompletion(mock.supabase as unknown as SupabaseClient, NOW.getTime() + 60_000)).toEqual([{ failed: 1, partial: true }])
      return mock
    }

    it.each([
      ['a token it no longer takes', new BokioApiError('Bokio API error: 403 Forbidden', 403, '{"code":"forbidden"}'), 'PROVIDER_AUTH_EXPIRED'],
      ['a token it does not know', new BokioApiError('Bokio API error: 401 Unauthorized', 401), 'PROVIDER_AUTH_EXPIRED'],
      ['a plan without API access', new BokioApiError('Bokio API error: 403 Forbidden', 403, '{"error":"price_plan_feature_required"}'), 'BOKIO_PLAN_NO_API'],
    ])('with a refusal (%s): it is parked, and reported once as an error that says which', async (_, error, code) => {
      const mock = await answer(error)

      expect(mock.payloads('bokio_supplier_completion_work', 'update')).toEqual([{ next_attempt_at: 'infinity' }])
      expect(mock.findCalls('bokio_supplier_completion_work', 'is')).toContainEqual(['run_id', null])
      // The release has moved next_attempt_at: held to the one it was selected
      // by (the queue's own read), the park would match nothing.
      expect(mock.findCalls('bokio_supplier_completion_work', 'lte')).toEqual([['next_attempt_at', NOW.toISOString()]])
      expect(log.error.mock.calls).toEqual([[
        'Bokio supplier completion parked: Bokio refuses the connection until it is renewed', undefined,
        { companyId: 'company-1', consentId: 'consent-1', reason: error.message, code },
      ]])
      expect(log.warn).not.toHaveBeenCalled()
    })

    it('with a failure that passes by itself: it is asked again, as before', async () => {
      const mock = await answer(new BokioApiError('Bokio API error: 502 Bad Gateway', 502))

      expect(mock.payloads('bokio_supplier_completion_work', 'update')).toEqual([
        { next_attempt_at: new Date(NOW.getTime() + 3_600_000).toISOString() },
      ])
      expect(mock.findCalls('bokio_supplier_completion_work', 'lte')).toHaveLength(2)
      expect(log.error).not.toHaveBeenCalled()
    })

    it('starts again when the connection is renewed: only a parked company is made due', async () => {
      const mock = queue({})
      await resumeBokioSupplierCompletion(mock.supabase as unknown as SupabaseClient, 'consent-1')

      expect(mock.payloads('bokio_supplier_completion_work', 'update')).toEqual([{ next_attempt_at: NOW.toISOString() }])
      expect(mock.findCalls('bokio_supplier_completion_work', 'eq')).toEqual([['consent_id', 'consent-1'], ['next_attempt_at', 'infinity']])
    })
  })

  it('throws a queue read failure with the database code on it', async () => {
    const { supabase } = createTableMockSupabase({
      bokio_supplier_completion_work: { error: { code: '42501', message: 'permission denied' } },
    })
    await expect(runBokioSupplierCompletion(supabase as unknown as SupabaseClient, NOW.getTime() + 60_000))
      .rejects.toMatchObject({ message: 'BOKIO_COMPLETION_QUEUE_READ_FAILED', code: '42501' })
  })
})

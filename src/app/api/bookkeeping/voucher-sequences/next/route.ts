import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponse } from '@/lib/errors/get-structured-error'
import { validateQuery } from '@/lib/api/validate'
import { VoucherSequenceNextQuerySchema } from '@/lib/api/schemas'
import { resolveDefaultSeriesForSource } from '@/lib/bookkeeping/voucher-series-resolver'
import { resolveCashAccountVoucherSeries } from '@/lib/bookkeeping/cash-account-voucher-series'
import { firstVoucherSeries, resolveReceiptVoucherSeries } from '@/lib/bookkeeping/receipt-voucher-series'
import { todayIsoStockholm } from '@/lib/dates/iso'

export const GET = withRouteContext(
  'voucher_sequence.next',
  async (request, ctx) => {
    const { supabase, companyId, log, requestId } = ctx

    const query = validateQuery(request, VoucherSequenceNextQuerySchema, {
      log,
      operation: 'voucher_sequence.next',
    })
    if (!query.success) return query.response
    const {
      period_id: overridePeriodId,
      series: overrideSeries,
      source_type: sourceType,
      cash_account_id: cashAccountId,
      transaction_id: transactionId,
      document_ids: documentIds,
    } = query.data
    // The form names its underlag only to learn whether the receipts series
    // applies; the answer then says so in `receipt`.
    const namesUnderlag = !!transactionId || (documentIds?.length ?? 0) > 0

    const today = todayIsoStockholm()
    // Vouchers are numbered per fiscal period, so the preview must reflect the
    // period of the entry's date (e.g. a back-dated payment), not today's.
    const date = query.data.date || today

    const [{ data: period, error: periodError }, { data: settings, error: settingsError }] =
      await Promise.all([
        overridePeriodId
          ? supabase
              .from('fiscal_periods')
              .select('id')
              .eq('company_id', companyId)
              .eq('id', overridePeriodId)
              .maybeSingle()
          : supabase
              .from('fiscal_periods')
              .select('id')
              .eq('company_id', companyId)
              .lte('period_start', date)
              .gte('period_end', date)
              .maybeSingle(),
        overrideSeries
          ? Promise.resolve({ data: null, error: null })
          : supabase
              .from('company_settings')
              .select('default_voucher_series, default_voucher_series_per_source_type')
              .eq('company_id', companyId)
              .maybeSingle(),
      ])

    if (periodError) {
      log.error('fiscal_periods lookup failed', periodError)
      return errorResponse(periodError, log, { requestId })
    }
    if (settingsError) {
      log.error('company_settings lookup failed', settingsError)
      return errorResponse(settingsError, log, { requestId })
    }

    // When a source_type is supplied, resolve the series in the order every
    // booking door uses (receipt-voucher-series.ts: the pick, the bank
    // account's own series, the receipts series, then the per-source-type map
    // and 'A'), so the preview can never disagree with the verifikat that
    // actually gets created. Without a source_type, keep the legacy generic
    // default for callers that just want "the next number".
    // The account override only applies to entries booked from bank
    // transactions; for any other source type it must not colour the preview.
    const choice = await firstVoucherSeries({
      explicit: overrideSeries,
      bankAccount:
        cashAccountId && sourceType === 'bank_transaction'
          ? () => resolveCashAccountVoucherSeries(supabase, companyId, cashAccountId)
          : undefined,
      receipt: namesUnderlag
        ? () => resolveReceiptVoucherSeries(supabase, companyId, { transactionId, documentIds })
        : undefined,
    })
    const series = choice
      ? choice.series
      : sourceType
        ? resolveDefaultSeriesForSource(settings, sourceType)
        : settings?.default_voucher_series || 'A'
    // Only answered to a query that named underlag, so every other caller
    // reads the shape it always has.
    const receipt = namesUnderlag ? { receipt: choice?.basis === 'receipt' } : {}

    if (!period) {
      return NextResponse.json({ data: { next: null, series, fiscal_period_id: null, ...receipt } })
    }

    const { data: sequence, error: sequenceError } = await supabase
      .from('voucher_sequences')
      .select('last_number')
      .eq('company_id', companyId)
      .eq('fiscal_period_id', period.id)
      .eq('voucher_series', series)
      .maybeSingle()

    if (sequenceError) {
      log.error('voucher_sequences lookup failed', sequenceError)
      return errorResponse(sequenceError, log, { requestId })
    }

    const next = (sequence?.last_number ?? 0) + 1

    return NextResponse.json({
      data: { next, series, fiscal_period_id: period.id, ...receipt },
    })
  },
)

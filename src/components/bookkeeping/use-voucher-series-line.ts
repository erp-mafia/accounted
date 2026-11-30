'use client'

import { useMemo } from 'react'
import useSWR, { mutate as globalMutate } from 'swr'
import { useTranslations } from 'next-intl'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import {
  voucherSeriesSentence,
  type VoucherSeriesSummary,
  type VoucherSeriesWords,
} from '@/lib/bookkeeping/voucher-series-sentence'

const KEY = 'voucher-series-summary'

const isSummary = (value: unknown): value is VoucherSeriesSummary => {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return Array.isArray(v.ranges) && typeof v.gaps === 'number' && typeof v.booked === 'number' && typeof v.withoutPerson === 'number'
}

async function readSummary([, , periodId]: [string, string, string]): Promise<VoucherSeriesSummary | null> {
  const res = await fetch(`/api/bookkeeping/voucher-series-summary?fiscal_period_id=${encodeURIComponent(periodId)}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body: unknown = await res.json()
  const data = typeof body === 'object' && body !== null ? (body as { data?: unknown }).data : null
  return isSummary(data) ? data : null
}

/**
 * The verifikat list's series line for one räkenskapsår ("A1 till A412,
 * inga luckor · 37 % utan person"), or null: no year chosen (all years),
 * still loading, nothing booked, or a read that failed. The line is a fact
 * beside the title, never a warning: the gap notice above the list raises
 * gaps, so a failed read just leaves the line out.
 */
export function useVoucherSeriesLine(periodId: string | null): string | null {
  const t = useTranslations('journal_list')
  const companyId = useCompanyOptional()?.company?.id ?? null
  const { data } = useSWR(companyId && periodId ? ([KEY, companyId, periodId] as [string, string, string]) : null, readSummary, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  })
  const words = useMemo<VoucherSeriesWords>(
    () => ({
      range: (from, to) => t('series_range', { from, to }),
      vouchers: (count) => t('series_vouchers', { count }),
      noGaps: t('series_no_gaps'),
      withoutPerson: (percent) => t('series_without_person', { percent }),
    }),
    [t],
  )
  return data ? voucherSeriesSentence(data, words) : null
}

/** Reads every shown series line again, after a verifikat was booked, reversed or corrected. */
export function refreshVoucherSeriesLine(): void {
  void globalMutate((key) => Array.isArray(key) && key[0] === KEY)
}

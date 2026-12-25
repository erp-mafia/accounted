'use client'

import { useLocale } from 'next-intl'
import useSWR, { useSWRConfig } from 'swr'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { CorrectionEarlierPay } from '@/lib/salary/payment/earlier-pay'
import type { RunDetail } from './types'

/**
 * What a correction asks and tells of the salaries on the runs it replaces
 * (lib/salary/payment/earlier-pay.ts): read once by the run page, which shows
 * it (RunEarlierPay) and offers to pay a salary that is not paid. Nothing is
 * read for a run that corrects none, or that is corrected itself.
 */
export function useEarlierPay(run: Pick<RunDetail, 'id' | 'corrects_run_id' | 'status'> | null) {
  const locale = useLocale() as ErrorLocale
  const { mutate } = useSWRConfig()
  const payment = run?.corrects_run_id && run.status !== 'corrected' ? `/api/salary/runs/${encodeURIComponent(run.id)}/payment/` : null
  const url = payment && `${payment}earlier-pay`
  const { data, error } = useSWR<CorrectionEarlierPay, Error>(url, async (key: string) => {
    const res = await fetch(key)
    const json = await res.json().catch(() => null)
    if (!res.ok) throw new Error(getErrorMessage(json, { context: 'salary', statusCode: res.status, locale }))
    return (json as { data: CorrectionEarlierPay }).data
  })
  return {
    /** Where it is read and answered; null when nothing is asked. */
    url,
    data,
    error,
    /** The employees, by id, whom it leaves something to pay. */
    toPay: data?.asked.filter(({ left }) => left !== null && left > 0).map(({ employee_id }) => employee_id),
    /** Of them, those whose payment before it ended without paying: to pay also on a correction that is marked as paid. */
    toPayAgain: data?.asked.filter(({ ended, left }) => ended.length > 0 && left !== null && left > 0).map(({ employee_id }) => employee_id),
    /** Those it leaves nothing to pay, whatever became of a payment to them. */
    settled: data?.asked.filter(({ left }) => left !== null && left <= 0).map(({ employee_id }) => employee_id),
    /** Whether an answer is missing or leaves something to pay: the run's own bank payments do not make it paid then. */
    unsettled: data?.asked.some(({ left }) => left === null || left > 0),
    /** Reads it again, with what the run's payment file and its list pay, which rests on the answers. */
    reload: () => mutate((key) => typeof key === 'string' && payment !== null && key.startsWith(payment)),
  }
}

export type EarlierPayState = ReturnType<typeof useEarlierPay>

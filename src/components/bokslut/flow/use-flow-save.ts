'use client'

import { useCallback, useSyncExternalStore } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, getResponseErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useAnnualReportFlow } from './flow-context'
import {
  flowSaves,
  NO_FLOW_SAVES,
  sendFlowSave,
  subscribeFlowSaves,
  type FlowSaveFields,
  type FlowSaveRoute,
} from './save-queue'

const noSavesOnServer = () => NO_FLOW_SAVES

/**
 * A step's saves, through the routes the one-page årsredovisning saves
 * with: PATCH .../arsredovisning/compliance for the profile's answers and
 * POST .../arsredovisning/narrative for the texts and amounts. Both are
 * partial, only the fields sent change, and a narrative save withdraws the
 * förvaltningsberättelse's confirmation as it does from the one-page view.
 *
 * The saves queue outside the step (save-queue.ts), so they land in the
 * order made even when the step is left and opened again before one is in.
 * When the year's last save has landed the shell reads the report and its
 * checks again, so the step, the rail and the fingerprints show what was
 * stored. Until then `inFlight` holds what was sent, also by a step left
 * before its save was in, for the step to show at once, and `saving` holds
 * the step's approval back. A refused save says why in a toast; the read
 * that follows shows the stored value again.
 */
export function useFlowSave({ failedTitle }: { failedTitle: string }) {
  const { periodId, reload } = useAnnualReportFlow()
  const tCommon = useTranslations('common')
  const { toast } = useToast()
  const locale = useLocale() as ErrorLocale
  const yearSaves = useCallback(() => flowSaves(periodId), [periodId])
  const { saving, sent } = useSyncExternalStore(subscribeFlowSaves, yearSaves, noSavesOnServer)

  const send = useCallback(
    <R extends FlowSaveRoute>(route: R, fields: FlowSaveFields[R]): Promise<boolean> =>
      sendFlowSave(periodId, route, fields, {
        save: async () => {
          try {
            const response = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/${route}`, {
              method: route === 'compliance' ? 'PATCH' : 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(fields),
            })
            if (response.ok) return true
            toast({
              title: failedTitle,
              description: await getResponseErrorMessage(response, undefined, locale),
              variant: 'destructive',
            })
          } catch (error) {
            toast({ title: failedTitle, description: getErrorMessage(error, { locale }), variant: 'destructive' })
          }
          return false
        },
        readBack: async () => {
          try {
            await reload()
          } catch (error) {
            // The save stands; only reading it back failed, and the page says so.
            toast({ title: tCommon('load_error'), description: getErrorMessage(error, { locale }), variant: 'destructive' })
          }
        },
      }),
    [periodId, reload, toast, failedTitle, locale, tCommon],
  )

  const saveCompliance = useCallback((fields: FlowSaveFields['compliance']) => send('compliance', fields), [send])
  const saveNarrative = useCallback((fields: FlowSaveFields['narrative']) => send('narrative', fields), [send])
  return { saving, inFlight: sent, saveCompliance, saveNarrative }
}

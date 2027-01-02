'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useCompany } from '@/contexts/CompanyContext'
import { useFormat } from '@/lib/hooks/use-format'
import {
  automaticReminderOffer,
  CLEAN_BATCHES_FOR_AUTOMATIC,
  type AutomaticReminderScope,
  type AutomaticReminderState,
} from '@/lib/reminders/automatic'
import { FirstReminderSwitch } from './FirstReminderSwitch'
import { errorLocale, fetchAutomaticReminders, saveAutomaticReminders } from './reminders-client'

/**
 * How far reminders send themselves (lib/reminders/automatic.ts): the first
 * one by a switch, every level once three batches in a row were approved
 * without changes. Only reminders whose bank check passed go out by
 * themselves; the uncertain ones still wait in Att göra. Shown in the
 * reminder settings sheet (state passed in) and after a batch is approved
 * (offerOnly: fetched here, shown only when a next step may be offered).
 * Going a step further confirms first what will go out without approval
 * (convention 10); going back to approving needs no confirmation.
 */
export function AutomaticRemindersControl({
  state: given,
  offerOnly = false,
  onChanged,
}: {
  state?: AutomaticReminderState | null
  offerOnly?: boolean
  onChanged?: (state: AutomaticReminderState) => void
}) {
  const t = useTranslations('reminders_setup')
  const locale = errorLocale(useLocale())
  const { formatDateLong } = useFormat()
  const { role } = useCompany()
  const canManage = role === 'owner' || role === 'admin'
  const [fetched, setFetched] = useState<AutomaticReminderState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The step the open confirmation is about; kept while it closes.
  const [confirmStep, setConfirmStep] = useState<'first' | 'all'>('first')
  const [confirmOpen, setConfirmOpen] = useState(false)

  useEffect(() => {
    if (given !== undefined) return
    let cancelled = false
    void fetchAutomaticReminders(locale).then((call) => {
      // Only an offer reads it here: without an answer, nothing is offered.
      if (!cancelled && call.ok) setFetched(call.data)
    })
    return () => {
      cancelled = true
    }
  }, [given, locale])

  const state = given ?? fetched
  if (!state) return null
  const offer = automaticReminderOffer(state)
  if (offerOnly && (!offer || !canManage)) return null

  async function change(scope: AutomaticReminderScope) {
    setBusy(true)
    setError(null)
    const call = await saveAutomaticReminders(locale, scope)
    setBusy(false)
    if (!call.ok) {
      setError(call.message)
      return
    }
    setFetched(call.data)
    onChanged?.(call.data)
  }

  const ask = (step: 'first' | 'all') => {
    setConfirmStep(step)
    setConfirmOpen(true)
  }

  return (
    <div className="space-y-3 text-[13px] leading-relaxed">
      {state.scope === 'all' ? (
        <>
          <p>{t('automatic_on', { date: state.since ? formatDateLong(state.since) : '' })}</p>
          {canManage && (
            <Button variant="outline" loading={busy} onClick={() => void change('off')}>
              {t('automatic_turn_off')}
            </Button>
          )}
        </>
      ) : (
        <>
          {!offerOnly && (
            <FirstReminderSwitch
              checked={state.scope === 'first'}
              onCheckedChange={(checked) => (checked ? ask('first') : void change('off'))}
              disabled={!canManage || busy}
            />
          )}
          {offer === 'all' ? (
            <>
              <p>{t('automatic_offer', { count: CLEAN_BATCHES_FOR_AUTOMATIC })}</p>
              {canManage && (
                <Button loading={busy} onClick={() => ask('all')}>
                  {t('automatic_turn_on')}
                </Button>
              )}
            </>
          ) : offerOnly ? (
            <>
              <p>{t('first_offer')}</p>
              <Button loading={busy} onClick={() => ask('first')}>
                {t('first_turn_on')}
              </Button>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('automatic_not_yet', { streak: state.cleanStreak, count: CLEAN_BATCHES_FOR_AUTOMATIC })}
            </p>
          )}
        </>
      )}
      <RowFailure>{error}</RowFailure>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={confirmStep === 'all' ? t('automatic_confirm_title') : t('first_confirm_title')}
        description={confirmStep === 'all' ? t('automatic_confirm_body') : t('first_confirm_body')}
        confirmLabel={confirmStep === 'all' ? t('automatic_turn_on') : t('first_turn_on')}
        onConfirm={() => change(confirmStep)}
      />
    </div>
  )
}

'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { useCompany } from '@/contexts/CompanyContext'
import { useBranding } from '@/lib/branding/brand-context'
import { REMINDERS_SENDING_ENABLED } from '@/lib/invoices/reminders-enabled'
import type { ReminderSummary } from '@/lib/reminders/overview'
import { TURN_ON_OFFER_NOTICE_ID, turnOnEntry } from '@/lib/reminders/turn-on'
import { createClient } from '@/lib/supabase/client'
import { errorLocale, fetchReminderSummary } from './reminders-client'

/** Whether this user dismissed the offer for this company (POST /api/notices/dismiss; RLS reads only their own rows). */
async function offerDismissed(companyId: string): Promise<boolean> {
  const { data, error } = await createClient()
    .from('notice_dismissals')
    .select('notice_id')
    .eq('company_id', companyId)
    .eq('notice_id', TURN_ON_OFFER_NOTICE_ID)
    .limit(1)
  // Unreadable counts as not dismissed: the offer is quiet and can be dismissed again.
  if (error) return false
  return (data ?? []).length > 0
}

interface ListRemindersState {
  companyId: string
  overview: ReminderSummary | null
  dismissed: boolean
}

/**
 * The invoice list's way to reminders (accounted#104, phase 3): the summary
 * (the switches and the offer's count, never the pick list) read once, after
 * the list has loaded, and only while REMINDERS_SENDING_ENABLED is on, so the
 * list does no extra work while the feature is dark. It decides the offer
 * (off, an overdue invoice the sheet could offer, not dismissed by this user
 * for this company) or the quiet status control (on), and holds the sheet
 * both open; only the sheet reads the pick list.
 */
export function useInvoiceListReminders(active: boolean) {
  const locale = errorLocale(useLocale())
  const { company } = useCompany()
  const companyId = company?.id ?? null
  const [state, setState] = useState<ListRemindersState | null>(null)
  const [sheetOpen, setSheetOpen] = useState(false)
  const current = companyId && state?.companyId === companyId ? state : null
  const read = REMINDERS_SENDING_ENABLED && active && companyId !== null && current === null

  useEffect(() => {
    if (!read || !companyId) return
    let cancelled = false
    void (async () => {
      const result = await fetchReminderSummary(locale)
      // Without an overview the list offers nothing and carries on as before.
      const overview = result.ok ? result.data : null
      const dismissed = turnOnEntry(overview) === 'offer' ? await offerDismissed(companyId) : false
      if (!cancelled) setState({ companyId, overview, dismissed })
    })()
    return () => {
      cancelled = true
    }
  }, [read, companyId, locale])

  const dismiss = useCallback(() => {
    setState((previous) => (previous ? { ...previous, dismissed: true } : previous))
    void fetch('/api/notices/dismiss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notice_id: TURN_ON_OFFER_NOTICE_ID }),
    }).catch(() => {
      // Optimistic on purpose: a lost write only shows the offer again on the next visit.
    })
  }, [])

  const onChanged = useCallback(
    (overview: ReminderSummary) =>
      setState((previous) => (companyId ? { companyId, overview, dismissed: previous?.dismissed ?? false } : previous)),
    [companyId],
  )

  const entry = current ? turnOnEntry(current.overview) : null
  return {
    entry,
    offerShown: entry === 'offer' && current?.dismissed === false,
    offerCount: current?.overview?.offerableCount ?? 0,
    dismiss,
    openSheet: () => setSheetOpen(true),
    sheet: { open: sheetOpen, onOpenChange: setSheetOpen, onChanged },
  }
}

/**
 * The offer above the list, as the page's one attention line (convention 6):
 * the sentence, "Ställ in påminnelser" as its action and a quiet "Dölj" at
 * the end. Inline and dismissable, never in front of the page.
 */
export function RemindersOfferRow({ count, onOpen, onDismiss }: { count: number; onOpen: () => void; onDismiss: () => void }) {
  const t = useTranslations('reminders_setup')
  const { appName } = useBranding()
  return (
    <AttnLine
      action={{ label: t('offer_action'), onClick: onOpen }}
      trailing={
        <>
          {' '}
          <button
            type="button"
            onClick={onDismiss}
            className="text-muted-foreground underline underline-offset-[3px] hover:text-foreground print:hidden"
          >
            {t('offer_dismiss')}
          </button>
        </>
      }
    >
      {t('offer', { count, appName })}
    </AttnLine>
  )
}


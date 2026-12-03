'use client'

import { UUID_RE } from '@/lib/invariants/uuid'
import { useState, useEffect, useMemo, useCallback } from 'react'
import dynamic from 'next/dynamic'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { cn } from '@/lib/utils'
import { useAssistantAvailable, useAssistantChatEnabled, useBookingScreenEnabled } from '@/contexts/CompanyContext'
import { bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import JournalEntryList from '@/components/bookkeeping/JournalEntryList'
import { refreshVoucherSeriesLine, useVoucherSeriesLine } from '@/components/bookkeeping/use-voucher-series-line'
import { StartCard } from '@/components/dashboard/StartCard'
import { type FormLine } from '@/components/bookkeeping/JournalEntryForm'
import type { CopyPrefill, SkvLinkPrefill } from '@/components/bookkeeping/NewJournalEntryDialog'
import {
  buildSkvPrefillLines,
  takeSkvManualPrefill,
  type SkvManualPrefill,
} from '@/lib/skatteverket/manual-verifikat-prefill'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { formatCurrency, formatDate } from '@/lib/utils'
import { DialogLoadingSkeleton } from '@/components/ui/dialog-loading-skeleton'
import { SplitButton } from '@/components/ui/split-button'
import { useAgentSheet } from '@/components/agent/AgentSheetProvider'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { resolveInitialMode } from '@/lib/ui-state/client'
import { useToast } from '@/components/ui/use-toast'
import { PlusIcon, RectangleGroupIcon, SparklesIcon } from '@/components/icons'
import { PageHeader } from '@/components/ui/page-header'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { JournalEntry, JournalEntryLine } from '@/types'
import { formatAmountInput } from '@/lib/money'
import { useViewerLock } from '@/components/ui/viewer-lock'

const NewJournalEntryDialog = dynamic(
  () => import('@/components/bookkeeping/NewJournalEntryDialog'),
  { loading: DialogLoadingSkeleton },
)
const TemplateBookDialog = dynamic(
  () => import('@/components/bookkeeping/TemplateBookDialog'),
  { loading: DialogLoadingSkeleton },
)

// SplitButton modes for "Nytt verifikat" (concept scene 9). The last-used
// mode persists per user in ui_state.create_mode.bookkeeping.
const CREATE_MODES = ['tomt', 'mall', 'assistent'] as const
type CreateMode = (typeof CREATE_MODES)[number]

interface NextVoucher {
  next: number
  series: string
}


export default function BookkeepingPage() {
  const { toast } = useToast()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { canWrite, lockedTitle } = useViewerLock()
  const bookingScreen = useBookingScreenEnabled()
  // A read-only member gets no create dialog from a deep link either.
  const copyFromId = useMemo<string | null>(() => {
    const raw = searchParams.get('copy_from')
    return canWrite && raw && UUID_RE.test(raw) ? raw : null
  }, [searchParams, canWrite])
  // The list's own view (filters, search, page, and the deep links from Hem
  // and the bokslut preflight) lives in the same query and is the list's to
  // read and write (lib/bookkeeping/verifikat-list-query.ts). The deep links
  // below consume only their own key, so that view survives them (crm#1998).
  const hrefWithout = useCallback((key: string) => {
    const rest = new URLSearchParams(window.location.search)
    rest.delete(key)
    const qs = rest.toString()
    return qs ? `/bookkeeping?${qs}` : '/bookkeeping'
  }, [])
  const replaceWithout = useCallback((key: string) => router.replace(hrefWithout(key)), [router, hrefWithout])

  const [refreshKey, setRefreshKey] = useState(0)
  const [showNewEntry, setShowNewEntry] = useState(false)
  const [showTemplateDialog, setShowTemplateDialog] = useState(false)
  const [copyPrefill, setCopyPrefill] = useState<CopyPrefill | null>(null)
  const [isLoadingCopy, setIsLoadingCopy] = useState(false)
  // Set from the skattekonto deep link (skv_tx & co): prefills the Nytt
  // verifikat dialog and makes the created entry auto-link back to the row.
  const [skvLink, setSkvLink] = useState<SkvManualPrefill | null>(null)
  const [nextVoucher, setNextVoucher] = useState<NextVoucher | null>(null)
  // The year the list shows (it reports it, a deep link's own year
  // included); the series line beside the title is about that year.
  // Undefined until the list has said which year, null for all years.
  const [listPeriodId, setListPeriodId] = useState<string | null | undefined>(undefined)
  const seriesLine = useVoucherSeriesLine(listPeriodId ?? null)
  const t = useTranslations('bookkeeping')
  const tStart = useTranslations('start_cards')
  // The top bar says what the menu row says (design.md convention 2).
  const tNav = useTranslations('nav')
  const { openAgentSheet } = useAgentSheet()
  const { uiState, loaded: uiStateLoaded } = useUiState()
  // The 'assistent' mode opens the tool-loop runtime (verifikation.draft via
  // /api/agent/invoke), which an OpenAI-compatible or unconfigured deployment
  // cannot run (#2204): drop it from the split button and the pristine cards
  // rather than offer a door into a 503. One list feeds both surfaces, and a
  // persisted last-used 'assistent' falls back to 'tomt' through
  // resolveInitialMode's validity check. The same where the built-in chat is
  // switched off (ASSISTANT_CHAT_ENABLED): the mode opens its panel.
  const assistantAvailable = useAssistantAvailable()
  const assistantChatEnabled = useAssistantChatEnabled()
  const createModes: readonly CreateMode[] = assistantAvailable && assistantChatEnabled
    ? CREATE_MODES
    : CREATE_MODES.filter((mode) => mode !== 'assistent')

  // React to copy_from in URL: switch tab, fetch source entry, then clean URL.
  // useSearchParams keeps this reactive even when navigation happens within the
  // same route (e.g. clicking the Kopiera button in the expanded list row),
  // which a one-shot useState initializer wouldn't notice.
  /* eslint-disable react-hooks/set-state-in-effect -- URL→state sync requires sync setState */
  useEffect(() => {
    if (!copyFromId) return

    setShowNewEntry(true)
    setCopyPrefill(null)
    setIsLoadingCopy(true)

    fetch(`/api/bookkeeping/journal-entries/${copyFromId}`)
      .then((res) => res.json())
      .then(({ data, error }: { data?: JournalEntry; error?: string }) => {
        if (error || !data) {
          toast({
            title: t('copy_failed_title'),
            description: error || t('copy_source_missing'),
            variant: 'destructive',
          })
          return
        }
        const sourceLines = ((data.lines || []) as JournalEntryLine[])
          .slice()
          .sort((a, b) => a.sort_order - b.sort_order)
        const lines: FormLine[] = sourceLines.map((l) => {
          const debit = Number(l.debit_amount) || 0
          const credit = Number(l.credit_amount) || 0
          return {
            account_number: l.account_number,
            debit_amount: debit > 0 ? formatAmountInput(debit, '.') : '',
            credit_amount: credit > 0 ? formatAmountInput(credit, '.') : '',
            line_description: l.line_description || '',
          }
        })
        setCopyPrefill({
          sourceId: copyFromId,
          sourceVoucherLabel: formatVoucher(data),
          lines,
          description: data.description || '',
          notes: data.notes || '',
        })
      })
      .catch(() => {
        toast({
          title: t('copy_failed_title'),
          description: t('copy_fetch_failed'),
          variant: 'destructive',
        })
      })
      .finally(() => {
        setIsLoadingCopy(false)
        // Clear copy_from so a refresh doesn't re-trigger and so clicking the
        // same entry's Kopiera button again re-fires this effect.
        replaceWithout('copy_from')
      })
  }, [copyFromId, toast, replaceWithout])

  // React to the skattekonto deep link the same way: consume the staged
  // payload (single-use, sessionStorage; the URL carries only the opaque id),
  // open the dialog prefilled, and clean the URL so a refresh doesn't
  // re-trigger. copy_from wins if both are somehow present. A missing or
  // invalid payload (shared/stale link) degrades to the plain list.
  useEffect(() => {
    if (copyFromId || !canWrite) return
    const rawId = searchParams.get('skv_tx')
    if (!rawId) return
    const prefill = takeSkvManualPrefill(rawId)
    replaceWithout('skv_tx')
    if (!prefill) return
    setSkvLink(prefill)
    setCopyPrefill(null)
    setShowNewEntry(true)
  }, [searchParams, copyFromId, replaceWithout, canWrite])

  // ?new opens the empty "Nytt verifikat" dialog: the Bokföring area's create
  // button in the sidebar links here. The param is consumed so a refresh or
  // the back button does not reopen the dialog. The other deep links win.
  const wantsNew = canWrite && searchParams.has('new')
  useEffect(() => {
    if (!wantsNew || copyFromId || searchParams.get('skv_tx')) return
    // With the booking screen switched on, the empty verifikat is booked
    // there, and the screen returns to this list with its view kept.
    if (bookingScreen) {
      router.replace(bookingScreenHref({ kind: 'voucher' }, hrefWithout('new')))
      return
    }
    replaceWithout('new')
    setCopyPrefill(null)
    setSkvLink(null)
    setShowNewEntry(true)
  }, [wantsNew, copyFromId, searchParams, replaceWithout, hrefWithout, bookingScreen, router])
  /* eslint-enable react-hooks/set-state-in-effect */

  // "Tomt verifikat": the booking screen when it is switched on, else the dialog.
  const openEmptyVoucher = () => {
    if (bookingScreen) {
      router.push(bookingScreenHref({ kind: 'voucher' }, `/bookkeeping${window.location.search}`))
      return
    }
    setCopyPrefill(null)
    setSkvLink(null)
    setShowNewEntry(true)
  }

  const skvPrefill = useMemo<SkvLinkPrefill | null>(() => {
    if (!skvLink) return null
    return {
      transactionId: skvLink.transactionId,
      bannerLabel: [formatDate(skvLink.date), skvLink.text, formatCurrency(skvLink.amount)]
        .filter(Boolean)
        .join(' • '),
      lines: buildSkvPrefillLines(skvLink) as FormLine[],
      description: skvLink.text,
      date: skvLink.date,
    }
  }, [skvLink])

  // Link the created verifikat back to the skattekonto row. The entry exists
  // either way, so a failed link degrades to a loud toast pointing at the
  // manual "Matcha mot verifikat" path instead of silently orphaning the row.
  async function handleSkvEntryCreated(entryId: string) {
    if (!skvLink) return
    const target = skvLink
    setSkvLink(null)
    let reason = ''
    try {
      const res = await fetch(
        `/api/extensions/ext/skatteverket/skattekonto/transaktioner/${target.transactionId}/match`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ journal_entry_id: entryId }),
        },
      )
      if (res.ok) {
        toast({
          title: t('skv_link_success_title'),
          description: t('skv_link_success_description', { text: target.text }),
        })
        return
      }
      const json: unknown = await res.json().catch(() => null)
      reason = getErrorMessage(json ?? {}, { statusCode: res.status })
    } catch (err) {
      reason = err instanceof Error ? getErrorMessage(err) : ''
    }
    toast({
      title: t('skv_link_failed_title'),
      description: [reason, t('skv_link_failed_hint')].filter(Boolean).join(' '),
      variant: 'destructive',
    })
  }

  // Fetch the next voucher number for today's fiscal period + default series.
  // Re-runs after each commit (refreshKey++) so the tab label stays current.
  useEffect(() => {
    let cancelled = false
    fetch('/api/bookkeeping/voucher-sequences/next')
      .then((r) => r.json())
      .then(({ data }) => {
        if (cancelled) return
        if (data?.next != null) {
          setNextVoucher({ next: data.next, series: data.series })
        } else {
          setNextVoucher(null)
        }
      })
      .catch(() => {
        if (!cancelled) setNextVoucher(null)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  return (
    <div className="space-y-8">
      <PageHeader
        title={tNav('v3_vouchers')}
        // One muted line on the series (design.md convention 2): the
        // numbers it runs through, whether it is unbroken, and the share no
        // person booked. Voucher numbers are the company's data.
        meta={seriesLine ? <span data-ph-mask="">{seriesLine}</span> : undefined}
        // All years have no series line, so nothing is kept for one.
        reserveMeta={listPeriodId !== null}
        action={
          <SplitButton
            // Remount once ui_state loads so the primary face re-resolves
            // to the persisted last-used mode.
            key={uiStateLoaded ? 'loaded' : 'initial'}
            persistKey="bookkeeping"
            initialModeKey={resolveInitialMode(uiState, 'bookkeeping', createModes, 'tomt')}
            options={[
              {
                key: 'tomt',
                label: t('create_tomt'),
                suffix: nextVoucher ? `(${nextVoucher.series}${nextVoucher.next})` : null,
                icon: PlusIcon,
                description: t('create_tomt_desc'),
                disabled: !canWrite,
                disabledTitle: lockedTitle,
                onSelect: openEmptyVoucher,
              },
              {
                key: 'mall',
                label: t('create_mall'),
                icon: RectangleGroupIcon,
                description: t('create_mall_desc'),
                disabled: !canWrite,
                disabledTitle: lockedTitle,
                onSelect: () => setShowTemplateDialog(true),
              },
              {
                key: 'assistent',
                label: t('create_with_assistant'),
                icon: SparklesIcon,
                description: t('create_assistent_desc'),
                disabled: !canWrite,
                disabledTitle: lockedTitle,
                onSelect: () =>
                  openAgentSheet({
                    intentId: 'verifikation.draft',
                    contextRef: 'verifikation:new',
                  }),
              },
            ].filter((option) => (createModes as readonly string[]).includes(option.key))}
          />
        }
      />

      {/* refreshToken, NOT key: a created verifikat refreshes the list in
          place (dim + refetch) instead of remounting it into a spinner and
          losing expansion/selection/scroll. */}
      <JournalEntryList
        refreshToken={refreshKey}
        onPeriodChange={setListPeriodId}
        pristineSlot={
          <div className="animate-fade-in space-y-4">
            <StartCard
              card="ledger"
              layout="bleed-left"
              title={tStart('bookkeeping_title')}
              body={tStart('bookkeeping_body')}
              primary={{ label: tStart('bookkeeping_primary'), href: '/import?mode=migration' }}
              secondary={{ label: tStart('bookkeeping_secondary'), href: '/import?mode=sie' }}
            />
            {/* The split button's create modes, laid out as cards so the pristine
                page shows what the ledger can do instead of a bare table. */}
            <div className={cn('grid gap-4', createModes.length === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
              {(
                [
                  ['mall', () => setShowTemplateDialog(true)],
                  [
                    'assistent',
                    () => openAgentSheet({ intentId: 'verifikation.draft', contextRef: 'verifikation:new' }),
                  ],
                  ['tomt', openEmptyVoucher],
                ] as const
              )
                .filter(([mode]) => createModes.includes(mode))
                .map(([mode, onClick]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={onClick}
                  disabled={!canWrite}
                  title={lockedTitle}
                  className="rounded-lg p-4 text-left transition-colors duration-150 hover:bg-secondary/35 active:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring bg-control shadow-raised"
                >
                  <div className="text-[13px] font-medium">{tStart(`bookkeeping_mini_${mode}_title`)}</div>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {tStart(`bookkeeping_mini_${mode}_body`)}
                  </p>
                </button>
              ))}
            </div>
          </div>
        }
      />

      {showTemplateDialog && (
        <TemplateBookDialog
          open
          onOpenChange={setShowTemplateDialog}
          onCreated={() => {
            setRefreshKey((k) => k + 1)
            refreshVoucherSeriesLine()
          }}
        />
      )}

      {showNewEntry && (
        <NewJournalEntryDialog
          open
          onOpenChange={(o) => {
            setShowNewEntry(o)
            if (!o) {
              setCopyPrefill(null)
              setSkvLink(null)
            }
          }}
          onCreated={() => {
            setRefreshKey((k) => k + 1)
            refreshVoucherSeriesLine()
            setShowNewEntry(false)
            setCopyPrefill(null)
            // handleSkvEntryCreated runs from the same render's closure, so
            // clearing here doesn't rob it of the link target.
            setSkvLink(null)
          }}
          onEntryCreated={skvLink ? handleSkvEntryCreated : undefined}
          copyPrefill={copyPrefill}
          skvPrefill={skvPrefill}
          isLoading={isLoadingCopy}
        />
      )}
    </div>
  )
}

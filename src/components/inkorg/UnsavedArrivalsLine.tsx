'use client'

import Link from 'next/link'
import { useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import type { UnsavedArrival, UnsavedArrivalsResponse } from '@/lib/inkorg/unsaved-arrivals'
import { persistUiState } from '@/lib/ui-state/client'
import { formatDateTime } from '@/lib/utils'

const UNSAVED_URL = '/api/inkorg/unsaved-arrivals'

const QUIET_CONTROL_CLASS = 'text-muted-foreground underline underline-offset-[3px] hover:text-foreground'

/**
 * The line at the top of both inbox pages (the Inkorg and the Underlag
 * workspace) about mailed files that were not saved: a file the company
 * already had, named with where the earlier copy is, the attachments past a
 * mail's cap, mails refused whole, and a connected mailbox's mails the
 * scheduled reader could not fetch, with their files' names
 * (lib/inkorg/unsaved-arrivals.ts). One
 * sentence with the count; "Visa vilka" lists them, "Dölj" stores the newest
 * one's time for this person and company, so the line comes back only for
 * what arrives later.
 *
 * Says nothing while it loads, when nothing is unsaved, and when the read
 * fails: the inbox itself never waits for it.
 */
export function UnsavedArrivalsLine({
  className,
  onOpenItem,
  canOpenItem = () => true,
}: {
  className?: string
  /** Opens an item still waiting in the inbox; without it such a line has no Öppna. */
  onOpenItem?: (id: string) => void
  /** Whether the page can show that item now (the Inkorg opens only what its view lists). */
  canOpenItem?: (id: string) => boolean
}) {
  const t = useTranslations('inbox_unsaved')
  const [data, setData] = useState<UnsavedArrivalsResponse | null>(null)
  const [open, setOpen] = useState(false)
  const [hidden, setHidden] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    fetch(UNSAVED_URL, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return
        const json = (await res.json()) as { data?: UnsavedArrivalsResponse }
        if (json.data) setData(json.data)
      })
      .catch(() => {
        // A notice that cannot be read stays away; the page goes on.
      })
    return () => controller.abort()
  }, [])

  if (!data || hidden || data.count === 0 || !data.newest_at) return null
  const { company_id: companyId, newest_at: newestAt } = data

  function dismiss() {
    setHidden(true)
    // Stored to the millisecond; the read compares at that precision.
    persistUiState({ inbox_unsaved_seen: { [companyId]: new Date(newestAt).toISOString() } })
  }

  const link = (href: string) =>
    function LinkedWords(chunks: ReactNode) {
      return (
        <Link href={href} className={QUIET_LINK_CLASS}>
          {chunks}
        </Link>
      )
    }

  function sentence(arrival: UnsavedArrival): ReactNode {
    const count = arrival.count
    if (arrival.reason === 'over_cap') return t('over_cap', { count })
    if (arrival.reason === 'rate_limited') return t('rate_limited', { count })
    if (arrival.reason === 'fan_out_capped') return t('fan_out_capped')
    if (arrival.reason === 'not_filed') return t('not_filed')
    const name = arrival.file_names[0] ?? t('unnamed')
    const earlier = arrival.earlier
    if (!earlier) return t('had', { name })
    if (earlier.state === 'booked') {
      if (earlier.voucher && earlier.journal_entry_id) {
        return t.rich('had_booked_voucher', { name, voucher: earlier.voucher, link: link(`/bookkeeping/${earlier.journal_entry_id}`) })
      }
      if (earlier.supplier_invoice_id) {
        return t.rich('had_supplier_invoice', { name, link: link(`/supplier-invoices/${earlier.supplier_invoice_id}`) })
      }
      return t('had_booked', { name })
    }
    if (earlier.state === 'arkiv') {
      return earlier.document_id
        ? t.rich('had_arkiv', { name, link: link(`/arkiv/dokument/${earlier.document_id}`) })
        : t('had_arkiv_unlinked', { name })
    }
    return t('had_inbox', { name })
  }

  // A file the company already had is no problem: nothing was lost and nothing waits, so the line is a fact,
  // not a warning. Only a mail or a file that did not come in (over the cap, refused, not fetched) is one.
  const problems = data.arrivals.filter((arrival) => arrival.reason !== 'already_had').reduce((sum, arrival) => sum + arrival.count, 0)

  return (
    <div className={className}>
      <AttnLine
        tone={problems > 0 ? 'warning' : 'info'}
        action={{ label: open ? t('collapse') : t('show'), onClick: () => setOpen((value) => !value) }}
        trailing={
          <>
            {' '}
            <button type="button" onClick={dismiss} className={QUIET_CONTROL_CLASS}>
              {t('dismiss')}
            </button>
          </>
        }
      >
        {problems > 0 ? t('headline', { count: problems }) : t('headline_had', { count: data.count })}
      </AttnLine>
      {open && (
        <ul className="mt-2 space-y-1.5 pl-6 text-xs leading-5 text-muted-foreground">
          {data.arrivals.map((arrival) => {
            const inboxItem = arrival.earlier?.state === 'inbox' ? arrival.earlier.inbox_item_id : null
            const names = arrival.reason === 'over_cap' || arrival.reason === 'not_filed' ? arrival.file_names : []
            return (
              <li key={arrival.key} className="flex flex-wrap gap-x-2">
                <span className="shrink-0 tabular-nums">{formatDateTime(arrival.occurred_at)}</span>
                {/* File names can name people: masked in session replays, as the inbox rows are. */}
                <span data-ph-mask="" className="min-w-0 text-foreground/80 [overflow-wrap:anywhere]">
                  {sentence(arrival)}
                  {inboxItem && onOpenItem && canOpenItem(inboxItem) && (
                    <>
                      {' '}
                      <button type="button" onClick={() => onOpenItem(inboxItem)} className={QUIET_LINK_CLASS}>
                        {t('open')}
                      </button>
                    </>
                  )}
                  {names.length > 0 && <span className="block text-muted-foreground">{names.join(', ')}</span>}
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

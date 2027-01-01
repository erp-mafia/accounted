'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { EmptyState } from '@/components/ui/empty-state'
import { Button } from '@/components/ui/button'
import { ClipboardDocumentCheckIcon } from '@/components/icons'
import { ProposalNumber } from '@/components/pending-operations/ProposalNumber'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { useAttribution } from '@/lib/attribution/use-attribution'
import { shortDate } from '@/lib/inkorg/dates'
import type { GjortRow } from '@/lib/worklist/gjort'
import { useDoorName } from '@/components/inkorg/door-icon'
import { useAttestUndo } from '@/components/supplier-invoices/attest/use-attest-undo'
import { RowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { DoneDays, DoneHeadline, DoneNotReady, ProposalDecision, dayOf, timeOf, useDoneLoad } from './DoneDays'

/**
 * Gjort with its switch on (lib/env/att-gora-list-switch.ts, the one list's switch): everything that
 * was handled, newest first and a day at a time, with what it became and who
 * did it, in Gjort's own rows: "Clas Ohlson · Kvitto · du laddade upp 14:02"
 * then "Bokförd A218" on the right. A row opens what it became (the
 * verifikat, the supplier invoice, the document) or the earlier copy of a
 * file that came in again. The rows come a page at a time from
 * GET /api/worklist/gjort (lib/worklist/gjort.ts), Ladda fler for the next.
 */

interface Loaded {
  rows: GjortRow[]
  next: string | null
}

async function loadPage(cursor: string | null): Promise<Loaded> {
  const res = await fetch(cursor ? `/api/worklist/gjort?cursor=${encodeURIComponent(cursor)}` : '/api/worklist/gjort')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as { data?: { rows?: GjortRow[]; next_cursor?: string | null } }
  return { rows: json.data?.rows ?? [], next: json.data?.next_cursor ?? null }
}

const whenOf = (row: GjortRow) => row.at
const firstPage = () => loadPage(null)

/** The pages read after the first one, and where Ladda fler stands. */
interface Later {
  rows: GjortRow[]
  next: string | null
  status: 'loading' | 'idle' | 'failed'
}

export function HemGjort() {
  const t = useTranslations('hem')
  const tCommon = useTranslations('common')
  const { state, retry } = useDoneLoad(firstPage)
  const [later, setLater] = useState<Later | null>(null)
  // Rows whose link was undone here: back in Inkommande, so no longer done.
  const [undone, setUndone] = useState<ReadonlySet<string>>(new Set())

  if (state.status !== 'ready') return <DoneNotReady failed={state.status === 'error'} onRetry={retry} />
  const rows = later ? [...state.value.rows, ...later.rows] : state.value.rows
  const next = later ? later.next : state.value.next
  if (rows.length === 0 && !next) {
    return <EmptyState icon={ClipboardDocumentCheckIcon} title={t('gjort_empty')} actionLabel={t('back_home')} actionHref="/" />
  }

  const loadMore = () => {
    if (!next) return
    const cursor = next
    setLater((current) => ({ rows: current?.rows ?? [], next: cursor, status: 'loading' }))
    loadPage(cursor)
      .then((page) => setLater((current) => ({ rows: [...(current?.rows ?? []), ...page.rows], next: page.next, status: 'idle' })))
      .catch(() => setLater((current) => ({ rows: current?.rows ?? [], next: cursor, status: 'failed' })))
  }

  const shown = rows.length
  return (
    <div className="space-y-4">
      {/* The count is what is listed; while more can be read it is the latest. */}
      <DoneHeadline>{next ? t('gjort_headline_latest', { count: shown }) : t('gjort_headline_all', { count: shown })}</DoneHeadline>
      <DoneDays
        rows={rows.filter((row) => !undone.has(row.key))}
        when={whenOf}
        today={state.today}
        renderRow={(row) => <GjortLine key={row.key} row={row} onUndone={() => setUndone((keys) => new Set(keys).add(row.key))} />}
      />
      {next && (
        <div className="flex justify-center">
          <Button type="button" variant="ghost" loading={later?.status === 'loading'} onClick={loadMore}>
            {later?.status === 'failed' ? tCommon('retry') : tCommon('load_more')}
          </Button>
        </div>
      )}
    </div>
  )
}

/** One handled thing on one line: when, what it is and where it came from, and what it became. */
function GjortLine({ row, onUndone }: { row: GjortRow; onUndone: () => void }) {
  const t = useTranslations('hem')
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const [undoing, setUndoing] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const tKind = useTranslations('inbox_workspace')
  const tFolder = useTranslations('arkiv')
  // The door's name as Vägar in and Inkommande's rows give it (Gmail, Inkorgsadress, Peppol).
  const doorName = useDoorName()
  const locale = useLocale()
  const proposalTitle = useProposalTitle()
  const { format } = useAttribution()
  const { undo: undoAttest } = useAttestUndo()
  const tAttest = useTranslations('attest_view')

  const who = row.actor ? format({ actorType: row.actor.type, actorLabel: row.actor.label, userId: row.actor.user_id }, { inline: true }) : null
  // When it came in: its time on the day it was handled, else its date.
  const arrived = row.arrived_at ? (dayOf(row.arrived_at) === dayOf(row.at) ? timeOf(row.arrived_at) : shortDate(row.arrived_at, locale)) : ''

  const door = (): string | null => {
    switch (row.door) {
      case null:
        return null
      case 'upload':
        return row.sent_by_viewer ? t('gjort_door_upload_you', { time: arrived }) : t('gjort_door_upload', { time: arrived })
      case 'bank_feed':
      case 'bank_file':
        return t('gjort_door_bank')
      default:
        return t('gjort_door_other', { door: doorName(row.door), time: arrived })
    }
  }

  const outcome = (): string => {
    const o = row.outcome
    switch (o.kind) {
      case 'booked':
        return who ? t('gjort_booked_by', { voucher: o.voucher, who }) : t('gjort_booked', { voucher: o.voucher })
      case 'registered':
        return who ? t('gjort_registered_by', { who }) : t('gjort_registered')
      case 'saved':
        return t('gjort_saved', { folder: tFolder(`folder_${o.folder}`) })
      case 'removed':
        return who ? t('gjort_removed_by', { who }) : t('gjort_removed')
      case 'same_file': {
        if (!o.earlier_at || !o.earlier) return t('gjort_same_file')
        const date = shortDate(o.earlier_at, locale)
        if (o.earlier === 'booked') return o.voucher ? t('gjort_same_file_booked', { date, voucher: o.voucher }) : t('gjort_same_file_booked_plain', { date })
        if (o.earlier === 'arkiv') return t('gjort_same_file_arkiv', { date })
        return t('gjort_same_file_inbox', { date })
      }
      case 'linked':
        if (o.role === 'copy') return o.number ? t('gjort_linked_copy', { number: o.number }) : t('gjort_linked_copy_plain')
        return o.number ? t('gjort_linked_reminder', { number: o.number }) : t('gjort_linked_reminder_plain')
      case 'handled':
        return who ? t('gjort_handled_by', { who }) : t('gjort_handled')
      case 'attested':
        return tAttest('done_attested')
      case 'decided':
        return ''
    }
  }

  // Ångra on what the inflow sorter or a person's Klar did: a link goes back to Inkommande
  // (POST /api/inkorg/items/:id/return), a handled letter back to Att göra (POST .../handled).
  // On the person's own attest: it waits for attest again (useAttestUndo).
  const undo = async () => {
    const o = row.outcome
    if (o.kind === 'attested') {
      setUndoing(true)
      const refused = await undoAttest('approved', [o.supplier_invoice_id])
      setUndoing(false)
      setFailure(refused)
      if (!refused) onUndone()
      return
    }
    if (o.kind !== 'linked' && o.kind !== 'handled') return
    setUndoing(true)
    try {
      const res =
        o.kind === 'linked'
          ? await fetch(`/api/inkorg/items/${o.inbox_item_id}/return`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ from: 'link', supplier_invoice_id: o.supplier_invoice_id }),
            })
          : await fetch(`/api/inkorg/items/${o.inbox_item_id}/handled`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ handled: false }),
            })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json().catch(() => null)) as { data?: { proposal?: { staged?: boolean } } } | null
      toast({
        title: o.kind === 'linked' ? t('gjort_unlinked') : t('gjort_unhandled'),
        // The proposal to register it, held back while it was linked, waits in Att godkänna now.
        description: json?.data?.proposal?.staged ? t('gjort_unlinked_proposal') : undefined,
      })
      onUndone()
    } catch {
      toast({ title: o.kind === 'linked' ? t('gjort_unlink_failed') : t('gjort_unhandle_failed'), variant: 'destructive' })
    } finally {
      setUndoing(false)
    }
  }
  const undoable = row.outcome.kind === 'attested' ? row.outcome.undoable : (row.outcome.kind === 'linked' || row.outcome.kind === 'handled') && canWrite

  const name =
    row.proposal ? proposalTitle(row.proposal) : (row.name ?? (row.kind === 'booking' ? t('gjort_unnamed_booking') : t('gjort_unnamed')))
  const meta = [row.doc_kind ? tKind(row.doc_kind) : null, door()].filter((part): part is string => !!part).join(' · ')

  const line = (
    <>
      <span className="w-12 shrink-0 text-xs tabular-nums text-muted-foreground">{timeOf(row.at)}</span>
      {row.proposal && <ProposalNumber op={row.proposal} className="text-xs" />}
      <span className="min-w-0 flex-1 truncate text-[13px]" data-ph-mask="">
        <span className="text-strong">{name}</span>
        {/* On a phone the name and what it became get the row: the kind and the door wait for a wider screen. */}
        {meta && <span className="hidden text-muted-foreground sm:inline">{` · ${meta}`}</span>}
      </span>
      {row.outcome.kind === 'decided' ? (
        <ProposalDecision status={row.outcome.status} />
      ) : (
        <span className="min-w-0 max-w-[45%] shrink-0 truncate text-right text-xs text-muted-foreground">{outcome()}</span>
      )}
    </>
  )

  if (undoable) {
    // The row still opens what it became; Ångra sits on top of it at the end.
    return (
      <li className="relative flex flex-wrap items-center border-b-hairline">
        {row.href ? (
          <Link
            href={row.href}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-3 px-2 py-2 transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {line}
          </Link>
        ) : (
          <div className="flex min-h-11 min-w-0 flex-1 items-center gap-3 px-2 py-2">{line}</div>
        )}
        <Button variant="row" className="ml-1 shrink-0" loading={undoing} onClick={() => void undo()}>
          {t('gjort_undo')}
        </Button>
        <RowFailure className="basis-full px-2 pb-2">{failure}</RowFailure>
      </li>
    )
  }

  return (
    <li className="border-b-hairline">
      {row.href ? (
        <Link
          href={row.href}
          className="flex min-h-11 items-center gap-3 px-2 py-2 transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {line}
        </Link>
      ) : (
        <div className="flex min-h-11 items-center gap-3 px-2 py-2">{line}</div>
      )}
    </li>
  )
}

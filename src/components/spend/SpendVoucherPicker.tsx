'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DialogFailure, useDialogFailure } from '@/components/ui/dialog'
import { Checkbox } from '@/components/ui/checkbox'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { MagnifyingGlassIcon } from '@/components/icons'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { parseVoucherNumber, voucherNumberMatches } from '@/lib/invoices/voucher-label'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { SpendVoucherCandidateJson } from './types'
import { shortId } from '@/lib/invariants/uuid'

interface Props {
  itemId: string
  /** The version of the expense the person looks at: the link is refused if it changed since. */
  rawSha256: string
  /** The verifikat the expense's link names now, as shown (null: none): the link is refused if it moved since. */
  currentEntryId: string | null
  amount: number
  currency: string
  onLinked: () => void
  onCancel: () => void
  /** The expense changed under the person: read it again. */
  onStale: () => void
}

function voucherLabel(c: SpendVoucherCandidateJson): string {
  return c.voucher_number ? formatVoucher(c) : shortId(c.journal_entry_id)
}

/**
 * Pick the verifikat a person booked by hand for a card expense: the
 * candidates the server offers (booked by hand, near the expense date, its
 * amount first, linked to no other expense), or one named by its number at
 * any date. The outcome sentence says what the click does before it is
 * made (convention 10); the request pins the version shown.
 */
export default function SpendVoucherPicker({ itemId, rawSha256, currentEntryId, amount, currency, onLinked, onCancel, onStale }: Props) {
  const t = useTranslations('spend')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [candidates, setCandidates] = useState<SpendVoucherCandidateJson[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [retryKey, setRetryKey] = useState(0)
  const [search, setSearch] = useState('')
  const [lookup, setLookup] = useState<{ key: string; candidates: SpendVoucherCandidateJson[] } | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [confirmDifference, setConfirmDifference] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  // A link that failed says so beside the buttons, in the consequence's place (DialogFailure).
  const [linkFailure, setLinkFailure] = useDialogFailure()
  const apiBase = `/api/spend/items/${itemId}`

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch(`${apiBase}/voucher-candidates`)
        if (!res.ok) throw new Error(`candidates failed: ${res.status}`)
        const json = (await res.json()) as { data?: { candidates?: SpendVoucherCandidateJson[] } }
        if (cancelled) return
        setCandidates(json.data?.candidates ?? [])
        setLoadFailed(false)
      } catch {
        if (cancelled) return
        setCandidates([])
        setLoadFailed(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [apiBase, retryKey])

  // A voucher named by its number that the suggestions do not hold: they
  // only search around the expense date, the server looks it up at any date.
  const wanted = useMemo(() => parseVoucherNumber(search), [search])
  const lookupKey = wanted ? (wanted.series ? `${wanted.series}-${wanted.number}` : String(wanted.number)) : null
  const loading = candidates === null
  const suggestionsHoldWanted = wanted !== null && (candidates ?? []).some((c) => voucherNumberMatches(wanted, c.voucher_series, c.voucher_number))
  const needsLookup = lookupKey !== null && !loading && !suggestionsHoldWanted
  const lookupPending = needsLookup && lookup?.key !== lookupKey

  useEffect(() => {
    if (!needsLookup || !lookupKey || lookup?.key === lookupKey) return
    let cancelled = false
    const timer = setTimeout(async () => {
      let found: SpendVoucherCandidateJson[] = []
      try {
        const res = await fetch(`${apiBase}/voucher-candidates?voucher=${encodeURIComponent(lookupKey)}`)
        if (res.ok) found = ((await res.json()) as { data?: { candidates?: SpendVoucherCandidateJson[] } }).data?.candidates ?? []
      } catch {
        found = []
      }
      if (!cancelled) setLookup({ key: lookupKey, candidates: found })
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [apiBase, needsLookup, lookupKey, lookup?.key])

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const matches = !needle
      ? (candidates ?? [])
      : (candidates ?? []).filter(
          (c) =>
            voucherLabel(c).toLowerCase().includes(needle) ||
            (c.description ?? '').toLowerCase().includes(needle) ||
            (wanted !== null && voucherNumberMatches(wanted, c.voucher_series, c.voucher_number)),
        )
    const looked = lookup && lookup.key === lookupKey ? lookup.candidates : []
    return [...matches, ...looked.filter((c) => !matches.some((m) => m.journal_entry_id === c.journal_entry_id))]
  }, [candidates, search, wanted, lookup, lookupKey])

  const selected = selectedId ? shown.find((c) => c.journal_entry_id === selectedId) ?? null : null
  const canConfirm = selected !== null && (selected.amount_matches || confirmDifference) && !submitting

  async function link() {
    if (!selected) return
    setLinkFailure(null)
    setSubmitting(true)
    try {
      const res = await fetch(`${apiBase}/link-voucher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          journal_entry_id: selected.journal_entry_id,
          expected_raw_sha256: rawSha256,
          // The link as shown: a reversed verifikat it still names, or none.
          expected_current_entry_id: currentEntryId,
          ...(selected.amount_matches ? {} : { confirm_amount_difference: true }),
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || json?.error) {
        setLinkFailure(`${t('link_failed')}: ${getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale: errorLocale })}`)
        if (res.status === 409) onStale()
        return
      }
      // Linked, with what is left for a person (a receipt that could not become underlag).
      const warning = (json?.warnings as Array<{ message_sv: string; message_en: string }> | undefined)?.[0]
      toast({
        title: t('linked_toast', { voucher: voucherLabel(selected) }),
        ...(warning ? { description: errorLocale === 'en' ? warning.message_en : warning.message_sv } : {}),
      })
      onLinked()
    } catch {
      // A request that never answered: said beside the link button.
      setLinkFailure(t('link_failed'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="space-y-3">
      <p className="text-[13px] text-muted-foreground">{t('link_intro')}</p>
      <div className="relative">
        <MagnifyingGlassIcon className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('link_search_placeholder')} className="pl-9" />
      </div>

      {loading || (lookupPending && shown.length === 0) ? (
        <LateReveal className="space-y-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </LateReveal>
      ) : loadFailed && shown.length === 0 ? (
        <LoadError onRetry={() => setRetryKey((key) => key + 1)} />
      ) : shown.length === 0 ? (
        <EmptyState title={t('link_empty_title')} description={t('link_empty_description')} />
      ) : (
        <ul className="max-h-[280px] space-y-2 overflow-y-auto">
          {shown.map((c) => (
            <li key={c.journal_entry_id}>
              <button
                type="button"
                onClick={() => {
                  setSelectedId(c.journal_entry_id)
                  setConfirmDifference(false)
                }}
                className={`w-full rounded-lg border bg-card p-3 text-left transition-colors hover:bg-secondary/60 ${
                  selectedId === c.journal_entry_id ? 'border-foreground' : 'border-border'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium tabular-nums">{voucherLabel(c)}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{formatDate(c.entry_date)}</span>
                  {c.amount_matches ? <span className="text-xs text-muted-foreground">{t('link_amount_matches')}</span> : null}
                </div>
                {c.description ? <p className="truncate text-xs text-muted-foreground">{c.description}</p> : null}
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected ? (
        <div className="space-y-3 rounded-lg bg-control p-3 shadow-raised">
          {selected.amount_matches ? null : (
            <label className="flex items-center gap-2 text-[13px]">
              <Checkbox checked={confirmDifference} onCheckedChange={(v) => setConfirmDifference(v === true)} />
              <span>{t('link_amount_differs_confirm', { amount: formatCurrency(Math.abs(amount), currency) })}</span>
            </label>
          )}
          <p className="text-[13px] text-muted-foreground">{t('link_confirm_outcome', { voucher: voucherLabel(selected) })}</p>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {linkFailure && <DialogFailure>{linkFailure}</DialogFailure>}
        <Button variant="ghost" onClick={onCancel} disabled={submitting}>
          {t('link_cancel')}
        </Button>
        <Button onClick={() => void link()} disabled={!canConfirm} loading={submitting}>
          {selected ? t('link_confirm_button', { voucher: voucherLabel(selected) }) : t('link_button')}
        </Button>
      </div>
    </section>
  )
}

'use client'

import { useEffect, useMemo, useState } from 'react'
import { typeFromSuggestion } from '@/lib/arkiv/suggested-type'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { SlideOver, SlideOverBody, SlideOverContent, SlideOverFooter, SlideOverHeader } from '@/components/ui/slide-over'
import type { ExtractionView } from '@/app/api/documents/[id]/extraction/route'
import { CORPORATE_DOC_TYPES, DOC_TYPES, type DocType } from '@/lib/documents/classify/taxonomy'
import { primaryFields, schemaForType } from '@/lib/documents/extract/schemas'
import { formatDateLong } from '@/lib/utils'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { DefList, DefRow, SourceLink, inlineHref } from './DefList'
import { useFieldLabel } from './useFieldLabel'

/**
 * The decision sheet: one document, the type we
 * believe it is with the nearest alternatives, what was read from it with
 * its page, the fields where two readings disagreed, what saving will do,
 * and one primary action. Answers up to three questions in one save: does
 * it belong here, what is it, which reading is right.
 */
export interface DecisionDocument {
  document_id: string
  file_name: string
  created_at: string
  page_count: number | null
  doc_type: string | null
  /** The question the row came from. */
  question: 'held' | 'type' | 'fields'
  relevance_reason?: string | null
  addressed_to?: string | null
  summary?: string | null
  suggested_type?: string | null
  /** An image is shown as itself in the preview; anything else as its highlighted line. */
  mime_type?: string | null
}

const GROUPS: string[][] = [
  ['receipt', 'supplier_invoice', 'credit_note', 'customer_invoice'],
  ['bank_statement', 'tax_account_statement'],
  ['registration.bolagsverket', 'filing.bolagsverket', 'decision.skatteverket'],
  [...CORPORATE_DOC_TYPES],
]

/** The types a person is most likely to pick instead: the rest of the group, or the closest three otherwise. */
function alternatives(type: DocType | null): DocType[] {
  if (!type || type === 'other') return ['supplier_invoice', 'receipt', 'agreement.other']
  const group = type.startsWith('agreement.') ? DOC_TYPES.filter((t) => t.startsWith('agreement.')) : (GROUPS.find((g) => g.includes(type)) ?? [])
  return group.filter((t) => t !== type).slice(0, 3) as DocType[]
}

function effectKey(type: DocType | null): string {
  if (!type) return 'decision_effect_generic'
  if (type.startsWith('agreement.')) return 'decision_effect_agreement'
  if (type === 'registration.bolagsverket' || type === 'filing.bolagsverket' || type === 'decision.skatteverket') return 'decision_effect_authority'
  if (type === 'receipt' || type === 'supplier_invoice' || type === 'credit_note') return 'decision_effect_underlag'
  return 'decision_effect_generic'
}

/** A refused save, with the route's body so the sheet can say why (a 409 "Dokumentet är redan antaget."). */
class SaveRefused extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(String(status))
  }
}

async function post(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!res.ok) throw new SaveRefused(res.status, await res.json().catch(() => null))
}

const asText = (value: unknown): string => (value == null ? '' : String(value))

export function DocumentDecision({
  doc,
  onClose,
  onSaved,
  onFailed,
}: {
  doc: DecisionDocument | null
  onClose: () => void
  onSaved: (message: string) => void
  /** Optional: the footer already says why (failure), so a caller adds nothing by default. */
  onFailed?: () => void
}) {
  const t = useTranslations('arkiv')
  // useCanWrite's rule; outside a provider (the sandbox) the server decides.
  const companyContext = useCompanyOptional()
  const canWrite = !companyContext || (companyContext.role !== null && companyContext.role !== 'viewer')
  const lockedTitle = canWrite ? undefined : t('viewer_disabled_tooltip')
  const locale = useLocale()
  const fieldLabel = useFieldLabel()
  const [extraction, setExtraction] = useState<ExtractionView | null | undefined>(undefined)
  const [chosen, setChosen] = useState<DocType | null>(null)
  const [picks, setPicks] = useState<Record<string, string>>({})
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  // Why the last save or discard was refused, shown in the footer by the buttons.
  const [failure, setFailure] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [custom, setCustom] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (!doc) return
    let cancelled = false
    setExtraction(undefined)
    // Propose what the model actually guessed when its answer was only "other" (2026-09-26: a Vercel receipt it
    // described as "payment receipt" was proposed as Övrigt, and the main button saved it as that).
    setChosen(doc.doc_type && doc.doc_type !== 'other' ? (doc.doc_type as DocType) : (typeFromSuggestion(doc.suggested_type) ?? ((doc.doc_type as DocType | null) ?? null)))
    setPicks({})
    setReason('')
    setFailure(null)
    setShowAll(false)
    setCustom({})
    fetch(`/api/documents/${doc.document_id}/extraction`)
      .then(async (res) => {
        if (res.status === 404) return null
        if (!res.ok) throw new Error(String(res.status))
        const { data } = (await res.json()) as { data: ExtractionView }
        return data
      })
      .then((data) => {
        if (cancelled) return
        setExtraction(data)
        if (data) setPicks(Object.fromEntries(data.review_fields.map((name) => [name, asText(data.payload[name]?.value)])))
      })
      .catch(() => {
        if (!cancelled) setExtraction(null)
      })
    return () => {
      cancelled = true
    }
  }, [doc, setShowAll, setCustom])

  const options = useMemo(() => {
    const current = (doc?.doc_type as DocType | null) ?? null
    const list = [current, ...alternatives(current)].filter((x): x is DocType => !!x)
    if (chosen && !list.includes(chosen)) list.unshift(chosen)
    return [...new Set(list)]
  }, [doc, chosen])

  if (!doc) return null

  const settledAll = extraction ? extraction.fields.filter((f) => extraction.payload[f.name]?.value != null && !extraction.review_fields.includes(f.name)) : []
  const primary = extraction ? primaryFields(schemaForType(extraction.schema_type)) : new Set<string>()
  const settled = showAll ? settledAll : settledAll.filter((f) => primary.has(f.name)).slice(0, 5)
  const reviewFields = extraction?.review_fields ?? []
  const highlight = extraction
    ? (reviewFields.map((n) => extraction.payload[n]?.readings?.find((r) => r.quote)?.quote).find(Boolean) ??
      settled.map((f) => extraction.payload[f.name]?.quote).find(Boolean) ??
      null)
    : null
  const title = doc.question === 'held' ? t('held_title') : doc.question === 'type' ? t('unclassified_title') : t('fields_title')
  const meta = [doc.page_count ? t('decision_pages', { count: doc.page_count }) : null, t('decision_uploaded', { date: formatDateLong(doc.created_at, locale) })]
    .filter(Boolean)
    .join(' · ')
  const typeLabel = (type: DocType) => t(`types.${type}` as never)
  const failureOf = (err: unknown) =>
    err instanceof SaveRefused
      ? getErrorMessage(err.body, { statusCode: err.status, locale: locale as ErrorLocale, fallback: t('action_failed') })
      : getErrorMessage(err, { locale: locale as ErrorLocale, fallback: t('action_failed') })

  const save = async () => {
    if (!chosen) return
    setBusy(true)
    setFailure(null)
    try {
      if (doc.question === 'held') await post(`/api/documents/${doc.document_id}/admission`, { decision: 'admit', reason: reason.trim() || undefined })
      if (chosen !== doc.doc_type || doc.question === 'type') await post(`/api/documents/${doc.document_id}/classification`, { doc_type: chosen })
      if (reviewFields.length) {
        const fields = Object.fromEntries(reviewFields.map((name) => [name, picks[name]?.trim() || null]))
        await post(`/api/documents/${doc.document_id}/extraction/fields`, { fields })
      }
      onSaved(doc.question === 'held' ? t('admitted') : doc.question === 'type' ? t('type_saved') : t('fields_saved'))
    } catch (err) {
      setFailure(failureOf(err))
      onFailed?.()
    } finally {
      setBusy(false)
    }
  }
  const discard = async () => {
    setBusy(true)
    setFailure(null)
    try {
      await post(`/api/documents/${doc.document_id}/admission`, { decision: 'discard' })
      onSaved(t('discarded'))
    } catch (err) {
      setFailure(failureOf(err))
      onFailed?.()
    } finally {
      setBusy(false)
    }
  }

  return (
    <SlideOver open onOpenChange={(open) => !open && onClose()}>
      <SlideOverContent className="w-[640px]">
        <SlideOverHeader kicker={meta} title={title} />
        <SlideOverBody className="space-y-4">
          <div className="grid gap-5 sm:grid-cols-[190px_minmax(0,1fr)]">
            {doc.mime_type?.startsWith('image/') ? (
              <div className="flex h-[250px] flex-col rounded-lg bg-secondary p-2 bg-control shadow-raised">
                {/* eslint-disable-next-line @next/next/no-img-element -- a same-origin preview behind auth, not a static asset */}
                <img src={inlineHref(doc.document_id, null)} alt={doc.file_name} className="min-h-0 flex-1 rounded-sm object-contain" />
                <p className="mt-2 text-xs text-muted-foreground">
                  <a href={inlineHref(doc.document_id, null)} target="_blank" rel="noreferrer" className="underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground">
                    {t('record_open_document')}
                  </a>
                </p>
              </div>
            ) : (
            <div className="h-[250px] rounded-lg bg-secondary p-3.5 bg-control shadow-raised">
              <div className="mb-2 h-[5px] w-[60%] rounded-sm bg-border" />
              <div className="mb-1.5 h-[5px] w-[90%] rounded-sm bg-border" />
              <div className="mb-3 h-[5px] w-[84%] rounded-sm bg-border" />
              {highlight ? (
                <div className="rounded-sm border-[1.5px] border-attn/70 bg-attn/10 px-1.5 py-1 text-xs leading-snug">
                  {highlight.length > 160 ? `${highlight.slice(0, 159)}…` : highlight}
                </div>
              ) : (
                <div className="h-[5px] w-[70%] rounded-sm bg-border" />
              )}
              <div className="mt-3 h-[5px] w-[88%] rounded-sm bg-border" />
              <div className="mt-1.5 h-[5px] w-[76%] rounded-sm bg-border" />
              <p className="mt-3.5 text-xs text-muted-foreground">
                <a href={inlineHref(doc.document_id, null)} target="_blank" rel="noreferrer" className="underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground">
                  {t('record_open_document')}
                </a>
              </p>
            </div>
            )}
            <div className="min-w-0 space-y-3.5">
              <div>
                <p className="mb-2 text-xs font-medium text-muted-foreground">{t('decision_we_think')}</p>
                <div className="flex flex-wrap gap-1.5">
                  {options.map((type) => (
                    <Button key={type} variant={chosen === type ? 'default' : 'outline'} onClick={() => setChosen(type)}>
                      {typeLabel(type)}
                    </Button>
                  ))}
                  {showAll ? (
                    <Select value={chosen ?? undefined} onValueChange={(v) => setChosen(v as DocType)}>
                      <SelectTrigger className="h-8 w-56 rounded-md text-[13px]">
                        <SelectValue placeholder={t('decision_other')} />
                      </SelectTrigger>
                      <SelectContent>
                        {DOC_TYPES.map((type) => (
                          <SelectItem key={type} value={type}>
                            {typeLabel(type)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Button variant="outline" onClick={() => setShowAll(true)}>
                      {t('decision_other')}
                    </Button>
                  )}
                </div>
                {(doc.relevance_reason || doc.summary || doc.suggested_type) && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {doc.question === 'held' ? (doc.relevance_reason ?? doc.summary) : doc.suggested_type ? t('suggested', { label: doc.suggested_type }) : doc.summary}
                    {doc.addressed_to ? ` ${t('addressed_to', { name: doc.addressed_to })}` : ''}
                  </p>
                )}
                {doc.question === 'held' && (
                  <Input
                    id={`reason-${doc.document_id}`}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder={t('reason_placeholder')}
                    className="mt-2 h-8 text-[13px]"
                  />
                )}
              </div>

              {extraction === undefined ? (
                <Skeleton className="h-16 w-full" />
              ) : extraction ? (
                <div>
                  <p className="mb-1 text-xs font-medium text-muted-foreground">{t('record_fields')}</p>
                  <DefList className="text-[13px]">
                    {settled.map((f) => (
                      <DefRow
                        key={f.name}
                        label={fieldLabel(f.name)}
                        labelWidth={120}
                        source={
                          extraction.payload[f.name]?.page ? (
                            <SourceLink
                              href={inlineHref(doc.document_id, extraction.payload[f.name]?.page)}
                              label={t('source_page_short_only', { page: extraction.payload[f.name]?.page ?? 0 })}
                            />
                          ) : undefined
                        }
                      >
                        {asText(extraction.payload[f.name]?.normalized ?? extraction.payload[f.name]?.value)}
                      </DefRow>
                    ))}
                    {reviewFields.map((name) => {
                      const failed = extraction.validation.find((c) => c.field === name)
                      const readings = (extraction.payload[name]?.readings ?? []).filter((r) => r.value != null)
                      return (
                        <div key={name} className="border-b-hairline py-2 last:border-b-0">
                          <div className="grid items-baseline gap-x-4" style={{ gridTemplateColumns: '120px minmax(0, 1fr)' }}>
                            <dt className="text-xs text-muted-foreground">{fieldLabel(name)}</dt>
                            <dd className="m-0">
                              <Badge variant="warning">
                                {failed?.check === 'audit' ? t('decision_audit') : failed ? t(`checks.${failed.check}` as never) : t('decision_two_readings')}
                              </Badge>
                            </dd>
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            {readings.map((r, i) => (
                              <Button
                                key={i}
                                variant={picks[name] === asText(r.value) ? 'default' : 'outline'}
                                onClick={() => setPicks((p) => ({ ...p, [name]: asText(r.value) }))}
                                title={r.quote ?? undefined}
                              >
                                {asText(r.value)}
                                {r.page != null ? ` · ${t('source_page_short_only', { page: r.page })}` : ''}
                              </Button>
                            ))}
                            {custom[name] || readings.length === 0 ? (
                              <Input
                                id={`field-${doc.document_id}-${name}`}
                                value={picks[name] ?? ''}
                                onChange={(e) => setPicks((p) => ({ ...p, [name]: e.target.value }))}
                                placeholder={t('decision_own_value')}
                                className="h-8 w-44 text-[13px]"
                              />
                            ) : (
                              <button
                                type="button"
                                className="text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
                                onClick={() => setCustom((c) => ({ ...c, [name]: true }))}
                              >
                                {t('decision_custom_value')}
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </DefList>
                  {settledAll.length > settled.length || showAll ? (
                    <button
                      type="button"
                      className="mt-1 text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
                      onClick={() => setShowAll((v) => !v)}
                    >
                      {showAll ? t('show_fewer_fields') : t('show_all_fields', { count: settledAll.length })}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
          <p className="m-0 text-[13px] text-muted-foreground">{t(effectKey(chosen) as never)}</p>
        </SlideOverBody>
        <SlideOverFooter className="flex-wrap">
          {failure && (
            <p role="alert" className="basis-full text-[12px] leading-4 text-destructive">
              {failure}
            </p>
          )}
          {doc.question === 'held' && (
            <Button variant="outline" disabled={busy || !canWrite} title={lockedTitle} onClick={discard} className="mr-auto">
              {t('discard')}
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t('decision_skip')}
          </Button>
          <Button disabled={busy || !chosen || !canWrite} title={lockedTitle} onClick={save}>
            {doc.question === 'fields' && chosen === doc.doc_type ? t('confirm_fields') : chosen ? t('decision_save_as', { type: typeLabel(chosen) }) : t('save_type')}
          </Button>
        </SlideOverFooter>
      </SlideOverContent>
    </SlideOver>
  )
}

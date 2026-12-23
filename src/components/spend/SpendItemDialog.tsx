'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogFailure, useDialogFailure, DialogConsequence } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { isAccountNumber } from '@/lib/invariants'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { SPEND_REPRESENTATION_NAME_LENGTH_MAX, SPEND_REPRESENTATION_NAMES_MAX, SPEND_REPRESENTATION_PARTICIPANTS_MAX } from '@/lib/spend/limits'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { useSpendKindText, useSpendReasonText } from './reason-text'
import SpendVoucherPicker from './SpendVoucherPicker'
import type { SpendItemDetailJson, SpendRepresentationJson } from './types'

/** What a representation proposal is read for: the person's inputs, sent as they are on the booking. */
interface RepresentationQuery {
  participants: number
  meal: boolean
  names: string[]
  separate: boolean
}

interface Props {
  itemId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onBooked: () => void
}

const NUM = 'text-right tabular-nums'
const SECTION = 'font-sans text-xs font-medium text-muted-foreground'

/** Representation inputs the booking found missing: read again, so what changed since (a receipt of the same occasion that arrived) shows. */
const REPRESENTATION_INPUT_CODES: ReadonlySet<string> = new Set([
  'SPEND_ITEM_REPRESENTATION_PARTICIPANTS_REQUIRED',
  'SPEND_ITEM_REPRESENTATION_NAMES_REQUIRED',
  'SPEND_ITEM_REPRESENTATION_MEAL_UNCONFIRMED',
  'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED',
])

/** The most vouchers of the occasion's booked receipts named; the rest are counted. */
const SAME_DAY_VOUCHERS_SHOWN = 5

/**
 * One card or spend platform expense: how it was coded at the provider, the
 * receipts that came with it, what a person must look at, and the verifikat
 * it books as. Booking is confirmed here, up front (convention 10): the
 * outcome sentence says what the click does, and the request pins the
 * version shown (expected_raw_sha256), so a newer export can never be
 * booked unseen. Representation with Swedish VAT books once the person
 * gives the head count (prefilled from the attendees the provider sent) and
 * confirms it is a meal at a representation: the proposal is read again for what they
 * set, and the booking sends the same. An expense Kortköp does not book
 * (representation the cap does not decide or whose names do not fit on the
 * verifikat, reverse charge without its receipt or for a company that is
 * not VAT registered) or whose verifikat a storno reversed is closed by
 * linking the verifikat a person booked by hand (SpendVoucherPicker).
 */
export default function SpendItemDialog({ itemId, open, onOpenChange, onBooked }: Props) {
  const t = useTranslations('spend')
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const reasonText = useSpendReasonText()
  const kindText = useSpendKindText()
  const [detail, setDetail] = useState<SpendItemDetailJson | null>(null)
  // A failed action says so in the footer (DialogFailure), never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(open)
  const [loadFailed, setLoadFailed] = useState(false)
  /** The version the person said they looked at: a newer one shown after a 409 needs a new look. */
  const [acknowledgedVersion, setAcknowledgedVersion] = useState<string | null>(null)
  const [debitAccount, setDebitAccount] = useState('')
  const [booking, setBooking] = useState(false)
  const [linking, setLinking] = useState(false)
  /** Representation: the head count and the meal as the person sets them, for the version they were set on. */
  const [participantsInput, setParticipantsInput] = useState('')
  const [mealConfirmed, setMealConfirmed] = useState(false)
  /** Names of those who ate beyond the attendees and the card holder, one per line. */
  const [namesInput, setNamesInput] = useState('')
  const [separateOccasion, setSeparateOccasion] = useState(false)
  const [representationVersion, setRepresentationVersion] = useState<string | null>(null)
  /** Only the latest read is shown: a head count typed fast never shows an older proposal. */
  const latestLoad = useRef(0)

  const load = useCallback(
    async (representation?: RepresentationQuery) => {
      const sequence = ++latestLoad.current
      setLoadFailed(false)
      try {
        const query = representation
          ? `?${new URLSearchParams({
              representation_participants: String(representation.participants),
              confirm_representation_meal: String(representation.meal),
              ...(representation.names.length > 0 ? { representation_participant_names: representation.names.join('\n') } : {}),
              confirm_separate_occasion: String(representation.separate),
            })}`
          : ''
        const res = await fetch(`/api/spend/items/${itemId}${query}`)
        if (!res.ok) throw new Error(`item failed: ${res.status}`)
        const json = (await res.json()) as { data: SpendItemDetailJson }
        if (sequence === latestLoad.current) setDetail(json.data)
      } catch {
        if (sequence === latestLoad.current) setLoadFailed(true)
      }
    },
    [itemId],
  )

  useEffect(() => {
    if (open) void load()
    else setLinking(false)
  }, [open, load])

  const item = detail?.item ?? null
  const version = item ? `${item.id}:${item.raw_sha256}` : null
  const acknowledged = version !== null && acknowledgedVersion === version
  const booked = Boolean(item?.journal_entry_id)
  const needsAck = !!detail && detail.reasons.length > 0
  const needsDebitAccount = !!detail && detail.reasons.some((r) => r.code === 'counter_account_needed')
  // Representation: the inputs start from the server's proposal (the
  // attendees the provider sent) once per version, then follow the person.
  const representation = !booked ? (detail?.representation ?? null) : null
  if (version && representation && representationVersion !== version) {
    setRepresentationVersion(version)
    setParticipantsInput(String(representation.participants ?? representation.participants_suggested))
    setMealConfirmed(representation.meal_confirmed)
    setNamesInput(representation.participant_names.join('\n'))
    setSeparateOccasion(representation.separate_occasion)
  }
  const participants =
    /^\d{1,4}$/.test(participantsInput) && Number(participantsInput) <= SPEND_REPRESENTATION_PARTICIPANTS_MAX ? Number(participantsInput) : null
  const names = namesInput.split('\n').map((name) => name.trim()).filter(Boolean)
  const namesValid = names.length <= SPEND_REPRESENTATION_NAMES_MAX && names.every((name) => name.length <= SPEND_REPRESENTATION_NAME_LENGTH_MAX)
  const sameDayCount = representation?.same_day?.length ?? 0
  const representationQuery: RepresentationQuery | null =
    representation && participants !== null && namesValid ? { participants, meal: mealConfirmed, names, separate: separateOccasion } : null
  // The proposal shown was read for what the person set: else it is read again before booking is offered.
  const representationShown =
    !representation ||
    (representationQuery !== null &&
      representation.participants === representationQuery.participants &&
      representation.meal_confirmed === representationQuery.meal &&
      representation.separate_occasion === representationQuery.separate &&
      representation.participant_names.join('\n') === representationQuery.names.join('\n'))
  // Bookable only while the server proposes a verifikat (or waits for the debit
  // account, or the representation inputs): one the live checks refuse now, a
  // period locked since it arrived, shows why and no booking controls.
  const proposesEntry = !!detail && (needsDebitAccount || representation !== null || detail.proposal.lines.length > 0)
  const bookable =
    !!item && !booked && (item.status === 'ready' || item.status === 'review') && item.ack_outcome === 'received' && proposesEntry
  const debitAccountValid = isAccountNumber(debitAccount)
  // A verifikat booked by hand may close it: held here, or released by a storno.
  const link = detail?.link ?? null
  const linkable = canWrite && link?.linkable === true
  const released = link?.released_entry_id ? link.entry : null
  const linkedByHand = booked && !released && link?.entry && link.entry.source_type !== 'spend_item' ? link.entry : null
  const canBook =
    canWrite &&
    bookable &&
    (!needsAck || acknowledged) &&
    (!representation ||
      (mealConfirmed && representationShown && representation.unnamed === 0 && representation.names_fit && (sameDayCount === 0 || separateOccasion))) &&
    (needsDebitAccount ? debitAccountValid : detail!.proposal.lines.length > 0)

  // Inputs the proposal was not read for are read again, once the person pauses.
  const reread = representationQuery && !representationShown ? representationQuery : null
  const rereadParticipants = reread?.participants ?? null
  const rereadNames = reread ? reread.names.join('\n') : ''
  useEffect(() => {
    if (rereadParticipants === null) return
    const query = { participants: rereadParticipants, meal: mealConfirmed, names: rereadNames ? rereadNames.split('\n') : [], separate: separateOccasion }
    const timer = setTimeout(() => void load(query), 300)
    return () => clearTimeout(timer)
  }, [rereadParticipants, rereadNames, mealConfirmed, separateOccasion, load])

  async function book() {
    setDialogFailure(null)
    if (!item) return
    setBooking(true)
    try {
      const res = await fetch(`/api/spend/items/${item.id}/book`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expected_raw_sha256: item.raw_sha256,
          ...(needsAck ? { acknowledge_review: true } : {}),
          ...(needsDebitAccount ? { debit_account: debitAccount } : {}),
          ...(representationQuery
            ? {
                representation_participants: representationQuery.participants,
                confirm_representation_meal: representationQuery.meal,
                ...(representationQuery.names.length > 0 ? { representation_participant_names: representationQuery.names } : {}),
                confirm_separate_occasion: representationQuery.separate,
              }
            : {}),
        }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        setDialogFailure(`${t('book_failed')}: ${getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale: errorLocale })}`)
        if (res.status === 409 || REPRESENTATION_INPUT_CODES.has(json.error?.code)) void load(representationQuery ?? undefined)
        return
      }
      const voucher = json.data?.voucher_series && json.data?.voucher_number ? formatVoucher(json.data) : ''
      // Booked, with what is left for a person (a receipt that could not be linked).
      const warning = (json.warnings as Array<{ message_sv: string; message_en: string }> | undefined)?.[0]
      toast({ title: t('booked_toast', { voucher }), ...(warning ? { description: errorLocale === 'en' ? warning.message_en : warning.message_sv } : {}) })
      onBooked()
    } catch {
      setDialogFailure(t('book_failed'))
    } finally {
      setBooking(false)
    }
  }

  const expense = item?.expense ?? null
  const lines = detail?.proposal.lines ?? []
  const totalDebit = lines.reduce((sum, l) => sum + l.debit_amount, 0)
  const totalCredit = lines.reduce((sum, l) => sum + l.credit_amount, 0)
  const title = item ? `${kindText(item.kind)}${item.merchant_name ? ` ${item.merchant_name}` : ''}` : t('dialog_title_loading')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {item && detail
              ? t('dialog_description', {
                  date: formatDate(item.expense_date),
                  amount: formatCurrency(item.amount, item.currency),
                  person: item.person_name ?? t('unknown_person'),
                  provider: detail.connection.provider_name,
                })
              : null}
          </DialogDescription>
        </DialogHeader>

        {loadFailed ? (
          <div className="space-y-4 py-6 text-center">
            <p className="text-[13px] text-muted-foreground">{t('load_failed')}</p>
            <Button variant="outline" onClick={() => void load()}>
              {t('retry')}
            </Button>
          </div>
        ) : !detail || !item || !expense ? (
          <div className="space-y-2">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : (
          <div className="space-y-6">
            {item.status === 'rejected' ? (
              <div className="space-y-2">
                <AttnLine>{t('rejected_intro', { provider: detail.connection.provider_name })}</AttnLine>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {item.reasons.map((reason, i) => (
                    <li key={i}>{reasonText(reason)}</li>
                  ))}
                </ul>
              </div>
            ) : detail.reasons.length > 0 && !booked ? (
              <div className="space-y-2">
                <AttnLine>{t('review_intro')}</AttnLine>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {detail.reasons.map((reason, i) => (
                    <li key={i}>{reasonText(reason)}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {item.status === 'no_entry' ? <p className="text-[13px] text-muted-foreground">{t('no_entry_explained')}</p> : null}
            {item.changed_after_booking ? <AttnLine>{t('changed_after_booking')}</AttnLine> : null}
            {item.ack_outcome === null && item.status !== 'rejected' ? (
              <p className="text-[13px] text-muted-foreground">{t('still_receiving')}</p>
            ) : null}

            {expense.lines.length > 0 ? (
              <section className="space-y-2">
                <h3 className={SECTION}>{t('section_coding')}</h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('col_account')}</TableHead>
                      <TableHead>{t('col_vat_code')}</TableHead>
                      <TableHead>{t('col_dimensions')}</TableHead>
                      <TableHead className="text-right">{t('col_amount')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {expense.lines.map((l, i) => (
                      <TableRow key={i}>
                        <TableCell className="tabular-nums">{l.account ?? ''}</TableCell>
                        <TableCell className="text-muted-foreground">{l.vat?.code ?? ''}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {Object.entries(l.dimensions).map(([dim, value]) => `${dim}: ${value}`).join(', ')}
                        </TableCell>
                        <TableCell className={NUM}>{formatCurrency(l.amount, item.currency)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {expense.note ? <p className="text-xs text-muted-foreground">{expense.note}</p> : null}
                {expense.attendees.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t('attendees', { names: expense.attendees.map((a) => (a.company ? `${a.name} (${a.company})` : a.name)).join(', ') })}
                  </p>
                ) : null}
              </section>
            ) : null}

            <section className="space-y-2">
              <h3 className={SECTION}>{t('section_receipts')}</h3>
              {item.document_ids.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">{t('no_receipt')}</p>
              ) : (
                <ul className="space-y-1 text-[13px]">
                  {item.document_ids.map((documentId, i) => (
                    <li key={documentId}>
                      <a
                        href={`/api/documents/${documentId}/inline`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline decoration-border underline-offset-[3px] hover:text-foreground"
                      >
                        {t('receipt_label', { number: i + 1 })}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {representation && bookable ? (
              <RepresentationInputs
                representation={representation}
                provider={detail.connection.provider_name}
                participantsInput={participantsInput}
                onParticipantsInput={setParticipantsInput}
                mealConfirmed={mealConfirmed}
                onMealConfirmed={setMealConfirmed}
                namesInput={namesInput}
                onNamesInput={setNamesInput}
                separateOccasion={separateOccasion}
                onSeparateOccasion={setSeparateOccasion}
                shown={representationShown}
                person={item.person_name}
                disabled={!canWrite}
              />
            ) : null}

            {needsDebitAccount && bookable ? (
              <div className="space-y-2">
                <Label htmlFor="spend-debit-account">{t('debit_account_label')}</Label>
                <Input
                  id="spend-debit-account"
                  inputMode="numeric"
                  maxLength={4}
                  value={debitAccount}
                  onChange={(e) => setDebitAccount(e.target.value.replace(/\D/g, ''))}
                  className="w-32 tabular-nums"
                />
                <p className="text-xs text-muted-foreground">{t('debit_account_help')}</p>
              </div>
            ) : null}

            {lines.length > 0 ? (
              <section className={cn('space-y-2', !representationShown && 'opacity-60')}>
                <h3 className={SECTION}>{booked ? t('section_lines_booked') : t('section_lines')}</h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('col_account')}</TableHead>
                      <TableHead>{t('col_text')}</TableHead>
                      <TableHead className="text-right">{t('col_debit')}</TableHead>
                      <TableHead className="text-right">{t('col_credit')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {lines.map((l, i) => (
                      <TableRow key={i}>
                        <TableCell className="tabular-nums">{l.account_number}</TableCell>
                        <TableCell className="text-muted-foreground">{l.line_description ?? ''}</TableCell>
                        <TableCell className={NUM}>{l.debit_amount ? formatCurrency(l.debit_amount) : ''}</TableCell>
                        <TableCell className={NUM}>{l.credit_amount ? formatCurrency(l.credit_amount) : ''}</TableCell>
                      </TableRow>
                    ))}
                    <TableRow>
                      <TableCell />
                      <TableCell className="font-medium">{t('total')}</TableCell>
                      <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(totalDebit)}</TableCell>
                      <TableCell className={cn(NUM, 'font-medium')}>{formatCurrency(totalCredit)}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </section>
            ) : null}

            {needsAck && bookable ? (
              <label className="flex items-center gap-2 text-[13px]">
                <Checkbox checked={acknowledged} onCheckedChange={(v) => setAcknowledgedVersion(v === true ? version : null)} />
                <span>{t('acknowledge')}</span>
              </label>
            ) : null}

            {linking && linkable ? (
              <SpendVoucherPicker
                itemId={item.id}
                rawSha256={item.raw_sha256}
                currentEntryId={item.journal_entry_id ?? null}
                amount={item.amount}
                currency={item.currency}
                onCancel={() => setLinking(false)}
                onStale={() => void load()}
                onLinked={() => {
                  setLinking(false)
                  onBooked()
                }}
              />
            ) : released ? (
              <AttnLine>{t('released_outcome', { voucher: released.voucher_number ? formatVoucher(released) : '' })}</AttnLine>
            ) : booked ? (
              <p className="text-[13px]">
                {linkedByHand
                  ? t('linked_outcome', { voucher: linkedByHand.voucher_number ? formatVoucher(linkedByHand) : '' })
                  : t('booked_outcome')}{' '}
                <Link href={`/bookkeeping/${item.journal_entry_id}`} className="underline decoration-border underline-offset-[3px] hover:text-foreground">
                  {t('open_voucher')}
                </Link>
              </p>
            ) : canBook ? (
              <p className="text-[13px] text-muted-foreground">{t('confirm_outcome')}</p>
            ) : linkable && !bookable ? (
              <p className="text-[13px] text-muted-foreground">{t('link_hint_held')}</p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {dialogFailure ? (
            <DialogFailure>{dialogFailure}</DialogFailure>
          ) : item && bookable && !linking && canBook ? (
            <DialogConsequence>{t('book_consequence', { date: formatDate(item.expense_date) })}</DialogConsequence>
          ) : null}
          {expense?.providerUrl ? (
            <Button variant="outline" asChild>
              <a href={expense.providerUrl} target="_blank" rel="noopener noreferrer">
                {t('open_at_provider', { provider: detail?.connection.provider_name ?? '' })}
              </a>
            </Button>
          ) : null}
          {linkable && !linking ? (
            <Button variant={bookable ? 'outline' : 'default'} onClick={() => setLinking(true)}>
              {t('link_button')}
            </Button>
          ) : null}
          {bookable && !linking ? (
            <Button onClick={() => void book()} disabled={!canBook} loading={booking}>
              {t('book_button')}
            </Button>
          ) : linking ? null : (
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t('close')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Representation with Swedish VAT: the head count (everyone who ate, the
 * host included) and the person's word that it is a meal at a
 * representation, with what the cap deducts for the proposal shown. The
 * card holder's other representation receipts from the day before to the
 * day after are named, since
 * one meal on several receipts is capped together and is booked by hand.
 */
function RepresentationInputs({
  representation,
  provider,
  participantsInput,
  onParticipantsInput,
  mealConfirmed,
  onMealConfirmed,
  namesInput,
  onNamesInput,
  separateOccasion,
  onSeparateOccasion,
  shown,
  person,
  disabled,
}: {
  representation: SpendRepresentationJson
  provider: string
  participantsInput: string
  onParticipantsInput: (value: string) => void
  mealConfirmed: boolean
  onMealConfirmed: (value: boolean) => void
  namesInput: string
  onNamesInput: (value: string) => void
  separateOccasion: boolean
  onSeparateOccasion: (value: boolean) => void
  shown: boolean
  person: string | null
  disabled: boolean
}) {
  const t = useTranslations('spend')
  const deduction = representation.deduction
  const sameDay = representation.same_day ?? []
  // Booked here on its own: named, since it is reversed before one meal is booked by hand.
  const standing = sameDay.filter((other) => other.voucher_number !== null)
  const summary = (() => {
    if (!deduction) return null
    const values = {
      vat: formatCurrency(deduction.vat),
      deductible: formatCurrency(deduction.deductible_vat),
      rest: formatCurrency(deduction.non_deductible_vat),
      cap: deduction.per_person_cap === null ? '' : formatCurrency(deduction.per_person_cap),
      participants: representation.participants ?? 0,
    }
    switch (deduction.rule) {
      case 'actual':
        return t('representation_deduction_actual', values)
      case 'cap_single_rate':
        return t('representation_deduction_cap_single_rate', values)
      case 'schablon_mixed':
        return t('representation_deduction_schablon_mixed', values)
      case 'proportional_mixed':
        return t('representation_deduction_proportional_mixed', values)
      case 'no_participants':
        return t('representation_deduction_no_participants', values)
    }
  })()
  return (
    <section className="space-y-3">
      <h3 className={SECTION}>{t('representation_title')}</h3>
      {sameDay.length > 0 ? (
        <div className="space-y-2">
          <AttnLine>{t('representation_same_day', { count: sameDay.length, person: person ?? '' })}</AttnLine>
          {standing.length > 0 ? (
            <AttnLine>
              {t('representation_same_day_booked', {
                count: standing.length,
                vouchers: standing.slice(0, SAME_DAY_VOUCHERS_SHOWN).map((other) => formatVoucher(other)).join(', '),
                more: Math.max(0, standing.length - SAME_DAY_VOUCHERS_SHOWN),
              })}
            </AttnLine>
          ) : null}
          <label className="flex items-center gap-2 text-[13px]">
            <Checkbox checked={separateOccasion} onCheckedChange={(v) => onSeparateOccasion(v === true)} disabled={disabled} />
            <span>{t('representation_separate_occasion_label')}</span>
          </label>
        </div>
      ) : null}
      <div className="space-y-2">
        <Label htmlFor="spend-representation-participants">{t('representation_participants_label')}</Label>
        <Input
          id="spend-representation-participants"
          inputMode="numeric"
          maxLength={4}
          value={participantsInput}
          onChange={(e) => onParticipantsInput(e.target.value.replace(/\D/g, ''))}
          disabled={disabled}
          className="w-24 tabular-nums"
        />
        <p className="text-xs text-muted-foreground">
          {t('representation_participants_help', { suggested: representation.participants_suggested, provider })}
        </p>
      </div>
      {representation.unnamed > 0 || namesInput.trim() !== '' ? (
        <div className="space-y-2">
          <Label htmlFor="spend-representation-names">{t('representation_names_label')}</Label>
          <Textarea
            id="spend-representation-names"
            rows={3}
            value={namesInput}
            onChange={(e) => onNamesInput(e.target.value)}
            disabled={disabled}
          />
          <p className={cn('text-xs text-muted-foreground', !shown && 'opacity-60')}>
            {t('representation_names_help', { unnamed: representation.unnamed, max: SPEND_REPRESENTATION_NAMES_MAX })}
          </p>
        </div>
      ) : null}
      <div className="space-y-1">
        <label className="flex items-center gap-2 text-[13px]">
          <Checkbox checked={mealConfirmed} onCheckedChange={(v) => onMealConfirmed(v === true)} disabled={disabled} />
          <span>{t('representation_meal_label')}</span>
        </label>
        <p className="text-xs text-muted-foreground">{t('representation_meal_help')}</p>
      </div>
      {!representation.names_fit ? <AttnLine>{t('reason_representation_names_too_long')}</AttnLine> : null}
      {summary ? <p className={cn('text-[13px]', !shown && 'opacity-60')}>{summary}</p> : null}
      {!mealConfirmed ? <p className="text-[13px] text-muted-foreground">{t('representation_meal_first')}</p> : null}
    </section>
  )
}

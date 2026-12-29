'use client'

import { useCallback, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import VoucherWarningsDialog from '@/components/bookkeeping/VoucherWarningsDialog'
import { notifySessionExpired } from '@/lib/auth/session-timeout-shared'
import { voucherWarningsOfRefusal } from '@/lib/bookkeeping/voucher-warnings-refusal'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { InkorgItem } from '@/lib/inkorg/items'
import type { InkorgBooked } from '@/lib/operations/inkorg-book'
import { followCompanion } from './follow-companion'
import { oneClickDoneWords } from './one-click-words'
import { PayInBankDialog, type PayInBankTarget } from './PayInBankDialog'
import { BOOK_URL, type OneClickBooking } from './use-booking-plan'
import { useUndoRemoval } from './use-undo-removal'

/** How long "Klart" stays on a finished item when it did not leave the queue after all. */
export const DONE_MARK_MS = 600

/** How long a one-click booking waits in the browser for Ångra before it is sent. */
const BOOK_UNDO_MS = 5000

/**
 * A one-click booking refused for its date: the item comes back with its editor open (the date is
 * never moved), as it does when the books now say the editor is needed.
 */
const PERIOD_REFUSALS: ReadonlySet<string> = new Set(['PERIOD_LOCKED', 'TARGET_PERIOD_LOCKED', 'NO_OPEN_PERIOD_FOR_DATE', 'TARGET_PERIOD_CLOSED'])

/** What an answer in the focus view did (FocusDecision's DecisionDone). */
export interface FocusOutcome {
  leaves: boolean
  payInBank?: PayInBankTarget
  dropped?: boolean
  putBack?: boolean
  filed?: boolean
}

export interface FocusActions {
  /** Receipts on their way onto their invoice's booking: out of every queue meanwhile. */
  following: ReadonlySet<string>
  /** One-click bookings held for Ångra, or on their way: out of every queue until they are booked or come back. */
  booking: ReadonlySet<string>
  /** Bumped after an answer that leaves the item where it is, so its detail is read again. */
  revision: number
  /** The item just finished: "Klart" sits over it while it leaves. */
  finishingId: string | null
  setFinishingId: Dispatch<SetStateAction<string | null>>
  /** A one-click booking refused for its date: that item opens its editor, prefilled. */
  editorRequest: { itemId: string; nonce: number } | null
  /** An answer in the focus view finished (FocusStage's onDone). */
  onDone: (item: InkorgItem, outcome: FocusOutcome) => Promise<void>
  /** One click: the booking is held a moment for Ångra, then sent (FocusStage's onBook). */
  bookInOneClick: (item: InkorgItem, body: OneClickBooking, registersOnly: boolean) => void
  /** "Jag betalar i banken" and the voucher guard's questions, open over whatever comes next. */
  dialogs: ReactNode
}

/**
 * What a page that opens Inkommande's items in focus (FocusStage) does with
 * their answers: the one-click booking held BOOK_UNDO_MS for Ångra and then
 * sent (fetch keepalive, so a closed tab still sends it; on the way out of
 * the page whatever still waits is sent), the voucher guard's questions on a
 * refused booking, "Jag betalar i banken", the removal's Ångra and the
 * receipt that follows its invoice onto the booking. Inkommande (/inkorg) and
 * the decision inbox (/att-gora) open items through it, so an answer does the
 * same on both.
 *
 * `bringBack` puts an item back in focus, from the left: `asked` when the
 * person asked for it (Ångra on the held booking, Öppna), which also scrolls
 * to the top of the content; not asked when a booking came back refused,
 * where a page may answer false to keep the person where they are, and the
 * refusal is then said in a toast with Öppna. `onRemovalUndone` is called
 * with the items a removal's Ångra put back.
 */
export function useFocusActions({
  refresh,
  bringBack,
  onRemovalUndone,
}: {
  refresh: () => Promise<unknown>
  bringBack: (id: string, asked: boolean) => boolean | void
  onRemovalUndone: (ids: string[]) => void | Promise<void>
}): FocusActions {
  const t = useTranslations('inkorg')
  const locale = useLocale()
  const { toast } = useToast()
  const [revision, setRevision] = useState(0)
  const [finishingId, setFinishingId] = useState<string | null>(null)
  // "Jag betalar i banken": what to type in the bank, open over whatever comes next.
  const [payInBank, setPayInBank] = useState<PayInBankTarget | null>(null)
  // Receipts on their way onto their invoice's booking: out of every queue meanwhile, so a
  // read that lands before they arrive never opens one as the next item.
  const [following, setFollowing] = useState<ReadonlySet<string>>(() => new Set())
  // One-click bookings held for Ångra, or on their way: out of every queue until they are booked or come back.
  const [booking, setBooking] = useState<ReadonlySet<string>>(() => new Set())
  // A one-click booking refused for its date: that item opens its editor, prefilled.
  const [editorRequest, setEditorRequest] = useState<{ itemId: string; nonce: number } | null>(null)
  // A one-click booking the voucher guard questions: its warnings, and the booking to send again if the person confirms.
  const [voucherConfirm, setVoucherConfirm] = useState<{ itemId: string; body: OneClickBooking; warnings: VoucherWarning[] } | null>(null)
  const [confirmingVoucher, setConfirmingVoucher] = useState(false)
  // The newest bringBack, read by the timers and answers that outlive a render.
  const bringBackRef = useRef(bringBack)
  useEffect(() => {
    bringBackRef.current = bringBack
  }, [bringBack])

  const undoRemoval = useUndoRemoval(onRemovalUndone)

  const onDone = useCallback(
    async (item: InkorgItem, outcome: FocusOutcome) => {
      const id = item.id
      if (outcome.payInBank) setPayInBank(outcome.payInBank)
      // Taken out of the Inkorg: said in a toast whose Ångra puts it back, when it can come back.
      // One that cannot gets no toast: its confirm already said it cannot be undone.
      // A Skatteverket letter kept in the archive says so (file_letter); Ångra puts it back the same way.
      if (outcome.dropped && outcome.putBack) toast({ title: outcome.filed ? t('file_letter_done') : t('drop_done'), action: undoRemoval([id]) })
      // "Klart" first, so the stage carries it as it leaves.
      if (outcome.leaves) setFinishingId(id)
      // The receipt it came with follows it onto its booking (lib/operations/inbox-companion.ts),
      // before the list is read again: the purchase is booked once, and the receipt never asks again.
      const receiptId = outcome.leaves && !outcome.dropped && item.pairing?.role === 'invoice' ? item.pairing.receipt_item_id : null
      if (receiptId) {
        setFollowing((current) => new Set(current).add(receiptId))
        const answer = await followCompanion(id, receiptId, locale === 'en' ? 'en' : 'sv')
        if (answer.status === 'waiting') {
          // Unpaid: the receipt is not left in the inbox, it waits with the invoice for the payment.
          const title = answer.reason === 'invoice_unpaid' ? t('companion_waiting_unpaid_title') : t('companion_waiting_title')
          toast({ title, description: t(`companion_waiting_${answer.reason}`) })
        } else if (answer.status === 'failed') {
          toast({ title: t('companion_failed_title'), description: answer.message || undefined, variant: 'destructive' })
        }
      }
      await refresh()
      if (receiptId) {
        setFollowing((current) => {
          const next = new Set(current)
          next.delete(receiptId)
          return next
        })
      }
      // An item that stays is read again (its new state); one that left needs nothing more.
      if (!outcome.leaves) setRevision((r) => r + 1)
      else window.setTimeout(() => setFinishingId((f) => (f === id ? null : f)), DONE_MARK_MS)
    },
    [refresh, locale, toast, t, undoRemoval],
  )

  // One click: the item leaves at once and the next one opens; the booking waits
  // BOOK_UNDO_MS in the browser for Ångra, then goes (fetch keepalive, so a closed
  // tab still sends it), and on the way out of the page whatever still waits is sent.
  const heldBookings = useRef(new Map<string, { body: OneClickBooking; timer: number }>())
  const release = useCallback((id: string) => {
    setBooking((current) => {
      if (!current.has(id)) return current
      const next = new Set(current)
      next.delete(id)
      return next
    })
  }, [])

  // Another item's answer never closes the dialog of the one being confirmed.
  const closeVoucherConfirm = useCallback((id: string) => setVoucherConfirm((current) => (current?.itemId === id ? null : current)), [])

  const postBooking = useCallback(
    async (id: string, body: OneClickBooking & { acknowledged_warnings?: string[] }) => {
      const errorLocale = locale === 'en' ? 'en' : 'sv'
      try {
        const res = await fetch(BOOK_URL(id), {
          method: 'POST',
          keepalive: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        const json = (await res.json().catch(() => null)) as { data?: InkorgBooked; warnings?: AnswerWarning[]; error?: { code?: string; details?: { ask?: string } } } | null
        if (!res.ok || !json?.data) {
          notifySessionExpired(res)
          // Back in the queue, in focus; a date the books refuse opens its editor.
          release(id)
          // A page that keeps the person where they are (they moved on to another item) says so
          // in the toast instead, with Öppna; the warnings and the editor wait for that press.
          if (bringBackRef.current(id, false) === false) {
            closeVoucherConfirm(id)
            toast({
              title: t('booking_failed'),
              description: getErrorMessage(json, { statusCode: res.status, locale: errorLocale }),
              variant: 'destructive',
              action: (
                <ToastAction altText={t('open')} onClick={() => bringBackRef.current(id, true)}>
                  {t('open')}
                </ToastAction>
              ),
            })
            setRevision((r) => r + 1)
            return
          }
          // Lines the voucher guard questions: the warnings the refusal came
          // with are shown at once, with "Bokför ändå" for the same plan and
          // "Rätta raderna" for the editor. No toast: the dialog says it.
          const warnings = voucherWarningsOfRefusal(json)
          if (warnings) {
            setVoucherConfirm({ itemId: id, body, warnings })
            setRevision((r) => r + 1)
            return
          }
          closeVoucherConfirm(id)
          toast({ title: t('booking_failed'), description: getErrorMessage(json, { statusCode: res.status, locale: errorLocale }), variant: 'destructive' })
          const code = json?.error?.code ?? ''
          // A voucher refusal that names no warnings opens in the editor: the
          // person sees the lines and confirms or corrects them there. So
          // does a booking a block (Spärr) holds: a person books it there.
          if (
            PERIOD_REFUSALS.has(code) ||
            code === 'VOUCHER_NEEDS_CONFIRMATION' ||
            code === 'BOOKING_REVIEW_REQUIRED' ||
            (code === 'INKORG_BOOKING_NEEDS_ANSWER' && json?.error?.details?.ask === 'editor')
          ) {
            setEditorRequest({ itemId: id, nonce: Date.now() })
          }
          setRevision((r) => r + 1)
          return
        }
        closeVoucherConfirm(id)
        const booked = json.data
        if (booked.settled === false) {
          const description = getErrorMessage({ error: booked.settlement_error }, { locale: errorLocale })
          toast(outcomeToast({ title: t('booking_registered_not_settled'), description, variant: 'destructive' }, json.warnings, errorLocale))
        } else {
          // What was written: a registration the company books in its own Bokför step has no verifikat.
          const words = oneClickDoneWords(booked)
          toast(outcomeToast({ title: t(words.title, { voucher: words.voucher }), ...(words.description ? { description: t(words.description) } : {}) }, json.warnings, errorLocale))
        }
        await refresh()
        release(id)
      } catch {
        closeVoucherConfirm(id)
        toast({ title: t('booking_failed'), variant: 'destructive' })
        release(id)
      }
    },
    [closeVoucherConfirm, locale, refresh, release, t, toast],
  )

  const sendBooking = useCallback(
    async (id: string) => {
      const held = heldBookings.current.get(id)
      if (!held) return
      heldBookings.current.delete(id)
      window.clearTimeout(held.timer)
      await postBooking(id, held.body)
    },
    [postBooking],
  )

  // "Bokför ändå": the same plan again, with the codes the dialog showed. The
  // server checks again, so a new warning comes back to the same dialog.
  const confirmVoucherWarnings = useCallback(async () => {
    if (!voucherConfirm) return
    setConfirmingVoucher(true)
    try {
      await postBooking(voucherConfirm.itemId, { ...voucherConfirm.body, acknowledged_warnings: voucherConfirm.warnings.map((w) => w.code) })
    } finally {
      setConfirmingVoucher(false)
    }
  }, [postBooking, voucherConfirm])

  // "Rätta raderna": the item's editor, prefilled.
  const correctVoucherLines = useCallback(() => {
    // Not while "Bokför ändå" is on its way: its answer decides what opens.
    if (!voucherConfirm || confirmingVoucher) return
    setEditorRequest({ itemId: voucherConfirm.itemId, nonce: Date.now() })
    setVoucherConfirm(null)
  }, [voucherConfirm, confirmingVoucher])
  // The held booking's timer and the page's exit read the newest sendBooking (a new refresh).
  const sendBookingRef = useRef(sendBooking)
  useEffect(() => {
    sendBookingRef.current = sendBooking
  }, [sendBooking])

  // registersOnly: the click registers a supplier invoice the company books in its own Bokför step.
  const bookInOneClick = useCallback(
    (item: InkorgItem, body: OneClickBooking, registersOnly: boolean) => {
      const id = item.id
      if (heldBookings.current.has(id)) return
      const timer = window.setTimeout(() => void sendBookingRef.current(id), BOOK_UNDO_MS)
      heldBookings.current.set(id, { body, timer })
      setBooking((current) => new Set(current).add(id))
      toast({
        title: registersOnly ? t('registration_pending') : t('booking_pending'),
        duration: BOOK_UNDO_MS,
        action: (
          <ToastAction
            altText={t('undo')}
            onClick={() => {
              const held = heldBookings.current.get(id)
              if (!held) return
              window.clearTimeout(held.timer)
              heldBookings.current.delete(id)
              // Nothing was sent: the item is back, in focus, from the left.
              release(id)
              bringBackRef.current(id, true)
            }}
          >
            {t('undo')}
          </ToastAction>
        ),
      })
    },
    [release, t, toast],
  )

  // Leaving the page (a closed tab, another page) sends what still waits for Ångra,
  // through the ref, so a new sendBooking never flushes them early.
  useEffect(() => {
    const held = heldBookings.current
    const flush = () => {
      for (const id of [...held.keys()]) void sendBookingRef.current(id)
    }
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [])

  return {
    following,
    booking,
    revision,
    finishingId,
    setFinishingId,
    editorRequest,
    onDone,
    bookInOneClick,
    dialogs: (
      <>
        <PayInBankDialog target={payInBank} onClose={() => setPayInBank(null)} />
        <VoucherWarningsDialog
          warnings={voucherConfirm?.warnings ?? null}
          processing={confirmingVoucher}
          onCancel={correctVoucherLines}
          onConfirm={() => void confirmVoucherWarnings()}
        />
      </>
    ),
  }
}

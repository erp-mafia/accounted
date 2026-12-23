'use client'

import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { useLeavingRelease } from '@/components/connect/leaving'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import {
  bankIdReturn,
  clearBankIdReturn,
  leaveForBankId,
  takeKeptAction,
  type BankIdReturn,
  type FilingAction,
} from '@/components/reports/income-tax-bankid'
import {
  checkStatus,
  filingView,
  needsBankId,
  readOverview,
  sendReturn,
  type FilingView,
  type Overview,
  type Refusal,
  type Sent,
} from '@/components/reports/income-tax-filing'
import { FilingPanel, useSendQuestionsDialog } from '@/components/reports/income-tax-filing-parts'

const SKV_ENABLED = ENABLED_EXTENSION_IDS.has('skatteverket')

/** The year's return at Skatteverket, for the page's steps and for the send step. */
export interface YearAtSkatteverket {
  /** Null while it is read, and where the return cannot be sent from here. */
  overview: Overview | null
  view: FilingView | null
  /** Skatteverket has the return, or an underlag of it waits there. */
  atSkatteverket: boolean
  /** Whether the return can be sent from here is known. */
  settled: boolean
  /** The person has just been to BankID from this page. */
  cameBack: boolean
  sent: Sent | null
  checkFailed: Refusal | null
  /** Why the BankID login did not work, or null. */
  loginFailed: string | null
  busy: 'checking' | 'sending' | null
  /** The page holds figures that are not saved: what is sent is what is saved, so they are saved first. */
  unsaved: boolean
  send: () => void
  check: () => void
  logIn: () => void
  dialogProps: ReturnType<typeof useDestructiveConfirm>['dialogProps']
}

/**
 * The year's income tax return at Skatteverket, through the Inkomstdeklaration
 * 2-4 API: what Skatteverket has registered (read again with a button on the
 * person's own BankID connection) and the send that puts the INK2 or INK3 in
 * the company's eget utrymme with the deep link to sign it on Mina sidor. The
 * server asks before it sends a return Skatteverket already has or one with
 * warnings (lib/income-tax-send-check.ts in the extension); the dialog shows
 * what it asks. A connection that has ended is no failure to read about: the
 * person is taken to BankID, comes back here, and what they pressed goes on
 * (income-tax-bankid.ts). `overview` stays null while the API is off here (the
 * overview's 404), for a year or form it does not cover, and when it cannot be
 * read: the SRU file and its download are untouched either way.
 *
 * The page is mounted anew for another räkenskapsår (FocusedReport's key), so
 * what was sent or went wrong is about this one.
 */
export function useYearAtSkatteverket({
  periodId,
  refreshKey,
  unsaved,
  sendsReturn,
  ready,
}: {
  periodId: string
  /** The company can send the return from here (incomeTaxApiAvailable): else there is nothing to read, and the page need not wait. */
  sendsReturn: boolean
  /** Changes when the declaration's saved figures do, so what is said about the sent underlag is read again. */
  refreshKey: number
  /** The page holds figures that are not saved: leaving for BankID would lose them. */
  unsaved: boolean
  /** The page shows the return. What goes on after a login waits for it: a question the send asks needs the page's dialog. */
  ready: boolean
}): YearAtSkatteverket {
  const available = SKV_ENABLED && sendsReturn && periodId !== ''
  const questionsDialog = useSendQuestionsDialog()
  const { canWrite } = useViewerLock()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [overview, setOverview] = useState<Overview | null>(null)
  const [settled, setSettled] = useState(!available)
  const [sent, setSent] = useState<Sent | null>(null)
  const [checkFailed, setCheckFailed] = useState<Refusal | null>(null)
  const [busy, setBusy] = useState<'checking' | 'sending' | null>(null)
  const [back] = useState<BankIdReturn | null>(() => (typeof window === 'undefined' ? null : bankIdReturn(window.location.search)))
  const [loginFailed, setLoginFailed] = useState(back?.error ?? null)
  const [leaving, setLeaving] = useState(false)
  // What the person pressed on this page, for the login button to go on with:
  // nothing until they press, so a login alone never sends.
  const lastAction = useRef<FilingAction | null>(null)
  const newestRead = useRef(0)
  // A send or a check outlives the render that started it, and figures can be
  // typed while it waits: whether to leave for BankID is asked of the newest.
  const unsavedNow = useRef(unsaved)
  useEffect(() => {
    unsavedNow.current = unsaved
  }, [unsaved])

  /** Read the year again; false when no answer came, and what is on screen stays. */
  const readAgain = useCallback((): Promise<boolean> => {
    const turn = ++newestRead.current
    return readOverview(periodId).then((read) => {
      // A read that a later one overtook says less.
      if (read && turn === newestRead.current) setOverview(read)
      return read !== null
    })
  }, [periodId])

  useEffect(() => {
    if (!available) return
    void readAgain().then(() => setSettled(true))
  }, [available, readAgain, refreshKey])

  /** Take the person to BankID when that is all the refusal asks for; false when they stay. */
  const goToBankId = (action: FilingAction, refusal: Refusal, afterLogin: boolean): boolean => {
    // Straight back from a login that did not help, going again would be a loop.
    if (afterLogin || unsavedNow.current || !needsBankId(refusal)) return false
    leaveForBankId(periodId, action)
    setLeaving(true)
    return true
  }

  const check = async (afterLogin = false) => {
    lastAction.current = 'check'
    setBusy('checking')
    setCheckFailed(null)
    setLoginFailed(null)
    // The status is kept on the server, and says whether the saved underlag
    // still waits for its signature: the year is read again as a whole.
    const failed = await checkStatus(periodId)
    // The button keeps turning while the browser leaves the page.
    if (failed && goToBankId('check', failed, afterLogin)) return
    const read = await readAgain()
    setCheckFailed(failed ?? (read ? null : {}))
    setBusy(null)
  }

  const send = async (afterLogin = false) => {
    if (!overview) return
    lastAction.current = 'send'
    setBusy('sending')
    // A refusal is being tried again. An underlag that was saved, or sent
    // without an answer, is still there should the person cancel this one.
    setSent((last) => (last?.outcome.kind === 'refused' ? null : last))
    setCheckFailed(null)
    setLoginFailed(null)
    const before = overview.upload.latest
    const outcome = await sendReturn(periodId, (questions) => confirm(questionsDialog(questions, overview.form)))
    if (outcome.kind === 'refused' && goToBankId('send', outcome.refusal, afterLogin)) return
    if (outcome.kind !== 'cancelled') setSent({ outcome, before })
    // The attempt is kept on the server, and the status may have been read
    // before the person was asked.
    await readAgain()
    setBusy(null)
  }

  // Back from BankID: what was pressed before it goes on, once the year is read
  // and the page shows the return (`ready`).
  const goOn = useEffectEvent(() => {
    const action = takeKeptAction(periodId)
    if (back) clearBankIdReturn()
    if (action) lastAction.current = action
    if (!back?.connected || !canWrite || action === null) return
    // Figures typed since the page opened are not in what would go: the person
    // saves and sends again. A status check goes on; it sends nothing.
    if (action === 'send' && unsavedNow.current) return
    void (action === 'send' ? send(true) : check(true))
  })
  const isRead = overview !== null
  useEffect(() => {
    if (isRead && ready) goOn()
  }, [isRead, ready])

  // The button keeps turning while the browser leaves for BankID. A page that
  // is still here (the back button, the tab shown again, a visit that never
  // came) gets it back.
  useLeavingRelease(leaving, () => {
    setLeaving(false)
    setBusy(null)
  })

  const view = overview && filingView(overview, sent)
  return {
    overview,
    view,
    atSkatteverket: view !== null && (view.received !== null || view.saved !== null),
    settled,
    cameBack: back !== null,
    sent,
    checkFailed,
    loginFailed,
    busy,
    unsaved,
    send: () => void send(),
    check: () => void check(),
    logIn: () => leaveForBankId(periodId, lastAction.current),
    dialogProps,
  }
}

/** The send step's part about Skatteverket (useYearAtSkatteverket); nothing where the return cannot be sent from here. */
export function IncomeTaxSkatteverketStatus({
  year,
  otherWay,
  unsavedHint,
}: {
  year: YearAtSkatteverket
  /** The button for filing without this step (the SRU files, the PDF), beside the one that sends. */
  otherWay?: ReactNode
  /** Where the figures that are not saved are. */
  unsavedHint?: ReactNode
}) {
  const { canWrite, lockedTitle } = useViewerLock()
  if (!year.overview) return null
  return (
    <>
      <FilingPanel
        overview={year.overview}
        sent={year.sent}
        checkFailed={year.checkFailed}
        loginFailed={year.loginFailed}
        busy={year.busy}
        unsaved={year.unsaved}
        locked={!canWrite}
        lockedTitle={lockedTitle}
        onSend={year.send}
        onCheck={year.check}
        onLogIn={year.logIn}
        otherWay={otherWay}
        unsavedHint={unsavedHint}
      />
      <DestructiveConfirmDialog {...year.dialogProps} />
    </>
  )
}

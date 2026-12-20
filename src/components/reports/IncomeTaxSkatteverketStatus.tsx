'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { checkStatus, readOverview, sendReturn, type Overview, type Refusal, type Sent } from '@/components/reports/income-tax-filing'
import { FilingPanel, useSendQuestionsDialog } from '@/components/reports/income-tax-filing-parts'

const SKV_ENABLED = ENABLED_EXTENSION_IDS.has('skatteverket')

interface Props {
  periodId: string
  /** Changes when the declaration's saved figures do, so what is said about the sent underlag is read again. */
  refreshKey?: number
  /** The page holds figures that are not saved: what is sent is what is saved, so they are saved first. */
  unsaved?: boolean
}

/**
 * The year's income tax return at Skatteverket, through the Inkomstdeklaration
 * 2-4 API: what Skatteverket has registered (read again with a button on the
 * person's own BankID connection) and the send step that puts the INK2 or
 * INK3 in the company's eget utrymme with the deep link to sign it on
 * Mina sidor. The server asks before it sends a return Skatteverket already
 * has or one with warnings (lib/income-tax-send-check.ts in the extension);
 * the dialog here shows what it asks. Renders nothing while the API is off
 * here (the overview's 404), for a year or form it does not cover, and when
 * the overview cannot be read: the SRU file and its download are untouched
 * either way.
 */
export function IncomeTaxSkatteverketStatus(props: Props) {
  // Another year starts afresh: what was sent or went wrong is about this one.
  return SKV_ENABLED && props.periodId ? <YearAtSkatteverket key={props.periodId} {...props} /> : null
}

function YearAtSkatteverket({ periodId, refreshKey = 0, unsaved = false }: Props) {
  const questionsDialog = useSendQuestionsDialog()
  const { canWrite, lockedTitle } = useViewerLock()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [overview, setOverview] = useState<Overview | null>(null)
  const [sent, setSent] = useState<Sent | null>(null)
  const [checkFailed, setCheckFailed] = useState<Refusal | null>(null)
  const [busy, setBusy] = useState<'checking' | 'sending' | null>(null)
  const newestRead = useRef(0)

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
    void readAgain()
  }, [readAgain, refreshKey])

  if (!overview) return null

  const check = async () => {
    setBusy('checking')
    setCheckFailed(null)
    // The status is kept on the server, and says whether the saved underlag
    // still waits for its signature: the year is read again as a whole.
    const failed = await checkStatus(periodId)
    const read = await readAgain()
    setCheckFailed(failed ?? (read ? null : {}))
    setBusy(null)
  }

  const send = async () => {
    setBusy('sending')
    // A refusal is being tried again. An underlag that was saved, or sent
    // without an answer, is still there should the person cancel this one.
    setSent((last) => (last?.outcome.kind === 'refused' ? null : last))
    setCheckFailed(null)
    const before = overview.upload.latest
    const outcome = await sendReturn(periodId, (questions) => confirm(questionsDialog(questions, overview.form)))
    if (outcome.kind !== 'cancelled') setSent({ outcome, before })
    // The attempt is kept on the server, and the status may have been read
    // before the person was asked.
    await readAgain()
    setBusy(null)
  }

  return (
    <>
      <FilingPanel
        overview={overview}
        sent={sent}
        checkFailed={checkFailed}
        busy={busy}
        unsaved={unsaved}
        locked={!canWrite}
        lockedTitle={lockedTitle}
        onSend={send}
        onCheck={check}
      />
      <DestructiveConfirmDialog {...dialogProps} />
    </>
  )
}

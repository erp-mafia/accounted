import { useEffect, useEffectEvent } from 'react'

/**
 * What every page that signs with BankID in a dialog shares (the document
 * signing page, a proposal's BankID link): how the person opens BankID, the
 * copy per hint code, and the poll that drives the signing.
 */

/** How the person opens BankID: the animated QR on another device, or the BankID app on this one. */
export type BankIdMethod = 'qr' | 'same_device'

/** A started signing: what the QR and the same-device button need. */
export interface BankIdSession {
  autoStartToken: string
  qrStartToken: string
  qrStartSecret: string
}

/** How often a page asks where the BankID signing stands: the animated QR changes every second. */
export const BANKID_POLL_MS = 1000
/** Missed polls in a row (network, a 5xx, a rate limit) before a page gives up on the signing. */
export const BANKID_MAX_POLL_MISSES = 8

/** The signing_page copy per BankID hint code of a failed signing. */
export function failedHintKey(hint: string | null): string | null {
  switch (hint) {
    case 'userCancel':
      return 'hint_failed_user_cancel'
    case 'expiredTransaction':
      return 'hint_failed_expired'
    case 'startFailed':
      return 'hint_failed_start'
    case 'certificateErr':
      return 'hint_failed_certificate'
    case 'cancelled':
      return 'hint_failed_cancelled'
    default:
      return null
  }
}

/** The signing_page copy per BankID hint code while the signing runs. */
export function pendingHintKey(hint: string | null, method: BankIdMethod): string {
  switch (hint) {
    case 'userSign':
      return 'hint_user_sign'
    case 'started':
      return 'hint_started'
    case 'userCallConfirm':
    case 'userMrtd':
      return 'hint_follow_app'
    default:
      return method === 'qr' ? 'hint_scan_qr' : 'hint_open_app'
  }
}

/**
 * Poll a BankID signing while `active`: one request at a time (the next is
 * scheduled when the previous answered, BANKID_POLL_MS apart), aborted on
 * unmount or once `active` turns false. `onAnswer` handles an answer and
 * `onError` a refused or missed poll, given how many missed in a row; each
 * says whether to poll on.
 */
export function useBankIdPoll<A>(
  active: boolean,
  poll: (signal: AbortSignal) => Promise<A>,
  onAnswer: (answer: A) => boolean,
  onError: (error: unknown, misses: number) => boolean,
): void {
  const pollOnce = useEffectEvent(poll)
  const answered = useEffectEvent(onAnswer)
  const failed = useEffectEvent(onError)
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    let misses = 0
    const tick = async () => {
      let again: boolean
      try {
        const answer = await pollOnce(controller.signal)
        if (stopped) return
        misses = 0
        again = answered(answer)
      } catch (error) {
        if (stopped) return
        misses += 1
        again = failed(error, misses)
      }
      if (again && !stopped) timer = setTimeout(tick, BANKID_POLL_MS)
    }
    timer = setTimeout(tick, BANKID_POLL_MS)
    return () => {
      stopped = true
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, [active])
}

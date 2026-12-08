/**
 * The browser side of a proposal's BankID link (/godkann/<token>, lib/
 * pending-operations/bankid-link): read the page, start a BankID signing of
 * the decision, poll it, stop it. The token is the credential, so it travels
 * in the path and never in a header or a log line. Every failure is thrown as
 * a SigningClientError carrying the canonical envelope, so the page maps it
 * with getErrorMessage and branches on `code`, as the signing page does.
 */
import type { BankIdLinkPollAnswer, StartedBankIdDecision } from '@/lib/pending-operations/bankid-link/decide'
import type { BankIdLinkDecision } from '@/lib/pending-operations/bankid-link/links'
import type { BankIdLinkPageData } from '@/lib/pending-operations/bankid-link/subject'
import { send } from '@/components/signing/signing-client'

export interface BankIdLinkClient {
  describe(): Promise<BankIdLinkPageData>
  start(decision: BankIdLinkDecision): Promise<StartedBankIdDecision>
  poll(signal?: AbortSignal): Promise<BankIdLinkPollAnswer>
  /** Stop the signing that started at `startedAt` (the start's started_at); a newer one runs on. */
  cancel(startedAt: string): Promise<void>
}

export function createBankIdLinkClient(token: string): BankIdLinkClient {
  const base = `/api/godkann/${encodeURIComponent(token)}`
  return {
    describe: () => send<BankIdLinkPageData>(base),
    start: (decision) => send<StartedBankIdDecision>(`${base}/start`, { method: 'POST', body: JSON.stringify({ decision }) }),
    poll: (signal) => send<BankIdLinkPollAnswer>(`${base}/poll`, { method: 'POST', signal }),
    cancel: async (startedAt) => {
      await send<{ cancelled: true }>(`${base}/cancel`, { method: 'POST', body: JSON.stringify({ started_at: startedAt }) })
    },
  }
}

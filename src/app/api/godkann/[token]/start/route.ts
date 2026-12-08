import { respondStart, withBankIdLinkToken } from '@/lib/pending-operations/bankid-link/route'

/**
 * POST /api/godkann/:token/start: start a BankID signing of the decision
 * ({ decision: 'approve' | 'reject' }); a running one is cancelled first.
 * Answers the QR and same-device tokens. Nothing is decided until the
 * signature is in and belongs to someone who may approve the proposal.
 */
export const POST = withBankIdLinkToken('bankid_link.start', {}, respondStart)

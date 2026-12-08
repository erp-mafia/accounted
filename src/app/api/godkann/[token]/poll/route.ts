import { respondPoll, withBankIdLinkToken } from '@/lib/pending-operations/bankid-link/route'

/**
 * POST /api/godkann/:token/poll: where the BankID signing stands. The poll
 * that sees it complete decides the proposal as the person whose BankID it
 * was, when they may approve it in Accounted (lib/pending-operations/bankid-link/decide.ts).
 */
export const POST = withBankIdLinkToken('bankid_link.poll', { limiter: 'poll' }, respondPoll)

import { respondCancel, withBankIdLinkToken } from '@/lib/pending-operations/bankid-link/route'

/** POST /api/godkann/:token/cancel: stop the BankID signing in progress; a new one can be started. */
export const POST = withBankIdLinkToken('bankid_link.cancel', {}, respondCancel)

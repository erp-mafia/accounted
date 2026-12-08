import { respondDescribe, withBankIdLinkToken } from '@/lib/pending-operations/bankid-link/route'

/**
 * GET /api/godkann/:token: what the BankID link's page shows (the company,
 * the supplier, the invoice and both accounts in full, who proposed it, and
 * where the decision stands). The link is the authentication; no addresses,
 * no personnummer.
 */
export const GET = withBankIdLinkToken('bankid_link.describe', {}, respondDescribe)

/**
 * GET /api/v1/companies/{companyId}/inbox-items/inbound-mail: the mails the
 * company's inbox addresses received and what became of each, the rows of
 * the Inkorg's Inkomna mejl panel (operation inbox-items.list-inbound-mail).
 *
 * Contract, docs and rules live in src/lib/operations/inbox-inbound-mail.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { inboxItemsListInboundMail } from '@/lib/operations/inbox-inbound-mail'

export const GET = v1OperationHandler(inboxItemsListInboundMail)

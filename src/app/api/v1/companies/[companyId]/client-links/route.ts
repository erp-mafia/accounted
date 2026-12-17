/**
 * POST /api/v1/companies/{companyId}/client-links: send the client company's
 * representative one link (/anslut/<token>) that connects the company without
 * an Accounted account: BankID once, the firm's PEP question, then the bank,
 * Skatteverket and Kivra (operation client-links.send). For a member of the
 * firm's team that writes for the client. ?dry_run=true answers the steps and
 * makes no link.
 *
 * Contract, docs and rules live in src/lib/operations/client-links.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { clientLinksSend } from '@/lib/operations/client-links'

export const POST = v1OperationHandler(clientLinksSend)

/**
 * POST /api/v1/companies/{companyId}/documents/{id}/strike: the document is
 * on the wrong posted verifikat. Its link there is struck with who, when and
 * why, and the verifikat named gets a byte-identical copy (operation
 * documents.strike-link). Staged only: `?stage=true` proposes it, a person
 * approves it in the app, and without it the write answers STAGE_REQUIRED
 * (WEB_ONLY_APPROVAL_TYPES in lib/pending-operations/risk-tiers.ts).
 *
 * Contract, docs and rules live in src/lib/operations/documents.ts.
 */
import { v1OperationHandler } from '@/lib/operations/v1'
import { documentsStrikeLink } from '@/lib/operations/documents'

export const POST = v1OperationHandler(documentsStrikeLink)

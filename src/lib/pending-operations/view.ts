/**
 * A pending operation as the v1 REST API shows it: one shape for the list,
 * the detail, the approve and reject answers and a staged write's 202, so a
 * flow built outside Accounted reads every answer the same way.
 *
 * `params` (the raw staged input: invoice lines, supplier details, voucher
 * descriptions) is left out, as the MCP list leaves it out (GDPR Art.
 * 5(1)(c)): `preview` is the approver's summary, and the entity endpoints
 * read the full record. What a payroll proposal holds follows the caller's
 * scopes (./readable-proposal.ts), so every door says who asks.
 *
 * `task_state` is the status in the agent task vocabulary (./task-state.ts);
 * `status` stays beside it unchanged.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { operationNumberOf } from './operation-number'
import { readWithOperationNumber } from './operation-number-read'
import { proposalAsReadBy, type KeyScopes } from './readable-proposal'
import { pendingOperationTaskState, PENDING_OPERATION_TASK_STATES } from './task-state'

export const PENDING_OPERATION_STATUSES = ['pending', 'committing', 'committed', 'rejected', 'failed_partial', 'unknown'] as const

/** The columns the view reads; never `params`. */
export const PENDING_OPERATION_VIEW_COLUMNS =
  'id, company_id, operation_number, batch_id, operation_type, title, title_i18n, preview_data, status, risk_level, actor_type, actor_id, actor_label, agent_reason, rejection_category, rejection_reason, result_data, created_at, resolved_at'

/** The same, without operation_number: the read while that column is not there yet. */
export const PENDING_OPERATION_VIEW_COLUMNS_WITHOUT_OPERATION_NUMBER =
  'id, company_id, batch_id, operation_type, title, title_i18n, preview_data, status, risk_level, actor_type, actor_id, actor_label, agent_reason, rejection_category, rejection_reason, result_data, created_at, resolved_at'

function selectViewColumns(supabase: SupabaseClient) {
  return supabase
    .from('pending_operations')
    .select(
      'id, company_id, operation_number, batch_id, operation_type, title, title_i18n, preview_data, status, risk_level, actor_type, actor_id, actor_label, agent_reason, rejection_category, rejection_reason, result_data, created_at, resolved_at',
    )
}

/**
 * The pending_operations read every v1 door starts from, with the column
 * list spelled as a literal so the schema guard (tests/schema) can check each
 * column: a select built from a constant counts as unresolvable. Must stay
 * equal to PENDING_OPERATION_VIEW_COLUMNS (pinned by view-select.test.ts), or
 * to the list without operation_number for `{ withOperationNumber: false }`.
 */
export function selectPendingOperationView(
  supabase: SupabaseClient,
  options: { withOperationNumber?: boolean } = {},
): ReturnType<typeof selectViewColumns> {
  if (options.withOperationNumber !== false) return selectViewColumns(supabase)
  return supabase
    .from('pending_operations')
    .select(
      'id, company_id, batch_id, operation_type, title, title_i18n, preview_data, status, risk_level, actor_type, actor_id, actor_label, agent_reason, rejection_category, rejection_reason, result_data, created_at, resolved_at',
    ) as unknown as ReturnType<typeof selectViewColumns>
}

/**
 * Run a view read, and once more without operation_number while that column
 * is not there yet (./operation-number-read.ts). `run` builds the whole
 * query. The retry drops the newest column only: agent_reason
 * (20261028210000) has been in every database since its own window closed.
 */
export function readPendingOperationView<T extends { error: { code?: string } | null }>(
  run: (options: { withOperationNumber: boolean }) => PromiseLike<T>,
): Promise<T> {
  return readWithOperationNumber((withOperationNumber) => run({ withOperationNumber }))
}

export interface PendingOperationViewRow {
  id: string
  company_id: string
  /** Absent on a row read before the column exists, null on a proposal decided before it. */
  operation_number?: number | null
  batch_id?: string | null
  operation_type: string
  title: string
  /** The title's message (./staged-title.ts): which of its words are fixed. */
  title_i18n?: unknown
  preview_data: Record<string, unknown> | null
  status: string
  risk_level: string
  actor_type: string
  actor_id: string | null
  actor_label: string | null
  /** Absent on a row read before the column exists. */
  agent_reason?: string | null
  rejection_category: string | null
  rejection_reason: string | null
  result_data: Record<string, unknown> | null
  created_at: string
  resolved_at: string | null
}

export const PendingOperationView = z.object({
  pending_operation_id: z.string().uuid(),
  company_id: z.string().uuid(),
  operation_number: z
    .number()
    .int()
    .nullable()
    .describe(
      'The number of the proposal in its company: counts up in the order proposals are staged, set when it is staged and never changed. What a person sees in Accounted as "Förslag 128", so it is the way to name a proposal to a person; requests still take pending_operation_id. null on a proposal decided before numbers were introduced.',
    ),
  operation_type: z.string().describe('What approving it does, e.g. create_invoice, categorize_transaction, create_supplier_invoice_from_inbox.'),
  title: z
    .string()
    .describe(
      'The one line the approver sees, in Swedish. Of a payroll proposal (a type staged with payroll:write, e.g. set_run_salary) a key without payroll:read gets the fixed words only: "Sätt månadens lön: …".',
    ),
  status: z
    .enum(PENDING_OPERATION_STATUSES)
    .describe(
      'pending: waiting for a decision. committing: an approval is running it. committed: done. rejected: not done (a person said no, it expired, it was handled another way, or the commit refused it). failed_partial: the commit failed after posting something; result.posted_ids names it. unknown: the commit was interrupted and its effects could not be verified; it is never replayed.',
    ),
  task_state: z
    .enum(PENDING_OPERATION_TASK_STATES)
    .describe(
      'The status in the MCP Tasks / A2A vocabulary: working (pending, committing), completed (committed), failed (the approved commit did not go through: failed_partial, or rejected by the commit), cancelled (rejected by a person, expired or superseded). completed, failed and cancelled never change again.',
    ),
  risk_level: z.enum(['low', 'medium', 'high']).describe('high needs confirmed=true on approve.'),
  preview: z
    .record(z.string(), z.unknown())
    .describe(
      'What approving it will do, as the approver sees it. Of a payroll proposal a key without payroll:read gets { withheld }, one line that names the scope, here and in result; agent_reason and rejection_reason are then null. A proposal about an employment agreement is told the same way. Of submit_agi, which files an arbetsgivardeklaration, only this is withheld. An approval of a bank payment to an employee keeps it, without who is paid; its two reasons are null.',
    ),
  result: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe(
      'The outcome once resolved: the committed ids, which depend on operation_type (POST /pending-operations/{id}/approve names them), or why it was not done. null while pending. A committed one, read with GET, names who approved it in approver: actor_type user (a person in Accounted) or the credential that approved it (api_key, mcp_oauth, service_account, with actor_label), and user_id, the person who approved or the one the credential acted for.',
    ),
  agent_reason: z
    .string()
    .nullable()
    .describe(
      'Why the stager proposes it, as given when staging (`reason`, at most 500 characters): shown to the approver and kept with the decision. null when none was given.',
    ),
  rejection_category: z.string().nullable(),
  rejection_reason: z.string().nullable(),
  actor_type: z.string().describe('Who staged it: api_key, mcp_oauth, service_account, user, agent_chat, cron, or system (a suggestion).'),
  actor_id: z.string().nullable(),
  actor_label: z.string().nullable(),
  batch_id: z.string().uuid().nullable(),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
  links: z.object({
    self: z.string(),
    approve: z.string(),
    reject: z.string(),
  }),
})

export type PendingOperationViewOut = z.infer<typeof PendingOperationView>

export function pendingOperationPath(companyId: string, id: string): string {
  return `/api/v1/companies/${companyId}/pending-operations/${id}`
}

/** One proposal as the caller may read it: `keyScopes` are the asking key's. */
export function toPendingOperationView(stored: PendingOperationViewRow, keyScopes: KeyScopes): PendingOperationViewOut {
  const row = proposalAsReadBy(keyScopes, stored)
  const self = pendingOperationPath(row.company_id, row.id)
  return {
    pending_operation_id: row.id,
    company_id: row.company_id,
    operation_number: operationNumberOf(row),
    operation_type: row.operation_type,
    title: row.title,
    status: row.status as PendingOperationViewOut['status'],
    task_state: pendingOperationTaskState(stored),
    risk_level: row.risk_level as PendingOperationViewOut['risk_level'],
    preview: row.preview_data ?? {},
    result: row.result_data ?? null,
    agent_reason: row.agent_reason ?? null,
    rejection_category: row.rejection_category ?? null,
    rejection_reason: row.rejection_reason ?? null,
    actor_type: row.actor_type,
    actor_id: row.actor_id ?? null,
    actor_label: row.actor_label ?? null,
    batch_id: row.batch_id ?? null,
    created_at: row.created_at,
    resolved_at: row.resolved_at ?? null,
    links: { self, approve: `${self}/approve`, reject: `${self}/reject` },
  }
}

const EXAMPLE_ID = '9a44c0de-1f2b-4c3d-8e4f-5a6b7c8d9e0f'
const EXAMPLE_COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EXAMPLE_SELF = pendingOperationPath(EXAMPLE_COMPANY, EXAMPLE_ID)

/** The worked example the v1 endpoints document (OpenAPI, the accounted-api skill). */
export const PENDING_OPERATION_VIEW_EXAMPLE: PendingOperationViewOut = {
  pending_operation_id: EXAMPLE_ID,
  company_id: EXAMPLE_COMPANY,
  operation_number: 128,
  operation_type: 'create_supplier',
  title: 'Skapa leverantör Clas Ohlson AB',
  status: 'pending',
  task_state: 'working',
  risk_level: 'medium',
  preview: { name: 'Clas Ohlson AB', supplier_type: 'swedish_business' },
  result: null,
  agent_reason: 'Clas Ohlson AB is on three supplier invoices in the inbox and is not in the supplier register yet.',
  rejection_category: null,
  rejection_reason: null,
  actor_type: 'api_key',
  actor_id: 'b1f04c2e-7d3a-4e5b-9c6d-0e1f2a3b4c5d',
  actor_label: 'Attestflöde',
  batch_id: null,
  created_at: '2026-10-15T09:12:00.000Z',
  resolved_at: null,
  links: { self: EXAMPLE_SELF, approve: `${EXAMPLE_SELF}/approve`, reject: `${EXAMPLE_SELF}/reject` },
}

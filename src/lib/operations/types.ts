/**
 * An operation is one thing a user can do to their books (create a
 * dimension, register a supplier invoice, lock a period), defined ONCE and
 * served through every machine door:
 *
 *   - v1 REST: `v1OperationHandler(op)` in lib/operations/v1.ts, which also
 *     registers the endpoint so it appears in /api/v1/openapi.json;
 *   - MCP: `createOperationTools()` in the MCP extension turns every
 *     operation with an `mcp` binding into a tool (reads run directly,
 *     writes stage a pending operation that a human approves);
 *   - the staged-operation commit path: `commitPendingOperation` runs the
 *     same `run()` for an approved pending operation of `mcp.stage.pendingType`.
 *
 * The dashboard's session routes call the same service functions the
 * operation wraps, so the UI and the API cannot drift apart.
 *
 * Why this exists: before it, each capability was written three or four
 * times (a dashboard route, a v1 route, an MCP tool with a hand-written JSON
 * schema, a commit executor), and the copies drifted: fields validated and
 * then dropped, guards present on one door only, a 1000-row cap fixed in one
 * copy of a list and not the other. The request contract, the rules and the
 * outcome now live in one place and the doors only translate envelopes.
 *
 * Authorization: every door establishes that the caller is a non-viewer
 * member of the company, and nothing more. v1 and MCP run on a service-role
 * client where RLS does not apply, so an operation whose writes the
 * dashboard reserves for owners and admins must call requireCompanyAdmin
 * (./access.ts) in its service, on a dry run too.
 *
 * Deliberately NOT here: anything the scope catalogue, the risk tiers and
 * the approval vocabulary hold. Those are client-imported data tables, so
 * they stay tables, and operation-contract.test.ts checks that every
 * operation is present in them with the same scope and risk.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import type { ApiKeyScope } from '@/lib/auth/api-keys'
import type { StructuredErrorRemediation } from '@/lib/errors/structured-errors'
import type { Logger } from '@/lib/logger'
import type { StagedTitle } from '@/lib/pending-operations/staged-title'
import type { PendingOperationType } from '@/types'

export type OperationHttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
export type OperationRisk = 'low' | 'medium' | 'high'

/** Who is acting and for which company. Every door builds one. */
export interface OperationContext {
  supabase: SupabaseClient
  companyId: string
  userId: string
  log: Logger
  /**
   * Set only by the staged-operation commit path: this run is the approval
   * of that pending operation, not a direct call through a door.
   */
  pendingOperationId?: string
  /**
   * Set only by the doors that stage (the MCP tool, v1 `?stage=true`), on
   * the dry run whose preview a person approves: an operation may then
   * preview what only the approval does, such as adding a standard BAS
   * account to the chart (lib/bookkeeping/accounts-on-approval.ts).
   */
  forApproval?: true
  /**
   * Set only by the staged-operation commit path, from a person's single
   * approval in the app: the refusal codes they read and confirmed when the
   * first approval asked (the commit route's acknowledged_warnings). No other
   * door sets it, so an operation reads a person's answer from here, never
   * from its input.
   */
  acknowledgedWarnings?: readonly string[]
  /**
   * Set to 'mcp' by the MCP door of a direct write (OperationMcpBinding.direct),
   * for an operation that records who wrote a row (a forecast row's source);
   * undefined on every other door.
   */
  door?: 'mcp'
  /**
   * The API key a v1 request came with (ApiV1Context.apiKeyId), set by the v1
   * door only: for an operation that charges a per-key budget the MCP door
   * charges by the same key (the register lookup's daily cap), so one key
   * has one cap whichever door it calls.
   */
  apiKeyId?: string
  /**
   * The calling key's scopes, set by the v1 door (ApiV1Context.scopes) and by
   * the MCP door for a tool the dispatcher hands them to (KEY_SCOPE_TOOLS):
   * for an operation whose input decides that a further scope is needed
   * (webshop-orders.create-invoice creates a customer card only for a key
   * that may create customers), which must treat undefined as not granted.
   * What an answer or a preview shows of pay is the other way round
   * (readsPayroll): the app and its chat bring no key, and run as the
   * signed-in member. An operation that cuts its answer by them is therefore
   * listed in KEY_SCOPE_TOOLS, or a key over MCP reads it as a person would.
   */
  keyScopes?: readonly ApiKeyScope[]
  /**
   * The companies a limited key reaches, set by the v1 and MCP doors; null or
   * undefined for one that reaches every company its user does. For an
   * operation on one company that answers about others too (byra-invoicing: the
   * firm's own company, and what each of its clients pays), which a key
   * limited to some of them must not read.
   */
  keyCompanies?: readonly string[] | null
}

/** A non-blocking note about a write that went through, in both languages. */
export interface OperationWarning {
  code: string
  message_sv: string
  message_en: string
  /** What the note is about, as data: v1 answers it as the warning's own `details`. */
  details?: Record<string, unknown>
}

/**
 * What `run()` answers. A dry run answers `preview` and writes nothing. A
 * failure carries a code from lib/errors/structured-errors.ts; `messageSv`
 * overrides the registry sentence when the failure names something specific
 * (a DB guard's message that names the dimension), and `error` hands a
 * BookkeepingError to the door verbatim. A failure that keeps a published
 * code but speaks another registry entry's answer (a document on a locked
 * year: PERIOD_LOCKED with DOC_UPLOAD_PERIOD_LOCKED's) brings `messageEn`
 * and `remediation` too. The v1 and dashboard doors answer all three in the
 * envelope, and a thrown failure (MCP) carries all three; an approved staged
 * operation keeps the Swedish as its error and the other two in its result
 * data.
 */
export type OperationOutcome<O> =
  | { ok: true; dryRun: true; preview: Record<string, unknown> }
  | { ok: true; dryRun?: false; data: O; created?: boolean; warnings?: OperationWarning[] }
  | {
      ok: false
      code: string
      details?: Record<string, unknown>
      messageSv?: string
      /** The English of `messageSv`: only read together with it, so the pair never drifts apart. */
      messageEn?: string
      /** Replaces the registry's next step for `code`. */
      remediation?: StructuredErrorRemediation
      error?: unknown
      /**
       * Set when the operation already made an irreversible change before
       * this failure (e.g. one of several inline rättelser committed): the
       * staged-operation commit path lands the op in 'failed_partial' with
       * these ids instead of 'rejected' (issue #842).
       */
      partialPostedIds?: Record<string, string>
      /**
       * The refusal is the approver's, not the proposal's: it came before any
       * write, and only another approver can answer it (a person's
       * confirmation in the app). The staged-operation commit path then puts
       * the proposal back to 'pending' for that approver instead of using it
       * up. Read by that path only.
       */
      returnToPending?: boolean
    }

export interface OperationDocs {
  /** One sentence; the first line of the OpenAPI description. */
  summary: string
  /** Longer prose; also the MCP tool description when `mcp.description` is absent. */
  description: string
  /** When an agent should reach for this operation. */
  useWhen: string
  /** What looks similar but is not this. */
  doNotUseFor: string
  pitfalls: string[]
  example: { request?: Record<string, unknown>; response: Record<string, unknown> }
}

export interface OperationHttpBinding {
  method: OperationHttpMethod
  /** v1 path pattern, e.g. '/api/v1/companies/:companyId/dimensions/:id'. */
  path: string
  /**
   * Path segment → input field, e.g. `{ id: 'dimension_id' }`. The segment
   * value is merged into the input before validation, so the input schema
   * (and the MCP tool, which has no path) names the id explicitly.
   */
  pathParams?: Record<string, string>
  /** Writes require an Idempotency-Key header. Defaults to true for writes. */
  requireIdempotencyKey?: boolean
  /**
   * With requireIdempotencyKey false: the same request sent again cannot
   * write twice (an upsert on the rows' own key), so the endpoint is still
   * published as idempotent. Left out for a keyless write whose repeat
   * repeats a side effect outside the books. The reason is held in
   * lib/api/v1/__tests__/v1-write-idempotency.test.ts.
   */
  idempotentWithoutKey?: boolean
  /**
   * What a write answers, or whether it is refused, follows the key's scopes
   * (keyScopes below): a stored answer is replayed only to a key with the
   * same ones (lib/api/v1/with-api-v1.ts, which says when it may be set).
   */
  replaysToSameScopes?: boolean
}

export interface OperationMcpBinding {
  /** Canonical tool name (gnubok_*); the accounted_* alias is derived. */
  name: string
  /** Title Case noun phrase for directory listings. */
  title: string
  /**
   * Tool description, at most 280 characters for staged writes. Defaults to
   * docs.description. Say "Stage" for writes: nothing reaches the books
   * until a human approves.
   */
  description?: string
  /**
   * 'search' (the default) keeps the tool out of tools/list: it is reachable
   * through gnubok_search_tools and the call_tool / stage_tool bridges at no
   * cost to the tools/list budget. 'default' lists it.
   */
  visibility?: 'default' | 'search'
  /** Lowercase matcher synonyms (Swedish domain terms). Never serialized. */
  keywords?: string[]
  /**
   * MCP annotation hints for a write: `destructive` asks the client to
   * confirm before calling, `idempotent` tells it a retry with the same
   * input is safe. Both default to false.
   */
  hints?: { destructive?: boolean; idempotent?: boolean }
  /**
   * A write that is not bookkeeping and so commits on the call, like its v1
   * endpoint, instead of staging: the tool replays `idempotency_key`
   * (withRetryKey) and answers the operation's output. Only for a scope in
   * DIRECT_WRITE_SCOPES (lib/auth/scope-catalog.ts), today forecast:write
   * (the liquidity forecast's rows, decision 2026-10-28) and tasks:write (the
   * accounting firm's recurring tasks, #4166); exclusive with
   * `stage`. operation-contract.test.ts holds both.
   */
  direct?: true
  /**
   * Present on writes: the tool stages a pending operation of this type and
   * the approval path runs `run()` with the staged input. The type must be in
   * PendingOperationType, OPERATION_RISK_TIERS, the approval vocabulary and
   * the pending_operations CHECK (operation-contract.test.ts and the pg
   * audit check all four).
   */
  stage?: {
    pendingType: PendingOperationType
    /**
     * The one-line title the approver sees, written in Swedish with the
     * stagedTitle tag so the queue can say it in the approver's language
     * (lib/pending-operations/staged-title.ts). `preview` is the dry run's
     * preview the operation is staged with, for a title that names what the
     * input only points at (the invoice number behind an id).
     */
    title: (input: Record<string, unknown>, preview?: Record<string, unknown>) => StagedTitle
    /**
     * For a pending type that existed before its operation did: rewrites
     * params staged in the old shape into the operation's input, so a row
     * staged before the switch still commits. Runs before validation.
     * Removal rule: delete an upgrade 30 days after
     * the switch reached production, once no pending row of the type is
     * older than the switch; an older row is then rejected as
     * VALIDATION_ERROR and re-staged.
     */
    upgradeParams?: (params: Record<string, unknown>) => Record<string, unknown>
    /**
     * The params to stage, from the validated input and the dry run's
     * preview, when the commit must hold to what the approver saw (e.g. the
     * payee each payment goes to): the result is staged instead of the bare
     * input, must itself be a valid input, and the operation's rules refuse
     * the commit when the pinned values no longer hold. Pure: no I/O.
     */
    pinParams?: (input: Record<string, unknown>, preview: Record<string, unknown>) => Record<string, unknown>
    /**
     * What the staging answer carries beside the preview, from the input and
     * the dry run's preview: the obvious follow-up call (`next`), the date
     * whose period status the answer reports (`periodDate`), and an advisory
     * warning the approver sees (`complianceNote`). Pure: no I/O.
     */
    extras?: (input: Record<string, unknown>, preview: Record<string, unknown>) => OperationStageExtras
    /**
     * The preview the approver and the agent see, when the dry run's preview
     * (the v1 contract) does not read well on the approval card: renames to
     * the keys pending.preview_field labels. Defaults to the dry run's
     * preview. Pure: no I/O, and nothing the dry run did not answer.
     */
    preview?: (input: Record<string, unknown>, preview: Record<string, unknown>) => Record<string, unknown>
    /**
     * The error a refusal of the staging dry run reaches the agent as, when
     * the registry sentence is not enough to act on: the call that resolves
     * it, with the ids from the refusal's details. `keyScopes` is the calling
     * key's grant when the dispatcher passes it, so the answer never points
     * at a tool the key cannot call. Undefined keeps the registry sentence.
     * Pure: no I/O.
     */
    refusal?: (
      failure: { code: string; details?: Record<string, unknown> },
      input: Record<string, unknown>,
      keyScopes?: readonly ApiKeyScope[],
    ) => Error | undefined
  }
}

export interface OperationStageExtras {
  next?: { description: string; tool?: string; args?: Record<string, unknown> }
  periodDate?: string
  complianceNote?: string
}

export interface Operation<I = Record<string, unknown>, O = unknown> {
  /** Stable dotted id: '<resource>.<verb>', e.g. 'dimensions.create'. */
  id: string
  kind: 'read' | 'write'
  scope: ApiKeyScope
  risk: OperationRisk
  /** True when a single later call can undo it (e.g. delete a created row). */
  reversible: boolean
  docs: OperationDocs
  /** The request contract, shared by every door. Must be a z.object. */
  input: z.ZodType<I>
  /** The success payload (the `data` of the v1 envelope). */
  output: z.ZodType<O>
  /** Stable error codes the operation can answer (documentation). */
  errorCodes?: string[]
  /** A direct v1 write with one of these refusals is staged through its MCP binding instead. */
  stageOnErrorCodes?: readonly string[]
  http?: OperationHttpBinding
  mcp?: OperationMcpBinding
  /**
   * `?stage=true` on the v1 door of a write with no MCP binding, because a
   * hand-written MCP tool already stages its pending type in that tool's own
   * params shape. `pinParams` turns the input and the dry run's preview into
   * that shape, and the approval runs the type's own commit, never `run()`:
   * operationForPendingType does not read this binding. Only the v1 stage
   * mode reads it (./stage.ts operationStageBinding); a direct write is
   * priced and reviewed as before.
   */
  v1Stage?: NonNullable<OperationMcpBinding['stage']> & {
    pinParams: NonNullable<NonNullable<OperationMcpBinding['stage']>['pinParams']>
  }
  /**
   * Top-level keys of the dry run's preview that its preview token leaves
   * out (./preview-token.ts): a value recomputed on every call that the
   * commit recomputes too (a timestamp defaulting to now), which would
   * otherwise make every token stale, or an advisory note from an outside
   * source that the commit never reads (a register's best-effort answer).
   * Never a value that moves with the calendar or with other writers and
   * changes what the commit does: a pin exists to notice those.
   */
  volatilePreviewKeys?: readonly string[]
  run: (ctx: OperationContext, input: I, options: { dryRun: boolean }) => Promise<OperationOutcome<O>>
}

/**
 * Identity function that keeps the input/output types inferred from the
 * Zod schemas at the definition site.
 */
export function defineOperation<I, O>(op: Operation<I, O>): Operation<I, O> {
  return op
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyOperation = Operation<any, any>

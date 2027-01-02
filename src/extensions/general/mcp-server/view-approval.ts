import crypto from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { mayStage, scopeSatisfied } from '@/lib/auth/scope-catalog'
import { openCompanyHref } from '@/lib/company/open-link'
import { mapWithConcurrency } from '@/lib/concurrency'
import { sha256Key } from '@/lib/crypto/aes-gcm'
import { toError } from '@/lib/errors/to-error'
import { codedRefusal } from '@/lib/errors/refusal'
import { createLogger } from '@/lib/logger'
import { OperationError } from '@/lib/operations/errors'
import { decidableByClientClick } from '@/lib/pending-operations/client-click'
import { withPeriodLocks } from '@/lib/pending-operations/period-lock'
import { readsProposal } from '@/lib/pending-operations/readable-proposal'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { effectiveCompanyRestriction, mcpCompanyWriteRefusal, resolveMcpCompanyContext } from './company-routing'
import { appUrl } from './file-links'
import type { ActorContext } from './server'
import { declaredClientExtensions } from './tasks'

/**
 * The approval view's own doors: a click on Godkänn or Avvisa in Accounted's
 * approval view (the pending-operations widget, an MCP Apps view inside the
 * AI client) is recorded as a person's, while an approve call the AI makes
 * itself is recorded as the AI's. Without them the two were the same tool call
 * and every MCP approval read "Via API-nyckel" (customer request 2026-11-05:
 * the behandlingshistorik must tell "I approved in the chat" from "Claude
 * approved on its own").
 *
 * The server never sees the chat, so it cannot know whether a person said
 * yes there. What it can know is that a call came from the view, through
 * three locks that a host of MCP Apps keeps from the AI:
 *   1. The doors are app-only tools (`_meta.ui.visibility: ['app']`). A host
 *      that renders MCP Apps MUST leave them out of the model's tool list and
 *      MUST let only the view call them (MCP Apps 2026-01-26). Neither bridge
 *      carries them (gnubok_call_tool takes reads, gnubok_stage_tool staging
 *      writes) and search never returns them.
 *   2. Only a connection minted by the OAuth sign-in for a host that renders
 *      our views (api_keys.client, decided server-side from the validated
 *      redirect URI, never from a header) gets them listed and may call them
 *      (approvalViewFor).
 *   3. Every call carries a view token for that proposal, in its company, and
 *      for that key and its person. The server hands the tokens out only in
 *      the `_meta` of a rendered list result, which MCP Apps reserves for the
 *      view ("not intended for model context"); content and structuredContent
 *      never carry one.
 *
 * Two kinds of connection have the view:
 *   - With pending_operations:approve the AI may approve too. A call that
 *     fails a lock is refused with VIEW_APPROVAL_UNAVAILABLE, and the view
 *     falls back to the ordinary approve tool, which records the approval as
 *     the AI's. That can understate a person's click; it never records an
 *     AI's call as a person's.
 *   - Without it the AI cannot approve, and the person's own click can. The
 *     doors are then the only way from the view, so nothing falls back: a
 *     call that fails a lock decides nothing, and the view sends the person
 *     to Accounted. There the client has to say on the request that it renders
 *     MCP Apps, and a click decides only what the card shows whole and
 *     Accounted approves on its row (clickDecides). Both are asked when the
 *     card is drawn and again at the click.
 * Either way the person behind the key needs the role and the company access
 * that writing takes, asked by the dispatcher as for every write
 * (assertMcpCompanyWriteAccess).
 *
 * What the record claims is exactly this: a click in Accounted's approval
 * view inside the AI client, attested by that client. The server takes its
 * word for two things: that it renders the view, and that it keeps the doors
 * and the `_meta` from the AI. A first-party session (approving under Att
 * göra in Accounted) stays the stronger record.
 */

/** Canonical names of the app-only tools the view calls. */
export const VIEW_APPROVAL_TOOL = 'gnubok_approve_from_view'
export const VIEW_REJECTION_TOOL = 'gnubok_reject_from_view'

/** Result `_meta` key the rendered list carries the view's tokens and links under. */
export const VIEW_APPROVAL_META_KEY = 'accounted/approval_view'

/** OAuth providers (api_keys.client) whose host renders the approval view. */
const VIEW_HOSTS: ReadonlySet<string> = new Set(['claude'])

/** How long a token from one rendered list stays good: a person may leave the view open a while. */
export const VIEW_TOKEN_TTL_SECONDS = 2 * 60 * 60

const PREFIX = 'va2'
const TOKEN_SHAPE = /^va2\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/

const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui'

const log = createLogger('mcp-server/view-approval')

const mayApproveItself = (keyScopes: readonly string[]) => scopeSatisfied(keyScopes, 'pending_operations:approve')

/**
 * Whether this request comes through a connection that has the approval
 * view: minted for a host that renders it, from a client that has not said
 * it renders no MCP Apps (a 2026-07-28 client lists its capabilities on every
 * request; Claude Code reaches a Claude-minted connection that way). A client
 * that lists none on the request (handshake-era: it declared them once, at
 * initialize, which a stateless server does not keep) is judged by the
 * connection alone, where the AI may approve by itself. Where it may not, the
 * request has to say that the client renders MCP Apps, and the key has to be
 * one that stages proposals.
 */
export function approvalViewFor(input: {
  oauthProvider: string | null | undefined
  requestMeta: unknown
  keyScopes: readonly string[]
}): boolean {
  if (typeof input.oauthProvider !== 'string' || !VIEW_HOSTS.has(input.oauthProvider)) return false
  const extensions = declaredClientExtensions(input.requestMeta)
  const rendersApps = extensions !== null && MCP_APPS_EXTENSION in extensions
  if (mayApproveItself(input.keyScopes)) return extensions === null || rendersApps
  return rendersApps && mayStage(input.keyScopes)
}

/**
 * HMAC key under a purpose-scoped derivation of the server-only service-role
 * secret (the oauth-flow-crypto pattern): a token cannot be made without that
 * secret, and whoever holds it already controls the database.
 */
let derived: { secret: string; key: Buffer } | null = null

function signingKey(): Buffer {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw codedRefusal('INTERNAL_ERROR', 'SUPABASE_SERVICE_ROLE_KEY is required')
  // Derived once per secret: a rendered list mints a token per operation.
  if (derived?.secret !== secret) derived = { secret, key: sha256Key('mcp-view-approval:v1:' + secret) }
  return derived.key
}

/** What a view token is good for: one proposal in its company, through one key, for the person the key acts for. */
export interface ViewTokenBinding {
  /** The id of the connection's api_keys row, never the key. */
  keyId: string
  userId: string
  companyId: string
  operationId: string
}

function sign({ keyId, userId, companyId, operationId }: ViewTokenBinding, expiresAt: number): string {
  return crypto
    .createHmac('sha256', signingKey())
    .update([PREFIX, keyId, userId, companyId.toLowerCase(), operationId.toLowerCase(), expiresAt].join('|'))
    .digest('base64url')
}

/**
 * A token that lets the view decide one proposal until it expires. It is
 * spent with the proposal: a decided one is never decided again, and its
 * content cannot change while it waits (pending_operations_input_frozen), so
 * what the token is for is what the card showed.
 */
export function mintViewApprovalToken(binding: ViewTokenBinding, now: Date = new Date()): string {
  const expiresAt = Math.floor(now.getTime() / 1000) + VIEW_TOKEN_TTL_SECONDS
  return `${PREFIX}.${expiresAt}.${sign(binding, expiresAt)}`
}

export type ViewTokenCheck = { ok: true } | { ok: false; reason: 'missing' | 'malformed' | 'expired' | 'mismatch' }

/** Whether `token` was minted for exactly this binding and is still good. */
export function checkViewApprovalToken(token: unknown, binding: ViewTokenBinding, now: Date = new Date()): ViewTokenCheck {
  if (typeof token !== 'string' || token === '') return { ok: false, reason: 'missing' }
  const match = TOKEN_SHAPE.exec(token)
  if (!match) return { ok: false, reason: 'malformed' }
  const expiresAt = Number(match[1])
  if (expiresAt < Math.floor(now.getTime() / 1000)) return { ok: false, reason: 'expired' }
  const expected = Buffer.from(sign(binding, expiresAt))
  const given = Buffer.from(match[2])
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'mismatch' }
  }
  return { ok: true }
}

/** A proposal as a click on it is judged: read by the server, never taken from the list or the view. */
interface JudgedProposal {
  id: string
  company_id: string
  operation_type: string
  risk_level: string | null
  params: Record<string, unknown> | null
  preview_data: Record<string, unknown> | null
}
const JUDGED_COLUMNS = 'id, company_id, operation_type, risk_level, params, preview_data'

/**
 * Whether the person's click may decide this proposal where the AI may not:
 * one of a kind the card takes, and shown there.
 */
function clickDecides(proposal: JudgedProposal, keyScopes: readonly string[]): boolean {
  return !!proposal.preview_data && decidableByClientClick(proposal) && readsProposal(keyScopes, proposal.operation_type)
}

/**
 * Those of the proposals that no period lock stops now. An approval into a
 * locked period is refused and uses the proposal up, so Accounted disables
 * Godkänn there, and says how the period is unlocked.
 */
async function inOpenPeriods(supabase: SupabaseClient, companyId: string, proposals: readonly JudgedProposal[]): Promise<JudgedProposal[]> {
  const read = await withPeriodLocks(supabase, companyId, proposals)
  return read.filter(({ preview_data: preview }) => {
    const lock = preview?.period_status as { status?: unknown } | null | undefined
    return lock?.status !== 'locked' && lock?.status !== 'closed'
  })
}

/** The person's role and the connection's access let them write in this company: the write gate's own answer. */
async function mayWriteIn(
  supabase: SupabaseClient,
  actor: ActorContext,
  userId: string,
  companyId: string,
): Promise<boolean> {
  try {
    const context = await resolveMcpCompanyContext({
      supabase,
      userId,
      defaultCompanyId: null,
      requestedCompanyId: companyId,
      allowedCompanyIds: effectiveCompanyRestriction(actor),
      readOnlyCompanyIds: actor.readOnlyCompanyIds,
      pausedCompanyIds: actor.pausedCompanyIds,
    })
    return mcpCompanyWriteRefusal(context, 'pending_operations:approve') === null
  } catch (err) {
    // Out of reach, paused or not read: the card shows no buttons there.
    log.warn('approval view: no buttons for a company the connection could not be checked in', {
      companyId,
      error: toError(err).message,
    })
    return false
  }
}

interface ListedProposal {
  id: string
  company_id: string
  operation_type: string
}

/** The listed proposals a click may decide, on a connection that may not approve itself. */
async function decidedByClick(
  supabase: SupabaseClient,
  actor: ActorContext,
  userId: string,
  keyScopes: readonly string[],
  listed: readonly ListedProposal[],
): Promise<ListedProposal[]> {
  const companyIds = [...new Set(listed.map((row) => row.company_id))]
  const perCompany = await mapWithConcurrency(companyIds, 5, async (companyId) => {
    if (!(await mayWriteIn(supabase, actor, userId, companyId))) return []
    const { data, error } = await readInSlices<JudgedProposal>(
      listed.filter((row) => row.company_id === companyId).map((row) => row.id),
      (slice) => supabase.from('pending_operations').select(JUDGED_COLUMNS).eq('company_id', companyId).in('id', slice),
    )
    if (error) throw error
    return inOpenPeriods(supabase, companyId, data.filter((proposal) => clickDecides(proposal, keyScopes)))
  })
  return perCompany.flat()
}

/** The proposal in its own company in Accounted; none where the deployment does not know its address. */
function proposalLink({ id, company_id: companyId }: ListedProposal): string | null {
  const url = appUrl(openCompanyHref(companyId, `/pending/${id}`))
  return URL.canParse(url) ? url : null
}

/**
 * The `_meta` a rendered list result carries for the view, or null when there
 * is nothing to hand it: a token per proposal its click may decide, and where
 * one is opened in Accounted. On every connection that is a proposal the key
 * may not read, which the card shows nothing of (readable-proposal.ts): no
 * click approves what it did not show. On a connection that may not approve
 * itself it is all of them. The view names the doors itself (its HTML is
 * projected into the connection's tool namespace when it is read).
 */
export async function approvalViewMeta(
  supabase: SupabaseClient,
  view: {
    actor?: ActorContext
    userId: string
    keyScopes: readonly string[]
    /** The rows the list answered. */
    operations: unknown
    now?: Date
  },
): Promise<Record<string, unknown> | null> {
  const { actor, userId, keyScopes } = view
  const listed = (Array.isArray(view.operations) ? view.operations : []).filter(
    (row: Partial<ListedProposal> & { status?: unknown }): row is ListedProposal =>
      typeof row.id === 'string' && typeof row.company_id === 'string' && typeof row.operation_type === 'string' && row.status === 'pending',
  )
  const aiApproves = mayApproveItself(keyScopes)
  const shown = ({ operation_type: type }: ListedProposal) => readsProposal(keyScopes, type)
  const keyId = actor?.approvalView === true ? actor.id : undefined
  const clickable =
    !actor || !keyId
      ? []
      : aiApproves
        ? listed.filter(shown)
        : await decidedByClick(supabase, actor, userId, keyScopes, listed)

  const tokens = Object.fromEntries(
    clickable.map(({ id, company_id: companyId }) => [
      id,
      mintViewApprovalToken({ keyId: keyId!, userId, companyId, operationId: id }, view.now),
    ]),
  )
  const links = Object.fromEntries(
    (aiApproves ? listed.filter((row) => !shown(row)) : listed).flatMap((row) => {
      const url = proposalLink(row)
      return url ? [[row.id, url]] : []
    }),
  )
  const meta = {
    ...(Object.keys(tokens).length > 0 ? { tokens } : {}),
    ...(Object.keys(links).length > 0 ? { links } : {}),
  }
  return Object.keys(meta).length > 0 ? { [VIEW_APPROVAL_META_KEY]: meta } : null
}

const EXPIRED = 'view token expired'
const PERIOD_LOCKED = 'the date it books on is in a locked period'

/** What the card says of a refusal, where the person can do something about it. */
const SAID_ON_THE_CARD: Readonly<Record<string, string>> = {
  [EXPIRED]: 'Kortet har varit öppet för länge.',
  [PERIOD_LOCKED]: 'Perioden är låst.',
}

/** Refused: the call cannot be shown to be a person's click in the view, or the click does not decide this proposal. */
function notFromTheView(reason: string, aiApproves: boolean): Error {
  if (aiApproves) {
    return codedRefusal(
      'VIEW_APPROVAL_UNAVAILABLE',
      `The approval view's door is not available here (${reason}). Approve with gnubok_approve_pending_operation.`,
    )
  }
  const next = `This connection cannot approve or reject: the user decides the proposal in Accounted at ${appUrl('/pending')}.`
  return new OperationError('VIEW_APPROVAL_UNAVAILABLE', {
    messageSv: `${SAID_ON_THE_CARD[reason] ?? 'Svaret kunde inte tas emot härifrån.'} Inget är ändrat: öppna förslaget i Accounted.`,
    messageEn: `The approval view's door is not available here (${reason}), so nothing was approved or rejected. ${next}`,
    remediation: { description: next },
  })
}

/**
 * The locks of both doors, asked before either does anything. Throws
 * VIEW_APPROVAL_UNAVAILABLE when one does not hold. Fails closed: a proposal
 * that cannot be read is refused too. (Where the period cannot be read, the
 * lock triggers decide, as for an approval in Accounted.) Answers whether the
 * click is the only yes and no this connection has (its AI may not approve).
 */
export async function assertClickInView(
  supabase: SupabaseClient,
  call: {
    actor: ActorContext | undefined
    userId: string
    companyId: string
    operationId: string
    token: unknown
    /** Injected by the dispatcher (KEY_SCOPE_TOOLS); none is a key that may not approve itself. */
    keyScopes: readonly string[]
  },
): Promise<{ clickOnly: boolean }> {
  const { actor, userId, companyId, operationId, keyScopes } = call
  const aiApproves = mayApproveItself(keyScopes)
  if (actor?.type !== 'api_key' || !actor.id) throw notFromTheView('no key', aiApproves)
  if (actor.approvalView !== true) throw notFromTheView('this connection has no approval view', aiApproves)
  const token = checkViewApprovalToken(call.token, { keyId: actor.id, userId, companyId, operationId })
  if (!token.ok) throw notFromTheView(`view token ${token.reason}`, aiApproves)
  if (aiApproves) return { clickOnly: false }

  const { data, error } = await supabase
    .from('pending_operations')
    .select(JUDGED_COLUMNS)
    .eq('id', operationId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    log.error('approval view: the proposal of a click could not be read', toError(error), { companyId, operationId })
    throw notFromTheView('the proposal could not be read', aiApproves)
  }
  const proposal = data as JudgedProposal | null
  if (!proposal || !clickDecides(proposal, keyScopes)) {
    throw notFromTheView('this proposal is decided in Accounted', aiApproves)
  }
  if ((await inOpenPeriods(supabase, companyId, [proposal])).length === 0) throw notFromTheView(PERIOD_LOCKED, aiApproves)
  return { clickOnly: true }
}

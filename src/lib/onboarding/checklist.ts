import type { DocumentUploadSource, InitialSetupPath, MomsPeriod, UserUiState } from '@/types'

/**
 * What the Skatteverket checklist step should say about VAT deadlines.
 *
 * - 'date': the company's next momsdeklaration due date is known; show it.
 * - 'missing_period': the company is VAT-registered but moms_period is unset,
 *   which makes the deadline engine silently generate ZERO VAT deadlines
 *   (lib/tax/deadline-config.ts conditions all require a concrete period).
 *   An empty deadlines query in that state means misconfiguration, not
 *   "no VAT duty", so the UI must prompt for the period instead of showing
 *   nothing.
 * - null: not VAT-registered (no line), or VAT-registered with a period set
 *   but no upcoming row surfaced (transient or horizon gap; say nothing
 *   rather than guessing).
 */
export type VatDeadlineLine =
  | { kind: 'date'; dueDate: string }
  | { kind: 'missing_period' }
  | null

export function vatDeadlineLine(input: {
  vatRegistered: boolean | null | undefined
  momsPeriod: MomsPeriod | null | undefined
  nextVatDueDate: string | null | undefined
}): VatDeadlineLine {
  if (!input.vatRegistered) return null
  if (!input.momsPeriod) return { kind: 'missing_period' }
  if (!input.nextVatDueDate) return null
  return { kind: 'date', dueDate: input.nextVatDueDate }
}

/**
 * Whether bank rows can reach the company: an active bank connection, or rows
 * that already arrived another way (a bank file, an import). The setup
 * checklist's bank step and the empty Att göra list on Hem read this one
 * answer, so the two can never disagree on whether the bank is in.
 */
export function hasBankFeed(input: { activeBankConnections: number; transactionCount: number }): boolean {
  return input.activeBankConnections > 0 || input.transactionCount > 0
}

/**
 * What an empty Att göra list says.
 *
 * "Booked" is booked here (lib/bookkeeping/own-entries.ts): books imported
 * from another system do not count.
 *
 * - 'new_ledger': the getting-started steps are still open and nothing is
 *   booked: the steps above the list are what fills it.
 * - 'no_bank_feed': the steps are closed, nothing is booked and no bank row
 *   can arrive. Finishing the books act without a bank lands here, and
 *   "all done" would tell a brand-new company that its bookkeeping is in
 *   hand when it has no way to get a first row to book.
 * - 'all_done': everything on the list is handled.
 */
export type AttGoraEmptyState = 'new_ledger' | 'no_bank_feed' | 'all_done'

export function attGoraEmptyState(input: { emptyLedger: boolean; noBankFeed: boolean }): AttGoraEmptyState {
  if (input.emptyLedger) return 'new_ledger'
  return input.noBankFeed ? 'no_bank_feed' : 'all_done'
}

/**
 * What the last step of the books act may say about the bookkeeping: that it
 * is running once a verifikat is booked here, that it is not when none is and
 * no bank row can arrive (what Hem then says too), and nothing in between
 * (bank rows are in, none is booked): the rows that wait speak for themselves.
 */
export function booksVerdict(input: { bookedHere: boolean; hasBankFeed: boolean }): 'running' | 'not_started' | null {
  if (input.bookedHere) return 'running'
  return input.hasBankFeed ? null : 'not_started'
}

/**
 * Display ordinals for the setup checklist steps. Books and bank are always
 * present; Skatteverket and the receipts/inbox step render only when their
 * extensions are enabled; the assistant (Claude) step renders only where the
 * deployment can run the assistant and, when it does, is last. `count` drives
 * the "{count} steg så är bokföringen igång" title.
 */
export function checklistNumbers(gates: {
  hasSkatteverket: boolean
  hasInbox: boolean
  hasAssistant: boolean
}): {
  count: number
  skv: number
  receipts: number
  assistant: number
} {
  const skv = 3
  const receipts = 3 + (gates.hasSkatteverket ? 1 : 0)
  const assistant = receipts + (gates.hasInbox ? 1 : 0)
  // Without the assistant step the thread ends one step earlier; the other
  // ordinals do not move.
  const count = gates.hasAssistant ? assistant : assistant - 1
  return { count, skv, receipts, assistant }
}

/**
 * Body of the PATCH that retires the checklist once every step is done.
 * The route refuses `completed: true` without a path ("Välj först hur du
 * vill komma igång"). `path` is null when the journey's books question was
 * skipped and the books then arrived through /import or MCP; in that state
 * step 1 can only be done via an import, so `migration` is the truthful path
 * to record. Without it that cohort looped on a 400 (PR #2147 skeptic).
 */
export function completionPatchBody(
  path: InitialSetupPath | null,
): { completed: true; path?: InitialSetupPath } {
  return path ? { completed: true } : { completed: true, path: 'migration' }
}

/**
 * Body of the PATCH that records a new business (no old books to bring) once
 * the checklist is closed. The route reopens the checklist when a path is
 * chosen, so the body closes it again the way it was closed.
 */
export function newBusinessPatchBody(
  completed: boolean,
): { path: 'fresh'; completed: true } | { path: 'fresh'; dismissed: true } {
  return completed ? { path: 'fresh', completed: true } : { path: 'fresh', dismissed: true }
}

/**
 * Whether this member may record the company's setup state (path, completed,
 * dismissed). The state lives in company_settings, which RLS lets only
 * `owner` and `admin` write (user_is_company_admin), and PATCH
 * /api/onboarding/state is gated on that same predicate. A `member` can do
 * every step of the checklist (import, connect the bank, connect
 * Skatteverket, send in receipts) but cannot record the marker, so the
 * checklist must never make a step wait for a write the role cannot perform:
 * that left a member with dead buttons and a server error on each click.
 *
 * A null or unknown role (rendered outside a CompanyProvider) answers true:
 * this only decides what the checklist offers, the route is the enforcement.
 */
export function canRecordInitialSetup(role: string | null | undefined): boolean {
  if (role == null) return true
  return role === 'owner' || role === 'admin'
}

/**
 * The MCP server URL we hand to a client. `tool_namespace` is load-bearing
 * (without it the server hands out legacy `gnubok_` tool names), `client`
 * is a telemetry-only distribution marker, and the origin comes from the
 * page so self-hosted and white-label domains link to themselves.
 *
 * `eagerAuth` appends `auth=required` (extensions/general/mcp-server/
 * auth-mode.ts). Needed for clients whose Add-connector dialog probes the
 * URL without credentials and reads the lazy 200 as "no authentication":
 * claude.ai pre-fills "None" and Grok lists every tool without ever opening
 * the sign-in. The 401 challenge is the only answer those dialogs read as
 * OAuth. ChatGPT developer mode, Claude Code, Cursor and the stdio bridge
 * keep the lazy URL.
 */
export function mcpServerUrl(input: { origin: string; client: string; eagerAuth?: boolean }): string {
  const eager = input.eagerAuth ? '&auth=required' : ''
  return `${input.origin}/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted&client=${input.client}${eager}`
}

/**
 * Clients that get a collapsed "Using X?" side door under the checklist's
 * Claude step. Each value keys the i18n strings step_claude_<door>_link /
 * _steps and the telemetry step name. Order is display order.
 */
export const SIDE_DOORS = ['chatgpt', 'grok'] as const
export type SideDoor = (typeof SIDE_DOORS)[number]

/**
 * The URL a side door copies. Grok's connector dialog behaves like
 * claude.ai's (a 200 probe means "no auth", so the OAuth flow never starts)
 * and needs the eager flag; ChatGPT's developer mode honours the lazy 401
 * on the first protected call and keeps the plain URL.
 */
export function sideDoorServerUrl(input: { origin: string; door: SideDoor }): string {
  return mcpServerUrl({ origin: input.origin, client: input.door, eagerAuth: input.door === 'grok' })
}

/**
 * The claude.ai Add-custom-connector deep link the checklist's Claude step
 * opens. Same shape as the Settings → API & MCP button (see mcpServerUrl for
 * the query parameters). The link only prefills the dialog; the user reviews
 * there.
 */
export function claudeConnectorLink(input: { origin: string; appName: string }): string {
  const serverUrl = mcpServerUrl({ origin: input.origin, client: 'claude-connector', eagerAuth: true })
  return (
    'https://claude.ai/customize/connectors?modal=add-custom-connector' +
    `&connectorName=${encodeURIComponent(input.appName)}` +
    `&connectorUrl=${encodeURIComponent(serverUrl)}`
  )
}

/**
 * Kom igång steps a user may skip. Books and bank are what "the bookkeeping
 * is running" means, so they never skip (books already has "Starta från
 * början"). The other three depend on the company: no Skatteverket
 * connection wanted yet, no receipts at hand, no AI client. Before skipping
 * existed, one of them left open was the usual reason the checklist never
 * finished: only Dölj ended it, and Dölj records no completion.
 */
export const SKIPPABLE_SETUP_STEPS = ['skatteverket', 'receipts', 'claude'] as const
export type SkippableSetupStep = (typeof SKIPPABLE_SETUP_STEPS)[number]

/** The steps this user skipped for `companyId` (ui_state.setup_skipped), unknown ids dropped. */
export function skippedSetupSteps(
  uiState: UserUiState | null | undefined,
  companyId: string,
): SkippableSetupStep[] {
  const stored = uiState?.setup_skipped?.[companyId]
  if (!Array.isArray(stored)) return []
  return SKIPPABLE_SETUP_STEPS.filter((step) => stored.includes(step))
}

/**
 * Upload sources that mean a person put an underlag into the company: the
 * receipts step's goal. The inbox is one way in, uploading or photographing
 * straight onto a transaction or verifikat is another, and so are mailed,
 * WhatsApp'd and mail-hunted documents and e-invoices. 'api' is left out because a provider
 * migration imports old documents under it, and 'system' is generated.
 */
export const RECEIPT_UPLOAD_SOURCES = [
  'camera',
  'file_upload',
  'scan',
  'email',
  'whatsapp',
  'mail_hunt',
  'e_invoice',
] as const satisfies readonly DocumentUploadSource[]

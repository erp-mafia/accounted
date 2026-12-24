/**
 * What a client connect link can ask for, and where a company stands on each.
 *
 * The state of a step is COMPUTED from the company's own rows every time,
 * never stored on the link: a bank connected in the app, an ombud appointed
 * directly at Skatteverket or a Kivra activation made elsewhere all count. The
 * link page, the byrå's client list, the reminder mail and the "done" mail
 * read this module, so they cannot disagree.
 *
 *   - kyc: the person answered the byrå's PEP question on the link.
 *   - bank: the company has an active bank connection. Offered where the bank
 *     feed's door is open for the company (lib/bank-feed/door.ts).
 *   - skatteverket: the app is the company's ombud (ombudAppointment). The
 *     register reads as waiting from the moment a deep link is minted, signed
 *     or not, so waiting counts as done from the person's side only once they
 *     said on this link that they signed (skatteverket_confirmed_at);
 *     otherwise the step stays open with its button.
 *   - kivra: the company's Kivra Företag inbox is read. Offered where Kivra
 *     receiving is configured and the company may have one (not an enskild
 *     firma, not the demo company).
 *
 * The bank and Kivra connect an outside service to the company, which the
 * app's own doors leave to its owners and admins: a link asks for them only
 * when its sender is one (ADMIN_ONLY_STEPS).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { openBankFeedDoor } from '@/lib/bank-feed/door'
import { loadCompanyIdentity, receivingGate } from '@/lib/digital-mailboxes/connect'
import { getConnection } from '@/lib/digital-mailboxes/connections'
import { getDigitalMailboxProviders, isDigitalMailboxEnabled } from '@/lib/digital-mailboxes/providers'
import { hasCapabilityOrThrow } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { isSkatteverketEnabled } from '@/lib/skatteverket/enabled'
import { getSkatteverketOmbudAppointment, isSkatteverketOmbudEnabled } from '@/lib/skatteverket/ombud-access'

/** The steps in the order the page walks them: the PEP answer belongs to the start, then the bank, Skatteverket and Kivra. */
export const CLIENT_LINK_STEPS = ['kyc', 'bank', 'skatteverket', 'kivra'] as const
export type ClientLinkStep = (typeof CLIENT_LINK_STEPS)[number]

/** The steps only a company owner or admin may ask for, as the app's own bank and Kivra doors require. */
export const ADMIN_ONLY_STEPS: readonly ClientLinkStep[] = ['bank', 'kivra']

/** What the person has done on the link itself. */
export interface LinkProgress {
  /** Someone answered the PEP question on the link. */
  answered: boolean
  /** The person said they signed at Skatteverket (the register may not list it yet). */
  skatteverketConfirmed: boolean
}

export function isClientLinkStep(value: unknown): value is ClientLinkStep {
  return typeof value === 'string' && (CLIENT_LINK_STEPS as readonly string[]).includes(value)
}

/** The steps in page order, each once. */
export function orderSteps(steps: readonly string[]): ClientLinkStep[] {
  return CLIENT_LINK_STEPS.filter((step) => steps.includes(step))
}

/** Where the company stands on the connections a link can ask for. */
export interface CompanyConnections {
  bank: 'connected' | 'open' | 'unavailable'
  skatteverket: 'appointed' | 'waiting' | 'open' | 'unavailable'
  kivra: 'active' | 'waiting' | 'open' | 'unavailable'
}

/** A step as the page and the client list show it. */
export type StepState = 'done' | 'waiting' | 'open' | 'unavailable'

async function readBank(service: SupabaseClient, companyId: string): Promise<CompanyConnections['bank']> {
  const { count, error } = await service
    .from('bank_connections')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('status', 'active')
  if (error) throw new Error(`bank connection read failed: ${error.message}`)
  if ((count ?? 0) > 0) return 'connected'
  const door = await openBankFeedDoor({ supabase: service, companyId })
  return door.ok ? 'open' : 'unavailable'
}

async function readSkatteverket(service: SupabaseClient, companyId: string): Promise<CompanyConnections['skatteverket']> {
  if (!isSkatteverketEnabled() || !(await isSkatteverketOmbudEnabled())) return 'unavailable'
  const appointment = await getSkatteverketOmbudAppointment(companyId)
  if (appointment.state === 'appointed') return 'appointed'
  if (!(await hasCapabilityOrThrow(service, companyId, CAPABILITY.skatteverket))) return 'unavailable'
  return appointment.state === 'waiting' ? 'waiting' : 'open'
}

async function readKivra(service: SupabaseClient, companyId: string): Promise<CompanyConnections['kivra']> {
  if (!getDigitalMailboxProviders().kivra?.receiver || !isDigitalMailboxEnabled(companyId)) return 'unavailable'
  const connection = await getConnection(service, companyId, 'kivra')
  if (connection?.receive_state === 'active') return 'active'
  if (receivingGate(await loadCompanyIdentity(service, companyId))) return 'unavailable'
  return connection?.receive_state === 'pending' ? 'waiting' : 'open'
}

/** Read where the company stands, with the service-role client. A failed read throws. */
export async function readCompanyConnections(service: SupabaseClient, companyId: string): Promise<CompanyConnections> {
  const [bank, skatteverket, kivra] = await Promise.all([
    readBank(service, companyId),
    readSkatteverket(service, companyId),
    readKivra(service, companyId),
  ])
  return { bank, skatteverket, kivra }
}

/** Where one step stands for the company and, for the PEP answer and Skatteverket, on the link. */
export function stepState(step: ClientLinkStep, connections: CompanyConnections, progress: LinkProgress): StepState {
  switch (step) {
    case 'kyc':
      return progress.answered ? 'done' : 'open'
    case 'bank':
      return connections.bank === 'connected' ? 'done' : connections.bank
    case 'skatteverket':
      if (connections.skatteverket === 'appointed') return 'done'
      if (connections.skatteverket === 'waiting') return progress.skatteverketConfirmed ? 'waiting' : 'open'
      return connections.skatteverket
    case 'kivra':
      if (connections.kivra === 'active') return 'done'
      return connections.kivra
  }
}

/**
 * Whether nothing a link asks for is left to the person: each step is done,
 * Skatteverket waits only on its register after the person said they signed,
 * or the step cannot be offered here. Kivra waiting is not done: the
 * activation at Kivra may not be made.
 */
export function linkFinished(steps: readonly ClientLinkStep[], connections: CompanyConnections, progress: LinkProgress): boolean {
  return steps.every((step) => {
    const state = stepState(step, connections, progress)
    if (state === 'done' || state === 'unavailable') return true
    return step === 'skatteverket' && state === 'waiting'
  })
}

/**
 * What a new link asks for when the sender does not say: every step the
 * company still needs that can be offered here (Skatteverket until the
 * register lists the appointment), the bank and Kivra only when the sender
 * is a company owner or admin, and the PEP answer while the byrå has no
 * kundkännedom record and no answer from the client.
 */
export function defaultSteps(connections: CompanyConnections, input: { hasKycRecord: boolean; senderAdmin: boolean }): ClientLinkStep[] {
  return CLIENT_LINK_STEPS.filter((step) => {
    if (step === 'kyc') return !input.hasKycRecord
    if (!input.senderAdmin && ADMIN_ONLY_STEPS.includes(step)) return false
    const state = stepState(step, connections, { answered: false, skatteverketConfirmed: false })
    return state === 'open' || (step === 'kivra' && state === 'waiting')
  })
}

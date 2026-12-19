/**
 * What the link page shows and the state route answers: who asks, for which
 * company, each step the link asks for with where it stands, the person in the
 * sitting, and whether nothing is left. When nothing is left the first time,
 * the link is marked finished and its sender gets one mail.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { formatDateLong } from '@/lib/utils'
import { describeClientLink, senderIsCompanyAdmin, type ClientLinkRow } from './links'
import { sendClientLinkDoneMail } from './mail'
import { linkAnswered, linkPerson, type ClientLinkIdentity } from './sitting'
import {
  ADMIN_ONLY_STEPS,
  linkFinished,
  readCompanyConnections,
  stepState,
  type ClientLinkStep,
  type CompanyConnections,
  type StepState,
} from './steps'

export interface ClientLinkStepView {
  step: ClientLinkStep
  state: StepState
}

export interface ClientLinkView {
  companyName: string
  requester: string
  /** The link's last day, written out. */
  expiresOn: string
  steps: ClientLinkStepView[]
  /** The person in this browser's sitting; null before the BankID identification. */
  person: { name: string; signatory: boolean; answered: boolean } | null
  finished: boolean
}

export function personName(identity: Pick<ClientLinkIdentity, 'given_name' | 'surname'>): string {
  return `${identity.given_name} ${identity.surname}`.trim()
}

/** The steps as they stand now, without who asks. */
export async function readLinkSteps(
  service: SupabaseClient,
  link: Pick<ClientLinkRow, 'id' | 'company_id' | 'created_by' | 'steps' | 'skatteverket_confirmed_at'>,
): Promise<{ steps: ClientLinkStepView[]; connections: CompanyConnections; finished: boolean }> {
  const asksAdminOnly = link.steps.some((step) => ADMIN_ONLY_STEPS.includes(step))
  const [read, answered, senderAdmin] = await Promise.all([
    readCompanyConnections(service, link.company_id),
    linkAnswered(service, link.id),
    asksAdminOnly ? senderIsCompanyAdmin(service, link) : Promise.resolve(true),
  ])
  // A sender no longer owner or admin cannot take the bank or Kivra step: they read as
  // unavailable, so the link can still finish and the reminders do not name them.
  const connections: CompanyConnections = senderAdmin
    ? read
    : {
        ...read,
        bank: read.bank === 'connected' ? 'connected' : 'unavailable',
        kivra: read.kivra === 'active' ? 'active' : 'unavailable',
      }
  const progress = { answered, skatteverketConfirmed: link.skatteverket_confirmed_at !== null }
  const steps = link.steps.map((step) => ({ step, state: stepState(step, connections, progress) }))
  return { steps, connections, finished: linkFinished(link.steps, connections, progress) }
}

export async function buildClientLinkView(
  service: SupabaseClient,
  link: ClientLinkRow,
  identity: ClientLinkIdentity | null,
  log: Logger,
): Promise<ClientLinkView> {
  const [description, read] = await Promise.all([describeClientLink(service, link), readLinkSteps(service, link)])
  if (read.finished) await finishClientLink(service, link, { companyName: description.companyName, steps: read.steps, connections: read.connections }, log)
  return {
    companyName: description.companyName,
    requester: description.requester,
    expiresOn: formatDateLong(link.expires_at),
    steps: read.steps,
    person: identity ? { name: personName(identity), signatory: identity.signatory, answered: identity.answered_at !== null } : null,
    finished: read.finished,
  }
}

/**
 * Whether the byrå's own assessment is what is left of the client's
 * kundkännedom: the link asked the question, someone answered it, and no
 * record was made after that. A failed read says no: the mail then names
 * only what the person did.
 */
async function assessmentLeft(
  service: SupabaseClient,
  link: Pick<ClientLinkRow, 'team_id' | 'company_id' | 'steps'>,
  person: ClientLinkIdentity | null,
): Promise<boolean> {
  if (!link.steps.includes('kyc') || !person?.answered_at) return false
  const { count, error } = await service
    .from('byra_client_kyc')
    .select('id', { count: 'exact', head: true })
    .eq('team_id', link.team_id)
    .eq('company_id', link.company_id)
    .gt('created_at', person.answered_at)
  return !error && (count ?? 0) === 0
}

/**
 * Mark the link finished and tell its sender, once: the update only lands on
 * a link not finished yet, so two tabs, or a tab and the hourly job, that see
 * the end at the same moment send one mail. The mail names the person who
 * answered on the link (else the newest who identified), and whether the
 * register lists them as signing for the company; nobody, when the steps were
 * all done in the app. Best effort: the person's page never fails on it.
 */
export async function finishClientLink(
  service: SupabaseClient,
  link: Pick<ClientLinkRow, 'id' | 'team_id' | 'company_id' | 'created_by' | 'steps' | 'finished_at'>,
  ended: {
    companyName: string
    steps: readonly ClientLinkStepView[]
    connections: CompanyConnections
  },
  log: Logger,
): Promise<boolean> {
  if (link.finished_at) return false
  try {
    const { data } = await service
      .from('client_connect_links')
      .update({ finished_at: new Date().toISOString() })
      .eq('id', link.id)
      .is('finished_at', null)
      .select('id')
    if (!data || data.length === 0) return false
    const person = await linkPerson(service, link.id)
    await sendClientLinkDoneMail(service, {
      link,
      companyName: ended.companyName,
      person: person ? { name: personName(person), signatory: person.signatory } : null,
      // What was done: the steps that are not merely unavailable here.
      doneSteps: ended.steps.filter((view) => view.state !== 'unavailable').map((view) => view.step),
      skatteverketWaiting: ended.connections.skatteverket === 'waiting',
      assessmentLeft: await assessmentLeft(service, link, person),
      log,
    })
    return true
  } catch (error) {
    log.warn('client link finish not recorded', { message: error instanceof Error ? error.message : String(error) })
    return false
  }
}

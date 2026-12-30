/**
 * The reminder before a momsdeklaration or an AGI is due, for a person whose
 * Skatteverket connection to the company needs a new BankID login.
 *
 * Filing from the app runs on the filer's own personal connection
 * (lib/resolve-auth.ts: write paths use the caller's own token, never the
 * ombud grant), and that connection lasts about ten hours
 * (lib/skatteverket/session-lifetime.ts). So on the day a declaration is due
 * it is nearly always dead, and a person found that out only on that day,
 * with more steps between them and the filing than Skatteverket's own pages.
 * This tells them a few days ahead, once per declaration.
 *
 * Who is told, all of it required:
 *   - a momsdeklaration or AGI deadline that is open (lib/deadlines/open.ts)
 *     and due within REMIND_DAYS_BEFORE days, today included. A company
 *     that files its moms on paper (company_settings.vat_filing_method) is
 *     not told about the moms;
 *   - the company has the Skatteverket capability, as every other
 *     Skatteverket cron asks: without it the app refuses the filing;
 *   - the person holds a stored connection to the company that needs a new
 *     BankID login now (storedSkvSessionNeedsReconnect, the skv_disconnected
 *     notice's reading). Someone who disconnected holds none; someone who
 *     logged in this morning holds a live one and is not told. Accounted's
 *     ombud grant changes nothing here: it reads, and filing needs the
 *     person's own login. Whether the company has filed from the app before
 *     is not asked: the person set the connection up, and a company that
 *     meant to file here and found the connection dead on the day is exactly
 *     who this is for;
 *   - the person is still a member of a live company in a role that keeps
 *     the books (isBookkeepingWriterRole: a viewer cannot file, an invoicer
 *     is walled off from the books), has an address, and has not switched
 *     mail or tax deadline notices off (notification_settings.email_enabled,
 *     tax_deadlines_enabled).
 *
 * Once per person and deadline: a notification_log claim (type
 * skv_declaration_reminder, unique per user and reference, migration
 * 20261215211500) is inserted as pending before the mail goes out, and only
 * the run whose insert won sends. The reference is the deadline's identity
 * as the generator keys it (company, type, tax period) through
 * toReferenceUuid, so a deadline the generator writes again, or re-dates, is
 * the same deadline. After the provider took the mail the claim says sent;
 * when it refused (nothing went out) the claim is removed and a later run
 * tries again; when nobody can tell, the claim stays, because a second mail
 * is worse than none. Before the migration has run the insert is refused
 * (23514) and nothing is sent.
 *
 * The mail's button starts that BankID login itself, in the company the mail
 * is about, and the login comes back to where the declaration is sent
 * (connectLink), so there is no page to look for the login on first.
 *
 * One mail per person, company and due date: moms and AGI due the same day
 * are one mail. Most deadlines share a day, so a run stops starting
 * companies when its time budget is spent and the next run (the cron runs
 * several times each morning) takes the rest: the claims make the order
 * irrelevant, and a person already claimed for every deadline is left out
 * before any per-company read, so a later run is not spent on them.
 *
 * Never throws for one company: the others are still told.
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { readLiveMembership } from '@/lib/company/company-access'
import { openCompanyHref } from '@/lib/company/open-link'
import { addDaysIso, daysBetweenIso, todayIsoStockholm } from '@/lib/dates/iso'
import { filterOpenDeadlines } from '@/lib/deadlines/open'
import { getBaseUrlForBrand, getSenderForCompany } from '@/lib/email/brand-sender'
import { getEmailService, type EmailService } from '@/lib/email/service'
import { sendOutcome } from '@/lib/email/send-outcome'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import type { Logger } from '@/lib/logger'
import { storedSkvSessionNeedsReconnect } from '@/lib/notices/predicates'
import { resolveMemberEmails } from '@/lib/notifications/member-email'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { vatReturnToSignHref } from '@/lib/vat/period-selection'
import {
  DECLARATION_REMINDER_TEMPLATE,
  declarationReminderHtml,
  declarationReminderSubject,
  declarationReminderText,
  type ReminderDeclaration,
} from './declaration-reminder-mail'
import { toReferenceUuid } from './kvittens-notification'

/** The notification_log type the migration admits (20261215211500). */
export const SKV_DECLARATION_REMINDER_TYPE = 'skv_declaration_reminder'

/** How many days ahead of the last day the reminder goes out (the day itself included). */
export const REMIND_DAYS_BEFORE = 3

/** The deadline types the reminder covers, and the declaration each is. */
const DECLARATION_OF_DEADLINE: Record<string, ReminderDeclaration> = {
  moms_monthly: 'vat',
  moms_quarterly: 'vat',
  moms_yearly: 'vat',
  arbetsgivardeklaration: 'agi',
}

/** Where each declaration is sent from in the app. */
const PAGE_OF: Record<ReminderDeclaration, string> = {
  vat: '/reports/vat-declaration',
  agi: '/salary',
}

/** Where the BankID login to Skatteverket starts, as the app's own connect buttons start it (index.ts). */
const LOGIN = '/api/extensions/ext/skatteverket/authorize'

/**
 * The link that opens the company and starts the login, for a mail about
 * these deadlines. The login comes back to the moms due, on the period and
 * the step it is sent from, as the moms page's own connect button does. With
 * only the AGI due it comes back to the connection's page, which says whether
 * the login worked; the salary pages do not.
 */
function connectLink(companyId: string, due: DueDeadline[]): string {
  const vat = due.find((d) => DECLARATION_OF_DEADLINE[d.tax_deadline_type] === 'vat')
  const back = !vat ? '/settings/skatteverket' : vat.tax_period ? vatReturnToSignHref(vat.tax_period) : PAGE_OF.vat
  return openCompanyHref(companyId, `${LOGIN}?return_to=${encodeURIComponent(back)}`)
}

export interface DeclarationReminderResult {
  /** Open moms and AGI deadlines due inside the window. */
  deadlines: number
  /** Mails that went out. */
  mailed: number
  /** Claims the database refused for another reason than a duplicate (the type not admitted yet). */
  claimRefused: number
  /** Companies whose step failed; the others went on. */
  failed: number
  /** Companies left for the next run when the time budget was spent. */
  deferred: number
}

export interface DeclarationReminderOptions {
  now?: Date
  /** Stop starting companies after this long; the next run takes the rest. */
  budgetMs?: number
}

interface DueDeadline {
  company_id: string
  tax_deadline_type: string
  tax_period: string | null
  due_date: string
}

interface TokenRow {
  user_id: string
  company_id: string
  status: string | null
  expires_at: string | null
  refresh_token: string | null
  refresh_count: number | null
}

export async function sendSkvDeclarationReminders(
  supabase: SupabaseClient,
  log: Logger,
  options: DeclarationReminderOptions = {},
): Promise<DeclarationReminderResult> {
  const started = Date.now()
  const now = options.now ?? new Date()
  const result: DeclarationReminderResult = { deadlines: 0, mailed: 0, claimRefused: 0, failed: 0, deferred: 0 }
  const email = await getEmailService()
  if (!email.isConfigured()) return result

  const today = todayIsoStockholm(now)
  const deadlines = await readDueDeadlines(supabase, today, addDaysIso(today, REMIND_DAYS_BEFORE))
  result.deadlines = deadlines.length
  if (deadlines.length === 0) return result

  const deadPeople = await readPeopleToReconnect(supabase, [...new Set(deadlines.map((d) => d.company_id))], now)
  // A person an earlier run already claimed for every deadline is left out
  // before any read of their company, so a later run spends its budget on
  // the people still owed a mail, not on checking the ones already told.
  const claimed = await readRecentClaims(supabase, [...new Set([...deadPeople.values()].flat())], now)
  const companies: Array<[string, string[], DueDeadline[]]> = []
  for (const [companyId, userIds] of deadPeople) {
    const due = deadlines.filter((d) => d.company_id === companyId)
    const references = due.map((d) => deadlineReference(companyId, d))
    const owed = userIds.filter((userId) => references.some((reference) => !claimed.has(`${userId}:${reference}`)))
    if (owed.length > 0) companies.push([companyId, owed, due])
  }
  for (const [index, [companyId, userIds, due]] of companies.entries()) {
    if (options.budgetMs !== undefined && Date.now() - started >= options.budgetMs) {
      result.deferred = companies.length - index
      log.info('declaration reminder budget spent; the next run takes the rest', { deferred: result.deferred })
      break
    }
    try {
      if (!(await hasCapability(supabase, companyId, CAPABILITY.skatteverket))) continue
      await remindCompany(supabase, log, email, companyId, userIds, due, today, result)
    } catch (err) {
      result.failed += 1
      log.warn('declaration reminder failed for a company', {
        companyId,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return result
}

/** Open moms and AGI deadlines due from `from` to `to`, both days included. */
async function readDueDeadlines(supabase: SupabaseClient, from: string, to: string): Promise<DueDeadline[]> {
  return fetchAllRows<DueDeadline>(({ from: start, to: end }) =>
    filterOpenDeadlines(
      supabase.from('deadlines').select('company_id, tax_deadline_type, tax_period, due_date'),
    )
      .in('tax_deadline_type', Object.keys(DECLARATION_OF_DEADLINE))
      .gte('due_date', from)
      .lte('due_date', to)
      .order('id')
      .range(start, end),
  )
}

/**
 * Per company, the people whose stored connection needs a new BankID login
 * now. The refresh token's ciphertext is read for a null check only. Paged:
 * a slice of companies can hold more connections than one PostgREST answer.
 */
async function readPeopleToReconnect(
  supabase: SupabaseClient,
  companyIds: string[],
  now: Date,
): Promise<Map<string, string[]>> {
  const people = new Map<string, string[]>()
  for (const ids of chunk(companyIds, ID_READ_CHUNK)) {
    const rows = await fetchAllRows<TokenRow>(({ from, to }) =>
      supabase
        .from('skatteverket_tokens')
        .select('user_id, company_id, status, expires_at, refresh_token, refresh_count')
        .in('company_id', ids)
        .order('id')
        .range(from, to),
    )
    for (const row of rows) {
      const session = {
        status: row.status,
        expires_at: row.expires_at,
        has_refresh_token: row.refresh_token !== null,
        refresh_count: row.refresh_count,
      }
      if (!storedSkvSessionNeedsReconnect(session, now)) continue
      people.set(row.company_id, [...(people.get(row.company_id) ?? []), row.user_id])
    }
  }
  return people
}

/**
 * How far back a claim on a deadline now inside the window can lie: it was
 * made at most REMIND_DAYS_BEFORE days ago, unless the deadline was re-dated
 * further out since, which the claim insert still catches.
 */
const CLAIM_LOOKBACK_DAYS = 7

/**
 * The reminder claims these people got in the last CLAIM_LOOKBACK_DAYS days,
 * as `user:reference` keys. A shortcut only: the claim insert still decides
 * who is mailed, so a claim this read misses means one extra insert, never a
 * second mail.
 */
async function readRecentClaims(supabase: SupabaseClient, userIds: string[], now: Date): Promise<Set<string>> {
  const since = new Date(now.getTime() - CLAIM_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const claimed = new Set<string>()
  for (const ids of chunk(userIds, ID_READ_CHUNK)) {
    const rows = await fetchAllRows<{ user_id: string; reference_id: string }>(({ from, to }) =>
      supabase
        .from('notification_log')
        .select('user_id, reference_id')
        .eq('notification_type', SKV_DECLARATION_REMINDER_TYPE)
        .in('user_id', ids)
        .gte('sent_at', since)
        .order('id')
        .range(from, to),
    )
    for (const row of rows) claimed.add(`${row.user_id}:${row.reference_id}`)
  }
  return claimed
}

async function remindCompany(
  supabase: SupabaseClient,
  log: Logger,
  email: EmailService,
  companyId: string,
  userIds: string[],
  dueDeadlines: DueDeadline[],
  today: string,
  result: DeclarationReminderResult,
): Promise<void> {
  const [addressOf, settings, companySettings, sender] = await Promise.all([
    // Company mail goes to active members only, at their profile address.
    resolveMemberEmails(supabase, companyId, userIds),
    supabase.from('notification_settings').select('user_id, email_enabled, tax_deadlines_enabled').in('user_id', userIds),
    supabase.from('company_settings').select('vat_filing_method').eq('company_id', companyId).maybeSingle(),
    getSenderForCompany(companyId),
  ])
  if (settings.error) throw settings.error
  if (companySettings.error) throw companySettings.error

  // Moms filed on paper is not sent from the app.
  const vatOnPaper = (companySettings.data as { vat_filing_method?: string | null } | null)?.vat_filing_method === 'paper'
  const due = dueDeadlines.filter((d) => !(vatOnPaper && DECLARATION_OF_DEADLINE[d.tax_deadline_type] === 'vat'))
  if (due.length === 0) return

  const mailOff = new Set(
    (
      (settings.data ?? []) as Array<{ user_id: string; email_enabled: boolean | null; tax_deadlines_enabled: boolean | null }>
    )
      .filter((s) => s.email_enabled === false || s.tax_deadlines_enabled === false)
      .map((s) => s.user_id),
  )
  const baseUrl = getBaseUrlForBrand(sender.brand)
  const links = {
    vat: `${baseUrl}${openCompanyHref(companyId, PAGE_OF.vat)}`,
    agi: `${baseUrl}${openCompanyHref(companyId, PAGE_OF.agi)}`,
  }
  const byDueDate = new Map<string, DueDeadline[]>()
  for (const deadline of due) byDueDate.set(deadline.due_date, [...(byDueDate.get(deadline.due_date) ?? []), deadline])

  for (const userId of userIds) {
    const address = addressOf.get(userId)
    if (!address || mailOff.has(userId)) continue
    // An archived company is told nothing (lib/company/company-access.ts), and
    // only a role that keeps the books can file or see the declarations.
    const membership = await readLiveMembership(supabase, userId, companyId)
    if (!membership || !isBookkeepingWriterRole(membership.role)) continue
    const companyName = membership.companyName ?? 'Företaget'

    for (const [dueDate, deadlines] of byDueDate) {
      const won: string[] = []
      const told: DueDeadline[] = []
      for (const deadline of deadlines) {
        const reference = deadlineReference(companyId, deadline)
        const claim = await claimReminder(supabase, companyId, userId, reference, daysBetweenIso(today, dueDate))
        if (claim === 'won') {
          won.push(reference)
          told.push(deadline)
        } else if (claim === 'refused') {
          result.claimRefused += 1
        }
      }
      if (won.length === 0) continue

      const data = {
        companyName,
        dueDate,
        declarations: [...new Set(told.map((d) => DECLARATION_OF_DEADLINE[d.tax_deadline_type]))],
        links,
        connectUrl: `${baseUrl}${connectLink(companyId, told)}`,
        appName: sender.brand?.appName,
      }
      let sent: Awaited<ReturnType<EmailService['sendEmail']>>
      try {
        sent = await email.sendEmail({
          to: address,
          subject: declarationReminderSubject(data),
          html: declarationReminderHtml(data),
          text: declarationReminderText(data),
          fromName: sender.fromName ?? undefined,
          fromAddress: sender.fromAddress ?? undefined,
          replyTo: sender.replyTo ?? undefined,
          idempotencyKey: `${DECLARATION_REMINDER_TEMPLATE}:${createHash('sha256').update(`${userId}:${won.join(',')}`).digest('hex')}`,
        })
      } catch (err) {
        sent = { success: false, error: err instanceof Error ? err.message : String(err) }
      }
      if (sent.success) {
        result.mailed += 1
        await settleClaims(supabase, userId, won, 'sent', log)
        // The address is the recipient's: not logged.
        log.info('declaration reminder sent', { template: DECLARATION_REMINDER_TEMPLATE, companyId, dueDate, messageId: sent.messageId })
      } else if (sendOutcome(sent) === 'refused') {
        // Refused by the provider: nothing went out, so a later run tries again.
        await settleClaims(supabase, userId, won, 'release', log)
        log.warn('declaration reminder refused by the provider', { template: DECLARATION_REMINDER_TEMPLATE, companyId, error: sent.error })
      } else {
        // It may have gone out: the claim stays (never twice), marked failed for whoever looks.
        await settleClaims(supabase, userId, won, 'failed', log)
        log.error('declaration reminder outcome unknown', new Error(sent.error ?? 'unknown'), {
          template: DECLARATION_REMINDER_TEMPLATE,
          companyId,
        })
      }
    }
  }
}

/**
 * The deadline's identity as the generator keys it (type and tax period,
 * deadline-generator.ts) within its company, as the uuid
 * notification_log.reference_id holds. The due date stands in only for a
 * deadline without a tax period.
 */
export function deadlineReference(companyId: string, deadline: Pick<DueDeadline, 'tax_deadline_type' | 'tax_period' | 'due_date'>): string {
  return toReferenceUuid(
    `${SKV_DECLARATION_REMINDER_TYPE}:${companyId}:${deadline.tax_deadline_type}:${deadline.tax_period ?? deadline.due_date}`,
  )
}

/**
 * Claim telling one person about one deadline. 'won': this run sends;
 * 'taken': another run did (unique violation); 'refused': the database said
 * no for another reason (the type not admitted yet), so nothing is sent.
 */
async function claimReminder(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  reference: string,
  daysBefore: number,
): Promise<'won' | 'taken' | 'refused'> {
  const { error } = await supabase.from('notification_log').insert({
    user_id: userId,
    company_id: companyId,
    notification_type: SKV_DECLARATION_REMINDER_TYPE,
    reference_id: reference,
    days_before: daysBefore,
    delivery_status: 'pending',
  })
  if (!error) return 'won'
  return error.code === '23505' ? 'taken' : 'refused'
}

/** Mark the claims of one mail sent or failed, or remove them so a later run sends. Never throws. */
async function settleClaims(
  supabase: SupabaseClient,
  userId: string,
  references: string[],
  outcome: 'sent' | 'failed' | 'release',
  log: Logger,
): Promise<void> {
  try {
    const claims = supabase.from('notification_log')
    const scoped =
      outcome === 'release' ? claims.delete() : claims.update({ delivery_status: outcome, sent_at: new Date().toISOString() })
    const { error } = await scoped
      .eq('user_id', userId)
      .eq('notification_type', SKV_DECLARATION_REMINDER_TYPE)
      .in('reference_id', references)
    if (error) throw error
  } catch (err) {
    // A claim left pending only stops a retry of this one mail.
    log.warn('declaration reminder claims not settled', {
      outcome,
      claims: references.length,
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

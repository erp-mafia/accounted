/**
 * The month's usage statements, and what is billed of them.
 *
 * Run by the monthly usage cron for the month that just ended. Every company
 * that used a priced kind gets one usage_statements row per kind it used:
 *
 *   preview    not billed, with the reason: no_price, nothing_billable
 *              (within what the month includes), billing_off (the kind is not
 *              in USAGE_BILLING_KINDS), no_consent (the charge is not open
 *              for the company, or was opened only after the month had
 *              ended, consent.ts), not_paying (nobody pays: a trial, a
 *              past-due card, a demo; paying.ts)
 *   billing    the Stripe lines are being made
 *   billed     a line at Stripe on the company's own subscription, or, for a
 *              byrå client, on its byrå's own subscription (reason
 *              byra_subscription)
 *   failed     Stripe refused something; the error is on the row
 *   manual     a byrå client its byrå covers, where the lines do not go on
 *              the byrå's own subscription (below), or a company covered by
 *              an agreement of its own without a Stripe subscription
 *              (paying.ts): billed by hand, to the byrå or to the company,
 *              listed in the result (and mailed to support by the cron),
 *              never a Stripe line
 *
 * What is billed rides the subscription, never a separate bill: one line per
 * kind ("Betalningar via banken, oktober 2026: 4 st à 2,00 kr", Stripe Tax,
 * prices exkl. moms). A monthly plan's lines wait for its next subscription
 * invoice; a yearly plan renews once a year, so its lines get an invoice for
 * the subscription each month instead of waiting, paid the way the
 * subscription is: charged to its card, or mailed with its days to pay. A
 * subscription started during the trial gets no invoice of its own: its lines
 * wait for its first payment, at the trial's end, whatever the plan.
 *
 * A byrå client's lines go on its byrå's own subscription where the byrå
 * pays for the client there (paying.ts readByraSubscriptions) and the lines
 * can simply wait for that subscription's next invoice: it renews every
 * month, or its first charge is still to come (the byrå's test runs). Each
 * line is named after its client ("Klienten AB: Betalningar via banken,
 * oktober 2026: 4 st à 2,00 kr"). No invoice is ever made for a byrå's
 * subscription here, so the lines of a client whose byrå's subscription
 * renews any other way (once a year) are billed to the byrå by hand, like
 * those of a byrå with an agreement.
 *
 * Where Stripe cannot be asked how a byrå's subscription renews, or how a
 * yearly plan is paid, nothing is made and no statement is written for those
 * lines: the company is reported as failed and a rerun bills it. Rerun the
 * same day: live bank accounts and Peppol add-ons are counted as they are
 * when it runs (counters.ts), not as they were when the month ended.
 *
 * A rerun is safe: a statement that is billed or manual is never touched again, the
 * Stripe calls carry idempotency keys, and a company left billing or failed
 * is never billed again by the cron: it is reported for a person.
 */

import type Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { peppolIncludedInPlan, type PeppolAccessRow } from '@/lib/invoices/peppol-access'
import type { Logger } from '@/lib/logger'
import { swedishMonthName } from '@/lib/payments/allowance'
import { allowanceOf, currentUsagePeriod, isUsagePeriod, usagePeriodBounds } from '@/lib/payments/usage'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { consentCovers, readConsentsDuring, type UsageConsent } from './consent'
import { countUsageByCompany } from './counters'
import { formatOre, includedThisMonth, unitPriceOreFor, USAGE_INVOICE_LABELS, USAGE_KINDS, USAGE_PRICES, usageLine, type UsageKind, type UsageLine } from './kinds'
import { readAgreementCovered, readByraAgreements, subscriptionPays, subscriptionStarting, type ByraCover, type ByraSubscription } from './paying'

export type StatementStatus = 'preview' | 'billing' | 'billed' | 'failed' | 'manual'
export type PreviewReason = 'no_price' | 'nothing_billable' | 'billing_off' | 'no_consent' | 'not_paying'
/** The reason on the statements of lines that went, or were on their way, to a byrå's own subscription. */
const BYRA_SUBSCRIPTION = 'byra_subscription'

export interface CloseUsageDeps {
  /** Null where Stripe is not configured: every statement is then a preview. */
  stripe: Stripe | null
  /** The kinds billed this run (billedUsageKinds). */
  billed: Set<UsageKind>
  log: Logger
}

export interface CloseUsageResult {
  period: string
  companies: number
  statements: number
  billed: Array<{ companyId: string; amountOre: number; invoiceId: string | null }>
  failed: Array<{ companyId: string; error: string }>
  /**
   * Lines to bill by hand (status manual): a byrå client's to its byrå, and
   * with teamId and teamName null, a company's own agreement's to the company.
   * Never the lines that went on a byrå's own subscription: those are billed.
   */
  manual: Array<{ companyId: string; teamId: string | null; teamName: string | null; lines: UsageLine[] }>
  /** Companies with a statement already billing or failed: left for a person. */
  needsAttention: string[]
}

interface ExistingStatement {
  company_id: string
  kind: UsageKind
  status: StatementStatus
}

interface CompanyContext {
  isSandbox: boolean
  subscriptionStatus: string | null
  subscriptionId: string | null
  customerId: string | null
  plan: string | null
  bankPaymentsIncluded: number
  /** The company's Peppol is part of its plan, for its price (unitPriceOreFor). */
  peppolInPlan: boolean
  /** The charges that were open at some time in the month. */
  consents: Map<UsageKind, UsageConsent>
  /** The byrå that covers the company, when one does, with its own subscription where it pays for the company there. */
  byra: ByraCover | null
  /** The company's name, read for a company its byrå pays for on the byrå's subscription: null for every other. */
  name: string | null
  /** Covered by a grant given by hand to the company itself (paying.ts agreement). */
  agreement: boolean
}

/** Ids per .in() read: a few hundred uuids would pass the URL length PostgREST takes. */
const IN_CHUNK = 100

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

async function readByCompanies<T>(service: SupabaseClient, table: string, columns: string, companyIds: string[], key = 'company_id'): Promise<T[]> {
  const rows: T[] = []
  for (const ids of chunks(companyIds, IN_CHUNK)) {
    const { data, error } = await service.from(table).select(columns).in(key, ids)
    if (error) throw new Error(`${table} read failed: ${error.message}`)
    rows.push(...((data ?? []) as T[]))
  }
  return rows
}

/** The month's statements already written: a rerun never touches what was billed. */
async function readStatements(service: SupabaseClient, period: string): Promise<ExistingStatement[]> {
  return fetchAllRows<ExistingStatement & { id: string }>(({ from, to }) =>
    service.from('usage_statements').select('id, company_id, kind, status').eq('period', period).order('id').range(from, to),
  )
}

type SubscriptionRow = { company_id: string; status: string | null; stripe_customer_id: string | null; stripe_subscription_id: string | null; plan: string | null }

async function loadCompanyContexts(service: SupabaseClient, companyIds: string[], period: string): Promise<Map<string, CompanyContext>> {
  const [settings, subscriptions, allowances, consents, byras, agreements, peppolRows] = await Promise.all([
    readByCompanies<{ company_id: string; is_sandbox: boolean | null }>(service, 'company_settings', 'company_id, is_sandbox', companyIds),
    readByCompanies<SubscriptionRow>(
      service,
      'company_subscriptions',
      'company_id, status, stripe_customer_id, stripe_subscription_id, plan',
      companyIds,
    ),
    // `*` like readBankPaymentsAllowance: a deploy a moment before its migration still reads.
    readByCompanies<{ company_id: string; monthly_payments?: number | null; purchased_packs?: number | null }>(
      service,
      'company_bank_payment_allowances',
      '*',
      companyIds,
    ),
    readConsentsDuring(service, companyIds, usagePeriodBounds(period)),
    readByraAgreements(service, companyIds),
    readAgreementCovered(service, companyIds),
    // `*` like readPeppolInPlan: a row read before included_in_plan exists is part of the plan.
    readByCompanies<Pick<PeppolAccessRow, 'company_id' | 'included_in_plan'>>(service, 'peppol_access', '*', companyIds),
  ])
  const sandbox = new Map(settings.map((r) => [r.company_id, r.is_sandbox === true]))
  const subscription = new Map(subscriptions.map((r) => [r.company_id, r]))
  const allowance = new Map(allowances.map((r) => [r.company_id, r]))
  const peppolInPlan = new Set(peppolRows.filter((r) => peppolIncludedInPlan(r)).map((r) => r.company_id))
  // A line on a byrå's subscription names its client.
  const onByraSubscription = companyIds.filter((id) => byras.get(id)?.subscription)
  const names = new Map(
    (await readByCompanies<{ id: string; name: string | null }>(service, 'companies', 'id, name', onByraSubscription, 'id')).map((r) => [r.id, r.name]),
  )
  return new Map(
    companyIds.map((id) => {
      const sub = subscription.get(id)
      return [
        id,
        {
          isSandbox: sandbox.get(id) ?? false,
          subscriptionStatus: sub?.status ?? null,
          subscriptionId: sub?.stripe_subscription_id ?? null,
          customerId: sub?.stripe_customer_id ?? null,
          plan: sub?.plan ?? null,
          bankPaymentsIncluded: allowanceOf(allowance.get(id) ?? null).included,
          peppolInPlan: peppolInPlan.has(id),
          consents: consents.get(id) ?? new Map(),
          byra: byras.get(id) ?? null,
          name: names.get(id)?.trim() || null,
          agreement: agreements.has(id),
        },
      ]
    }),
  )
}

/** Why a line is not billed, or null when it is. */
export function previewReason(line: UsageLine, billed: Set<UsageKind>, accepted: boolean, paying: boolean): PreviewReason | null {
  if (line.unit_price_ore === null) return 'no_price'
  if (line.amount_ore <= 0) return 'nothing_billable'
  if (!billed.has(line.kind)) return 'billing_off'
  if (!accepted) return 'no_consent'
  if (!paying) return 'not_paying'
  return null
}

/** A client's name on a line of its byrå's subscription: a longer one is cut, so the line stays one Stripe takes. */
const CLIENT_NAME_MAX = 100

/**
 * The line text: kind, month, count and unit price ("med antal och belopp
 * per post"). On a byrå's subscription the client's name goes first
 * ("Klienten AB: Betalningar via banken, ..."), so the byrå sees whose line
 * it is.
 */
export function invoiceLineDescription(line: UsageLine, period: string, client?: string | null): string {
  const month = `${swedishMonthName(period)} ${period.slice(0, 4)}`
  const text = `${USAGE_INVOICE_LABELS[line.kind]}, ${month}: ${line.billable} st à ${formatOre(line.unit_price_ore ?? 0)}`
  return client ? `${client.slice(0, CLIENT_NAME_MAX)}: ${text}` : text
}

function statementRow(companyId: string, period: string, line: UsageLine, status: StatementStatus, extra: Record<string, unknown> = {}) {
  return {
    company_id: companyId,
    period,
    kind: line.kind,
    used: line.used,
    included: line.included,
    billable: line.billable,
    unit_price_ore: line.unit_price_ore,
    amount_ore: line.amount_ore,
    status,
    reason: null,
    stripe_invoice_item_id: null,
    stripe_invoice_id: null,
    error: null,
    ...extra,
  }
}

async function upsertStatements(service: SupabaseClient, rows: Array<ReturnType<typeof statementRow>>): Promise<void> {
  if (rows.length === 0) return
  const { error } = await service.from('usage_statements').upsert(rows, { onConflict: 'company_id,period,kind' })
  if (error) throw new Error(`usage_statements write failed: ${error.message}`)
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500)
}

/** Billing that failed, with the Stripe lines and invoice it got as far as. */
export class UsageBillingError extends Error {
  constructor(
    message: string,
    readonly items: ReadonlyMap<UsageKind, string>,
    readonly invoiceId: string | null,
  ) {
    super(message)
    this.name = 'UsageBillingError'
  }
}

/** How an invoice is paid: charged to the card, or mailed with days to pay. */
type InvoiceCollection = Pick<Stripe.InvoiceCreateParams, 'collection_method' | 'days_until_due'>

/**
 * How the invoice of its own that a yearly plan gets for the month is paid,
 * or null for lines that wait: a monthly plan's for its next subscription
 * invoice, and those of a subscription started during the trial, whatever its
 * plan, for its first payment. The subscription says how: an invoice made
 * here does not follow it by itself, it is charged automatically unless told
 * otherwise, and Stripe mails no invoice that is charged automatically.
 * Throws when Stripe cannot be asked.
 */
async function readOwnInvoice(stripe: Stripe, context: CompanyContext): Promise<InvoiceCollection | null> {
  if (context.plan !== 'yearly' || context.subscriptionStatus === 'trialing') return null
  const { collection_method, days_until_due } = await stripe.subscriptions.retrieve(context.subscriptionId!)
  // Null for a subscription charged to its card: Stripe takes days to pay only for a mailed invoice.
  return { collection_method, days_until_due: days_until_due ?? undefined }
}

/**
 * One company's lines on its subscription: one pending item per kind for the
 * subscription, then, with `ownInvoice` (readOwnInvoice), an invoice for the
 * subscription that takes them and is charged at once or mailed. Without it
 * the items wait for the next invoice Stripe makes for the subscription.
 *
 * With `byra`, the lines go on the byrå's subscription instead, each named
 * after the client and its statements marked byra_subscription: pending
 * items only, never an invoice. The caller has seen that they can wait for
 * that subscription's next invoice (byraLinesWait).
 */
async function billCompany(input: {
  service: SupabaseClient
  stripe: Stripe
  companyId: string
  context: CompanyContext
  period: string
  lines: UsageLine[]
  ownInvoice: InvoiceCollection | null
  byra?: { subscription: ByraSubscription; client: string }
}): Promise<{ amountOre: number; invoiceId: string | null }> {
  const { service, stripe, companyId, context, period, lines, ownInvoice, byra } = input
  const customer = byra ? byra.subscription.customerId : context.customerId!
  const subscription = byra ? byra.subscription.subscriptionId : context.subscriptionId!
  const mark = byra ? { reason: BYRA_SUBSCRIPTION } : {}
  const { start, end } = usagePeriodBounds(period)
  const servicePeriod = { start: Math.floor(Date.parse(start) / 1000), end: Math.floor(Date.parse(end) / 1000) }
  const items = new Map<UsageKind, string>()
  let invoiceId: string | null = null

  try {
    await upsertStatements(service, lines.map((line) => statementRow(companyId, period, line, 'billing', mark)))
    for (const line of lines) {
      const item = await stripe.invoiceItems.create(
        {
          customer,
          subscription,
          currency: 'sek',
          amount: line.amount_ore,
          description: invoiceLineDescription(line, period, byra?.client),
          tax_behavior: 'exclusive',
          period: servicePeriod,
          metadata: {
            company_id: companyId,
            period,
            kind: line.kind,
            billable: String(line.billable),
            unit_price_ore: String(line.unit_price_ore ?? 0),
          },
        },
        { idempotencyKey: `usage-item:${companyId}:${period}:${line.kind}` },
      )
      items.set(line.kind, item.id)
    }

    if (ownInvoice) {
      // With `subscription`, the invoice takes every item pending on that
      // subscription, these among them. Stripe refuses it together with
      // pending_invoice_items_behavior, which only an invoice without one takes.
      const invoice = await stripe.invoices.create(
        {
          customer,
          subscription,
          ...ownInvoice,
          auto_advance: true,
          automatic_tax: { enabled: true },
          description: `Styckavgifter ${swedishMonthName(period)} ${period.slice(0, 4)}`,
          metadata: { company_id: companyId, period, purpose: 'usage_statement' },
        },
        { idempotencyKey: `usage-invoice:${companyId}:${period}` },
      )
      invoiceId = invoice.id
      await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: true })
    }
  } catch (err) {
    throw new UsageBillingError(errorText(err), items, invoiceId)
  }

  await upsertStatements(
    service,
    lines.map((line) =>
      statementRow(companyId, period, line, 'billed', { ...mark, stripe_invoice_item_id: items.get(line.kind), stripe_invoice_id: invoiceId }),
    ),
  )
  return { amountOre: lines.reduce((sum, line) => sum + line.amount_ore, 0), invoiceId }
}

/**
 * Whether lines put on a byrå's subscription simply wait for its next
 * invoice: its first charge is still to come (the byrå's test runs), or it
 * renews every month. The byrå price is set at Stripe and nowhere else
 * (lib/byra-billing/config.ts) and the mirror keeps only its id, so how it
 * renews is read there, once per price and run. Any other price (once a
 * year, every third month, one the mirror does not name) says no: nothing
 * here makes an invoice for a byrå's subscription, and the lines would wait
 * for one that is months away. Throws when Stripe cannot be asked; that
 * answer is not kept, so the next client asks again.
 */
async function byraLinesWait(stripe: Stripe, subscription: ByraSubscription, monthly: Map<string, boolean>): Promise<boolean> {
  if (subscription.firstChargePending) return true
  const priceId = subscription.priceId
  if (!priceId) return false
  let renewsMonthly = monthly.get(priceId)
  if (renewsMonthly === undefined) {
    const recurring = (await stripe.prices.retrieve(priceId)).recurring
    renewsMonthly = recurring?.interval === 'month' && recurring?.interval_count === 1
    monthly.set(priceId, renewsMonthly)
  }
  return renewsMonthly
}

/**
 * Close a month that has ended: write every company's statements and bill
 * what is above the included amount where the kind is billed, the charge was
 * open for the company at some time in the month (readConsentsDuring: a
 * charge opened in the hours before this run never bills the month before,
 * and one turned off in the month still bills what was used) and someone
 * pays: its own active subscription (Stripe lines), its byrå's own
 * subscription where the byrå pays for the company there and the lines can
 * wait for its next invoice (Stripe lines on the byrå's subscription, named
 * after the client), its byrå otherwise (manual, billed to the byrå by
 * hand), or an agreement of its own (manual, billed to the company by hand).
 * A byrå client is never billed on a Stripe customer of its own for what its
 * byrå covers, and a byrå's subscription takes only the clients the byrå
 * chose to pay for.
 * Refuses the current or a future month: a month still open would be billed
 * short.
 */
export async function closeUsagePeriod(service: SupabaseClient, period: string, deps: CloseUsageDeps): Promise<CloseUsageResult> {
  if (!isUsagePeriod(period) || period >= currentUsagePeriod()) {
    throw new Error(`usage period ${period} is not a closed month`)
  }
  const result: CloseUsageResult = { period, companies: 0, statements: 0, billed: [], failed: [], manual: [], needsAttention: [] }

  const counts = new Map<UsageKind, Map<string, number>>()
  for (const kind of USAGE_KINDS) counts.set(kind, await countUsageByCompany(service, kind, period))
  // What earlier months used of an amount included once (signed documents).
  const before = new Map<UsageKind, Map<string, number>>()
  for (const kind of USAGE_KINDS) {
    if (USAGE_PRICES[kind].includedOnce !== undefined) before.set(kind, await countUsageByCompany(service, kind, period, { before: true }))
  }
  const companyIds = [...new Set([...counts.values()].flatMap((byCompany) => [...byCompany.keys()]))].sort()
  if (companyIds.length === 0) return result

  const [contexts, existingRows] = await Promise.all([loadCompanyContexts(service, companyIds, period), readStatements(service, period)])
  const existing = new Map(existingRows.map((r) => [`${r.company_id}:${r.kind}`, r.status] as const))
  // How each byrå price renews, as Stripe answered this run (byraLinesWait).
  const byraPriceMonthly = new Map<string, boolean>()
  // The byråer already said to be billed by hand for how their subscription renews: one log line each.
  const byHandSaid = new Set<string>()

  for (const companyId of companyIds) {
    const context = contexts.get(companyId)!
    const lines = USAGE_KINDS.map((kind) => {
      const included = kind === 'bank_payment'
        ? context.bankPaymentsIncluded
        : before.has(kind)
          ? includedThisMonth(kind, before.get(kind)?.get(companyId) ?? 0)
          : null
      return usageLine(kind, counts.get(kind)?.get(companyId) ?? 0, included, unitPriceOreFor(kind, { peppolInPlan: context.peppolInPlan }))
    }).filter((line) => line.used > 0)
    result.companies += 1

    const stuck = lines.filter((line) => {
      const status = existing.get(`${companyId}:${line.kind}`)
      return status === 'billing' || status === 'failed'
    })
    if (stuck.length > 0) {
      // Half-made or refused lines: a person decides, the cron never bills this company again.
      result.needsAttention.push(companyId)
      deps.log.warn('usage statement left for a person', { companyId, period, kinds: stuck.map((l) => l.kind) })
      continue
    }

    const open = lines.filter((line) => {
      const status = existing.get(`${companyId}:${line.kind}`)
      return status !== 'billed' && status !== 'manual'
    })
    const facts = {
      isSandbox: context.isSandbox,
      status: context.subscriptionStatus,
      customerId: context.customerId,
      subscriptionId: context.subscriptionId,
    }
    // A subscription started during the trial pays too: its lines wait for its first payment (readOwnInvoice).
    const subscribed = subscriptionPays(facts) || subscriptionStarting(facts)
    const ownSubscription = !!deps.stripe && subscribed
    const byra = ownSubscription || context.isSandbox ? null : context.byra
    // Never beside a subscription that pays, even where Stripe is not configured here.
    const agreement = context.agreement && !subscribed && !context.isSandbox && !byra
    const paying = ownSubscription || byra !== null || agreement
    const toBill: UsageLine[] = []
    const previews: Array<ReturnType<typeof statementRow>> = []
    for (const line of open) {
      const reason = previewReason(line, deps.billed, consentCovers(context.consents.get(line.kind), line.kind, line.unit_price_ore), paying)
      if (reason) previews.push(statementRow(companyId, period, line, 'preview', { reason }))
      else toBill.push(line)
    }
    await upsertStatements(service, previews)
    result.statements += previews.length

    if (toBill.length === 0) continue
    // The byrå pays for the company on its own subscription: the lines go there where they can wait for its next invoice.
    let onByra: { subscription: ByraSubscription; client: string } | undefined
    const stripe = deps.stripe
    const byraSubscription = byra?.subscription
    if (byra && byraSubscription && stripe) {
      let wait: boolean
      try {
        wait = await byraLinesWait(stripe, byraSubscription, byraPriceMonthly)
      } catch (err) {
        // Nothing was made at Stripe, so no statement is written: these lines stay open and a rerun bills them.
        const error = errorText(err)
        deps.log.error('byrå price not read: usage lines left for a rerun', { companyId, teamId: byra.teamId, period, priceId: byraSubscription.priceId, error })
        result.failed.push({ companyId, error })
        continue
      }
      if (wait) onByra = { subscription: byraSubscription, client: context.name ?? companyId }
      else if (!byHandSaid.has(byra.teamId)) {
        byHandSaid.add(byra.teamId)
        deps.log.info('byrå subscription does not renew every month: the usage lines of its clients are billed by hand', {
          teamId: byra.teamId,
          period,
          priceId: byraSubscription.priceId,
        })
      }
    }
    if (byra && !onByra) {
      // The byrå's agreement, or a subscription of its own that takes no lines: behind on a payment, or not renewing every month.
      await upsertStatements(service, toBill.map((line) => statementRow(companyId, period, line, 'manual', { reason: 'byra_agreement' })))
      result.statements += toBill.length
      result.manual.push({ companyId, teamId: byra.teamId, teamName: byra.teamName, lines: toBill })
      continue
    }
    if (agreement) {
      await upsertStatements(service, toBill.map((line) => statementRow(companyId, period, line, 'manual', { reason: 'own_agreement' })))
      result.statements += toBill.length
      result.manual.push({ companyId, teamId: null, teamName: null, lines: toBill })
      continue
    }
    // The plan and status are the company's own: they say nothing about its byrå's subscription.
    let ownInvoice: InvoiceCollection | null = null
    if (!onByra) {
      try {
        ownInvoice = await readOwnInvoice(deps.stripe!, context)
      } catch (err) {
        // Nothing was made at Stripe, so no statement is written: these lines stay open and a rerun bills them.
        const error = errorText(err)
        deps.log.error('subscription not read: usage lines left for a rerun', { companyId, period, subscriptionId: context.subscriptionId, error })
        result.failed.push({ companyId, error })
        continue
      }
    }
    try {
      const billed = await billCompany({ service, stripe: deps.stripe!, companyId, context, period, lines: toBill, ownInvoice, byra: onByra })
      result.billed.push({ companyId, ...billed })
      result.statements += toBill.length
    } catch (err) {
      // One company's failure is its own: every other company, a byrå's other clients among them, is
      // still billed. The failed rows are the record of what Stripe holds: each carries the id of the
      // item that was made for its kind, and such an item stays pending on the subscription and is
      // charged with its next invoice. For a byrå client (reason byra_subscription) that subscription
      // is the byrå's. A person then either makes the missing items there and sets the rows to billed,
      // or deletes the items that were made and bills the lines by hand: the cron never bills them again.
      const error = errorText(err)
      const items = err instanceof UsageBillingError ? err.items : new Map<UsageKind, string>()
      const invoiceId = err instanceof UsageBillingError ? err.invoiceId : null
      deps.log.error('usage billing failed', { companyId, period, invoiceId, items: items.size, error })
      result.failed.push({ companyId, error })
      const mark = onByra ? { reason: BYRA_SUBSCRIPTION } : {}
      await upsertStatements(
        service,
        toBill.map((line) =>
          statementRow(companyId, period, line, 'failed', { ...mark, error, stripe_invoice_item_id: items.get(line.kind) ?? null, stripe_invoice_id: invoiceId }),
        ),
      ).catch((writeErr) => deps.log.error('usage statement failure not recorded', { companyId, period, error: errorText(writeErr) }))
    }
  }
  return result
}

/** The month before `period` (YYYY-MM): what the cron on the 1st closes. */
export function previousUsagePeriod(period: string = currentUsagePeriod()): string {
  const [year, month] = period.split('-').map(Number)
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`
}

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
 *   billed     a line at Stripe on the subscription that pays: the company's
 *              own, or, for a byrå client the byrå pays for on the byrå's
 *              own subscription, that one (reason byra_subscription)
 *   failed     Stripe refused something; the error is on the row
 *   manual     a byrå client covered by its byrå's agreement, or by a byrå
 *              subscription that cannot be charged now, or a company covered
 *              by an agreement of its own without a Stripe subscription
 *              (paying.ts): billed by hand, to the byrå or to the company,
 *              listed in the result (and mailed to support by the cron),
 *              never a Stripe line
 *
 * What is billed rides the subscription, never a separate bill: one line per
 * kind ("Betalningar via banken, oktober 2026: 4 st à 2,00 kr", Stripe Tax,
 * prices exkl. moms). A monthly plan's lines wait for its next subscription
 * invoice; a yearly plan renews once a year, so its lines get an invoice for
 * the subscription each month instead of waiting. A subscription started
 * during the trial gets no invoice of its own: its lines wait for its first
 * payment, at the trial's end, whatever the plan.
 *
 * A byrå's own subscription takes the lines of every client it pays for
 * there the same way, each line named after its client ("Klienten AB:
 * Betalningar via banken, oktober 2026: 4 st à 2,00 kr"): they wait for the
 * subscription's next invoice, or for its first payment while the byrå's
 * test runs, and a subscription that renews once a year gets one invoice a
 * month for all its clients' lines.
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
import { consentCovers, readOpenConsentsByCompany, type UsageConsent } from './consent'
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
  consents: Map<UsageKind, UsageConsent>
  /** The byrå that covers the company, when one does, with its own subscription where the lines go on it. */
  byra: ByraCover | null
  /** The company's name, read for a company whose lines go on its byrå's subscription: null for every other. */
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

async function loadCompanyContexts(service: SupabaseClient, companyIds: string[]): Promise<Map<string, CompanyContext>> {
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
    readOpenConsentsByCompany(service, companyIds),
    readByraAgreements(service, companyIds),
    readAgreementCovered(service, companyIds),
    // `*` like readPeppolInPlan: a row read before included_in_plan exists is part of the plan.
    readByCompanies<Pick<PeppolAccessRow, 'company_id' | 'included_in_plan'>>(service, 'peppol_access', '*', companyIds),
  ])
  const sandbox = new Map(settings.map((r) => [r.company_id, r.is_sandbox === true]))
  const subscription = new Map(subscriptions.map((r) => [r.company_id, r]))
  const allowance = new Map(allowances.map((r) => [r.company_id, r]))
  const peppolInPlan = new Set(peppolRows.filter((r) => peppolIncludedInPlan(r)).map((r) => r.company_id))
  // A line on a byrå's invoice names its client.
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

/**
 * The charge as it stood for a month that has ended: the open row when it
 * was accepted before the month ended, else none. The close runs hours into
 * the next month and reads the rows open then, and a kind counted as a state
 * (a live bank account, the Peppol add-on) is counted as it stands at the
 * run: a charge opened in those hours would otherwise bill a month in which
 * the stop still held.
 */
export function consentOpenIn(consent: UsageConsent | undefined, period: string): UsageConsent | undefined {
  if (!consent) return undefined
  return Date.parse(consent.accepted_at) < Date.parse(usagePeriodBounds(period).end) ? consent : undefined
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

/** A client's name on a byrå's invoice line: a longer one is cut, so the line stays one Stripe takes. */
const CLIENT_NAME_MAX = 100

/**
 * The line text: kind, month, count and unit price ("med antal och belopp
 * per post"). On a byrå's invoice the client's name goes first ("Klienten
 * AB: Betalningar via banken, ..."), so the byrå sees whose line it is.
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

/** The Stripe subscription lines go on: a company's own, or its byrå's. */
interface BillTo {
  customerId: string
  subscriptionId: string
  /**
   * The subscription renews once a year and has had its first charge: its
   * lines get an invoice for the subscription now. Otherwise they wait for
   * its next invoice: a monthly renewal, or the first payment of a
   * subscription started during a trial, whatever it renews by.
   */
  invoiceNow: boolean
  /** That invoice's idempotency key and metadata: one invoice per payer, month and run that bills it. */
  invoiceKey: string
  invoiceMetadata: Record<string, string>
  /** Written on the statements beside their status: byra_subscription on a byrå's subscription, null on the company's own. */
  reason: string | null
}

/** One company's lines to bill. `client` is its name, on a byrå's subscription: first in each line's text. */
interface BillLines {
  companyId: string
  client: string | null
  lines: UsageLine[]
}

/** How billing one company's lines went: the Stripe lines and invoice it got as far as, and the error when it failed. */
interface BillOutcome extends BillLines {
  items: Map<UsageKind, string>
  invoiceId: string | null
  error: string | null
}

/** A byrå's own subscription and the lines of the clients it pays for there. */
interface ByraBill {
  subscription: ByraSubscription
  companies: BillLines[]
}

/**
 * Lines on one subscription: a company's own, or a byrå's with the lines of
 * every client it pays for there. One pending item per company and kind for
 * the subscription, then, where it renews once a year (invoiceNow), one
 * invoice for the subscription that takes them and is charged at once. A
 * monthly subscription's items wait for its next invoice, and so do the
 * items of a subscription whose first charge is still to come, whatever it
 * renews by: they are charged with its first payment.
 *
 * Never throws for one company's failure: its outcome carries the error, and
 * the other companies on the subscription are billed. An invoice that fails
 * fails every company it was for, with the items they have.
 */
async function billSubscription(input: {
  service: SupabaseClient
  stripe: Stripe
  to: BillTo
  period: string
  companies: BillLines[]
}): Promise<BillOutcome[]> {
  const { service, stripe, to, period } = input
  const { start, end } = usagePeriodBounds(period)
  const servicePeriod = { start: Math.floor(Date.parse(start) / 1000), end: Math.floor(Date.parse(end) / 1000) }
  const outcomes: BillOutcome[] = input.companies.map((company) => ({ ...company, items: new Map(), invoiceId: null, error: null }))
  const writeBilled = (outcome: BillOutcome) =>
    upsertStatements(
      service,
      outcome.lines.map((line) =>
        statementRow(outcome.companyId, period, line, 'billed', {
          reason: to.reason,
          stripe_invoice_item_id: outcome.items.get(line.kind),
          stripe_invoice_id: outcome.invoiceId,
        }),
      ),
    )

  for (const outcome of outcomes) {
    const { companyId, lines } = outcome
    try {
      await upsertStatements(service, lines.map((line) => statementRow(companyId, period, line, 'billing', { reason: to.reason })))
      for (const line of lines) {
        const item = await stripe.invoiceItems.create(
          {
            customer: to.customerId,
            subscription: to.subscriptionId,
            currency: 'sek',
            amount: line.amount_ore,
            description: invoiceLineDescription(line, period, outcome.client),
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
        outcome.items.set(line.kind, item.id)
      }
      if (!to.invoiceNow) await writeBilled(outcome)
    } catch (err) {
      outcome.error = errorText(err)
    }
  }

  const invoiced = to.invoiceNow ? outcomes.filter((outcome) => outcome.error === null) : []
  if (invoiced.length > 0) {
    let invoiceId: string | null = null
    let error: string | null = null
    try {
      // With `subscription`, the invoice takes every item pending on that
      // subscription, these among them. Stripe refuses it together with
      // pending_invoice_items_behavior, which only an invoice without one takes.
      const invoice = await stripe.invoices.create(
        {
          customer: to.customerId,
          subscription: to.subscriptionId,
          collection_method: 'charge_automatically',
          auto_advance: true,
          automatic_tax: { enabled: true },
          description: `Styckavgifter ${swedishMonthName(period)} ${period.slice(0, 4)}`,
          metadata: to.invoiceMetadata,
        },
        { idempotencyKey: to.invoiceKey },
      )
      invoiceId = invoice.id
      await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: true })
    } catch (err) {
      error = errorText(err)
    }
    for (const outcome of invoiced) {
      outcome.invoiceId = invoiceId
      outcome.error = error
      if (error === null) {
        await writeBilled(outcome).catch((err) => {
          outcome.error = errorText(err)
        })
      }
    }
  }
  return outcomes
}

/**
 * Whether a byrå's subscription renews once a year. The byrå price is set at
 * Stripe and nowhere else (lib/byra-billing/config.ts) and the mirror keeps
 * only its id, so its interval is read there, once per price and run. A
 * subscription whose price the mirror does not name waits for its next
 * invoice, like one that renews every month.
 */
async function renewsYearly(stripe: Stripe, priceId: string | null, known: Map<string, boolean>): Promise<boolean> {
  if (!priceId) return false
  let yearly = known.get(priceId)
  if (yearly === undefined) {
    yearly = (await stripe.prices.retrieve(priceId)).recurring?.interval === 'year'
    known.set(priceId, yearly)
  }
  return yearly
}

/**
 * Close a month that has ended: write every company's statements and bill
 * what is above the included amount where the kind is billed, the charge was
 * open for the company before the month ended (consentOpenIn) and someone
 * pays: its own active subscription (Stripe lines), its byrå's own
 * subscription where the byrå pays for the company there (Stripe lines on
 * the byrå's subscription, named after the client), its byrå's agreement
 * (manual, billed to the byrå by hand), or an agreement of its own (manual,
 * billed to the company by hand). A byrå client is never billed on a Stripe
 * customer of its own for what its byrå covers, and a byrå's subscription
 * takes only the clients the byrå chose to pay for (paying.ts
 * readByraSubscriptions).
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

  const [contexts, existingRows] = await Promise.all([loadCompanyContexts(service, companyIds), readStatements(service, period)])
  const existing = new Map(existingRows.map((r) => [`${r.company_id}:${r.kind}`, r.status] as const))
  // The lines that go on a byrå's own subscription, by byrå: billed after the
  // loop, a byrå's clients together, so a yearly one gets one invoice for them all.
  const byraBills = new Map<string, ByraBill>()

  /** What billing came to, company by company: billed, or failed with the error and what Stripe made on its statements. */
  const settle = async (outcomes: BillOutcome[], reason: string | null) => {
    for (const { companyId, lines, items, invoiceId, error } of outcomes) {
      if (error === null) {
        result.billed.push({ companyId, amountOre: lines.reduce((sum, line) => sum + line.amount_ore, 0), invoiceId })
        result.statements += lines.length
        continue
      }
      deps.log.error('usage billing failed', { companyId, period, invoiceId, items: items.size, error })
      result.failed.push({ companyId, error })
      await upsertStatements(
        service,
        lines.map((line) =>
          statementRow(companyId, period, line, 'failed', { reason, error, stripe_invoice_item_id: items.get(line.kind) ?? null, stripe_invoice_id: invoiceId }),
        ),
      ).catch((writeErr) => deps.log.error('usage statement failure not recorded', { companyId, period, error: errorText(writeErr) }))
    }
  }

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
    // A subscription started during the trial pays too: its lines wait for its first payment (billSubscription).
    const subscribed = subscriptionPays(facts) || subscriptionStarting(facts)
    const ownSubscription = !!deps.stripe && subscribed
    const byra = ownSubscription || context.isSandbox ? null : context.byra
    // Never beside a subscription that pays, even where Stripe is not configured here.
    const agreement = context.agreement && !subscribed && !context.isSandbox && !byra
    const paying = ownSubscription || byra !== null || agreement
    const toBill: UsageLine[] = []
    const previews: Array<ReturnType<typeof statementRow>> = []
    for (const line of open) {
      const consent = consentOpenIn(context.consents.get(line.kind), period)
      const reason = previewReason(line, deps.billed, consentCovers(consent, line.kind, line.unit_price_ore), paying)
      if (reason) previews.push(statementRow(companyId, period, line, 'preview', { reason }))
      else toBill.push(line)
    }
    await upsertStatements(service, previews)
    result.statements += previews.length

    if (toBill.length === 0) continue
    const byraSubscription = deps.stripe ? byra?.subscription : undefined
    if (byra && byraSubscription) {
      // The byrå pays for the company on its own subscription: the lines go there, never to the byrå by hand.
      let bill = byraBills.get(byra.teamId)
      if (!bill) {
        bill = { subscription: byraSubscription, companies: [] }
        byraBills.set(byra.teamId, bill)
      }
      bill.companies.push({ companyId, client: context.name ?? companyId, lines: toBill })
      continue
    }
    if (byra) {
      // The byrå's agreement, or a byrå subscription that takes no lines now (behind on a payment): a person bills the byrå.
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
    const outcomes = await billSubscription({
      service,
      stripe: deps.stripe!,
      period,
      to: {
        customerId: context.customerId!,
        subscriptionId: context.subscriptionId!,
        // A subscription started during the trial waits for its first payment, whatever its plan.
        invoiceNow: context.plan === 'yearly' && context.subscriptionStatus !== 'trialing',
        invoiceKey: `usage-invoice:${companyId}:${period}`,
        invoiceMetadata: { company_id: companyId, period, purpose: 'usage_statement' },
        reason: null,
      },
      companies: [{ companyId, client: null, lines: toBill }],
    })
    await settle(outcomes, null)
  }

  const yearly = new Map<string, boolean>()
  for (const [teamId, { subscription, companies }] of byraBills) {
    const stripe = deps.stripe!
    let outcomes: BillOutcome[]
    try {
      outcomes = await billSubscription({
        service,
        stripe,
        period,
        to: {
          customerId: subscription.customerId,
          subscriptionId: subscription.subscriptionId,
          // While the byrå's test runs the subscription waits for its first payment, whatever it renews by.
          invoiceNow: !subscription.firstChargePending && (await renewsYearly(stripe, subscription.priceId, yearly)),
          // Keyed on the first client it bills: a rerun that bills other clients of the byrå gets an
          // invoice of its own, never the finalized one of the earlier run. Never a company id in the
          // metadata: the invoice is the byrå's, for all its clients.
          invoiceKey: `usage-invoice:team:${teamId}:${period}:${companies[0]!.companyId}`,
          invoiceMetadata: { team_id: teamId, period, purpose: 'usage_statement' },
          reason: BYRA_SUBSCRIPTION,
        },
        companies,
      })
    } catch (err) {
      // The price could not be read: nothing was made at Stripe for any of the byrå's clients.
      const error = errorText(err)
      outcomes = companies.map((company) => ({ ...company, items: new Map<UsageKind, string>(), invoiceId: null, error }))
    }
    await settle(outcomes, BYRA_SUBSCRIPTION)
  }
  return result
}

/** The month before `period` (YYYY-MM): what the cron on the 1st closes. */
export function previousUsagePeriod(period: string = currentUsagePeriod()): string {
  const [year, month] = period.split('-').map(Number)
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`
}

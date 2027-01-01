/**
 * A company at Nordea pays a bankgiro or plusgiro number only from its
 * PlusGiro account (../../nordea-giro.ts). Every door that makes, hands out
 * or signs such a payment, over the same accounts: from the ordinary account
 * it is refused before the bank is asked, with what to do instead, and an
 * account the rule says nothing about pays as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { ConnectorCallError } from '@/lib/connect/instance/connector-fetch'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { toPaymentProviderError } from '@/lib/payments/initiation/connect'
import {
  PaymentProviderError,
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentInitiationProvider,
} from '@/lib/payments/initiation/provider'
import { createTableMockSupabase, makeSwedishIban } from '@/tests/helpers'
import type { PaymentOrderRow } from '../types'
import { batch, COMPANY, fakeProvider, holdSigning, invoiceFor, order, SIGNER, USER } from './fixtures'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/email/brand-sender', () => ({ getBaseUrlForCompany: vi.fn().mockResolvedValue('https://app.accounted.se') }))
vi.mock('@/lib/auth/resource-psu', () => ({ storedBatchPsu: vi.fn().mockResolvedValue(null), rememberBatchPsu: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/payments/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/usage')>()),
  readBankPaymentsMonth: vi
    .fn()
    .mockResolvedValue({ period: '2026-10', sent: [], included_payments: 10, cap_payments: 10, extra_offered: false, billed_above_included: false }),
}))

import { preparePaymentOrders } from '../prepare'
import { prepareManualPaymentOrder } from '../prepare-manual'
import { prepareSkattekontoPaymentOrder } from '../prepare-skattekonto'
import { startPaymentSigning } from '../signing'
import { issuePaymentSigningLink, previewPaymentSigningLink } from '../signing-links'

// A Friday; Skatteverket draws the next charge on Thursday 2026-11-12.
const TODAY = '2026-10-16'
const DUE = '2026-11-12'

interface Account {
  id: string
  name: string
  ledger_account: string
  iban: string
  currency: string
  enabled: boolean
  is_primary: boolean
  bank_connection: { bank_name: string; bic: string | null; affiliated_aspsp_id: null; psu_type: string | null }
}

function account(id: string, name: string, ledger: string, iban: string, connection: Partial<Account['bank_connection']> = {}): Account {
  return {
    id,
    name,
    ledger_account: ledger,
    iban,
    currency: 'SEK',
    enabled: true,
    is_primary: ledger === '1930',
    bank_connection: { bank_name: 'Nordea', bic: 'NDEASESS', affiliated_aspsp_id: null, psu_type: 'business', ...connection },
  }
}

/** The company's ordinary account at Nordea: bank code 300. */
const ORDINARY = account('acct-ordinary', 'Företagskonto', '1930', makeSwedishIban('300'))
/** Its PlusGiro account: bank code 950. */
const PLUSGIRO = account('acct-plusgiro', 'Plusgirokonto', '1920', makeSwedishIban('950'))

/** At Nordea, with a bank code the rule does not know. */
const UNKNOWN = account('acct-unknown', 'Konto', '1930', makeSwedishIban('310'))

/** Every account that pays as before: the rule does not cover it, or is not certain of it. */
const UNCHANGED: Array<[string, Account]> = [
  ['a PlusGiro account', PLUSGIRO],
  ['an account at another bank', account('acct-seb', 'Företagskonto', '1930', makeSwedishIban('500'), { bank_name: 'SEB', bic: 'ESSESESS' })],
  ["the owner's private agreement", account('acct-private', 'Personkonto', '1930', ORDINARY.iban, { psu_type: 'personal' })],
  ['a Nordea account whose bank code the rule does not know', UNKNOWN],
  ['a connection that never said business or private', account('acct-legacy', 'Företagskonto', '1930', ORDINARY.iban, { psu_type: null })],
]

const SUPPLIERS = [
  { id: 'sup-bg', name: 'Bankgirot AB', bankgiro: '5050-1055', plusgiro: null, bank_account: null, clearing_number: null, account_number: null },
  { id: 'sup-pg', name: 'Plusgirot AB', bankgiro: null, plusgiro: '12345-5', bank_account: null, clearing_number: null, account_number: null },
  { id: 'sup-ba', name: 'Bankkontot AB', bankgiro: null, plusgiro: null, bank_account: null, clearing_number: '6000', account_number: '123456789' },
]

function invoice(id: string, supplierId: string) {
  return {
    id,
    supplier_id: supplierId,
    status: 'approved',
    approved_at: '2026-10-01T08:00:00Z',
    due_date: '2026-10-30',
    remaining_amount: 737.5,
    currency: 'SEK',
    is_credit_note: false,
    payment_reference: null,
    supplier_invoice_number: `F-${id}`,
    payee_bankgiro: null,
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
  }
}

const INVOICES = [invoice('bg', 'sup-bg'), invoice('pg', 'sup-pg'), invoice('ba', 'sup-ba')]

const MANUAL = {
  amount: 25000,
  message: 'Amortering lån',
  counterAccount: '2393',
  idempotencyKey: '7d1b1f56-9a4e-4c6c-8a35-2f0f3f7a1e11',
  today: TODAY,
}

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext
let provider: PaymentInitiationProvider

/** cash_accounts as the company holds them: one by its id, or all of them. */
function connect(accounts: Account[]): void {
  db.setTable('cash_accounts', (calls) => {
    if (!calls.some((c) => c.method === 'maybeSingle')) return { data: accounts }
    const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
    return { data: accounts.find((a) => a.id === id) ?? null }
  })
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.accounted.se')
  resetPaymentInitiationProviders()
  provider = fakeProvider()
  registerPaymentInitiationProvider(provider)
  db = createTableMockSupabase({
    supplier_invoices: (calls) => ({
      data: (() => {
        const ids = calls.find((c) => c.method === 'in' && c.args[0] === 'id')?.args[1] as string[] | undefined
        const rows = [...INVOICES, invoiceFor('o1'), invoiceFor('o2')] as Array<{ id: string }>
        return ids ? rows.filter((row) => ids.includes(row.id)) : rows
      })(),
    }),
    suppliers: { data: SUPPLIERS },
    supplier_payment_batch_items: { data: [] },
    payment_orders: { data: [] },
    payment_order_events: { data: null },
    payment_signing_links: { data: [] },
    company_members: { data: { role: 'owner' } },
    companies: { data: { name: 'Bolaget AB', org_number: '554466-8808', entity_type: 'aktiebolag', team_id: null } },
    company_settings: { data: { org_number: '554466-8808', is_sandbox: false } },
    profiles: { data: { full_name: 'Anna Ägare' } },
    bankid_identities: { data: null },
    chart_of_accounts: { data: { account_number: '2393', account_class: 2, is_active: true } },
    skattekonto_transactions: { data: [{ transaktionsdatum: DUE, forfallodatum: DUE, belopp_skatteverket: -12000 }] },
    extension_data: { data: null },
    'rpc:create_payment_orders': { data: { ok: true, orders: [] } },
    'rpc:create_skattekonto_payment_order': { data: { ok: true, order: { id: 'order-tax', status: 'draft' } } },
    'rpc:create_manual_payment_order': { data: { ok: true, order: { id: 'order-manual', status: 'draft' } } },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: USER, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never }
  connect([PLUSGIRO, ORDINARY])
})

afterEach(() => vi.unstubAllEnvs())

const CREATE_RPCS = ['rpc:create_payment_orders', 'rpc:create_skattekonto_payment_order', 'rpc:create_manual_payment_order'] as const

/** Every draft a door wrote, whichever of the three made it. */
function created(): Array<Record<string, unknown>> {
  return CREATE_RPCS.flatMap((rpc) => db.findCalls(rpc, 'rpc').map(([args]) => args as Record<string, unknown>))
}

/** Nothing was drafted, and the bank was never asked. */
function expectNothingCreated(): void {
  expect(created()).toEqual([])
  expect(provider.createPayment).not.toHaveBeenCalled()
}

type Door = [name: string, pay: (cashAccountId: string) => Promise<OperationOutcome<unknown>>]

/** The doors that make a payment to a giro number. */
const DOORS: Door[] = [
  ['one supplier invoice', (cashAccountId) => preparePaymentOrders(ctx, { supplierInvoiceIds: ['bg'], cashAccountId, today: TODAY })],
  ['a batch of supplier invoices', (cashAccountId) => preparePaymentOrders(ctx, { supplierInvoiceIds: ['bg', 'pg'], cashAccountId, today: TODAY })],
  ['a payment to the skattekonto', (cashAccountId) => prepareSkattekontoPaymentOrder(ctx, { cashAccountId, amount: 12000, today: TODAY })],
  [
    'a payment by hand to a bankgiro',
    (cashAccountId) => prepareManualPaymentOrder(ctx, { ...MANUAL, cashAccountId, payee: { type: 'bankgiro', number: '5050-1055', name: 'Långivaren AB' } }),
  ],
  [
    'a payment by hand to a plusgiro',
    (cashAccountId) => prepareManualPaymentOrder(ctx, { ...MANUAL, cashAccountId, payee: { type: 'plusgiro', number: '12345-5', name: 'Långivaren AB' } }),
  ],
]

/** The same checks without writing anything: the dialogs' previews, the v1 dry run and the MCP staging. */
const PREVIEWS: Door[] = [
  ['the supplier invoice preview', (cashAccountId) => preparePaymentOrders(ctx, { supplierInvoiceIds: ['bg', 'pg'], cashAccountId, today: TODAY, dryRun: true })],
  ['the skattekonto preview', (cashAccountId) => prepareSkattekontoPaymentOrder(ctx, { cashAccountId, amount: 12000, today: TODAY, dryRun: true })],
]

describe('from the ordinary account at Nordea', () => {
  it.each([...DOORS, ...PREVIEWS])('%s is refused before anything is drafted, naming the PlusGiro account', async (_name, pay) => {
    const refused = await pay(ORDINARY.id)

    expect(refused).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED',
      details: { suggested_cash_account_id: PLUSGIRO.id },
      messageSv: expect.stringContaining('Betala från Plusgirokonto (1920) i stället.'),
      messageEn: expect.stringContaining('Pay from Plusgirokonto (1920) instead.'),
    })
    expectNothingCreated()
  })

  it.each([...DOORS, ...PREVIEWS])('%s says to connect the PlusGiro account or pay in the bank app when none is connected', async (_name, pay) => {
    connect([ORDINARY])

    const refused = await pay(ORDINARY.id)

    expect(refused).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED',
      details: { suggested_cash_account_id: null },
      messageSv: expect.stringMatching(/Koppla plusgirokontot under Inställningar → Källor, eller betala i Nordeas egen app\.$/),
      messageEn: expect.stringMatching(/Connect the PlusGiro account under Settings → Sources, or pay in Nordea's own app\.$/),
    })
    expectNothingCreated()
  })

  it.each([
    ['previewed', true],
    ['made', false],
  ])("a payment to the skattekonto %s is refused with its OCR number, amount and day, to pay in the bank's own app", async (_name, dryRun) => {
    const fromPlusgiro = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: PLUSGIRO.id, today: TODAY, dryRun: true })
    if (!fromPlusgiro.ok || !fromPlusgiro.dryRun) throw new Error(`unexpected: ${JSON.stringify(fromPlusgiro)}`)

    const refused = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: ORDINARY.id, today: TODAY, dryRun })

    if (refused.ok) throw new Error('expected a refusal')
    // The payment the PlusGiro account would make, but for the account.
    expect(refused.details?.payment).toEqual({ ...fromPlusgiro.preview, cash_account_id: ORDINARY.id })
    expect(refused.details?.payment).toMatchObject({ amount: 12000, reference: { type: 'ocr', value: expect.stringMatching(/^\d{10,}$/) } })
    expectNothingCreated()
  })

  it('says first that nothing is due on the skattekonto, or that its OCR number is missing: no account would pay it', async () => {
    const pay = () => prepareSkattekontoPaymentOrder(ctx, { cashAccountId: ORDINARY.id, today: TODAY, dryRun: true })
    db.setTable('skattekonto_transactions', { data: [] })
    expect(await pay()).toMatchObject({ ok: false, code: 'SKATTEKONTO_PAYMENT_NOTHING_DUE' })
    db.setTable('skattekonto_transactions', { data: [{ transaktionsdatum: DUE, forfallodatum: DUE, belopp_skatteverket: -12000 }] })
    db.setTable('company_settings', { data: { org_number: null, is_sandbox: false } })
    db.setTable('companies', { data: { name: 'Bolaget AB', org_number: null, entity_type: 'aktiebolag', team_id: null } })
    expect(await pay()).toMatchObject({ ok: false, code: 'SKATTEKONTO_PAYMENT_OCR_MISSING' })
  })

  it('skips the giro payees of a batch and drafts the payment to a bank account as before', async () => {
    const result = await preparePaymentOrders(ctx, { supplierInvoiceIds: ['bg', 'pg', 'ba'], cashAccountId: ORDINARY.id, today: TODAY })

    if (!result.ok || result.dryRun) throw new Error(`unexpected: ${JSON.stringify(result)}`)
    expect(result.data.skipped).toEqual([
      { supplier_invoice_id: 'bg', reason: 'plusgiro_account_required' },
      { supplier_invoice_id: 'pg', reason: 'plusgiro_account_required' },
    ])
    const [{ p_orders: orders }] = created() as [{ p_orders: Array<Record<string, unknown>> }]
    expect(orders).toEqual([expect.objectContaining({ supplier_invoice_id: 'ba', payee_type: 'bank_account', payee_clearing: '6000', cash_account_id: ORDINARY.id })])
  })

  it('drafts a payment by hand to a bank account as before', async () => {
    const result = await prepareManualPaymentOrder(ctx, {
      ...MANUAL,
      cashAccountId: ORDINARY.id,
      payee: { type: 'bank_account', clearing: '6000', account: '123456789', name: 'Anna Andersson' },
    })
    expect(result.ok).toBe(true)
    expect(created()).toEqual([expect.objectContaining({ p_payee_type: 'bank_account', p_cash_account_id: ORDINARY.id })])
  })

  it('still says what else stands in the way of a batch where no invoice can be paid from any account', async () => {
    db.setTable('supplier_invoices', { data: [{ ...INVOICES[0], status: 'paid' }] })
    expect(await preparePaymentOrders(ctx, { supplierInvoiceIds: ['bg'], cashAccountId: ORDINARY.id, today: TODAY })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_INELIGIBLE',
      details: { skipped: [{ supplier_invoice_id: 'bg', reason: 'not_payable' }] },
    })
  })
})

describe.each(UNCHANGED)('from %s', (_account, paying) => {
  it.each(DOORS)('%s is drafted as before', async (_name, pay) => {
    connect([paying])
    const result = await pay(paying.id)
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(created()).toHaveLength(1)
  })
})

/** An order a person approved before the rule was asked, from the account given. */
function approvedFrom(id: string, from: Account, overrides: Partial<PaymentOrderRow> = {}): PaymentOrderRow {
  return order(id, {
    requested_execution_date: DUE,
    cash_account_id: from.id,
    debtor_snapshot: { iban: from.iban, bban: null, bic: from.bank_connection.bic ?? 'NDEASESS', name: from.name, currency: 'SEK', bank_name: from.bank_connection.bank_name, psu_type: from.bank_connection.psu_type },
    ...overrides,
  })
}

const TO_BANK_ACCOUNT = { payee_type: 'bank_account', payee_bankgiro: null, payee_clearing: '6000', payee_account: '123456789', reference_type: 'message', reference: 'F-1' } as const
const TO_PLUSGIRO = { payee_type: 'plusgiro', payee_bankgiro: null, payee_plusgiro: '123455' } as const

/** The orders as rows the claim moves into a signing, so a test reads where each one ends. */
function hold(orders: PaymentOrderRow[]): PaymentOrderRow[] {
  const signing = batch({ signing_target: orders.length > 1 ? 'basket' : 'payment', order_count: orders.length })
  holdSigning(db, signing, orders)
  db.setTable('rpc:claim_payment_orders_for_signing', () => {
    for (const row of orders) Object.assign(row, { status: 'submitted', batch_id: signing.id, provider: 'open_payments' })
    return { data: { ok: true, batch: signing, orders: orders.map((row) => ({ ...row })) } }
  })
  return orders
}

const sign = (ids: string[]) => startPaymentSigning(ctx, { orderIds: ids, method: 'qr', signer: SIGNER, today: TODAY })

describe('signing a payment a person already approved', () => {
  it.each([
    ['bankgiro', {}],
    ['plusgiro', TO_PLUSGIRO],
  ])('from the ordinary account to a %s fails before the bank is asked, with the reason', async (_name, payee) => {
    const [row] = hold([approvedFrom('o1', ORDINARY, payee)])

    const result = await sign(['o1'])

    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'NORDEA_PLUSGIRO_ACCOUNT_REQUIRED', payment_order_id: 'o1' } })
    expect(provider.createPayment).not.toHaveBeenCalled()
    // The order stays with the account the person approved: it ends, it never moves to another one.
    expect(row).toMatchObject({ status: 'failed', provider_error_code: 'NORDEA_PLUSGIRO_ACCOUNT_REQUIRED', cash_account_id: ORDINARY.id })
  })

  it('leaves the rest of the signing approved, to be signed again', async () => {
    const [giro, bankAccount] = hold([approvedFrom('o1', ORDINARY), approvedFrom('o2', ORDINARY, TO_BANK_ACCOUNT)])

    await sign(['o1', 'o2'])

    expect(provider.createPayment).not.toHaveBeenCalled()
    expect(giro).toMatchObject({ status: 'failed' })
    expect(bankAccount).toMatchObject({ status: 'approved', batch_id: null })
  })

  it.each([
    ...UNCHANGED.map(([name, from]): [string, PaymentOrderRow] => [`to a bankgiro from ${name}`, approvedFrom('o1', from)]),
    ['to a bank account from the ordinary account', approvedFrom('o1', ORDINARY, TO_BANK_ACCOUNT)],
  ])('%s goes to the bank as it is', async (_name, approved) => {
    provider = fakeProvider({ createPayment: vi.fn().mockRejectedValue(new PaymentProviderError('busy', 'RATE_LIMITED', true, 429)) })
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider(provider)
    hold([approved])

    await sign(['o1'])

    expect(provider.createPayment).toHaveBeenCalledTimes(1)
    expect(provider.createPayment).toHaveBeenCalledWith(
      expect.objectContaining({ debtorBic: approved.debtor_snapshot.bic }),
      expect.objectContaining({ debtor: expect.objectContaining({ iban: approved.debtor_snapshot.iban }) }),
    )
  })
})

describe('a payment the rule let through, refused by the bank', () => {
  /** The order's end after the provider's answer to the create, as Connect relays it: one code, and the provider's words. */
  async function refusedAtTheBank(from: Account, detail: string | null) {
    const refusal = new ConnectorCallError('Connector: refused', { code: 'CONNECTOR_PAYMENTS_REFUSED', retryable: false, status: 422, providerCode: 'FORMAT_ERROR', detail })
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider(fakeProvider({ createPayment: vi.fn().mockRejectedValue(toPaymentProviderError(refusal, 'createPayment')) }))
    const [row] = hold([approvedFrom('o1', from)])
    const result = await sign(['o1'])
    return { result, row }
  }

  it.each(UNCHANGED)("from %s ends with the rule when the bank's words say it", async (_name, from) => {
    const { result, row } = await refusedAtTheBank(from, 'FORMAT_ERROR: PlusGiro account must be specified for DebtorAccount.')
    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'NORDEA_PLUSGIRO_ACCOUNT_REQUIRED' } })
    expect(row).toMatchObject({ status: 'failed', provider_error_code: 'NORDEA_PLUSGIRO_ACCOUNT_REQUIRED', cash_account_id: from.id })
  })

  it.each([null, 'FORMAT_ERROR: Invalid requestedExecutionDate'])("keeps the bank's own code when they say something else, or nothing (%s)", async (detail) => {
    const { result, row } = await refusedAtTheBank(UNKNOWN, detail)
    expect(result).toMatchObject({ ok: false, code: 'PAYMENT_PROVIDER_REFUSED', details: { provider_code: 'FORMAT_ERROR' } })
    expect(row).toMatchObject({ status: 'failed', provider_error_code: 'FORMAT_ERROR' })
  })
})

describe('a link for someone else to sign', () => {
  const links = () => db.payloads('payment_signing_links', 'insert')

  it.each([
    ['handed out', issuePaymentSigningLink],
    ['previewed', previewPaymentSigningLink],
  ])('is not %s for a giro payment from the ordinary account: the payment is cancelled and made again from the PlusGiro account', async (_name, link) => {
    db.setTable('payment_orders', { data: [approvedFrom('o1', ORDINARY), approvedFrom('o2', ORDINARY, TO_BANK_ACCOUNT)] })

    expect(await link(ctx, { orderIds: ['o1', 'o2'] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED',
      details: { suggested_cash_account_id: PLUSGIRO.id, payment_order_ids: ['o1'] },
      messageSv: expect.stringMatching(/Avbryt betalningen först\. Betala från Plusgirokonto \(1920\) i stället\.$/),
      messageEn: expect.stringMatching(/Cancel the payment first\. Pay from Plusgirokonto \(1920\) instead\.$/),
    })
    expect(links()).toEqual([])
  })

  it('is handed out for the accounts the rule says nothing about, and for bank accounts', async () => {
    const baskets = [...UNCHANGED.map(([, from]) => approvedFrom('o1', from)), approvedFrom('o1', ORDINARY, TO_BANK_ACCOUNT)]
    for (const approved of baskets) {
      db.setTable('payment_orders', { data: [approved] })
      db.setTable('payment_signing_links', [{ data: [] }, { data: { id: 'link-1' } }])
      expect(await issuePaymentSigningLink(ctx, { orderIds: ['o1'] })).toMatchObject({ ok: true })
    }
    expect(links()).toHaveLength(baskets.length)
  })
})

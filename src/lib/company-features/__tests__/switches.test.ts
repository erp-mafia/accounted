/**
 * Every switch that rolls out per company asks the one definition: a company
 * the table switched on is let in by the switch itself, and with the table
 * empty the switch answers from its variable alone, as before. The Gmail
 * connect gate lives in an extension and is tested there
 * (extensions/general/mail/__tests__/connect-gate.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isAgentsPageEnabled } from '@/lib/agent-skills/flag'
import { isSupportAssistantEnabled } from '@/lib/agent/support/rollout'
import { arkivBrainRollout, isArkivBrainEnabled, isArkivSectionEnabled } from '@/lib/arkiv/flag'
import { bankFeedPilotAdmits, reachesUncoveredBanks } from '@/lib/bank-feed/door'
import { k3ArsredovisningEnabled } from '@/lib/bokslut/arsredovisning/k3-release'
import { k3IxbrlEnabled } from '@/lib/bokslut/ixbrl/k3-release'
import { isPilotCompany, readCollectionsEnv } from '@/lib/collections/flags'
import { isDigitalMailboxEnabled } from '@/lib/digital-mailboxes/providers'
import { isAgentPictureEnabled } from '@/lib/env/agent-picture-switch'
import { isAnnualReportFlowEnabled } from '@/lib/env/annual-report-flow-switch'
import { assistantChatEnabledFor, assistantChatOffForEveryone } from '@/lib/env/assistant-chat-switch'
import { isAttGoraListEnabled } from '@/lib/env/att-gora-list-switch'
import { isBolagetEnabled, isBolagetRegistersEnabled } from '@/lib/env/bolaget-switch'
import { isBookingPrecedentEnabled } from '@/lib/env/booking-precedent-switch'
import { isBookingScreenEnabled } from '@/lib/env/booking-screen-switch'
import { commitmentsEnabledFor, commitmentsRollout } from '@/lib/env/commitments-switch'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { isHemNextStepEnabled } from '@/lib/env/hem-next-step-switch'
import { isHemOverviewEnabled } from '@/lib/env/hem-overview-switch'
import { isInboxSupplierInvoiceProposalsEnabled } from '@/lib/env/inbox-supplier-invoice-proposals-switch'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { lossCarryforwardEnabledFor } from '@/lib/env/loss-carryforward-switch'
import { isSalaryExtraRunsEnabled } from '@/lib/env/salary-extra-runs-switch'
import { isSupplierPaymentAutoBookEnabled } from '@/lib/env/supplier-payment-auto-book-switch'
import { arsredovisningSigningEnabledFor, signingEnabledFor } from '@/lib/env/signing-switch'
import { stockCountEnabledFor } from '@/lib/env/stock-count-switch'
import { isInkorgV2Enabled } from '@/lib/inkorg/flag'
import { isAutogiroEnabled } from '@/lib/invoices/autogiro/flag'
import { crossBorderPaymentsAdmitted, paymentsAdmitted } from '@/lib/payments/orders/pilot'
import { hasReplyReader } from '@/lib/questions/reply-reader'
import { incomeTaxApiAvailable } from '@/lib/skatteverket/income-tax-api'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '../rollout'
import type { CompanyFeatureKey } from '../registry'

const hasCapability = vi.fn()
vi.mock('@/lib/entitlements/has-capability', () => ({
  hasCapability: (...args: unknown[]) => hasCapability(...args),
}))

const ON = '11111111-1111-4111-8111-111111111111'
const OFF = '22222222-2222-4222-8222-222222222222'

function switchOn(key: CompanyFeatureKey): void {
  setCompanyFeatureRows([{ company_id: ON, feature_key: key }])
}

beforeEach(() => {
  vi.clearAllMocks()
  resetCompanyFeatureSnapshot()
  // Every variable these switches read, unset: the table alone decides.
  for (const name of [
    'BOLAGET_COMPANY_IDS', 'BOLAGET_REGISTERS_COMPANY_IDS', 'COMPANY_QUESTIONS_COMPANY_IDS', 'ARKIV_COMPANY_IDS',
    'ARKIV_BRAIN_COMPANY_IDS', 'AGENTS_PAGE_COMPANY_IDS', 'AGENT_PICTURE_COMPANY_IDS', 'ASSISTANT_CHAT_COMPANY_IDS',
    'SUPPORT_ASSISTANT_COMPANY_IDS', 'INKORG_V2_COMPANY_IDS', 'BOOKING_SCREEN_COMPANY_IDS', 'ATT_GORA_LIST_COMPANY_IDS', 'HEM_NEXT_STEP_COMPANY_IDS', 'HEM_OVERVIEW_COMPANY_IDS', 'BOOKING_PRECEDENT_COMPANY_IDS',
    'SALARY_EXTRA_RUNS_COMPANY_IDS', 'AUTOGIRO_COMPANY_IDS', 'DIGITAL_MAILBOX_COMPANY_IDS', 'GOOGLE_MAIL_CONNECT_COMPANY_IDS',
    'SIGNING_ENABLED', 'SIGNING_ARSREDOVISNING_ENABLED', 'OPENPAYMENTS_COMPANY_IDS', 'OPENPAYMENTS_CROSS_BORDER_COMPANY_IDS',
    'OPENPAYMENTS_READING_COMPANY_IDS', 'OPENPAYMENTS_UNCOVERED_PILOT_COMPANY_IDS', 'COLLECTIONS_PILOT_COMPANIES',
    'QUESTION_REPLY_READER_COMPANY_IDS', 'ANNUAL_REPORT_FLOW_COMPANY_IDS', 'NEXT_PUBLIC_SELF_HOSTED',
    'K3_ARSREDOVISNING_COMPANY_IDS', 'NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'NEXT_PUBLIC_K3_IXBRL_ENABLED',
    'INCOME_TAX_FILING_COMPANY_IDS',
    'INFLOW_SORTER_COMPANY_IDS',
  ]) {
    vi.stubEnv(name, '')
  }
  vi.stubEnv('VERCEL_ENV', 'production')
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

const simple: Array<[CompanyFeatureKey, (companyId: string) => boolean]> = [
  ['bolaget', (id) => isBolagetEnabled(id)],
  ['bolaget', (id) => isBolagetRegistersEnabled(id)],
  ['bolaget', (id) => commitmentsEnabledFor(id)],
  ['bolaget', (id) => stockCountEnabledFor(id)],
  ['bolaget', (id) => lossCarryforwardEnabledFor(id)],
  ['bolaget_registers', (id) => isBolagetRegistersEnabled(id)],
  ['company_questions', (id) => isCompanyQuestionsEnabled(id)],
  ['arkiv', (id) => isArkivSectionEnabled(id)],
  ['arkiv_brain', (id) => isArkivBrainEnabled(id)],
  ['agents_page', (id) => isAgentsPageEnabled(id)],
  ['agent_picture', (id) => isAgentPictureEnabled(id)],
  ['support_assistant', (id) => isSupportAssistantEnabled(id)],
  ['inkorg_v2', (id) => isInkorgV2Enabled(id)],
  ['booking_screen', (id) => isBookingScreenEnabled(id)],
  ['att_gora_list', (id) => isAttGoraListEnabled(id)],
  ['hem_next_step', (id) => isHemNextStepEnabled(id)],
  ['booking_precedent', (id) => isBookingPrecedentEnabled(id)],
  ['salary_extra_runs', (id) => isSalaryExtraRunsEnabled(id)],
  ['autogiro', (id) => isAutogiroEnabled(id)],
  ['digital_mailbox', (id) => isDigitalMailboxEnabled(id)],
  ['signing', (id) => signingEnabledFor(id)],
  ['annual_report_flow', (id) => isAnnualReportFlowEnabled(id)],
  ['k3_arsredovisning', (id) => k3ArsredovisningEnabled(id)],
  ['k3_arsredovisning', (id) => k3IxbrlEnabled(id)],
  ['open_payments_cross_border', (id) => crossBorderPaymentsAdmitted(id)],
  ['open_payments_uncovered_banks', (id) => reachesUncoveredBanks(id)],
  ['open_payments_reading', (id) => bankFeedPilotAdmits(id) === 'yes'],
  ['collections_pilot', (id) => isPilotCompany(readCollectionsEnv(), id)],
  ['inbox_supplier_invoice_proposals', (id) => isInboxSupplierInvoiceProposalsEnabled(id)],
  ['supplier_payment_auto_book', (id) => isSupplierPaymentAutoBookEnabled(id)],
]

describe('a company switched on in company_features', () => {
  it.each(simple)('%s opens its switch for that company only', (key, isOn) => {
    expect(isOn(ON)).toBe(false)
    switchOn(key)
    expect(isOn(ON)).toBe(true)
    expect(isOn(OFF)).toBe(false)
  })

  it('needs the decision inbox as well for Hem as an overview', () => {
    const inbox = [{ company_id: ON, feature_key: 'att_gora_list' as const }, { company_id: ON, feature_key: 'booking_screen' as const }]
    setCompanyFeatureRows([{ company_id: ON, feature_key: 'hem_overview' }])
    expect(isHemOverviewEnabled(ON)).toBe(false)
    setCompanyFeatureRows(inbox)
    expect(isHemOverviewEnabled(ON)).toBe(false)
    setCompanyFeatureRows([...inbox, { company_id: ON, feature_key: 'hem_overview' }])
    expect(isHemOverviewEnabled(ON)).toBe(true)
    expect(isHemOverviewEnabled(OFF)).toBe(false)
  })

  it('joins the lists the crons walk', () => {
    switchOn('bolaget')
    expect(commitmentsRollout()).toEqual([ON])
    switchOn('arkiv_brain')
    expect(arkivBrainRollout()).toEqual([ON])
  })

  it('needs signing as well for the årsredovisning signatures', () => {
    setCompanyFeatureRows([{ company_id: ON, feature_key: 'signing_arsredovisning' }])
    expect(arsredovisningSigningEnabledFor(ON)).toBe(false)
    setCompanyFeatureRows([
      { company_id: ON, feature_key: 'signing' },
      { company_id: ON, feature_key: 'signing_arsredovisning' },
    ])
    expect(arsredovisningSigningEnabledFor(ON)).toBe(true)
  })

  it('keeps the built-in chat for that company once it is switched off', () => {
    vi.stubEnv('ASSISTANT_CHAT_ENABLED', 'false')
    expect(assistantChatOffForEveryone('2026-12-06')).toBe(true)
    switchOn('assistant_chat')
    expect(assistantChatOffForEveryone('2026-12-06')).toBe(false)
    expect(assistantChatEnabledFor(ON, '2026-12-06')).toBe(true)
    expect(assistantChatEnabledFor(OFF, '2026-12-06')).toBe(false)
  })

  it('lets the reply reader read for that company when it is configured', () => {
    vi.stubEnv('QUESTION_REPLY_READER_URL', 'https://reader.example/read')
    vi.stubEnv('QUESTION_REPLY_READER_SECRET', 'secret')
    expect(hasReplyReader(ON)).toBe(false)
    switchOn('question_reply_reader')
    expect(hasReplyReader(ON)).toBe(true)
    expect(hasReplyReader(OFF)).toBe(false)
  })

  it('offers that company the INK2 and INK3 send step where the API is set up', () => {
    vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.example/foretag/inkomstdeklaration/v1')
    vi.stubEnv('SKATTEVERKET_OAUTH2_CLIENT_ID', 'own-client')
    vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', 'own-gateway')
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', '')
    vi.stubEnv('CONNECT_SKV_CANARY_COMPANIES', '')
    expect(incomeTaxApiAvailable(ON)).toBe(false)
    switchOn('income_tax_filing')
    expect(incomeTaxApiAvailable(ON)).toBe(true)
    expect(incomeTaxApiAvailable(OFF)).toBe(false)
  })

  it('admits that company to bank payments whatever its plan, and leaves the plan to decide for others', async () => {
    hasCapability.mockResolvedValue(false)
    const supabase = {} as never
    switchOn('open_payments')
    expect(await paymentsAdmitted(supabase, ON)).toEqual({ ok: true })
    expect(await paymentsAdmitted(supabase, OFF)).toEqual({ ok: false, reason: 'subscription' })

    vi.stubEnv('OPENPAYMENTS_COMPANY_IDS', OFF)
    expect(await paymentsAdmitted(supabase, ON)).toEqual({ ok: true })
    expect(await paymentsAdmitted(supabase, OFF)).toEqual({ ok: true })
  })
})

describe('with the table empty', () => {
  it('answers as the variables say, `*` included', () => {
    vi.stubEnv('ARKIV_COMPANY_IDS', ON)
    vi.stubEnv('AUTOGIRO_COMPANY_IDS', '*')
    vi.stubEnv('SIGNING_ENABLED', 'true')
    vi.stubEnv('AGENTS_PAGE_COMPANY_IDS', '*')
    expect(isArkivSectionEnabled(ON)).toBe(true)
    expect(isArkivSectionEnabled(OFF)).toBe(false)
    expect(isAutogiroEnabled(OFF)).toBe(true)
    expect(signingEnabledFor(null)).toBe(true)
    expect(isAgentsPageEnabled(null)).toBe(true)
  })

  it('shows the Agenter page outside Vercel production when its variable is unset', () => {
    vi.stubEnv('VERCEL_ENV', 'preview')
    expect(isAgentsPageEnabled(OFF)).toBe(true)
  })
})

describe('the inflow sorter', () => {
  const rows = (...keys: CompanyFeatureKey[]) => setCompanyFeatureRows(keys.map((feature_key) => ({ company_id: ON, feature_key })))

  it('is on for a company switched on, only where Att göra and its booking screen are too', () => {
    rows('inflow_sorter', 'att_gora_list', 'booking_screen')
    expect(isInflowSorterEnabled(ON)).toBe(true)
    expect(isInflowSorterEnabled(OFF)).toBe(false)
  })

  it('hides nothing where the screens it moves items into are off', () => {
    rows('inflow_sorter')
    expect(isInflowSorterEnabled(ON)).toBe(false)
    rows('inflow_sorter', 'booking_screen')
    expect(isInflowSorterEnabled(ON)).toBe(false)
    rows('inflow_sorter', 'att_gora_list')
    expect(isInflowSorterEnabled(ON)).toBe(false)
  })

  it('opens for every company with *, or for the companies its variable names', () => {
    rows('att_gora_list', 'booking_screen')
    vi.stubEnv('INFLOW_SORTER_COMPANY_IDS', '*')
    expect(isInflowSorterEnabled(ON)).toBe(true)
    vi.stubEnv('INFLOW_SORTER_COMPANY_IDS', ON)
    expect(isInflowSorterEnabled(ON)).toBe(true)
    expect(isInflowSorterEnabled(OFF)).toBe(false)
  })
})

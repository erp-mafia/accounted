import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const countMock = vi.hoisted(() => vi.fn())
const waitingMock = vi.hoisted(() => vi.fn())
vi.mock('../counters', () => ({
  countCompanyUsage: (...args: unknown[]) => countMock(...args),
  countCompanyWaitingUsage: (...args: unknown[]) => waitingMock(...args),
}))

import { bankAccountsSelectionRefusal, usageGateRefusal, usageLimitReachedMessage, usageSubscriptionStartingMessage } from '../gate'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const BILLED = { USAGE_BILLING_KINDS: 'peppol_send' }

const ACTIVE = { status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' }

function db(consents: unknown[] = [], subscription: unknown = ACTIVE, extra: Record<string, { data: unknown }> = {}) {
  return createTableMockSupabase({
    usage_consents: { data: consents },
    company_subscriptions: { data: subscription },
    company_settings: { data: { is_sandbox: false } },
    ...extra,
  }).supabase as unknown as SupabaseClient
}

/**
 * Signed documents are included once: `before` earlier months' signings,
 * `month` this month's, `out` requests still out for signature.
 */
function signings(before: number, month: number, out = 0) {
  countMock.mockImplementation(async (_db: unknown, _company: string, _kind: string, _period: string, options?: { before?: boolean }) =>
    options?.before ? before : month,
  )
  waitingMock.mockResolvedValue(out)
}

beforeEach(() => {
  vi.clearAllMocks()
  waitingMock.mockResolvedValue(0)
})

describe('usageGateRefusal', () => {
  it('never stops a kind that is not billed, and reads nothing for it', async () => {
    expect(await usageGateRefusal(db(), COMPANY, 'peppol_send', { env: {} })).toBeNull()
    expect(countMock).not.toHaveBeenCalled()
  })

  it('lets a send within what the month includes through, the last included one too', async () => {
    countMock.mockResolvedValue(9)
    expect(await usageGateRefusal(db(), COMPANY, 'peppol_send', { env: BILLED, period: '2026-11' })).toBeNull()
  })

  it('stops the first send above what is included until the charge is open, with the numbers, who opens more and where', async () => {
    countMock.mockResolvedValue(10)
    expect(await usageGateRefusal(db(), COMPANY, 'peppol_send', { env: BILLED, period: '2026-11' })).toEqual({
      ok: false,
      code: 'USAGE_LIMIT_REACHED',
      details: { kind: 'peppol_send', period: '2026-11', used: 10, included: 10, requested: 1, unit_price_ore: 200 },
      messageSv:
        'Månadens 10 e-fakturor via Peppol som ingår är använda. Fler kostar 2,00 kr st. En ägare eller administratör kan slå på fler under Inställningar, Abonnemang, Användning.',
    })
  })

  it('quotes a send at 1 kr to a company whose Peppol is part of its plan, and at 2 kr where it is the add-on', async () => {
    countMock.mockResolvedValue(10)
    const inPlan = { peppol_access: { data: { company_id: COMPANY, status: 'enabled', included_in_plan: true } } }
    expect(await usageGateRefusal(db([], ACTIVE, inPlan), COMPANY, 'peppol_send', { env: BILLED, period: '2026-11' })).toMatchObject({
      code: 'USAGE_LIMIT_REACHED',
      details: { unit_price_ore: 100 },
      messageSv: expect.stringContaining('Fler kostar 1,00 kr st'),
    })
    const addon = { peppol_access: { data: { company_id: COMPANY, status: 'enabled', included_in_plan: false } } }
    expect(await usageGateRefusal(db([], ACTIVE, addon), COMPANY, 'peppol_send', { env: BILLED, period: '2026-11' })).toMatchObject({
      details: { unit_price_ore: 200 },
    })
  })

  it('asks for nothing when nothing more is requested', async () => {
    expect(await usageGateRefusal(db(), COMPANY, 'peppol_send', { env: BILLED, used: 40, requested: 0 })).toBeNull()
    expect(countMock).not.toHaveBeenCalled()
  })

  it('lets it through once the charge is open at today\'s price, and not at a lower one', async () => {
    countMock.mockResolvedValue(25)
    const accepted = [{ company_id: COMPANY, kind: 'peppol_send', unit_price_ore: 200, included: 10, accepted_by: 'u1', accepted_at: '2026-11-02T08:00:00Z' }]
    expect(await usageGateRefusal(db(accepted), COMPANY, 'peppol_send', { env: BILLED })).toBeNull()
    const cheaper = [{ ...accepted[0], unit_price_ore: 100 }]
    expect(await usageGateRefusal(db(cheaper), COMPANY, 'peppol_send', { env: BILLED })).toMatchObject({ code: 'USAGE_LIMIT_REACHED' })
  })

  it('keeps a charge opened at 1 kr open for a company whose Peppol is part of its plan', async () => {
    countMock.mockResolvedValue(25)
    const accepted = [{ company_id: COMPANY, kind: 'peppol_send', unit_price_ore: 100, included: 10, accepted_by: 'u1', accepted_at: '2026-11-02T08:00:00Z' }]
    const inPlan = { peppol_access: { data: { company_id: COMPANY, status: 'enabled', included_in_plan: true } } }
    expect(await usageGateRefusal(db(accepted, ACTIVE, inPlan), COMPANY, 'peppol_send', { env: BILLED })).toBeNull()
  })

  it('treats a byrå client covered by its byrå\'s agreement as paid for: it can be opened', async () => {
    signings(0, 3)
    const byra = {
      companies: { data: { team_id: 'team-1' } },
      teams: { data: { name: 'Byrån AB', kind: 'byra' } },
      capability_grants: { data: [{ expires_at: null }] },
    }
    const env = { USAGE_BILLING_KINDS: 'signing' }
    expect(await usageGateRefusal(db([], null, byra), COMPANY, 'signing', { env })).toMatchObject({ code: 'USAGE_LIMIT_REACHED' })
    const open = [{ company_id: COMPANY, kind: 'signing', unit_price_ore: 1000, included: 3, accepted_by: 'u1', accepted_at: '2026-11-02T08:00:00Z' }]
    expect(await usageGateRefusal(db(open, null, byra), COMPANY, 'signing', { env })).toBeNull()
  })
})

describe('usageGateRefusal without a subscription of its own', () => {
  it('stops a trial at what is included, accepted or not, and says a subscription is needed', async () => {
    signings(2, 1)
    const accepted = [{ company_id: COMPANY, kind: 'signing', unit_price_ore: 1000, included: 3, accepted_by: 'u1', accepted_at: '2026-11-02T08:00:00Z' }]
    const refusal = await usageGateRefusal(db(accepted, null), COMPANY, 'signing', { env: { USAGE_BILLING_KINDS: 'signing' }, period: '2026-11' })
    expect(refusal).toEqual({
      ok: false,
      code: 'USAGE_SUBSCRIPTION_REQUIRED',
      details: { kind: 'signing', period: '2026-11', used: 3, included: 3, requested: 1, unit_price_ore: 1000 },
      messageSv:
        'De 3 signeringar som ingår är använda. Fler kostar 10,00 kr st och kräver ett abonnemang. Starta det under Inställningar, Abonnemang.',
    })
  })

  it('treats a subscription started during the trial as paying: open, the extra goes ahead; not open, it can be opened', async () => {
    signings(2, 1)
    // Started during the product trial: Stripe holds it trialing until the deferred first charge.
    const starting = { ...ACTIVE, status: 'trialing' }
    const env = { USAGE_BILLING_KINDS: 'signing' }
    const accepted = [{ company_id: COMPANY, kind: 'signing', unit_price_ore: 1000, included: 3, accepted_by: 'u1', accepted_at: '2026-11-02T08:00:00Z' }]
    expect(await usageGateRefusal(db(accepted, starting), COMPANY, 'signing', { env, period: '2026-11' })).toBeNull()
    signings(2, 1)
    expect(await usageGateRefusal(db([], starting), COMPANY, 'signing', { env, period: '2026-11' })).toMatchObject({ code: 'USAGE_LIMIT_REACHED' })
  })

  it('stops a company with no subscription row, and lets it use what is included', async () => {
    signings(0, 2)
    const env = { USAGE_BILLING_KINDS: 'signing' }
    expect(await usageGateRefusal(db([], null), COMPANY, 'signing', { env })).toBeNull()
    signings(1, 2)
    expect(await usageGateRefusal(db([], null), COMPANY, 'signing', { env })).toMatchObject({ code: 'USAGE_SUBSCRIPTION_REQUIRED' })
  })
})

describe('usageGateRefusal for signed documents, included once', () => {
  const env = { USAGE_BILLING_KINDS: 'signing' }

  it('counts the company\'s signings in all, so a new month gives no new ones', async () => {
    signings(3, 0)
    expect(await usageGateRefusal(db(), COMPANY, 'signing', { env, period: '2026-12' })).toEqual({
      ok: false,
      code: 'USAGE_LIMIT_REACHED',
      details: { kind: 'signing', period: '2026-12', used: 3, included: 3, requested: 1, unit_price_ore: 1000 },
      messageSv: 'De 3 signeringar som ingår är använda. Fler kostar 10,00 kr st. En ägare eller administratör kan slå på fler under Inställningar, Abonnemang, Användning.',
    })
    expect(countMock).toHaveBeenCalledWith(expect.anything(), COMPANY, 'signing', '2026-12', { before: true })
  })

  it('lets the third in all through, whichever months the first two fell in', async () => {
    signings(1, 1)
    expect(await usageGateRefusal(db(), COMPANY, 'signing', { env, period: '2026-12' })).toBeNull()
  })

  // Four plain requests sent within twenty minutes, none signed yet when the
  // fourth went: all four passed, then all four completed, one above what is
  // included and with no charge ever opened.
  it('holds a place for each request out for signature: three out and none signed stops the fourth', async () => {
    signings(0, 0, 3)
    expect(await usageGateRefusal(db(), COMPANY, 'signing', { env, period: '2026-11' })).toEqual({
      ok: false,
      code: 'USAGE_LIMIT_REACHED',
      details: { kind: 'signing', period: '2026-11', used: 0, waiting: 3, included: 3, requested: 1, unit_price_ore: 1000 },
      messageSv:
        'De 3 signeringar som ingår är använda eller upptagna av 3 dokument som väntar på underskrift. Fler kostar 10,00 kr st. En ägare eller administratör kan slå på fler under Inställningar, Abonnemang, Användning. Ett dokument som avböjs, avbryts eller går ut lämnar tillbaka sin plats.',
    })
    expect(waitingMock).toHaveBeenCalledWith(expect.anything(), COMPANY, 'signing')
  })

  it('counts signed and waiting together, and lets the third through while two are out', async () => {
    signings(1, 0, 2)
    expect(await usageGateRefusal(db(), COMPANY, 'signing', { env })).toMatchObject({ code: 'USAGE_LIMIT_REACHED', details: { used: 1, waiting: 2 } })
    signings(0, 0, 2)
    expect(await usageGateRefusal(db(), COMPANY, 'signing', { env })).toBeNull()
  })

  it('says why a company nobody pays for is stopped while its documents are out, and how a place comes back', async () => {
    signings(0, 1, 2)
    expect(await usageGateRefusal(db([], null), COMPANY, 'signing', { env, period: '2026-11' })).toMatchObject({
      code: 'USAGE_SUBSCRIPTION_REQUIRED',
      details: { used: 1, waiting: 2 },
      messageSv:
        'De 3 signeringar som ingår är använda eller upptagna av 2 dokument som väntar på underskrift. Fler kostar 10,00 kr st och kräver ett abonnemang. Starta det under Inställningar, Abonnemang. Ett dokument som avböjs, avbryts eller går ut lämnar tillbaka sin plats.',
    })
  })

  it('tells a company waiting for its first charge how a place comes back too', () => {
    expect(
      usageSubscriptionStartingMessage({ kind: 'signing', period: '2026-11', used: 2, waiting: 1, included: 3, requested: 1, unit_price_ore: 1000 }),
    ).toBe(
      'De 3 signeringar som ingår är använda eller upptagna av 1 dokument som väntar på underskrift. Fler kostar 10,00 kr st och går att begära efter abonnemangets första dragning. Ett dokument som avböjs, avbryts eller går ut lämnar tillbaka sin plats.',
    )
    expect(usageSubscriptionStartingMessage({ kind: 'signing', period: '2026-11', used: 3, included: 3, requested: 1, unit_price_ore: 1000 })).toBe(
      'De 3 signeringar som ingår är använda. Fler kostar 10,00 kr st och går att begära efter abonnemangets första dragning.',
    )
  })

  it('lets requests out for signature stop nothing once the charge is open', async () => {
    signings(0, 0, 3)
    const open = [{ company_id: COMPANY, kind: 'signing', unit_price_ore: 1000, included: 3, accepted_by: 'u1', accepted_at: '2026-11-18T08:00:00Z' }]
    expect(await usageGateRefusal(db(open), COMPANY, 'signing', { env })).toBeNull()
  })
})

describe('usageGateRefusal for Kivra', () => {
  it('stops the first send of a month: none is included', async () => {
    countMock.mockResolvedValue(0)
    expect(await usageGateRefusal(db(), COMPANY, 'kivra_send', { env: { USAGE_BILLING_KINDS: 'kivra_send' }, period: '2026-12' })).toEqual({
      ok: false,
      code: 'USAGE_LIMIT_REACHED',
      details: { kind: 'kivra_send', period: '2026-12', used: 0, included: 0, requested: 1, unit_price_ore: 300 },
      messageSv: 'Utskick till Kivra kostar 3,00 kr st. En ägare eller administratör kan slå på det under Inställningar, Abonnemang, Användning.',
    })
  })

  it('takes a whole payslip run as what is requested', async () => {
    countMock.mockResolvedValue(4)
    const accepted = [{ company_id: COMPANY, kind: 'kivra_send', unit_price_ore: 300, included: 0, accepted_by: 'u1', accepted_at: '2026-11-02T08:00:00Z' }]
    const env = { USAGE_BILLING_KINDS: 'kivra_send' }
    expect(await usageGateRefusal(db(accepted), COMPANY, 'kivra_send', { env, requested: 6 })).toBeNull()
    expect(await usageGateRefusal(db(), COMPANY, 'kivra_send', { env, requested: 6 })).toMatchObject({ details: { requested: 6, used: 4 } })
  })

  // The billing page shows a company whose paid keys are granted by hand as
  // covered and offers no subscription to start, so the stop must not send it there.
  it('lets a company covered by an agreement of its own open Kivra, and send once it is open', async () => {
    countMock.mockResolvedValue(0)
    const env = { USAGE_BILLING_KINDS: 'kivra_send' }
    const cancelled = { ...ACTIVE, status: 'canceled' }
    const comp = { capability_grants: { data: [{ capability_key: 'ai', source: 'comp', team_id: null, expires_at: null }] } }
    expect(await usageGateRefusal(db([], cancelled, comp), COMPANY, 'kivra_send', { env, period: '2026-11' })).toEqual({
      ok: false,
      code: 'USAGE_LIMIT_REACHED',
      details: { kind: 'kivra_send', period: '2026-11', used: 0, included: 0, requested: 1, unit_price_ore: 300 },
      messageSv: 'Utskick till Kivra kostar 3,00 kr st. En ägare eller administratör kan slå på det under Inställningar, Abonnemang, Användning.',
    })
    const open = [{ company_id: COMPANY, kind: 'kivra_send', unit_price_ore: 300, included: 0, accepted_by: 'u1', accepted_at: '2026-11-28T08:00:00Z' }]
    expect(await usageGateRefusal(db(open, cancelled, comp), COMPANY, 'kivra_send', { env })).toBeNull()
  })

  it('still sends a company whose only grants are its trial to the subscription', async () => {
    countMock.mockResolvedValue(0)
    const trial = { capability_grants: { data: [{ capability_key: 'ai', source: 'trial', team_id: null, expires_at: '2099-01-01T00:00:00Z' }] } }
    expect(await usageGateRefusal(db([], null, trial), COMPANY, 'kivra_send', { env: { USAGE_BILLING_KINDS: 'kivra_send' } })).toMatchObject({
      code: 'USAGE_SUBSCRIPTION_REQUIRED',
    })
  })
})

describe('usageGateRefusal with an unanswered request', () => {
  const env = { USAGE_BILLING_KINDS: 'kivra_send' }
  const waits = { usage_requests: { data: [{ created_at: '2026-11-26T15:40:50Z' }] } }

  // A company with a payer opens the charge itself, so a request from before
  // that was possible is nothing to wait on: the refusal says where to open.
  it('tells a company with a payer who opens it and where, never that a request waits, and reads no request for it', async () => {
    countMock.mockResolvedValue(0)
    const mock = createTableMockSupabase({
      usage_consents: { data: [] },
      company_subscriptions: { data: ACTIVE },
      company_settings: { data: { is_sandbox: false } },
      ...waits,
    })
    const refusal = await usageGateRefusal(mock.supabase as unknown as SupabaseClient, COMPANY, 'kivra_send', { env, period: '2026-12' })
    expect(refusal).toEqual({
      ok: false,
      code: 'USAGE_LIMIT_REACHED',
      details: { kind: 'kivra_send', period: '2026-12', used: 0, included: 0, requested: 1, unit_price_ore: 300 },
      messageSv: 'Utskick till Kivra kostar 3,00 kr st. En ägare eller administratör kan slå på det under Inställningar, Abonnemang, Användning.',
    })
    expect(mock.tables()).not.toContain('usage_requests')
  })

  it('goes ahead once the charge is open, whatever the request says', async () => {
    countMock.mockResolvedValue(0)
    const open = [{ company_id: COMPANY, kind: 'kivra_send', unit_price_ore: 300, included: 0, accepted_by: 'u1', accepted_at: '2026-12-08T19:23:33Z' }]
    expect(await usageGateRefusal(db(open, ACTIVE, waits), COMPANY, 'kivra_send', { env })).toBeNull()
  })

  it('still sends a company nobody pays for to the subscription', async () => {
    countMock.mockResolvedValue(0)
    const refusal = await usageGateRefusal(db([], null, waits), COMPANY, 'kivra_send', { env })
    expect(refusal).toMatchObject({ code: 'USAGE_SUBSCRIPTION_REQUIRED' })
    expect(refusal?.details).not.toHaveProperty('requested_at')
  })
})

describe('usageLimitReachedMessage', () => {
  it('says who opens the charge and where, and keeps how a place comes back', () => {
    expect(
      usageLimitReachedMessage({ kind: 'signing', period: '2026-12', used: 2, waiting: 1, included: 3, requested: 1, unit_price_ore: 1000 }),
    ).toBe(
      'De 3 signeringar som ingår är använda eller upptagna av 1 dokument som väntar på underskrift. Fler kostar 10,00 kr st. En ägare eller administratör kan slå på fler under Inställningar, Abonnemang, Användning. Ett dokument som avböjs, avbryts eller går ut lämnar tillbaka sin plats.',
    )
  })

  // The gate does not know who is asking: the sentence must be true for a member, an agent and an owner alike.
  it('promises nothing on our part and tells nobody that they can open it themselves: an owner or an admin does', () => {
    for (const included of [0, 3]) {
      const message = usageLimitReachedMessage({ kind: 'kivra_send', period: '2026-12', used: included, included, requested: 1, unit_price_ore: 300 })
      expect(message).not.toMatch(/öppnar vi|Begär|Öppna /)
      expect(message).toContain('En ägare eller administratör kan slå på')
    }
  })

  it('names the byrå instead when the byrå pays', () => {
    expect(
      usageLimitReachedMessage({ kind: 'signing', period: '2026-12', used: 3, included: 3, requested: 1, unit_price_ore: 1000, byra_name: 'Byrån AB' }),
    ).toBe('De 3 signeringar som ingår är använda. Fler kostar 10,00 kr st. Byrån AB betalar och kan slå på fler under Inställningar, Abonnemang, Användning.')
  })

  it('names the units of each kind', () => {
    expect(
      usageLimitReachedMessage({ kind: 'bank_payment', period: '2026-11', used: 10, included: 10, requested: 2, unit_price_ore: 200 }),
    ).toMatch(/^Månadens 10 bankbetalningar som ingår är använda\. Fler kostar 2,00 kr st\. En ägare eller administratör kan slå på fler/)
  })

  it('says a bank account costs per month, not per month used', () => {
    expect(usageLimitReachedMessage({ kind: 'bank_account', period: '2026-11', used: 2, included: 2, requested: 1, unit_price_ore: 2000 })).toBe(
      'De 2 kopplade bankkonton som ingår är använda. Fler kostar 20,00 kr st i månaden. En ägare eller administratör kan slå på fler under Inställningar, Abonnemang, Användning.',
    )
  })
})

describe('bankAccountsSelectionRefusal', () => {
  const env = { USAGE_BILLING_KINDS: 'bank_account' }
  const account = (uid: string, iban: string, enabled = true) => ({ uid, iban, enabled })
  // Two live accounts on the company's older connection: what the plan includes.
  const connections = { bank_connections: { data: [{ id: 'conn-old', accounts_data: [account('a', 'SE11 0000'), account('b', 'SE22 0000')] }] } }

  it('reads nothing while bank accounts are not billed', async () => {
    expect(await bankAccountsSelectionRefusal(db([], ACTIVE, connections), COMPANY, 'conn-new', [account('c', 'SE33 0000')], { env: {} })).toBeNull()
  })

  it('stops a third account, counted once whatever connection carries it', async () => {
    const refusal = await bankAccountsSelectionRefusal(
      db([], ACTIVE, connections),
      COMPANY,
      'conn-new',
      [account('a2', 'SE110000'), account('c', 'SE33 0000')],
      { env },
    )
    expect(refusal).toMatchObject({ code: 'USAGE_LIMIT_REACHED', details: { kind: 'bank_account', used: 2, requested: 1, included: 2 } })
  })

  it('lets a reconnect of the same accounts, and a deselection, through', async () => {
    expect(await bankAccountsSelectionRefusal(db([], ACTIVE, connections), COMPANY, 'conn-new', [account('a2', 'SE110000'), account('b2', 'SE220000')], { env })).toBeNull()
    expect(await bankAccountsSelectionRefusal(db([], ACTIVE, connections), COMPANY, 'conn-old', [account('a', 'SE11 0000'), account('b', 'SE22 0000', false)], { env })).toBeNull()
  })

  it('keeps a company above what is included where it is: only an added account stops', async () => {
    const four = { bank_connections: { data: [{ id: 'conn-old', accounts_data: ['1', '2', '3', '4'].map((n) => account(n, `SE${n}`)) }] } }
    const same = ['1', '2', '3', '4'].map((n) => account(n, `SE${n}`))
    expect(await bankAccountsSelectionRefusal(db([], ACTIVE, four), COMPANY, 'conn-old', same, { env })).toBeNull()
    expect(await bankAccountsSelectionRefusal(db([], ACTIVE, four), COMPANY, 'conn-old', [...same, account('5', 'SE5')], { env })).toMatchObject({
      details: { used: 4, requested: 1 },
    })
  })
})

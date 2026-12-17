import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createSignatoryLink: vi.fn(),
  senderIsCompanyAdmin: vi.fn(),
  readCompanyConnections: vi.fn(),
}))

vi.mock('@/lib/bank-feed/invites', () => ({ createSignatoryLink: (...a: unknown[]) => mocks.createSignatoryLink(...a) }))
vi.mock('@/lib/digital-mailboxes/connect', () => ({ activatePendingKivra: vi.fn(), connectKivraReceive: vi.fn(), loadCompanyIdentity: vi.fn() }))
vi.mock('@/lib/digital-mailboxes/connections', () => ({ getConnection: vi.fn() }))
vi.mock('@/lib/digital-mailboxes/providers', () => ({ getDigitalMailboxProviders: vi.fn() }))
vi.mock('@/lib/skatteverket/ombud-link', () => ({ resolveOmbudLinkServices: vi.fn() }))
vi.mock('../links', () => ({ senderIsCompanyAdmin: (...a: unknown[]) => mocks.senderIsCompanyAdmin(...a) }))
vi.mock('../steps', () => ({ readCompanyConnections: (...a: unknown[]) => mocks.readCompanyConnections(...a) }))

import { startBankStep } from '../step-actions'

const CTX = {
  service: {} as never,
  link: { id: 'link-1', company_id: 'company-1', created_by: 'user-1', steps: ['bank' as const], skatteverket_confirmed_at: null },
  identity: { signatory: true },
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.senderIsCompanyAdmin.mockResolvedValue(true)
  mocks.readCompanyConnections.mockResolvedValue({ bank: 'open' })
  mocks.createSignatoryLink.mockResolvedValue({ ok: true, data: { url: 'https://app.test/koppla/K', token: 'K', invite_id: 'i-1', expires_at: '2026-12-24T00:00:00Z' } })
})

describe('startBankStep', () => {
  it('names the chosen bank on the signatory link, which then opens at its BankID', async () => {
    const outcome = await startBankStep(CTX, { bic: 'HANDSESS' })
    expect(outcome).toEqual({ ok: true, data: { url: 'https://app.test/koppla/K?chosen=1' } })
    expect(mocks.createSignatoryLink).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', createdBy: 'user-1', bic: 'HANDSESS', offerPayments: false }))
  })

  it('makes a plain link to the bank list without a choice', async () => {
    const outcome = await startBankStep(CTX)
    expect(outcome).toEqual({ ok: true, data: { url: 'https://app.test/koppla/K' } })
    expect(mocks.createSignatoryLink).toHaveBeenCalledWith(expect.objectContaining({ bic: null }))
  })

  it('makes no link when the bank is connected already or the sender is no longer admin', async () => {
    mocks.readCompanyConnections.mockResolvedValue({ bank: 'connected' })
    expect(await startBankStep(CTX, { bic: 'HANDSESS' })).toEqual({ ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' })
    mocks.readCompanyConnections.mockResolvedValue({ bank: 'open' })
    mocks.senderIsCompanyAdmin.mockResolvedValue(false)
    expect(await startBankStep(CTX, { bic: 'HANDSESS' })).toEqual({ ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' })
    expect(mocks.createSignatoryLink).not.toHaveBeenCalled()
  })
})

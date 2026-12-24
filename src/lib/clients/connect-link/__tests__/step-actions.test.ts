import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createSignatoryLink: vi.fn(),
  senderIsCompanyAdmin: vi.fn(),
  readCompanyConnections: vi.fn(),
  connectKivraReceive: vi.fn(),
  ombudLinkForCompany: vi.fn(),
  checkOmbudForCompany: vi.fn(),
}))

vi.mock('@/lib/bank-feed/invites', () => ({ createSignatoryLink: (...a: unknown[]) => mocks.createSignatoryLink(...a) }))
vi.mock('@/lib/digital-mailboxes/connect', () => ({
  activatePendingKivra: vi.fn(),
  connectKivraReceive: (...a: unknown[]) => mocks.connectKivraReceive(...a),
  loadCompanyIdentity: vi.fn(),
}))
vi.mock('@/lib/digital-mailboxes/connections', () => ({ getConnection: vi.fn() }))
vi.mock('@/lib/digital-mailboxes/providers', () => ({ getDigitalMailboxProviders: vi.fn() }))
vi.mock('@/lib/skatteverket/ombud-link', () => ({
  resolveOmbudLinkServices: async () => ({
    ombudLinkForCompany: (...a: unknown[]) => mocks.ombudLinkForCompany(...a),
    checkOmbudForCompany: (...a: unknown[]) => mocks.checkOmbudForCompany(...a),
  }),
}))
vi.mock('../links', () => ({ senderIsCompanyAdmin: (...a: unknown[]) => mocks.senderIsCompanyAdmin(...a) }))
vi.mock('../steps', () => ({ readCompanyConnections: (...a: unknown[]) => mocks.readCompanyConnections(...a) }))

import { getErrorEntry } from '@/lib/errors/structured-errors'
import { checkSkatteverketStep, startBankStep, startKivraStep, startSkatteverketStep } from '../step-actions'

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

// The person on the link has no account: a sentence written for someone in the
// app ("under Inställningar", "arkivera företaget") sends them to a page they
// cannot open.
describe('a refusal, in words for a person without an account', () => {
  const STEPS_CTX = { ...CTX, link: { ...CTX.link, steps: ['skatteverket' as const, 'kivra' as const] } }

  it.each(['ORG_NUMBER_CONTESTED', 'ORG_NUMBER_PROVEN_TWICE'])('Skatteverket %s says the number is shared and who can help', async (code) => {
    mocks.ombudLinkForCompany.mockResolvedValue({ ok: false, code })
    mocks.checkOmbudForCompany.mockResolvedValue({ ok: false, code })
    expect(await startSkatteverketStep(STEPS_CTX)).toEqual({ ok: false, code: 'CLIENT_LINK_ORG_NUMBER_SHARED' })
    expect(await checkSkatteverketStep(STEPS_CTX)).toEqual({ ok: false, code: 'CLIENT_LINK_ORG_NUMBER_SHARED' })
  })

  it.each([
    ['DIGITAL_MAILBOX_ORG_NUMBER_SHARED', 'CLIENT_LINK_ORG_NUMBER_SHARED'],
    ['DIGITAL_MAILBOX_SIGNATORY_BANKID_REQUIRED', 'CLIENT_LINK_NOT_SIGNATORY'],
    ['DIGITAL_MAILBOX_NOT_SIGNATORY', 'CLIENT_LINK_NOT_SIGNATORY'],
    ['DIGITAL_MAILBOX_ORG_NUMBER_MISSING', 'CLIENT_LINK_STEP_UNAVAILABLE'],
  ])('Kivra %s answers %s', async (code, expected) => {
    mocks.connectKivraReceive.mockResolvedValue({ ok: false, code })
    expect(await startKivraStep(STEPS_CTX)).toEqual({ ok: false, code: expected })
  })

  it('keeps a refusal that says try again later as it is', async () => {
    mocks.ombudLinkForCompany.mockResolvedValue({ ok: false, code: 'SKATTEVERKET_OMBUD_UNAVAILABLE' })
    expect(await startSkatteverketStep(STEPS_CTX)).toEqual({ ok: false, code: 'SKATTEVERKET_OMBUD_UNAVAILABLE' })
    mocks.connectKivraReceive.mockResolvedValue({ ok: false, code: 'DIGITAL_MAILBOX_PROVIDER_FAILED' })
    expect(await startKivraStep(STEPS_CTX)).toEqual({ ok: false, code: 'DIGITAL_MAILBOX_PROVIDER_FAILED' })
  })

  it('logs the reason behind the words, for whoever helps the sender', async () => {
    mocks.ombudLinkForCompany.mockResolvedValue({ ok: false, code: 'ORG_NUMBER_CONTESTED' })
    await startSkatteverketStep(STEPS_CTX)
    expect((CTX.log as unknown as { info: ReturnType<typeof vi.fn> }).info).toHaveBeenCalledWith('client link step refused', {
      step: 'skatteverket',
      reason: 'ORG_NUMBER_CONTESTED',
      answered: 'CLIENT_LINK_ORG_NUMBER_SHARED',
    })
  })

  it.each(['CLIENT_LINK_ORG_NUMBER_SHARED', 'CLIENT_LINK_NOT_SIGNATORY', 'CLIENT_LINK_STEP_UNAVAILABLE'])('%s names no page of the app', (code) => {
    const entry = getErrorEntry(code)
    expect(entry?.message_sv).toBeTruthy()
    expect(`${entry?.message_sv} ${entry?.message_en}`).not.toMatch(/Inställningar|Settings|→|[Aa]rkivera|[Aa]rchive/)
  })
})

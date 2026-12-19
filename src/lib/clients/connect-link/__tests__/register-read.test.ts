import { beforeEach, describe, expect, it, vi } from 'vitest'

const check = vi.hoisted(() => ({ registerAskAllowed: vi.fn(), runRegisterCheck: vi.fn() }))
vi.mock('../../register-check', () => check)

import { answerBringsRegisterRead, readRegistersForLink } from '../register-read'

const LINK = { team_id: 'team-1', company_id: 'company-1', created_by: 'sender-1' }
const log = { info: vi.fn(), warn: vi.fn() }
const service = 'service' as never
const read = () => readRegistersForLink(service, LINK, log as never)

beforeEach(() => {
  vi.clearAllMocks()
  check.registerAskAllowed.mockResolvedValue(true)
  check.runRegisterCheck.mockResolvedValue({ status: 'checked' })
})

describe('answerBringsRegisterRead', () => {
  it('only when the byrå asked for its kundkännedom and the person signs for the company', () => {
    expect(answerBringsRegisterRead({ steps: ['kyc', 'bank'] }, { signatory: true })).toBe(true)
    expect(answerBringsRegisterRead({ steps: ['kyc'] }, { signatory: false })).toBe(false)
    expect(answerBringsRegisterRead({ steps: ['bank'] }, { signatory: true })).toBe(false)
  })
})

describe('readRegistersForLink', () => {
  it('reads for the byrå team as the person who sent the link', async () => {
    await read()
    expect(check.runRegisterCheck).toHaveBeenCalledWith('service', 'service', { teamId: 'team-1', companyId: 'company-1' }, 'sender-1')
  })

  it("spends no read when the day's asks about the client are used", async () => {
    check.registerAskAllowed.mockResolvedValue(false)
    await read()
    expect(check.runRegisterCheck).not.toHaveBeenCalled()
  })

  it('never throws: the drawer offers the read instead', async () => {
    check.runRegisterCheck.mockRejectedValue(new Error('down'))
    await expect(read()).resolves.toBeUndefined()
    expect(log.warn).toHaveBeenCalled()
  })
})

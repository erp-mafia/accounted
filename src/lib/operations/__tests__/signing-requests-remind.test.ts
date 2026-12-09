/**
 * The remind operation (v1 POST .../signers/:signerId/remind and
 * gnubok_remind_signer): a plain reminder keeps the signer's links, and
 * revoke_earlier_links takes them back, the same as Ny länk in the app.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const requests = vi.hoisted(() => ({ remindSigner: vi.fn() }))
vi.mock('@/lib/signing/requests', async (importOriginal) => ({ ...(await importOriginal<object>()), remindSigner: requests.remindSigner }))

import { signingRequestsRemind } from '../signing-requests'

const REQ = '77777777-7777-4777-8777-777777777777'
const SIGNER = '88888888-8888-4888-8888-888888888888'
const ctx = { companyId: 'company-1' } as never

beforeEach(() => {
  vi.clearAllMocks()
  requests.remindSigner.mockResolvedValue({ ok: true, data: { signing_request_id: REQ, signer_id: SIGNER, email_sent: true, url: null } })
})

describe('signing-requests.remind', () => {
  it('reminds without touching the links the signer already has by default', async () => {
    const input = signingRequestsRemind.input.parse({ signing_request_id: REQ, signer_id: SIGNER })
    await signingRequestsRemind.run(ctx, input, { dryRun: false } as never)
    expect(requests.remindSigner).toHaveBeenCalledWith(ctx, { signingRequestId: REQ, signerId: SIGNER, dryRun: false })
  })

  it('takes the earlier links back with revoke_earlier_links', async () => {
    const input = signingRequestsRemind.input.parse({ signing_request_id: REQ, signer_id: SIGNER, revoke_earlier_links: true })
    await signingRequestsRemind.run(ctx, input, { dryRun: false } as never)
    expect(requests.remindSigner).toHaveBeenCalledWith(ctx, { signingRequestId: REQ, signerId: SIGNER, dryRun: false, revokeEarlier: true })
  })

  it('takes only a boolean for revoke_earlier_links', () => {
    expect(signingRequestsRemind.input.safeParse({ signing_request_id: REQ, signer_id: SIGNER, revoke_earlier_links: 'yes' }).success).toBe(false)
  })
})

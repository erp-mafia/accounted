import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'

vi.mock('@/lib/extensions/registry', () => ({
  extensionRegistry: {
    get: vi.fn(),
  },
}))

vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn().mockReturnValue({}),
}))

vi.mock('@/extensions/general/invoice-inbox/lib/recheck-open-mail', () => ({
  recheckOpenMail: vi.fn(),
}))

vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', () => ({
  fileIntoCompany: vi.fn(),
}))

vi.mock('@/lib/auth/cron', () => ({
  verifyCronSecret: vi.fn().mockReturnValue(null),
}))

import { GET } from '../route'
import { extensionRegistry } from '@/lib/extensions/registry'
import { recheckOpenMail } from '@/extensions/general/invoice-inbox/lib/recheck-open-mail'
import { fileIntoCompany } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { verifyCronSecret } from '@/lib/auth/cron'

const mockRegistryGet = vi.mocked(extensionRegistry.get)
const mockVerifyCronSecret = vi.mocked(verifyCronSecret)
const mockRecheck = vi.mocked(recheckOpenMail)

function makeRequest() {
  return new Request('http://localhost/api/extensions/invoice-inbox/recheck/cron', {
    headers: { authorization: 'Bearer synthetic-cron-secret' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockVerifyCronSecret.mockReturnValue(null)
})

describe('GET /api/extensions/invoice-inbox/recheck/cron', () => {
  it('returns 401 when the cron secret is rejected', async () => {
    mockVerifyCronSecret.mockReturnValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }))

    const response = await GET(makeRequest())

    expect(response.status).toBe(401)
    expect(mockRecheck).not.toHaveBeenCalled()
  })

  it('answers 200 skipped when the extension is not in the registry', async () => {
    mockRegistryGet.mockResolvedValue(undefined)

    const response = await GET(makeRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ skipped: true, reason: 'extension_disabled', processed: 0 })
    expect(mockRecheck).not.toHaveBeenCalled()
  })

  it('runs one pass with the mailbox door filing and returns its summary', async () => {
    mockRegistryGet.mockResolvedValue({ id: 'invoice-inbox' } as never)
    const summary = { companies: [{ companyId: 'company-1', mode: 'number' as const, checked: 3, left: 1, remaining: 0 }] }
    mockRecheck.mockResolvedValue(summary)

    const response = await GET(makeRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ data: summary })
    expect(mockRecheck).toHaveBeenCalledWith({}, fileIntoCompany, expect.anything())
  })
})

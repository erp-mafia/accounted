/**
 * A stand-in for src/lib/usage/free-email.ts in tests that are about
 * something else: every email has room, every claim succeeds. Use it as
 *
 *   vi.mock('@/lib/usage/free-email', () => import('@/tests/free-email-fake'))
 *
 * and steer a test through the mocked functions it exports. The rule itself
 * is tested in src/lib/usage/__tests__/free-email.test.ts.
 */
import { vi } from 'vitest'
import type { FreeEmailClaim } from '@/lib/usage/free-email'

export { FREE_EMAILS_PER_MONTH } from '@/lib/usage/kinds'

export const freeEmailLimitRefusal = vi.fn(async (..._args: unknown[]): Promise<unknown> => null)

export const claimFreeEmails = vi.fn(
  async (companyId: string, count = 1): Promise<{ ok: true; claim: FreeEmailClaim } | { ok: false; code: string; details?: Record<string, unknown>; messageSv?: string }> => ({
    ok: true,
    claim: { companyId, period: '2026-12', count },
  }),
)

export const releaseFreeEmails = vi.fn(async (..._args: unknown[]): Promise<void> => {})

export const countFreeEmails = vi.fn(async (..._args: unknown[]): Promise<number> => 0)

export const readFreeEmailAllowance = vi.fn(async (_service: unknown, _companyId: string, options: { period?: string } = {}) => ({
  period: options.period ?? '2026-12',
  included: null,
  used: 0,
  left: null,
}))

export function freeEmailLimitMessage(details: { included: number; left: number; requested: number }): string {
  return `free emails: ${details.left} of ${details.included} left, ${details.requested} requested`
}

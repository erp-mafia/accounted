/**
 * A bank link that is mailed or handed out lands on the page whose rows and
 * flows answer it. The bare address opens Källor, so a link without a query
 * would drop the person there: the notice and the mail to a company with
 * several banks to switch say "Byt till ny koppling", and the rows that offer
 * it are here.
 */
import { describe, expect, it, vi } from 'vitest'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'
import { switchDeepLink, switchLinkFor } from '@/lib/bank-feed/switch-link'
import { bankSwitchNeededNotice } from '@/lib/notices/categories'
import { resumeFlowUrl } from '@/components/bank-feed/verification-mail'

const redirect = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ redirect }))
vi.mock('@/components/settings/sections/ConnectionsSettingsContent', () => ({ ConnectionsSettingsContent: () => null }))

const { default: ConnectionsSettingsPage } = await import('../page')

/** Where the link's visitor is sent on to; null when the page itself opens. */
async function sentOnTo(link: string): Promise<string | null> {
  const url = new URL(link, 'https://app.test')
  expect(url.pathname).toBe('/settings/connections')
  redirect.mockClear()
  await ConnectionsSettingsPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) })
  return redirect.mock.calls[0]?.[0] ?? null
}

const TWO_BANKS = [{ connection_id: 'c1', bank_name: 'Swedbank' }, { connection_id: 'c2', bank_name: 'SEB' }]
const state = (passed: boolean) => ({ state: 'pending', pending: TWO_BANKS, uncovered: [], open_payments: 0, deadline: '2026-11-09', days_left: passed ? -1 : 20, passed, urgent: passed })

describe('the address of the bank links', () => {
  it.each([
    ['one bank to switch', switchDeepLink('c1')],
    ['several banks to switch', switchLinkFor({ pending: TWO_BANKS })],
    ['several banks to switch, in a mail', switchLinkFor({ pending: TWO_BANKS }, 'https://app.test')],
    ['the notice about several banks', bankSwitchNeededNotice(state(false) as never)?.actionHref ?? ''],
    ['the notice once their feeds have stopped', bankSwitchNeededNotice(state(true) as never)?.actionHref ?? ''],
    ['a second signatory', resumeFlowUrl('https://app.test', 'c1')],
  ])('opens the page for %s', async (_what, link) => {
    expect(await sentOnTo(link)).toBeNull()
  })

  it('opens Källor for a visit without a query', async () => {
    expect(await sentOnTo('/settings/connections')).toBe(WAYS_IN_HREF)
  })
})

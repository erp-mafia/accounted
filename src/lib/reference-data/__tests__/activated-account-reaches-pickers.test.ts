import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The account pickers read the chart from the shared cache, which asks the
 * server at most once a minute. A booking that names an account missing from
 * the chart offers "Aktivera och bokför"; the account it switched on stayed out
 * of every picker until that minute was over. The repo does not render
 * components in tests, so the wiring is pinned in the source.
 */
const SRC = path.resolve(__dirname, '../../..')
const REQUEST = /\bfetch(?:Impl)?\('\/api\/bookkeeping\/accounts\/activate'/g

/** Each place that switches accounts on and books again, with the call that books. */
const BOOKS_AGAIN: Record<string, string> = {
  'app/(dashboard)/transactions/page.tsx': 'await runCategorize(args)',
  'components/agent/ApprovalCard.tsx': 'await handleCommit()',
  'lib/hooks/use-submit-with-account-activation.ts': 'await submit()',
}
/** Places whose caller refreshes the list once the request is done. */
const CALLER_REFRESHES = [
  'components/bookkeeping/AddAccountDialog.tsx', // onCreated, in each form that opens it
  'components/bookkeeping/ChartOfAccountsManager.tsx', // refreshAll (chart-changes-reach-pickers.test.ts)
  'lib/bookkeeping/bas-catalog-client.ts', // QuickReviewDialog, with the accounts it returns
]

describe('an account switched on from a booking', () => {
  it.each(Object.entries(BOOKS_AGAIN))('is in the pickers before the booking is sent again (%s)', (file, booksAgain) => {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8')
    const requests = [...source.matchAll(REQUEST)].map((request) => source.slice(request.index))
    expect(requests.length).toBeGreaterThan(0)
    for (const rest of requests) {
      expect(rest.slice(0, rest.indexOf(booksAgain))).toContain("invalidateReferenceData('ref:accounts')")
    }
  })

  it('has no other door that switches accounts on', () => {
    const doors = fs
      .readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
      .filter((file) => fs.readFileSync(path.join(SRC, file), 'utf8').match(REQUEST))
    expect(doors.sort()).toEqual([...Object.keys(BOOKS_AGAIN), ...CALLER_REFRESHES].sort())
  })
})

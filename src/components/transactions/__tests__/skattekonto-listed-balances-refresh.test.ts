/**
 * PR #5360: the account chooser on Transaktioner reads the balances Konton lists (SWR key
 * LISTED_BALANCES_KEY, including unbooked rows). Skattekonto rows have no realtime channel and
 * a booking, match, link or ignore on them moves no public.transactions row, so every handler
 * that changes a skattekonto row must revalidate the listed balances itself. Components are not
 * rendered in this suite (vitest runs in `node`), so the wiring is pinned on the source.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const page = fs.readFileSync(
  path.resolve(__dirname, '../../../app/(dashboard)/transactions/page.tsx'),
  'utf8',
)

/** The body of a handler: from its declaration up to the next top-level handler in the component. */
function handlerBody(declaration: string): string {
  const start = page.indexOf(declaration)
  expect(start, `${declaration} not found`).toBeGreaterThan(-1)
  const rest = page.slice(start + declaration.length)
  const next = rest.search(/\n {2}(?:const|function|async function) /)
  return next === -1 ? rest : rest.slice(0, next)
}

describe('skattekonto mutations on Transaktioner refresh the listed balances', () => {
  it.each([
    'const handleSkvLinked = useCallback(',
    'function handleSkvBooked(',
    'async function handleSkvIgnore(',
    'async function handleSkvUnignore(',
    'async function handleSkvBulkConfirm(',
    'function handleSkvMatched(',
  ])('%s calls refreshListedBalances()', (declaration) => {
    expect(handlerBody(declaration)).toContain('refreshListedBalances()')
  })

  it('both link doors (book dialog and link proposals dialog) go through handleSkvLinked', () => {
    expect(page.match(/onLinked=\{handleSkvLinked\}/g)?.length).toBe(2)
  })
})

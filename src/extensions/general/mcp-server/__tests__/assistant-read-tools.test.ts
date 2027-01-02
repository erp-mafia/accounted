import { describe, expect, it } from 'vitest'
import { LEDGER_READ_TOOLS } from '@/lib/agent/ask/ledger-tools'
import { tools } from '../server'

/**
 * The assistant asks the registry for its tools by name, and a name nothing
 * registers is left out without a word: the assistant then answers as if there
 * were nothing to read.
 */
describe("the in-app assistant's read tools", () => {
  it.each([...LEDGER_READ_TOOLS])('%s is a registered tool', (name) => {
    expect(tools.some((candidate) => candidate.name === name)).toBe(true)
  })

  it('reaches the received mail: the tool is marked read-only, so the assistant keeps it', () => {
    expect(tools.find((candidate) => candidate.name === 'gnubok_list_inbound_mail')?.annotations?.readOnlyHint).toBe(true)
  })
})

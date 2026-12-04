import { describe, expect, it } from 'vitest'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { buildErrorReferenceMd } from '../errors'

/** The catalogue's section for one code, up to the next code's heading. */
function section(md: string, code: string): string {
  const start = md.indexOf(`### ${code}\n`)
  expect(start).toBeGreaterThan(-1)
  const next = md.indexOf('\n### ', start + 1)
  return md.slice(start, next === -1 ? undefined : next)
}

describe('the error catalogue', () => {
  const md = buildErrorReferenceMd()

  it('names both reasons SERVICE_ACCOUNT_SUSPENDED is answered for: the sponsor\'s role and an archived company', () => {
    const entry = section(md, 'SERVICE_ACCOUNT_SUSPENDED')
    expect(entry).toContain(getErrorEntry('SERVICE_ACCOUNT_SUSPENDED')!.message_en)
    expect(entry).toContain('**Other reason:** Also answered while the company is archived')
  })

  it('adds another reason to no other code', () => {
    expect(md.match(/\*\*Other reason:\*\*/g)).toHaveLength(1)
  })
})

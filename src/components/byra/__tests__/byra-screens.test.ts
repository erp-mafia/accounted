/**
 * The byrå's screens, as the source wires them and as their counted texts
 * read: a list that names a client opens it, by one way in, and what picks
 * clients does not grow with their number.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const messages = (locale: string) => JSON.parse(read(`src/messages/${locale}.json`)) as { byra: Record<string, string> }

describe("Hem's line about the clients that need someone", () => {
  const line = (locale: string, count: number, total: number) =>
    createTranslator({ locale, messages: messages(locale), namespace: 'byra' })('home_summary_attention' as never, { count, total } as never)

  it.each([
    [0, 12, 'Inga klienter behöver dig', 'No clients need you'],
    [1, 12, '1 av 12 klienter behöver dig', '1 of 12 clients needs you'],
    [8, 12, '8 av 12 klienter behöver dig', '8 of 12 clients need you'],
    [1, 1, 'Din klient behöver dig', 'Your client needs you'],
  ])('%i of %i', (count, total, sv, en) => {
    expect(line('sv', count, total)).toBe(sv)
    expect(line('en', count, total)).toBe(en)
  })
})

describe('entering a client', () => {
  const lists = ['src/components/byra/ByraDeadlines.tsx', 'src/components/byra/ByraKpiView.tsx', 'src/app/(dashboard)/clients/ClientsTable.tsx']

  it.each(lists)('%s opens its rows by the one way in', (file) => {
    const source = read(file)
    expect(source).toContain('= useEnterClient()')
    expect(source).not.toContain('performCompanySwitch(')
  })

  it("Hem's deadlines open the client on its own deadlines, all of them and not the first five", () => {
    expect(read(lists[0]!)).toContain("enter(companyId, '/deadlines')")
    expect(read('src/app/(dashboard)/byra/page.tsx')).toContain('<ByraDeadlines rows={deadlineRows} />')
    expect(read('src/app/(dashboard)/byra/page.tsx')).not.toContain('.slice(')
  })
})

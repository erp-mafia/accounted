import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Matcha mot befintligt verifikat lists the verifikat a skattekonto row can be
 * linked to, and each row's Koppla is the dialog's only action. The columns
 * had their own widths: on a phone Koppla lay 340 px outside the dialog, and
 * at any width the note on the events a candidate links was printed over the
 * column beside it.
 */
const source = readFileSync(join(process.cwd(), 'src/components/skattekonto/SkattekontoMatchDialog.tsx'), 'utf8')
const table = source.slice(source.indexOf('<Table>'), source.indexOf('</Table>'))
const cells = [...table.matchAll(/<TableCell([^>]*)>([\s\S]*?)<\/TableCell>/g)].map(([, attributes, body]) => ({ attributes, body }))
const heads = [...table.matchAll(/<TableHead([^>]*)>(.*?)<\/TableHead>/g)].map(([, attributes, body]) => ({ attributes, body }))

describe('the candidates in Matcha mot befintligt verifikat', () => {
  const description = cells.find((cell) => cell.body.includes('{c.description}'))!
  const action = cells.find((cell) => cell.body.includes('confirmMatch(c)'))!

  it('are the description and Koppla on a phone, and every column from sm up', () => {
    expect(source).toContain("const FROM_SM = 'hidden whitespace-nowrap sm:table-cell'")
    expect(cells).toHaveLength(5)
    expect(heads).toHaveLength(5)
    expect(cells.filter((cell) => !cell.attributes.includes('FROM_SM'))).toEqual([description, action])
    expect(heads.map((head) => head.attributes.includes('FROM_SM'))).toEqual(cells.map((cell) => cell.attributes.includes('FROM_SM')))
  })

  it('give the description what the other columns leave, so Koppla stays inside the dialog', () => {
    expect(description.attributes).toBe(' className="w-full max-w-0 break-words"')
    expect(description.body).toContain('<span className="block truncate">{c.description}</span>')
  })

  it('say the date, the verifikat and an unusual status under the description on a phone', () => {
    const line = description.body.match(/<span className="([^"]*)\bsm:hidden">([\s\S]*?)\n {22}<\/span>/)!
    expect(line[1]).toContain('flex-wrap')
    expect(line[2]).toContain('{formatDate(c.entry_date)}')
    expect(line[2]).toContain('{formatVoucher(c)}')
    expect(line[2]).toContain('{statusChip(c.status)}')
  })

  it('wrap the events a candidate links with it, so each amount is read before they are linked', () => {
    const events = description.body.slice(description.body.indexOf('c.combined_with.map'))
    expect(events).toContain('{formatRowAmount(o.belopp_skatteverket)}')
    expect(description.body.match(/truncate/g)).toHaveLength(1)
  })
})

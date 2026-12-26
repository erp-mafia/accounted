/**
 * An uppskrivning of a finansiell anläggningstillgång in the K3 note (ÅRL
 * 5 kap. 8 § första stycket 1, 2 and 6): whole reports of a company that wrote
 * up its shares in a dotterföretag, which main showed as a purchase.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, bookInReportBooks, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { buildCanonicalAnnualReport } from '../model'

type Lines = Array<[account: string, debit: number, credit: number]>
type Entry = Parameters<typeof bookInReportBooks>[1]

const NBSP = String.fromCharCode(160)
const KONCERN = 'Andelar i koncernföretag'
const INTRESSE = 'Andelar i intresseföretag och gemensamt styrda företag'
const FORDRINGAR = 'Fordringar hos koncernföretag'

const entry = (date: string, lines: Lines, more: Partial<Entry> = {}): Entry => ({ date, description: 'Aktier', lines, ...more })
const SHARES = entry('2023-03-01', [['1310', 500_000, 0], ['2393', 0, 500_000]])
/** Other shares on the same account, never written up. */
const OTHERS = entry('2023-03-02', [['1310', 200_000, 0], ['2393', 0, 200_000]])
const writtenUp = (date: string) => entry(date, [['1310', 300_000, 0], ['2085', 0, 300_000]])
const writtenUpTaxed = (date: string) => entry(date, [['1310', 300_000, 0], ['2085', 0, 238_200], ['2240', 0, 61_800]])
const freed = (amount: number): Lines => [['2085', amount, 0], ['2091', 0, amount]]
const sold = (date: string, carrying: number, more: Lines = []) => entry(date, [['1930', carrying + 80_000, 0], ['1310', 0, carrying], ['8012', 0, 80_000], ...more])

/** Written down by 100 000 kr on an account of its own, and the fund with it. */
const writtenDown = entry('2024-02-01', [['8070', 100_000, 0], ['1318', 0, 100_000], ...freed(100_000)])

/** The post's rows: [ingående, tillkommande, avgående, utgående] and [ingående, årets, omklassificerade, återförda och avgående, utgående]. */
interface Post {
  cost: [number, number, number, number]
  revaluations: [number, number, number, number, number]
  carrying: number
}

describe('an uppskrivning of shares in the K3 note on finansiella anläggningstillgångar', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-02-01T10:00:00Z') })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  /** The fixture's aktiebolag with more verifikat, and its årsredovisning for 2025. */
  async function report(entries: Entry[], framework: 'k2' | 'k3' = 'k3') {
    const tables = reportBooks('aktiebolag')
    tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: framework }))
    for (const one of entries) bookInReportBooks(tables, one)
    const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
    const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
      generatedAt: '2026-02-01T10:00:00.000Z',
      todayIso: '2026-02-01',
    })
    const body = (model.report.noter.find((note) => note.title === 'Finansiella anläggningstillgångar')?.body ?? '').split(NBSP).join(' ')
    const told = model.report.warnings.filter((warning) => /uppskriv/i.test(warning)).join('\n').split(NBSP).join(' ')
    return { model, body, told }
  }

  const post = (body: string, label: string): Post => {
    const block = body.split('\n\n').find((part) => part.startsWith(label)) ?? ''
    const row = (name: string) => Number(new RegExp(`${name}: (.*) kr`).exec(block)?.[1].replace(/ /g, '').replace('−', '-') ?? 0)
    return {
      cost: [row('Ingående anskaffningsvärde'), row('Tillkommande'), row('Avgående'), row('Utgående anskaffningsvärde')],
      revaluations: [row('Ingående uppskrivningar'), row('Årets uppskrivningar'), row('Omklassificerade uppskrivningar'), row('Återförda och avgående uppskrivningar'), row('Utgående uppskrivningar')],
      carrying: row('Utgående redovisat värde'),
    }
  }
  /** Still held at the year's end, written up from the start of the year. */
  const HELD: Post = { cost: [500_000, 0, 0, 500_000], revaluations: [300_000, 0, 0, 0, 300_000], carrying: 800_000 }
  /** All of it sold in the year. */
  const SOLD: Post = { cost: [500_000, 0, -500_000, 0], revaluations: [300_000, 0, 0, -300_000, 0], carrying: 0 }
  /** Shares never written up, all that is left. */
  const never = (amount: number): Post => ({ cost: [amount, 0, 0, amount], revaluations: [0, 0, 0, 0, 0], carrying: amount })
  /** 40 % of it sold in the year. */
  const PART_SOLD: Post = { cost: [500_000, 0, -200_000, 300_000], revaluations: [300_000, 0, 0, -120_000, 180_000], carrying: 480_000 }

  it('årets uppskrivning has rows of its own, and its use is asked for', async () => {
    const { model, body, told } = await report([SHARES, writtenUp('2025-12-31')])
    expect(body.split('\n').map((line) => line.trim())).toEqual([
      KONCERN,
      'Ingående anskaffningsvärde: 500 000 kr',
      'Tillkommande: 0 kr',
      'Avgående: 0 kr',
      'Utgående anskaffningsvärde: 500 000 kr',
      'Ingående uppskrivningar: 0 kr',
      'Årets uppskrivningar: 300 000 kr',
      'Återförda och avgående uppskrivningar: 0 kr',
      'Utgående uppskrivningar: 300 000 kr',
      'Utgående redovisat värde: 800 000 kr',
    ])
    expect(told).toBe('')
    // ÅRL 5 kap. 8 § första stycket 6: "med särskild upplysning om uppskrivningsbeloppets användning".
    const asked = (of: typeof model) => of.report.k3_disclosures?.find(({ id }) => id === 'not.uppskrivningar')?.status
    expect(asked(model)).toBe('missing')
    expect(asked((await report([SHARES, writtenUp('2024-12-31')])).model)).toBe('not_applicable')
    const { xhtml, warnings } = generateIxbrlDocument(model.ixbrl!)
    expect(xhtml).toContain('Årets uppskrivningar: 300')
    expect(warnings.filter((warning) => /Finansiella anläggningstillgångar/.test(warning))).toEqual([])
  })

  it.each<[string, Entry[], Record<string, Post>]>([
    ['the year after the uppskrivning', [writtenUp('2024-12-31')], { [KONCERN]: HELD }],
    ['the uppskjuten skatt booked beside it', [writtenUpTaxed('2025-12-31')], { [KONCERN]: { ...HELD, revaluations: [0, 300_000, 0, 0, 300_000] } }],
    ['bought and written up in one verifikat', [entry('2025-06-01', [['1330', 700_000, 0], ['1930', 0, 400_000], ['2085', 0, 300_000]])], { [INTRESSE]: { cost: [0, 400_000, 0, 400_000], revaluations: [0, 300_000, 0, 0, 300_000], carrying: 700_000 } }],
    ['used for a fondemission in the same verifikat', [entry('2025-12-31', [['1310', 300_000, 0], ['2085', 0, 300_000], ['2085', 300_000, 0], ['2081', 0, 300_000]])], { [KONCERN]: { ...HELD, revaluations: [0, 300_000, 0, 0, 300_000] } }],
    ['sold, the fund reduced in the same verifikat', [writtenUp('2024-12-31'), sold('2025-05-01', 800_000, freed(300_000))], { [KONCERN]: SOLD }],
    ['sold, the fund reduced at the end of the year', [writtenUp('2024-12-31'), sold('2025-05-01', 800_000), entry('2025-12-31', freed(300_000))], { [KONCERN]: SOLD }],
    ['a part sold, the fund reduced in the same verifikat', [writtenUp('2024-12-31'), sold('2025-05-01', 320_000, freed(120_000))], { [KONCERN]: PART_SOLD }],
    ['a part sold, the fund reduced at the end of the year', [writtenUp('2024-12-31'), sold('2025-05-01', 320_000), entry('2025-12-31', freed(120_000))], { [KONCERN]: PART_SOLD }],
    ['a part sold and its uppskjuten skatt let go', [writtenUpTaxed('2024-12-31'), sold('2025-05-01', 320_000, [...freed(95_280), ['2240', 24_720, 0], ['8940', 0, 24_720]])], { [KONCERN]: PART_SOLD }],
    ['a part sold after a fondemission', [writtenUp('2024-12-31'), entry('2025-02-01', [['2085', 100_000, 0], ['2081', 0, 100_000]]), sold('2025-05-01', 320_000, freed(120_000))], { [KONCERN]: PART_SOLD }],
    ['sold the year before, beside shares that were never written up', [OTHERS, writtenUp('2023-12-31'), sold('2024-05-01', 800_000), entry('2024-12-31', freed(300_000))], { [KONCERN]: never(200_000) }],
    ['sold the year before, the fund reduced for it in this one', [OTHERS, writtenUp('2023-12-31'), sold('2024-05-01', 800_000), entry('2025-12-31', freed(300_000))], { [KONCERN]: never(200_000) }],
    ['sold the year before, the fund reduced in the closing verifikat that has the avskrivning', [OTHERS, writtenUp('2023-12-31'), sold('2024-05-01', 800_000), entry('2024-12-31', [['7832', 50_000, 0], ['1229', 0, 50_000], ...freed(300_000)])], { [KONCERN]: never(200_000) }],
    ['sold the year before, the fund used up by a fondemission', [OTHERS, writtenUp('2023-12-31'), entry('2024-02-01', [['2085', 300_000, 0], ['2081', 0, 300_000]]), sold('2024-05-01', 800_000)], { [KONCERN]: never(200_000) }],
    ['sold the year before, from an account for each company', [OTHERS, writtenUp('2023-12-31'), entry('2024-02-01', [['1311', 800_000, 0], ['1312', 200_000, 0], ['1310', 0, 1_000_000]]), entry('2024-05-01', [['1930', 800_000, 0], ['1311', 0, 800_000], ...freed(300_000)])], { [KONCERN]: never(200_000) }],
    ['sold the year before within the group, for a claim', [writtenUp('2023-12-31'), entry('2024-05-01', [['1320', 800_000, 0], ['1310', 0, 800_000]]), entry('2024-12-31', freed(300_000))], { [FORDRINGAR]: never(800_000) }],
    ['written down and sold the year before, a building written up too', [OTHERS, writtenUp('2023-12-31'), entry('2023-12-31', [['1110', 400_000, 0], ['2085', 0, 400_000]]), writtenDown, sold('2024-05-01', 800_000, [['1318', 100_000, 0], ['8022', 0, 100_000], ...freed(200_000)])], { [KONCERN]: never(200_000) }],
    ['sold the year before in the verifikat that takes back its nedskrivning', [OTHERS, writtenUp('2023-12-31'), writtenDown, sold('2024-05-01', 800_000, [['1318', 100_000, 0], ['8080', 0, 100_000], ...freed(200_000)])], { [KONCERN]: never(200_000) }],
    ['lost in a bankruptcy the year before', [OTHERS, writtenUp('2023-12-31'), entry('2024-05-01', [['8070', 800_000, 0], ['1310', 0, 800_000], ...freed(300_000)])], { [KONCERN]: never(200_000) }],
    ['written down straight on the account the year before, to what was paid', [writtenUp('2023-12-31'), entry('2024-05-01', [['8070', 300_000, 0], ['1310', 0, 300_000], ...freed(300_000)])], { [KONCERN]: never(500_000) }],
    ['written down straight on the account, to what was paid', [writtenUp('2024-12-31'), entry('2025-12-31', [['8070', 300_000, 0], ['1310', 0, 300_000], ...freed(300_000)])], { [KONCERN]: { cost: [500_000, 0, 0, 500_000], revaluations: [300_000, 0, 0, -300_000, 0], carrying: 500_000 } }],
    ['60 % sold and the rest moved to another post in one verifikat', [writtenUp('2024-12-31'), entry('2025-06-30', [['1930', 530_000, 0], ['1310', 0, 480_000], ['8012', 0, 50_000], ['1330', 320_000, 0], ['1310', 0, 320_000]]), entry('2025-12-31', freed(180_000))], { [KONCERN]: { cost: [500_000, 0, -500_000, 0], revaluations: [300_000, 0, -120_000, -180_000, 0], carrying: 0 }, [INTRESSE]: { cost: [0, 200_000, 0, 200_000], revaluations: [0, 0, 120_000, 0, 120_000], carrying: 320_000 } }],
    ['a part sold the year before and the rest moved to another post, the fund reduced in this year', [writtenUp('2023-12-31'), sold('2024-05-01', 320_000), entry('2025-02-01', [['1330', 480_000, 0], ['1310', 0, 480_000]]), entry('2025-12-31', freed(120_000))], { [KONCERN]: { cost: [300_000, 0, -300_000, 0], revaluations: [180_000, 0, -180_000, 0, 0], carrying: 0 }, [INTRESSE]: { cost: [0, 300_000, 0, 300_000], revaluations: [0, 0, 180_000, 0, 180_000], carrying: 480_000 } }],
    ['exchanged for other shares in one verifikat', [writtenUp('2024-12-31'), entry('2025-05-01', [['1310', 900_000, 0], ['1310', 0, 800_000], ['8012', 0, 100_000], ...freed(300_000)])], { [KONCERN]: { cost: [500_000, 900_000, -500_000, 900_000], revaluations: [300_000, 0, 0, -300_000, 0], carrying: 900_000 } }],
    ['exchanged for other shares on one line', [writtenUp('2024-12-31'), entry('2025-05-01', [['1310', 100_000, 0], ['8012', 0, 100_000], ...freed(300_000)])], { [KONCERN]: { cost: [500_000, 400_000, 0, 900_000], revaluations: [300_000, 0, 0, -300_000, 0], carrying: 900_000 } }],
    ['moved to another post', [writtenUp('2024-12-31'), entry('2025-05-01', [['1330', 800_000, 0], ['1310', 0, 800_000]])], { [KONCERN]: { cost: [500_000, 0, -500_000, 0], revaluations: [300_000, 0, -300_000, 0, 0], carrying: 0 }, [INTRESSE]: { cost: [0, 500_000, 0, 500_000], revaluations: [0, 0, 300_000, 0, 300_000], carrying: 800_000 } }],
    ['taken back in part', [writtenUp('2024-12-31'), entry('2025-12-31', [['2085', 100_000, 0], ['1310', 0, 100_000]])], { [KONCERN]: { cost: [500_000, 0, 0, 500_000], revaluations: [300_000, 0, 0, -100_000, 200_000], carrying: 700_000 } }],
  ])('%s', async (_, entries, expected) => {
    const { body, told } = await report([SHARES, ...entries])
    expect(Object.fromEntries(Object.keys(expected).map((label) => [label, post(body, label)]))).toEqual(expected)
    expect(told).toBe('')
  })

  it('a nedskrivning keeps its own rows, and the fund reduced for it leaves the uppskrivning', async () => {
    const { body, told } = await report([SHARES, writtenUp('2024-12-31'), entry('2025-12-31', [['8070', 100_000, 0], ['1318', 0, 100_000], ...freed(100_000)])])
    expect(post(body, KONCERN)).toEqual({ ...HELD, carrying: 700_000 })
    expect(body).toContain('Årets nedskrivningar: −100 000 kr')
    expect(told).toBe('')
  })

  it.each<[string, Entry[], string[]]>([
    ['a sale without the fund', [writtenUp('2024-12-31'), sold('2025-05-01', 200_000)], ['i posten Andelar i koncernföretag fanns en uppskrivning på upp till 300 000 kr när verifikat ', ' (2025-05-01) minskade innehaven. Bokföringen visar inte säkert hur mycket av den som gick med, och noten räknar med 0 kr.', 'ska uppskrivningsfonden minskas i motsvarande utsträckning (ÅRL 4 kap. 8 §)']],
    ['a part moved to another post', [writtenUp('2024-12-31'), entry('2025-05-01', [['1330', 200_000, 0], ['1310', 0, 200_000]])], ['flyttade innehav till en annan post. Bokföringen visar inte säkert hur mycket av den som gick med, och noten räknar med 0 kr.']],
    ['two assets that rose in the verifikat of the uppskrivning', [entry('2025-12-31', [['1310', 500_000, 0], ['1350', 400_000, 0], ['2393', 0, 600_000], ['2085', 0, 300_000]])], ['sätter av till uppskrivningsfonden och ökar flera anläggningstillgångar']],
    ['an uppskrivning from before the books', [{ ...writtenUp('2023-01-01'), source_type: 'opening_balance' }], ['Uppskrivningsfonden har 300 000 kr från en ingående balans']],
  ])('the user is told of %s', async (_, entries, texts) => {
    const { told } = await report([SHARES, ...entries])
    for (const text of texts) expect(told).toContain(text)
  })

  it.each<[string, Entry[], string, Record<string, Post>]>([
    ['a part sold without the fund in the verifikat of a nedskrivning', [writtenUp('2024-12-31'), entry('2025-05-01', [['1930', 320_000, 0], ['1310', 0, 320_000], ['8070', 50_000, 0], ['1318', 0, 50_000]])], 'räknar med 0 kr', { [KONCERN]: { cost: [500_000, 0, -320_000, 180_000], revaluations: [300_000, 0, 0, 0, 300_000], carrying: 430_000 } }],
    ['a nedskrivning straight on the account, more than the fund was reduced by', [writtenUp('2024-12-31'), entry('2025-06-30', [['8070', 400_000, 0], ['1310', 0, 400_000]]), entry('2025-12-31', freed(100_000))], 'räknar med 300 000 kr', { [KONCERN]: { cost: [500_000, 0, -100_000, 400_000], revaluations: [300_000, 0, 0, -300_000, 0], carrying: 400_000 } }],
    [
      'a transfer from the fund that can be for either of two parts',
      [entry('2023-03-03', [['1330', 500_000, 0], ['2393', 0, 500_000]]), writtenUp('2024-12-31'), entry('2024-12-31', [['1330', 300_000, 0], ['2085', 0, 300_000]]), sold('2025-05-01', 320_000, freed(60_000)), entry('2025-05-02', [['1930', 320_000, 0], ['1330', 0, 320_000], ...freed(60_000)]), entry('2025-12-31', freed(60_000))],
      'räknar med 60 000 kr',
      Object.fromEntries([KONCERN, INTRESSE].map((label) => [label, { cost: [500_000, 0, -260_000, 240_000], revaluations: [300_000, 0, 0, -60_000, 240_000], carrying: 480_000 }])),
    ],
    ['the rest of a written up holding sold the year before, the fund not reduced', [OTHERS, sold('2023-06-01', 200_000), writtenUp('2023-12-31'), sold('2024-05-01', 600_000)], 'räknar med 300 000 kr', { [KONCERN]: never(200_000) }],
  ])('the user is told what the note counts with: %s', async (_, entries, text, expected) => {
    const { body, told } = await report([SHARES, ...entries])
    expect(Object.fromEntries(Object.keys(expected).map((label) => [label, post(body, label)]))).toEqual(expected)
    for (const label of Object.keys(expected)) expect(told.split('\n').find((line) => line.includes(`i posten ${label} `))).toContain(text)
  })

  it('a K2 note has no uppskrivningar: they are refused there (BFNAR 2016:10 punkt 11.24 and 11.25)', async () => {
    const { body } = await report([SHARES, writtenUp('2025-12-31')], 'k2')
    expect(body).toContain('Tillkommande: 300 000 kr')
    expect(body).not.toContain('uppskrivningar')
  })
})

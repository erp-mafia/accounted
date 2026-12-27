/**
 * A nedskrivning of a finansiell anläggningstillgång booked straight on the
 * holding's own account, in the K2 and K3 note (ÅRL 5 kap. 8 § första stycket
 * 1, 2 and 5): whole reports of a company with a kapitalförsäkring on 1385,
 * where main showed an återföring as a purchase.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, bookInReportBooks, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { roundOre } from '@/lib/money'
import { buildCanonicalAnnualReport } from '../model'

type Lines = Array<[account: string, debit: number, credit: number]>
type Entry = Parameters<typeof bookInReportBooks>[1]

const NBSP = String.fromCharCode(160)
const FORDRINGAR = 'Andra långfristiga fordringar'
const PAPPER = 'Andra långfristiga värdepappersinnehav'

const entry = (date: string, description: string, lines: Lines, more: Partial<Entry> = {}): Entry => ({ date, description, lines, ...more })
const paidIn = (date: string, amount: number) => entry(date, 'Insättning', [['1385', amount, 0], ['2393', 0, amount]])
const takenOut = (date: string, amount: number) => entry(date, 'Uttag', [['1930', amount, 0], ['1385', 0, amount]])
const writtenDown = (date: string, amount: number) => entry(date, 'Bokslut', [['8272', amount, 0], ['1385', 0, amount]])
const takenBack = (date: string, amount: number) => entry(date, 'Bokslut', [['1385', amount, 0], ['8282', 0, amount]])

const boughtShares = (date: string, amount: number) => entry(date, 'Köp', [['1350', amount, 0], ['2393', 0, amount]])
const soldShares = (date: string, amount: number) => entry(date, 'Försäljning', [['1930', amount, 0], ['1350', 0, amount]])

/** The ingående balanser as real books have them: a line for each account, and none for one that is empty. */
function netOpenings(tables: ReturnType<typeof reportBooks>) {
  for (const { opening_balance_entry_id: opening } of tables.fiscal_periods) {
    const own = tables.journal_entry_lines.filter((line) => line.journal_entry_id === opening)
    const net = new Map<unknown, number>()
    for (const line of own) net.set(line.account_number, roundOre((net.get(line.account_number) ?? 0) + Number(line.debit_amount) - Number(line.credit_amount)))
    tables.journal_entry_lines = [
      ...tables.journal_entry_lines.filter((line) => line.journal_entry_id !== opening),
      ...[...net].filter(([, amount]) => amount !== 0).map(([account, amount]) => ({
        ...own.find((line) => line.account_number === account)!,
        debit_amount: Math.max(amount, 0),
        credit_amount: Math.max(-amount, 0),
      })),
    ]
  }
}

/** [ingående, tillkommande, avgående, utgående anskaffningsvärde], [ingående, årets, återförda och avgående, utgående nedskrivningar] and redovisat värde. */
type Post = [cost: number[], impairment: number[], carrying: number]

describe.each(['k2', 'k3'] as const)('a nedskrivning on the holding\'s own account in the %s note', (framework) => {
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

  async function report(entries: Entry[], notInTheBooks: string[] = []) {
    const tables = reportBooks('aktiebolag')
    tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: framework }))
    for (const one of entries) {
      const id = bookInReportBooks(tables, one)
      if (!notInTheBooks.includes(one.description)) continue
      // Only the ingående balanser after it know of it.
      tables.journal_entries = tables.journal_entries.filter((row) => row.id !== id)
      tables.journal_entry_lines = tables.journal_entry_lines.filter((line) => line.journal_entry_id !== id)
    }
    netOpenings(tables)
    const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
    const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
      generatedAt: '2026-02-01T10:00:00.000Z',
      todayIso: '2026-02-01',
    })
    const body = (model.report.noter.find((note) => note.title === 'Finansiella anläggningstillgångar')?.body ?? '').split(NBSP).join(' ')
    const told = model.report.warnings.filter((warning) => /^Noten Finansiella anläggningstillgångar/.test(warning)).join('\n').split(NBSP).join(' ')
    const post = (label: string): Post => {
      const block = body.split('\n\n').find((part) => part.startsWith(label)) ?? ''
      const row = (name: string) => Number(new RegExp(`${name}: (.*) kr`).exec(block)?.[1].replace(/ /g, '').replace('−', '-') ?? 0)
      return [
        [row('Ingående anskaffningsvärde'), row('Tillkommande'), row('Avgående'), row('Utgående anskaffningsvärde')],
        [row('Ingående nedskrivningar'), row('Årets nedskrivningar'), row('Återförda och avgående nedskrivningar'), row('Utgående nedskrivningar')],
        row('Utgående redovisat värde'),
      ]
    }
    return { model, body, told, post }
  }

  it('keeps årets återföring and a corrected uttag out of Tillkommande', async () => {
    // An uttag of 24 000 kr booked as a loss of 8 000 kr, put right by hand to
    // the 1 000 kr of värdeökning it had, and the nedskrivning of a year before
    // on an account of värdeförändring, named in its text only.
    const { model, body, told } = await report([
      paidIn('2023-03-01', 100_000),
      entry('2023-12-31', 'Nedskrivning kapitalförsäkring', [['8228', 25_000, 0], ['1385', 0, 25_000]]),
      entry('2025-04-10', 'Uttag från kapitalförsäkring', [['1930', 24_000, 0], ['8220', 8_000, 0], ['1385', 0, 32_000]]),
      entry('2025-04-10', 'Rättelse av uttag', [['1385', 9_000, 0], ['8220', 0, 8_000], ['8228', 0, 1_000]]),
      entry('2025-12-31', 'Återföring av tidigare nedskrivning', [['1385', 7_000, 0], ['8280', 0, 7_000]]),
    ])
    expect(body.split('\n').map((line) => line.trim())).toEqual([
      FORDRINGAR,
      'Ingående anskaffningsvärde: 100 000 kr',
      'Tillkommande: 0 kr',
      'Avgående: −23 000 kr',
      'Utgående anskaffningsvärde: 77 000 kr',
      'Ingående nedskrivningar: −25 000 kr',
      'Årets nedskrivningar: 0 kr',
      'Återförda och avgående nedskrivningar: 7 000 kr',
      'Utgående nedskrivningar: −18 000 kr',
      'Utgående redovisat värde: 59 000 kr',
    ])
    expect(told).toMatch(/verifikat \S+ \(2023-12-31\) räknas som nedskrivningar eller återföringar, efter sin text och sina konton\. Stäm av att det stämmer\.\n/)
    expect(told).toMatch(/verifikat \S+ \(2025-04-10\) ökar posten mot resultatet av en försäljning, utan betalning\..*\(9 000 kr\), inte som ett köp/)
    expect(told).toContain('en del av ett nedskrivet innehav har sålts eller tagits ut')
    expect(told).not.toMatch(/finns inte som nedskrivning|större än nedskrivningarna/)
    const { xhtml } = generateIxbrlDocument(model.ixbrl!)
    expect(xhtml.split(NBSP).join(' ')).toContain('Återförda och avgående nedskrivningar: 7 000 kr')
  })

  it.each<[string, Entry[], Record<string, Post>]>([
    ['årets nedskrivning', [paidIn('2023-03-01', 100_000), writtenDown('2025-12-31', 30_000)], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [0, -30_000, 0, -30_000], 70_000] }],
    ['the nedskrivning of an earlier year', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000)], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000] }],
    ['written down and taken back in the year', [paidIn('2023-03-01', 100_000), writtenDown('2025-03-31', 30_000), takenBack('2025-12-31', 10_000)], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [0, -30_000, 10_000, -20_000], 80_000] }],
    ['paid in and taken out as well', [paidIn('2023-03-01', 100_000), paidIn('2025-02-01', 20_000), takenOut('2025-05-01', 15_000), writtenDown('2025-12-31', 30_000)], { [FORDRINGAR]: [[100_000, 20_000, -15_000, 105_000], [0, -30_000, 0, -30_000], 75_000] }],
    ['all of it taken out, its nedskrivning with it', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 70_000)], { [FORDRINGAR]: [[100_000, 0, -100_000, 0], [-30_000, 0, 30_000, 0], 0] }],
    ['all of it taken out the year before, and paid in again', [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), takenOut('2024-05-01', 70_000), paidIn('2025-02-01', 40_000)], { [FORDRINGAR]: [[0, 40_000, 0, 40_000], [0, 0, 0, 0], 40_000] }],
    ['the uttag that seemed to empty it was put right', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 70_000), entry('2025-05-02', 'Rättelse', [['1385', 20_000, 0], ['8220', 0, 20_000]])], { [FORDRINGAR]: [[100_000, 0, -50_000, 50_000], [-30_000, 0, 0, -30_000], 20_000] }],
    ['the nedskrivning on 1389, its återföring on 1385', [paidIn('2023-03-01', 100_000), entry('2024-12-31', 'Bokslut', [['8272', 30_000, 0], ['1389', 0, 30_000]]), takenBack('2025-12-31', 10_000)], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, 0, 10_000, -20_000], 80_000] }],
    ['the nedskrivning on 1389, its återföring on 1385 the year before', [paidIn('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8272', 30_000, 0], ['1389', 0, 30_000]]), takenBack('2024-12-31', 10_000)], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-20_000, 0, 0, -20_000], 80_000] }],
    ['sold and written down in one verifikat', [paidIn('2023-03-01', 100_000), entry('2025-06-30', 'Bokslut', [['1930', 40_000, 0], ['8272', 10_000, 0], ['1385', 0, 50_000]])], { [FORDRINGAR]: [[100_000, 0, -40_000, 60_000], [0, -10_000, 0, -10_000], 50_000] }],
    ['a nedskrivning of something else in the verifikat of a sale', [paidIn('2023-03-01', 100_000), entry('2025-06-30', 'Bokslut', [['1930', 40_000, 0], ['1385', 0, 40_000], ['8370', 5_000, 0], ['1880', 0, 5_000]])], { [FORDRINGAR]: [[100_000, 0, -40_000, 60_000], [0, 0, 0, 0], 60_000] }],
    ['moved to another account of the post', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), entry('2025-02-01', 'Omföring', [['1380', 70_000, 0], ['1385', 0, 70_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000] }],
    ['two holdings of one post, the one written down sold', [entry('2023-03-01', 'Köp', [['1350', 100_000, 0], ['1354', 50_000, 0], ['2393', 0, 150_000]]), entry('2024-12-31', 'Bokslut', [['8271', 40_000, 0], ['1350', 0, 40_000]]), entry('2025-04-01', 'Försäljning', [['1930', 60_000, 0], ['1350', 0, 60_000]])], { [PAPPER]: [[150_000, 0, -100_000, 50_000], [-40_000, 0, 40_000, 0], 50_000] }],
    ['a sale at a loss, which is no nedskrivning', [paidIn('2023-03-01', 100_000), entry('2025-04-01', 'Försäljning', [['1930', 30_000, 0], ['8221', 20_000, 0], ['1385', 0, 50_000]])], { [FORDRINGAR]: [[100_000, 0, -50_000, 50_000], [0, 0, 0, 0], 50_000] }],
    ['a sale at a loss that mentions a nedskrivning', [paidIn('2023-03-01', 100_000), entry('2025-04-01', 'Försäljning efter nedskrivning', [['1930', 30_000, 0], ['8221', 20_000, 0], ['1385', 0, 50_000]])], { [FORDRINGAR]: [[100_000, 0, -50_000, 50_000], [0, 0, 0, 0], 50_000] }],
    ['a dividend that was added to it', [paidIn('2023-03-01', 100_000), takenOut('2025-02-01', 10_000), entry('2025-04-01', 'Utdelning', [['1385', 5_000, 0], ['8212', 0, 5_000]])], { [FORDRINGAR]: [[100_000, 5_000, -10_000, 95_000], [0, 0, 0, 0], 95_000] }],
    ['a debit against the result of a sale in a year without one', [paidIn('2023-03-01', 100_000), entry('2025-04-01', 'Rättelse', [['1385', 5_000, 0], ['8221', 0, 5_000]])], { [FORDRINGAR]: [[100_000, 5_000, 0, 105_000], [0, 0, 0, 0], 105_000] }],
    ['the nedskrivning moved to 1389 the year before', [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), entry('2024-12-31', 'Omföring', [['1385', 30_000, 0], ['1389', 0, 30_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000] }],
    ['the nedskrivning moved to 1389', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), entry('2025-12-31', 'Omföring', [['1385', 30_000, 0], ['1389', 0, 30_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000] }],
    ['the återföring on 1385 of what is on 1389, moved there', [paidIn('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8272', 30_000, 0], ['1389', 0, 30_000]]), takenBack('2024-12-31', 10_000), entry('2025-12-31', 'Omföring', [['1389', 10_000, 0], ['1385', 0, 10_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-20_000, 0, 0, -20_000], 80_000] }],
    ['the återföring on 1385 of what is on 1389, and all of it sold', [paidIn('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8272', 30_000, 0], ['1389', 0, 30_000]]), takenBack('2024-12-31', 10_000), entry('2025-05-01', 'Uttag', [['1930', 80_000, 0], ['1389', 30_000, 0], ['1385', 0, 110_000]])], { [FORDRINGAR]: [[100_000, 0, -100_000, 0], [-20_000, 0, 20_000, 0], 0] }],
    ['an uttag of more than the redovisat värde, and the återföring after it', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 80_000), takenBack('2025-12-31', 30_000)], { [FORDRINGAR]: [[100_000, 0, -80_000, 20_000], [-30_000, 0, 30_000, 0], 20_000] }],
    ['written down to nothing and still held', [paidIn('2023-03-01', 100_000), writtenDown('2025-12-31', 100_000)], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [0, -100_000, 0, -100_000], 0] }],
    ['written down to nothing the year before, a part taken back', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 100_000), takenBack('2025-12-31', 20_000)], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-100_000, 0, 20_000, -80_000], 20_000] }],
    ['all of it sold, something new bought, the vinst booked at the year\'s end', [entry('2023-03-01', 'Köp', [['1350', 100_000, 0], ['2393', 0, 100_000]]), entry('2024-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2025-03-01', 'Försäljning', [['1930', 75_000, 0], ['1350', 0, 75_000]]), entry('2025-04-01', 'Köp', [['1350', 40_000, 0], ['1930', 0, 40_000]]), entry('2025-12-31', 'Vinst', [['1350', 5_000, 0], ['8221', 0, 5_000]])], { [PAPPER]: [[100_000, 40_000, -100_000, 40_000], [-30_000, 0, 30_000, 0], 40_000] }],
    ['one of two holdings on an account sold the year before, with its nedskrivning', [entry('2023-03-01', 'Köp', [['1350', 100_000, 0], ['2393', 0, 100_000]]), entry('2023-04-01', 'Köp', [['1350', 50_000, 0], ['2393', 0, 50_000]]), entry('2023-12-31', 'Bokslut', [['8271', 40_000, 0], ['1350', 0, 40_000]]), entry('2024-05-01', 'Försäljning', [['1930', 60_000, 0], ['1350', 0, 60_000]])], { [PAPPER]: [[50_000, 0, 0, 50_000], [0, 0, 0, 0], 50_000] }],
    ['one post written down and another taken back in one verifikat', [entry('2023-03-01', 'Köp', [['1350', 100_000, 0], ['1385', 100_000, 0], ['2393', 0, 200_000]]), writtenDown('2024-12-31', 5_000), entry('2025-12-31', 'Bokslut', [['8271', 10_000, 0], ['1350', 0, 10_000], ['1385', 5_000, 0], ['8282', 0, 5_000]])], { [PAPPER]: [[100_000, 0, 0, 100_000], [0, -10_000, 0, -10_000], 90_000], [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-5_000, 0, 5_000, 0], 100_000] }],
    ['årets nedskrivning in the closing verifikat that has the avskrivningar', [paidIn('2023-03-01', 100_000), entry('2025-12-31', 'Bokslut', [['8272', 30_000, 0], ['1385', 0, 30_000], ['7832', 50_000, 0], ['1229', 0, 50_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [0, -30_000, 0, -30_000], 70_000] }],
    ['a tillskott paid and written down in one verifikat', [entry('2023-03-01', 'Köp', [['1310', 50_000, 0], ['2393', 0, 50_000]]), entry('2025-12-31', 'Aktieägartillskott', [['1310', 80_000, 0], ['1930', 0, 80_000], ['8072', 80_000, 0], ['1310', 0, 80_000]])], { 'Andelar i koncernföretag': [[50_000, 80_000, 0, 130_000], [0, -80_000, 0, -80_000], 50_000] }],
    ['a realisationsförlust whose text says that there was no nedskrivning', [paidIn('2023-03-01', 100_000), entry('2025-06-30', 'Realisationsförlust, tidigare ej nedskrivning', [['8221', 40_000, 0], ['1385', 0, 40_000]])], { [FORDRINGAR]: [[100_000, 0, -40_000, 60_000], [0, 0, 0, 0], 60_000] }],
    ['shares bought for what others were sold for, through the result', [entry('2023-03-01', 'Köp', [['1350', 100_000, 0], ['2393', 0, 100_000]]), entry('2025-03-01', 'Sålda aktier', [['8221', 40_000, 0], ['1350', 0, 40_000]]), entry('2025-03-02', 'Köp för likviden', [['1350', 60_000, 0], ['8221', 0, 60_000]])], { [PAPPER]: [[100_000, 60_000, -40_000, 120_000], [0, 0, 0, 0], 120_000] }],
    ['written down on an account of värdeförändring and up again there', [paidIn('2023-03-01', 100_000), entry('2024-12-31', 'Nedskrivning kapitalförsäkring', [['8228', 25_000, 0], ['1385', 0, 25_000]]), entry('2025-12-31', 'Värdeökning kapitalförsäkring', [['1385', 25_000, 0], ['8228', 0, 25_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-25_000, 0, 25_000, 0], 100_000] }],
    ['the nedskrivning on 1389 gone with what was sold the year before, and paid in again', [paidIn('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8272', 30_000, 0], ['1389', 0, 30_000]]), entry('2024-05-01', 'Uttag', [['1930', 70_000, 0], ['1389', 30_000, 0], ['1385', 0, 100_000]]), paidIn('2024-06-01', 40_000)], { [FORDRINGAR]: [[40_000, 0, 0, 40_000], [0, 0, 0, 0], 40_000] }],
    ['one of two holdings on an account scrapped against its nedskrivning', [boughtShares('2023-03-01', 50_000), boughtShares('2023-04-01', 80_000), entry('2023-12-31', 'Bokslut', [['8271', 50_000, 0], ['1358', 0, 50_000]]), entry('2025-05-01', 'Konkurs avslutad', [['1358', 50_000, 0], ['1350', 0, 50_000]])], { [PAPPER]: [[130_000, 0, -50_000, 80_000], [-50_000, 0, 50_000, 0], 80_000] }],
    ['the nedskrivning moved to 1389 over its result account', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), entry('2025-02-01', 'Ändring', [['1385', 30_000, 0], ['8272', 0, 30_000], ['8272', 30_000, 0], ['1389', 0, 30_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000] }],
    ['the nedskrivning moved to 1389 in the closing verifikat', [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), entry('2025-12-31', 'Bokslut', [['1385', 30_000, 0], ['1389', 0, 30_000], ['7832', 9_000, 0], ['1229', 0, 9_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000] }],
    ['the nedskrivning moved to 1389 with årets nedskrivning', [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), entry('2025-12-31', 'Bokslut', [['1385', 30_000, 0], ['8272', 10_000, 0], ['1389', 0, 40_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, -10_000, 0, -40_000], 60_000] }],
    ['a holding sold beside one that is written down to nothing', [boughtShares('2023-03-01', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 50_000, 0], ['1350', 0, 50_000]]), boughtShares('2024-02-01', 40_000), soldShares('2025-05-01', 40_000)], { [PAPPER]: [[90_000, 0, -40_000, 50_000], [-50_000, 0, 0, -50_000], 0] }],
    ['an uttag of as much as one of the payments in less the nedskrivning', [paidIn('2023-03-01', 100_000), paidIn('2024-03-01', 50_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 70_000)], { [FORDRINGAR]: [[150_000, 0, -70_000, 80_000], [-30_000, 0, 0, -30_000], 50_000] }],
    ['a kortfristig fordran written down in the verifikat of a sale', [boughtShares('2023-03-01', 100_000), entry('2025-12-31', 'Bokslut', [['8270', 40_000, 0], ['1685', 0, 40_000], ['1930', 30_000, 0], ['1350', 0, 30_000]])], { [PAPPER]: [[100_000, 0, -30_000, 70_000], [0, 0, 0, 0], 70_000] }],
    ['the rättelse of a nedskrivning on an account of värdeförändring', [paidIn('2023-03-01', 100_000), entry('2025-12-31', 'Rättelse: Nedskrivning kapitalförsäkring', [['8228', 20_000, 0], ['1385', 0, 20_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [0, -20_000, 0, -20_000], 80_000] }],
  ])('%s', async (_, entries, expected) => {
    const { post } = await report(entries)
    expect(Object.fromEntries(Object.keys(expected).map((label) => [label, post(label)]))).toEqual(expected)
  })

  it('leaves an återföring beyond the nedskrivningar of a holding bought in the books as booked, and says so', async () => {
    const { post, told } = await report([paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 4_000), takenBack('2025-12-31', 10_000)])
    expect(post(FORDRINGAR)).toEqual([[100_000, 6_000, 0, 106_000], [-4_000, 0, 4_000, 0], 106_000])
    expect(told).toContain('årets återföring är 6 000 kr större än nedskrivningarna i bokföringen')
  })

  it('reads an återföring on a holding older than the books as a nedskrivning from before them, and says so', async () => {
    const { post, told } = await report([
      entry('2023-01-01', 'Ingående balans', [['1385', 70_000, 0], ['2091', 0, 70_000]], { source_type: 'opening_balance' }),
      takenBack('2025-12-31', 10_000),
    ])
    expect(post(FORDRINGAR)).toEqual([[80_000, 0, 0, 80_000], [-10_000, 0, 10_000, 0], 80_000])
    expect(told).toContain('10 000 kr av årets återförda eller omförda nedskrivningar finns inte som nedskrivning i bokföringen')
  })

  it.each<[string, Entry[], Post]>([
    ['one of the holdings sold', [boughtShares('2023-03-01', 100_000), boughtShares('2023-03-02', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 40_000, 0], ['1350', 0, 40_000]]), entry('2024-05-01', 'Saknas', [['1930', 60_000, 0], ['1350', 0, 60_000]])], [[50_000, 0, 0, 50_000], [0, 0, 0, 0], 50_000]],
    ['its nedskrivning moved to 1358', [boughtShares('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2024-12-31', 'Saknas', [['1350', 30_000, 0], ['1358', 0, 30_000]])], [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000]],
    ['the account renumbered', [boughtShares('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2024-12-31', 'Saknas', [['1351', 70_000, 0], ['1350', 0, 70_000]])], [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000]],
    ['a nedskrivning, taken back since', [boughtShares('2023-03-01', 100_000), entry('2024-12-31', 'Saknas', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2025-12-31', 'Bokslut', [['1350', 30_000, 0], ['8281', 0, 30_000]])], [[100_000, 0, 0, 100_000], [-30_000, 0, 30_000, 0], 100_000]],
  ])('starts from the ingående balans when the books do not have the verifikat: %s', async (_, entries, expected) => {
    const { post, told } = await report(entries, ['Saknas'])
    expect(post(PAPPER)).toEqual(expected)
    expect(told).not.toContain('Rätta bokföringen')
  })
})

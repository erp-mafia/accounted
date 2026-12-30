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
/** `reverses` is the text of the verifikat it is the storno of. */
type Entry = Parameters<typeof bookInReportBooks>[1] & { reverses?: string }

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
      if (one.reverses) {
        const original = tables.journal_entries.find((row) => row.description === one.reverses)!
        Object.assign(tables.journal_entries.find((row) => row.id === id)!, { reverses_id: original.id })
      }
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
    expect(told).toContain('en del av det som står på ett konto med nedskrivna innehav har sålts eller tagits ut')
    expect(told).not.toMatch(/finns inte som nedskrivning|större än de nedskrivningar/)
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
    ['an uttag of as much as one of the payments in less the nedskrivning', [paidIn('2023-03-01', 100_000), paidIn('2024-03-01', 50_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 70_000)], { [FORDRINGAR]: [[150_000, 0, -70_000, 80_000], [-30_000, 0, 0, -30_000], 50_000] }],
    ['a kortfristig fordran written down in the verifikat of a sale', [boughtShares('2023-03-01', 100_000), entry('2025-12-31', 'Bokslut', [['8270', 40_000, 0], ['1685', 0, 40_000], ['1930', 30_000, 0], ['1350', 0, 30_000]])], { [PAPPER]: [[100_000, 0, -30_000, 70_000], [0, 0, 0, 0], 70_000] }],
    ['the rättelse of a nedskrivning on an account of värdeförändring', [paidIn('2023-03-01', 100_000), entry('2025-12-31', 'Rättelse: Nedskrivning kapitalförsäkring', [['8228', 20_000, 0], ['1385', 0, 20_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [0, -20_000, 0, -20_000], 80_000] }],
    ['all of it taken out, and what was paid in after it written down and partly taken back', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 70_000), paidIn('2025-03-01', 100_000), writtenDown('2025-06-30', 20_000), takenBack('2025-12-31', 10_000)], { [FORDRINGAR]: [[100_000, 100_000, -100_000, 100_000], [-30_000, -20_000, 40_000, -10_000], 90_000] }],
    ['moved to another account at what was paid for it, its nedskrivning to 1389', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), entry('2025-02-01', 'Omföring', [['1380', 100_000, 0], ['1385', 0, 70_000], ['1389', 0, 30_000]])], { [FORDRINGAR]: [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000] }],
    ['an uttag of more than the redovisat värde, money paid in after it, and the återföring', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 80_000), paidIn('2025-06-01', 20_000), takenBack('2025-12-31', 30_000)], { [FORDRINGAR]: [[100_000, 20_000, -80_000, 40_000], [-30_000, 0, 30_000, 0], 40_000] }],
    ['such an uttag put right, money paid in after it, and a part taken back', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 80_000), entry('2025-05-02', 'Rättelse', [['1385', 30_000, 0], ['8220', 0, 30_000]]), paidIn('2025-06-01', 20_000), takenBack('2025-12-31', 7_000)], { [FORDRINGAR]: [[100_000, 20_000, -50_000, 70_000], [-30_000, 0, 7_000, -23_000], 47_000] }],
    ['an uttag of all that was put right, money paid in after it, and the nedskrivning moved to 1389', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 70_000), entry('2025-05-02', 'Rättelse', [['1385', 20_000, 0], ['8220', 0, 20_000]]), paidIn('2025-06-01', 20_000), entry('2025-12-31', 'Omföring', [['1385', 30_000, 0], ['1389', 0, 30_000]])], { [FORDRINGAR]: [[100_000, 20_000, -50_000, 70_000], [-30_000, 0, 0, -30_000], 40_000] }],
    ['two holdings written down on one line of the closing verifikat, beside an accrued cost', [entry('2023-03-01', 'Köp', [['1350', 100_000, 0], ['1354', 50_000, 0], ['2393', 0, 150_000]]), entry('2025-12-31', 'Bokslut', [['8271', 50_000, 0], ['1350', 0, 30_000], ['1354', 0, 20_000], ['5010', 5_000, 0], ['1710', 0, 5_000]])], { [PAPPER]: [[150_000, 0, 0, 150_000], [0, -50_000, 0, -50_000], 100_000] }],
    ['all of it sold, something new bought and moved to another account of the post', [boughtShares('2023-03-01', 100_000), entry('2024-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), soldShares('2025-02-01', 70_000), boughtShares('2025-03-01', 40_000), entry('2025-04-01', 'Omföring', [['1354', 40_000, 0], ['1350', 0, 40_000]])], { [PAPPER]: [[100_000, 40_000, -100_000, 40_000], [-30_000, 0, 30_000, 0], 40_000] }],
    ['half of one of two holdings sold, and what is left of it written down to nothing after that', [boughtShares('2023-03-01', 100_000), boughtShares('2023-04-01', 60_000), soldShares('2025-05-01', 30_000), entry('2025-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]])], { [PAPPER]: [[160_000, 0, -30_000, 130_000], [0, -30_000, 0, -30_000], 100_000] }],
    ['all of it taken out with its värdeökning put right after, and what was paid in since moved to another account', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-04-30', 80_000), entry('2025-04-30', 'Värdeökning', [['1385', 10_000, 0], ['8220', 0, 10_000]]), paidIn('2025-05-10', 50_000), entry('2025-12-31', 'Omföring', [['1386', 50_000, 0], ['1385', 0, 50_000]])], { [FORDRINGAR]: [[100_000, 50_000, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000] }],
  ])('%s', async (_, entries, expected) => {
    const { post } = await report(entries)
    expect(Object.fromEntries(Object.keys(expected).map((label) => [label, post(label)]))).toEqual(expected)
  })

  // K3 27.1 c: kapitel 27 has andelar i koncernföretag, and not a kapitalförsäkring.
  it('has the principle for nedskrivningar of andelar i koncernföretag under K3', async () => {
    const principle = async (entries: Entry[]) => /andelar i dotterföretag[^.]* bedöms vid varje balansdag/.test(JSON.stringify((await report(entries)).model.report))
    const shares = [entry('2023-03-01', 'Köp', [['1310', 50_000, 0], ['2393', 0, 50_000]]), entry('2024-12-31', 'Bokslut', [['8072', 20_000, 0], ['1310', 0, 20_000]])]
    expect(await principle(shares)).toBe(framework === 'k3')
    expect(await principle([paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000)])).toBe(false)
  })

  const grossMove = (date: string): Entry => entry(date, 'Omföring', [['1380', 100_000, 0], ['1385', 0, 70_000], ['1389', 0, 30_000]])
  const undone = (date: string, of: Entry): Entry => entry(date, 'Makulering', of.lines.map(([account, debit, credit]) => [account, credit, debit] as Lines[number]), { source_type: 'storno', reverses: of.description })
  it.each<[string, Entry[], Post]>([
    ['a move that put its nedskrivning on 1389, the same year', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), grossMove('2025-02-01'), undone('2025-03-01', grossMove(''))], [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000]],
    ['such a move the year after', [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), grossMove('2024-12-31'), undone('2025-01-10', grossMove(''))], [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000]],
    ['such a move the year after, a part taken back since', [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), grossMove('2024-12-31'), undone('2025-01-10', grossMove('')), takenBack('2025-12-31', 10_000)], [[100_000, 0, 0, 100_000], [-30_000, 0, 10_000, -20_000], 80_000]],
    ['such a move the year after, to an account with another holding', [paidIn('2023-03-01', 100_000), entry('2023-03-01', 'Lån', [['1380', 50_000, 0], ['1930', 0, 50_000]]), writtenDown('2023-12-31', 30_000), grossMove('2024-12-31'), undone('2025-01-10', grossMove('')), takenOut('2025-06-01', 70_000)], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000]],
    ['an exchange for a new one at its redovisat värde, the same year', [paidIn('2023-03-01', 100_000), entry('2024-12-31', 'Bokslut', [['8272', 30_000, 0], ['1389', 0, 30_000]]), entry('2025-02-01', 'Byte', [['1380', 70_000, 0], ['1389', 30_000, 0], ['1385', 0, 100_000]]), undone('2025-03-01', entry('', 'Byte', [['1380', 70_000, 0], ['1389', 30_000, 0], ['1385', 0, 100_000]]))], [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000]],
  ])('reads a storno as the verifikat it takes back: %s', async (_, entries, expected) => {
    const { post, told } = await report(entries)
    expect(post(FORDRINGAR)).toEqual(expected)
    expect(told).not.toMatch(/flyttar belopp|rör nedskrivna innehav|finns inte som nedskrivning/)
  })

  it.each<[string, Entry[], Post]>([
    ['all of one sold', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 70_000)], [[100_000, 110_000, -100_000, 110_000], [-30_000, 0, 30_000, 0], 110_000]],
    ['all of one written down and sold in the year', [paidIn('2025-02-01', 100_000), writtenDown('2025-03-31', 30_000), takenOut('2025-05-01', 70_000)], [[0, 210_000, -100_000, 110_000], [0, -30_000, 30_000, 0], 110_000]],
    ['all of one sold, with money paid in on its account after it', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 70_000), paidIn('2025-05-10', 20_000)], [[100_000, 130_000, -100_000, 130_000], [-30_000, 0, 30_000, 0], 130_000]],
  ])('does not take an återföring on another holding from what went with a sale: %s', async (_, entries, expected) => {
    const { post, told } = await report([...entries, entry('2025-06-01', 'Lån', [['1384', 100_000, 0], ['1930', 0, 100_000]]), entry('2025-12-31', 'Bokslut', [['1384', 10_000, 0], ['8282', 0, 10_000]])])
    expect(post(FORDRINGAR)).toEqual(expected)
    expect(told).toContain('årets återföring är 10 000 kr större än de nedskrivningar som bokföringen visar på posten')
  })

  const PART = 'en del av det som står på ett konto med nedskrivna innehav har sålts eller tagits ut'
  const ALL = 'allt som stod kvar på ett konto med nedskrivna innehav har sålts, tagits ut eller betalats'
  const UNSETTLED = 'rör nedskrivna innehav, och bokföringen visar inte säkert hur nedskrivningen ska stå i noten'
  const lent = (date: string, amount: number, account = '1384') => entry(date, 'Lån', [[account, amount, 0], ['1930', 0, amount]])
  const move = (date: string, from: string, to: string, amount: number, description = 'Omföring') => entry(date, description, [[to, amount, 0], [from, 0, amount]])
  const downOn = (date: string, account: string, amount: number) => entry(date, 'Bokslut', [['8272', amount, 0], [account, 0, amount]])
  const twoClaims = [lent('2023-02-01', 100_000), lent('2023-03-01', 50_000), downOn('2024-12-31', '1384', 30_000), move('2025-01-15', '1384', '1385', 70_000)]
  const twoShares = [boughtShares('2023-02-01', 100_000), boughtShares('2023-03-01', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), move('2024-02-01', '1350', '1351', 70_000)]
  const besideAnother = [paidIn('2023-03-01', 100_000), lent('2023-03-01', 50_000, '1380'), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1385', '1380', 70_000), undone('2025-01-10', move('', '1385', '1380', 70_000))]
  const halfMoved = [paidIn('2023-03-01', 100_000), lent('2023-03-01', 50_000), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1385', '1384', 35_000)]
  const surrendered = (date: string, account: string, amount: number) => entry(date, 'Uttag', [['1930', amount + 1_000, 0], [account, 0, amount], ['8223', 0, 1_000]])
  const intact = [paidIn('2023-03-01', 100_000), lent('2023-03-01', 50_000), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1384', '1385', 20_000)]
  const halfLeft = [paidIn('2023-03-01', 100_000), writtenDown('2023-06-30', 30_000), move('2023-09-01', '1385', '1384', 35_000)]
  const newOne = [paidIn('2024-03-01', 40_000), writtenDown('2024-12-31', 10_000), surrendered('2025-05-01', '1385', 30_000)]
  const twins = [entry('2023-02-01', 'Köp', [['1310', 25_000, 0], ['1930', 0, 25_000]]), entry('2023-03-01', 'Köp', [['1310', 25_000, 0], ['1930', 0, 25_000]]), entry('2023-12-31', 'Bokslut', [['8072', 20_000, 0], ['1310', 0, 20_000]]), entry('2024-05-01', 'Försäljning', [['1930', 5_000, 0], ['1310', 0, 5_000]])]
  /** Two dotterföretag on one account, the first of them with a tillskott that is written off. */
  const twoSubsidiaries = (sold?: string) => [
    entry('2023-03-01', 'Köp', [['1310', 50_000, 0], ['2393', 0, 50_000]]),
    entry('2023-04-01', 'Köp', [['1310', 25_000, 0], ['2393', 0, 25_000]]),
    entry('2023-06-01', 'Tillskott', [['1310', 100_000, 0], ['2393', 0, 100_000]]),
    entry('2023-12-31', 'Bokslut', [['8072', 100_000, 0], ['1310', 0, 100_000]]),
    ...(sold ? [entry(sold, 'Försäljning', [['1930', 60_000, 0], ['1310', 0, 50_000], ['8020', 0, 10_000]])] : []),
  ]
  const soldFrom1311 = (date: string) => entry(date, 'Försäljning', [['1930', 60_000, 0], ['1311', 0, 50_000], ['8020', 0, 10_000]])
  const sharesPartSold = (date: string, amount: number) => [boughtShares('2023-02-01', 100_000), boughtShares('2023-03-01', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), soldShares(date, amount)]
  const threeShares = [boughtShares('2023-02-01', 100_000), boughtShares('2023-03-01', 50_000), boughtShares('2023-04-01', 60_000)]
  const openedOn = (account: string, amount: number) => entry('2023-01-01', 'Ingående balans', [[account, amount, 0], ['2091', 0, amount]], { source_type: 'opening_balance' })
  it.each<[string, string, Entry[], Post, told: string[]]>([
    // One of several holdings on an account moves: its nedskrivning goes along when the amount says which one it is.
    ['one of two claims moved, the other paid, the nedskrivning put on 1389', FORDRINGAR, [...twoClaims, entry('2025-02-01', 'Betalning', [['1930', 50_000, 0], ['1384', 0, 50_000]]), entry('2025-12-31', 'Nedskrivning till 1389', [['1385', 30_000, 0], ['1389', 0, 30_000]])], [[150_000, 0, -50_000, 100_000], [-30_000, 0, 0, -30_000], 70_000], []],
    ['one of two claims moved, the other paid, a part taken back', FORDRINGAR, [...twoClaims, entry('2025-02-01', 'Betalning', [['1930', 50_000, 0], ['1384', 0, 50_000]]), takenBack('2025-12-31', 10_000)], [[150_000, 0, -50_000, 100_000], [-30_000, 0, 10_000, -20_000], 80_000], []],
    ['one of two holdings moved and then sold', PAPPER, [...twoShares, entry('2025-05-01', 'Försäljning', [['1930', 70_000, 0], ['1351', 0, 70_000]])], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['the storno of a move to an account with another holding, that holding sold', FORDRINGAR, [...besideAnother, entry('2025-05-01', 'Betalning', [['1930', 50_000, 0], ['1380', 0, 50_000]])], [[150_000, 0, -50_000, 100_000], [-30_000, 0, 0, -30_000], 70_000], []],
    ['the storno of a move to an account with another holding, the one that came back sold', FORDRINGAR, [...besideAnother, entry('2025-05-01', 'Uttag', [['1930', 70_000, 0], ['8223', 0, 1_000], ['1385', 0, 70_000], ['8220', 1_000, 0]])], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    // The books do not say which: the user is told when a part of them is sold.
    ['half of a written down holding moved, and that half sold', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1385', '1384', 35_000), entry('2025-05-01', 'Betalning', [['1930', 35_000, 0], ['1384', 0, 35_000]])], [[100_000, 0, -35_000, 65_000], [-30_000, 0, 0, -30_000], 35_000], [PART]],
    ['half of a written down holding moved, and the other half sold', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1385', '1384', 35_000), takenOut('2025-05-01', 35_000)], [[100_000, 0, -35_000, 65_000], [-30_000, 0, 0, -30_000], 35_000], [PART]],
    ['a claim paid out twice moved, another paid, a part taken back', FORDRINGAR, [lent('2023-01-10', 60_000), lent('2023-01-20', 40_000), ...twoClaims.slice(1), entry('2025-02-01', 'Betalning', [['1930', 50_000, 0], ['1384', 0, 50_000]]), takenBack('2025-12-31', 10_000)], [[150_000, 0, -50_000, 100_000], [-30_000, 0, 10_000, -20_000], 80_000], [PART]],
    ['a part of a written down holding sold, and the rest moved', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), takenOut('2025-05-01', 35_000), move('2025-06-01', '1385', '1384', 35_000)], [[100_000, 0, -35_000, 65_000], [-30_000, 0, 0, -30_000], 35_000], [PART]],
    ['half of it moved to an account with another holding and back again, and all of it sold', FORDRINGAR, [...halfMoved, undone('2025-01-10', move('', '1385', '1384', 35_000)), surrendered('2025-05-01', '1385', 70_000)], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['half of it moved back by hand after an återföring, and all of it sold', FORDRINGAR, [...halfMoved, entry('2024-12-31', 'Bokslut', [['1384', 5_000, 0], ['8282', 0, 5_000]]), move('2025-01-10', '1384', '1385', 40_000, 'Tillbaka'), surrendered('2025-05-01', '1385', 75_000)], [[150_000, 0, -100_000, 50_000], [-25_000, 0, 25_000, 0], 50_000], []],
    ['one half sold the year before, and now the other', FORDRINGAR, [...halfMoved, entry('2024-09-01', 'Betalning', [['1930', 35_000, 0], ['1384', 0, 35_000]]), surrendered('2025-05-01', '1385', 35_000)], [[115_000, 0, -65_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], [PART]],
    ['both halves sold in one verifikat', FORDRINGAR, [...halfMoved, entry('2025-05-01', 'Uttag', [['1930', 71_000, 0], ['1385', 0, 35_000], ['1384', 0, 35_000], ['8223', 0, 1_000]])], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['a payment in moved, and as much taken out', FORDRINGAR, [paidIn('2023-03-01', 100_000), paidIn('2023-04-01', 50_000), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1385', '1384', 50_000), entry('2025-05-01', 'Uttag', [['1930', 50_000, 0], ['1384', 0, 50_000]])], [[150_000, 0, -50_000, 100_000], [-30_000, 0, 0, -30_000], 70_000], [PART]],
    ['all of it sold, and a part of what came after it moved', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), surrendered('2025-02-01', '1385', 70_000), paidIn('2025-03-01', 80_000), writtenDown('2025-06-30', 20_000), move('2025-09-01', '1385', '1384', 25_000)], [[100_000, 80_000, -100_000, 80_000], [-30_000, -20_000, 30_000, -20_000], 60_000], []],
    ['one of two holdings sold, and the other moved after it', PAPPER, [boughtShares('2023-03-01', 100_000), boughtShares('2023-04-01', 50_000), entry('2024-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), soldShares('2025-05-01', 70_000), move('2025-06-01', '1350', '1351', 50_000)], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['two accounts put together, one of them older than the books', FORDRINGAR, [openedOn('1385', 100_000), lent('2023-03-01', 100_000), downOn('2024-12-31', '1384', 30_000), entry('2025-02-01', 'Omföring', [['1380', 200_000, 0], ['1385', 0, 100_000], ['1384', 0, 70_000], ['1389', 0, 30_000]])], [[200_000, 0, 0, 200_000], [-30_000, 0, 0, -30_000], 170_000], []],
    // The storno of a purchase is no sale, and takes no nedskrivning along.
    ['a purchase of an earlier year reversed and booked anew', PAPPER, [boughtShares('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), undone('2025-01-10', boughtShares('', 100_000)), boughtShares('2025-01-10', 110_000)], [[100_000, 110_000, -100_000, 110_000], [-30_000, 0, 0, -30_000], 80_000], []],
    ['a payment of an earlier year reversed beside a holding written down to nothing', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 100_000), entry('2024-05-01', 'Fel konto', [['1385', 50_000, 0], ['1930', 0, 50_000]]), undone('2025-01-10', entry('', 'Fel konto', [['1385', 50_000, 0], ['1930', 0, 50_000]]))], [[150_000, 0, -50_000, 100_000], [-100_000, 0, 0, -100_000], 0], []],
    ['such a payment beside a holding that was sold before it', PAPPER, [boughtShares('2023-02-01', 100_000), entry('2023-03-01', 'Fel konto', [['1350', 5_000, 0], ['1930', 0, 5_000]]), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2025-02-01', 'Försäljning', [['1930', 71_000, 0], ['1350', 0, 70_000], ['8221', 0, 1_000]]), undone('2025-03-01', entry('', 'Fel konto', [['1350', 5_000, 0], ['1930', 0, 5_000]]))], [[105_000, 0, -105_000, 0], [-30_000, 0, 30_000, 0], 0], []],
    ['one of two claims moved, the written down one paid', FORDRINGAR, [lent('2023-02-01', 100_000), lent('2023-03-01', 50_000), downOn('2024-12-31', '1384', 30_000), move('2025-01-15', '1384', '1385', 50_000), entry('2025-02-01', 'Betalning', [['1930', 71_000, 0], ['1384', 0, 70_000], ['8223', 0, 1_000]])], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    // An återföring is on its own holding.
    ['an återföring on a holding from before the books beside one written down in them', FORDRINGAR, [openedOn('1384', 100_000), paidIn('2023-03-01', 100_000), writtenDown('2025-12-31', 30_000), entry('2025-12-31', 'Bokslut', [['1384', 10_000, 0], ['8282', 0, 10_000]])], [[210_000, 0, 0, 210_000], [-10_000, -30_000, 10_000, -30_000], 180_000], ['10 000 kr av årets återförda eller omförda nedskrivningar finns inte som nedskrivning i bokföringen']],
    ['the storno of an återföring that was too large', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 4_000), entry('2024-12-31', 'Återförd', [['1385', 10_000, 0], ['8282', 0, 10_000]]), undone('2025-01-10', entry('', 'Återförd', [['1385', 10_000, 0], ['8282', 0, 10_000]]))], [[106_000, 0, -6_000, 100_000], [0, -4_000, 0, -4_000], 96_000], []],
    ['the storno of an återföring without a nedskrivning', FORDRINGAR, [paidIn('2023-03-01', 100_000), entry('2024-12-31', 'Återförd', [['1385', 10_000, 0], ['8282', 0, 10_000]]), undone('2025-01-10', entry('', 'Återförd', [['1385', 10_000, 0], ['8282', 0, 10_000]]))], [[110_000, 0, -10_000, 100_000], [0, 0, 0, 0], 100_000], []],
    // Sold for more than it stood at, its värdeökning booked at the year's end.
    ['such a sale, and what was paid in after it moved', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 80_000), paidIn('2025-03-01', 50_000), move('2025-06-01', '1385', '1384', 50_000), entry('2025-12-31', 'Värdeökning', [['1385', 10_000, 0], ['8223', 0, 10_000]])], [[100_000, 50_000, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['such a sale, and a part of what was paid in after it moved', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 80_000), paidIn('2025-03-01', 50_000), move('2025-06-01', '1385', '1384', 20_000), entry('2025-12-31', 'Värdeökning', [['1385', 10_000, 0], ['8223', 0, 10_000]])], [[100_000, 50_000, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['such a sale, and what was paid in after it written down and partly taken back', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 80_000), paidIn('2025-03-01', 50_000), writtenDown('2025-06-30', 10_000), takenBack('2025-09-30', 5_000), entry('2025-12-31', 'Värdeökning', [['1385', 10_000, 0], ['8223', 0, 10_000]])], [[100_000, 50_000, -100_000, 50_000], [-30_000, -10_000, 35_000, -5_000], 45_000], []],
    ['such a sale, and what was paid in after it written down and moved with that on 1389', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 80_000), paidIn('2025-03-01', 50_000), writtenDown('2025-06-30', 10_000), entry('2025-09-01', 'Omföring', [['1384', 50_000, 0], ['1385', 0, 40_000], ['1389', 0, 10_000]]), entry('2025-12-31', 'Värdeökning', [['1385', 10_000, 0], ['8223', 0, 10_000]])], [[100_000, 50_000, -100_000, 50_000], [-30_000, -10_000, 30_000, -10_000], 40_000], []],
    // What moved is known again when it moves back, and forgotten when what stayed is sold.
    ['a part of one that is not written down moved to its account, and back with a storno', FORDRINGAR, [...intact, undone('2025-01-10', move('', '1384', '1385', 20_000)), surrendered('2025-05-01', '1385', 70_000)], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['a part of one that is not written down moved to its account, and back by hand', FORDRINGAR, [...intact, move('2025-01-10', '1385', '1384', 20_000), surrendered('2025-05-01', '1385', 70_000)], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['a part moved to an account that was emptied by a sale, and back again', FORDRINGAR, [paidIn('2023-03-01', 100_000), lent('2023-03-01', 50_000), writtenDown('2024-12-31', 30_000), surrendered('2025-02-01', '1385', 70_000), move('2025-03-01', '1384', '1385', 20_000), move('2025-04-01', '1385', '1384', 20_000, 'Tillbaka')], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], []],
    ['half of one moved, all of it taken back, the rest sold, and then another on its account', FORDRINGAR, [...halfLeft, takenBack('2023-12-31', 30_000), surrendered('2024-02-01', '1385', 65_000), ...newOne], [[75_000, 0, -40_000, 35_000], [-10_000, 0, 10_000, 0], 35_000], []],
    ['half of one moved, its nedskrivning put on 1389, the rest sold, and then another on its account', FORDRINGAR, [...halfLeft, entry('2023-12-31', 'Nedskrivning till 1389', [['1385', 30_000, 0], ['1389', 0, 30_000]]), entry('2024-02-01', 'Uttag', [['1930', 50_000, 0], ['1389', 15_000, 0], ['1385', 0, 65_000]]), ...newOne], [[75_000, 0, -40_000, 35_000], [-25_000, 0, 10_000, -15_000], 20_000], []],
    ['a payment in moved and back with a storno, and another holding there paid', FORDRINGAR, [paidIn('2023-03-01', 100_000), paidIn('2023-04-01', 50_000), lent('2023-04-01', 40_000), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1385', '1384', 50_000), undone('2025-01-10', move('', '1385', '1384', 50_000)), entry('2025-05-01', 'Betalning', [['1930', 40_000, 0], ['1384', 0, 40_000]])], [[190_000, 0, -40_000, 150_000], [-30_000, 0, 0, -30_000], 120_000], []],
    ['one that was sold, its purchase reversed and booked anew after another was bought', PAPPER, [boughtShares('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2025-01-05', 'Försäljning', [['1930', 71_000, 0], ['1350', 0, 70_000], ['8221', 0, 1_000]]), boughtShares('2025-01-07', 40_000), entry('2025-01-08', 'Bokslut', [['8271', 5_000, 0], ['1350', 0, 5_000]]), undone('2025-01-10', boughtShares('', 100_000)), boughtShares('2025-01-10', 100_000)], [[100_000, 140_000, -200_000, 40_000], [-30_000, -5_000, 30_000, -5_000], 35_000], []],
    // One kapitalförsäkring, or two claims: the amounts can be the same.
    ['a claim with several payments moved in part at what one of them stood at, and sold at a gain', FORDRINGAR, [paidIn('2023-03-01', 100_000), paidIn('2023-04-01', 50_000), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1385', '1384', 70_000), surrendered('2025-05-01', '1384', 70_000)], [[150_000, 0, -100_000, 50_000], [-30_000, 0, 30_000, 0], 50_000], [ALL]],
    // Two that cost the same can be one that was paid in twice: it stays as booked, and the user is told.
    ['two dotterföretag bought for the same, the written down one sold, and then the other', 'Andelar i koncernföretag', [...twins, entry('2025-05-01', 'Försäljning', [['1930', 60_000, 0], ['1310', 0, 25_000], ['8020', 0, 35_000]])], [[45_000, 0, -45_000, 0], [-20_000, 0, 20_000, 0], 0], [PART]],
    ['two dotterföretag bought for the same, the written down one sold', 'Andelar i koncernföretag', twins, [[45_000, 0, 0, 45_000], [-20_000, 0, 0, -20_000], 25_000], [PART]],
    ['two bought for the same, the written down one moved and sold', PAPPER, [boughtShares('2023-02-01', 50_000), boughtShares('2023-03-01', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), move('2024-02-01', '1350', '1351', 20_000), entry('2025-05-01', 'Försäljning', [['1930', 20_000, 0], ['1351', 0, 20_000]])], [[100_000, 0, -20_000, 80_000], [-30_000, 0, 0, -30_000], 50_000], [PART]],
    ['a written down claim paid one year, and the other on its account sold at a gain the next', FORDRINGAR, [lent('2023-02-01', 100_000), lent('2023-03-01', 50_000), downOn('2023-12-31', '1384', 30_000), entry('2024-05-01', 'Betalning', [['1930', 70_000, 0], ['1384', 0, 70_000]]), surrendered('2025-05-01', '1384', 50_000)], [[80_000, 0, -80_000, 0], [-30_000, 0, 30_000, 0], 0], [PART]],
    // One verifikat that moves several is read as one for each, when the amounts say what went where.
    ['both of two moved from one account to one each, the written down one sold', PAPPER, [boughtShares('2023-02-01', 100_000), boughtShares('2023-03-01', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 60_000, 0], ['1350', 0, 60_000]]), entry('2024-02-01', 'Omföring', [['1351', 40_000, 0], ['1352', 50_000, 0], ['1350', 0, 90_000]]), entry('2025-05-01', 'Försäljning', [['1930', 40_000, 0], ['1351', 0, 40_000]])], [[150_000, 0, -100_000, 50_000], [-60_000, 0, 60_000, 0], 50_000], []],
    ['two on an account each moved to two others, the written down one sold', FORDRINGAR, [paidIn('2023-02-01', 100_000), lent('2023-03-01', 50_000), downOn('2023-12-31', '1384', 20_000), entry('2024-02-01', 'Omföring', [['1380', 100_000, 0], ['1386', 30_000, 0], ['1385', 0, 100_000], ['1384', 0, 30_000]]), surrendered('2025-05-01', '1386', 30_000)], [[150_000, 0, -50_000, 100_000], [-20_000, 0, 20_000, 0], 100_000], []],
    ['two on an account each moved to two others with other amounts', FORDRINGAR, [paidIn('2023-02-01', 100_000), lent('2023-03-01', 50_000), writtenDown('2023-12-31', 30_000), entry('2024-02-01', 'Omföring', [['1380', 60_000, 0], ['1386', 60_000, 0], ['1385', 0, 70_000], ['1384', 0, 50_000]])], [[150_000, 0, 0, 150_000], [-30_000, 0, 0, -30_000], 120_000], [UNSETTLED]],
    // Parts whose nedskrivning is not known: what is left of them is told also after the rest is sold.
    ['parts of two moved to one account, one of them back with a storno, and the rest of the other sold', FORDRINGAR, [paidIn('2023-02-01', 100_000), lent('2023-02-01', 100_000), writtenDown('2023-12-31', 30_000), downOn('2023-12-31', '1384', 20_000), move('2024-03-01', '1385', '1380', 35_000), move('2024-04-01', '1384', '1380', 40_000, 'Den andra'), undone('2025-01-10', move('', '1384', '1380', 40_000, 'Den andra')), surrendered('2025-05-01', '1385', 35_000)], [[200_000, 0, -65_000, 135_000], [-50_000, 0, 30_000, -20_000], 115_000], [UNSETTLED]],
    ['a part moved, the rest sold, and the part moved back', FORDRINGAR, [paidIn('2023-02-01', 100_000), writtenDown('2023-12-31', 30_000), move('2025-01-15', '1385', '1384', 35_000), surrendered('2025-02-01', '1385', 35_000), move('2025-03-01', '1384', '1385', 35_000, 'Tillbaka')], [[100_000, 0, -35_000, 65_000], [-30_000, 0, 0, -30_000], 35_000], [PART]],
    // A part was sold before the nedskrivning moved: it is still not known how much went with that.
    ['one of two sold and a part of the rest moved, either of them the written down one by its amount', PAPPER, [...sharesPartSold('2025-05-01', 70_000), move('2025-06-01', '1350', '1351', 20_000)], [[150_000, 0, -70_000, 80_000], [-30_000, 0, 0, -30_000], 50_000], [PART]],
    ['the same with the rest moved to two accounts', PAPPER, [...sharesPartSold('2025-05-01', 70_000), entry('2025-06-01', 'Omföring', [['1351', 20_000, 0], ['1352', 30_000, 0], ['1350', 0, 50_000]])], [[150_000, 0, -70_000, 80_000], [-30_000, 0, 0, -30_000], 50_000], [PART]],
    ['a part sold the year before, the nedskrivning moved with one and sold with it', PAPPER, [...sharesPartSold('2024-05-01', 40_000), move('2025-02-01', '1350', '1351', 20_000), entry('2025-05-01', 'Försäljning', [['1930', 20_000, 0], ['1351', 0, 20_000]])], [[110_000, 0, -50_000, 60_000], [-30_000, 0, 30_000, 0], 60_000], [PART]],
    ['a part sold the year before, and then as much as one of two stood at if written down', PAPPER, [...sharesPartSold('2024-05-01', 40_000), soldShares('2025-05-01', 20_000)], [[110_000, 0, -20_000, 90_000], [-30_000, 0, 0, -30_000], 60_000], [PART]],
    ['half of what was paid in twice sold, by as much as one of two would be', PAPPER, [boughtShares('2023-02-01', 50_000), boughtShares('2023-03-01', 50_000), entry('2024-12-31', 'Bokslut', [['8271', 25_000, 0], ['1350', 0, 25_000]]), soldShares('2025-05-01', 25_000)], [[100_000, 0, -25_000, 75_000], [-25_000, 0, 0, -25_000], 50_000], [PART]],
    ['one of two sold at what was paid for it, and the written down one a year later', PAPPER, [...sharesPartSold('2024-05-01', 100_000), soldShares('2025-05-01', 20_000)], [[50_000, 0, -50_000, 0], [-30_000, 0, 30_000, 0], 0], [PART]],
    ['one of two sold at what was paid for it, or a part of one paid in twice', PAPPER, sharesPartSold('2025-05-01', 50_000), [[150_000, 0, -50_000, 100_000], [-30_000, 0, 0, -30_000], 70_000], [PART]],
    // Its tillskott written off, a dotterföretag stands at what its shares cost: the same amount as one that was never written down.
    ['a dotterföretag whose tillskott is written down sold beside another', 'Andelar i koncernföretag', twoSubsidiaries('2025-05-01'), [[175_000, 0, -50_000, 125_000], [-100_000, 0, 0, -100_000], 25_000], [PART]],
    ['a dotterföretag whose tillskott is written down sold beside another, the year after', 'Andelar i koncernföretag', twoSubsidiaries('2024-05-01'), [[125_000, 0, 0, 125_000], [-100_000, 0, 0, -100_000], 25_000], [PART]],
    ['the same dotterföretag moved to an account of its own before it is sold', 'Andelar i koncernföretag', [...twoSubsidiaries(), move('2024-02-01', '1310', '1311', 50_000), soldFrom1311('2025-05-01')], [[175_000, 0, -50_000, 125_000], [-100_000, 0, 0, -100_000], 25_000], [PART]],
    ['the same dotterföretag moved and sold, the year after', 'Andelar i koncernföretag', [...twoSubsidiaries(), move('2024-02-01', '1310', '1311', 50_000), soldFrom1311('2024-05-01')], [[125_000, 0, 0, 125_000], [-100_000, 0, 0, -100_000], 25_000], [PART]],
    ['the same dotterföretag moved twice, beside another on the way, and sold', 'Andelar i koncernföretag', [...twoSubsidiaries(), entry('2023-05-01', 'Köp', [['1311', 80_000, 0], ['2393', 0, 80_000]]), move('2024-02-01', '1310', '1311', 50_000), move('2024-06-01', '1311', '1312', 50_000, 'Vidare'), entry('2025-05-01', 'Försäljning', [['1930', 60_000, 0], ['1312', 0, 50_000], ['8020', 0, 10_000]])], [[255_000, 0, -50_000, 205_000], [-100_000, 0, 0, -100_000], 105_000], [PART]],
    ['the same dotterföretag moved and not sold', 'Andelar i koncernföretag', [...twoSubsidiaries(), move('2025-02-01', '1310', '1311', 50_000)], [[175_000, 0, 0, 175_000], [-100_000, 0, 0, -100_000], 75_000], []],
    // A correction of more than was sold since the nedskrivning is of a sale before it, and the later one is still told.
    ['one of three sold before another was written down, and that sale corrected after the other is sold', PAPPER, [...threeShares, soldShares('2025-03-01', 130_000), entry('2025-06-30', 'Bokslut', [['8271', 40_000, 0], ['1350', 0, 40_000]]), soldShares('2025-09-01', 10_000), entry('2025-12-31', 'Vinst', [['1350', 30_000, 0], ['8221', 0, 30_000]])], [[210_000, 0, -110_000, 100_000], [0, -40_000, 0, -40_000], 60_000], [PART]],
    ['an uttag before the nedskrivning, corrected after a smaller one since', FORDRINGAR, [paidIn('2023-02-01', 100_000), takenOut('2025-03-01', 50_000), writtenDown('2025-06-30', 20_000), takenOut('2025-09-01', 10_000), entry('2025-12-31', 'Värdeökning', [['1385', 15_000, 0], ['8223', 0, 15_000]])], [[100_000, 0, -45_000, 55_000], [0, -20_000, 0, -20_000], 35_000], [PART]],
    ['one of three sold before another was written down, and that one sold', PAPPER, [...threeShares, soldShares('2023-11-01', 100_000), entry('2024-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), soldShares('2025-05-01', 20_000)], [[110_000, 0, -50_000, 60_000], [-30_000, 0, 30_000, 0], 60_000], []],
    ['the same within one year', PAPPER, [...threeShares, soldShares('2025-02-01', 100_000), entry('2025-03-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), soldShares('2025-05-01', 20_000)], [[210_000, 0, -150_000, 60_000], [0, -30_000, 30_000, 0], 60_000], []],
    ['one of three sold at what was paid for it, and the written down one moved', PAPPER, [boughtShares('2023-04-01', 60_000), ...sharesPartSold('2025-05-01', 100_000), move('2025-06-01', '1350', '1351', 20_000)], [[210_000, 0, -100_000, 110_000], [-30_000, 0, 0, -30_000], 80_000], [PART]],
    ['one of two sold at what was paid for it, the other moved, and all of the nedskrivning taken back', PAPPER, [...sharesPartSold('2025-05-01', 50_000), move('2025-06-01', '1350', '1351', 70_000), entry('2025-12-31', 'Bokslut', [['1351', 30_000, 0], ['8281', 0, 30_000]])], [[150_000, 0, -50_000, 100_000], [-30_000, 0, 30_000, 0], 100_000], []],
    ['the same with a part of the nedskrivning taken back', PAPPER, [...sharesPartSold('2025-05-01', 50_000), move('2025-06-01', '1350', '1351', 70_000), entry('2025-12-31', 'Bokslut', [['1351', 10_000, 0], ['8281', 0, 10_000]])], [[150_000, 0, -50_000, 100_000], [-30_000, 0, 10_000, -20_000], 80_000], [PART]],
    ['the same with the nedskrivning moved to an account of its own', PAPPER, [...sharesPartSold('2025-05-01', 50_000), entry('2025-06-01', 'Omföring', [['1351', 100_000, 0], ['1350', 0, 70_000], ['1358', 0, 30_000]])], [[150_000, 0, -50_000, 100_000], [-30_000, 0, 0, -30_000], 70_000], [PART]],
    ['a part sold and then the rest, and what was paid in after it written down', FORDRINGAR, [paidIn('2023-02-01', 100_000), writtenDown('2023-12-31', 30_000), takenOut('2024-02-01', 35_000), surrendered('2024-05-01', '1385', 35_000), paidIn('2024-06-01', 80_000), writtenDown('2024-12-31', 20_000)], [[80_000, 0, 0, 80_000], [-20_000, 0, 0, -20_000], 60_000], []],
    ['raised against the result of a sale before it was written down', FORDRINGAR, [paidIn('2023-02-01', 100_000), entry('2025-06-01', 'Värdeökning', [['1385', 50_000, 0], ['8223', 0, 50_000]]), writtenDown('2025-12-31', 10_000)], [[100_000, 50_000, 0, 150_000], [0, -10_000, 0, -10_000], 140_000], []],
    ['a part sold where it was moved to, and the move reversed', FORDRINGAR, [paidIn('2023-03-01', 100_000), lent('2023-03-01', 50_000, '1380'), writtenDown('2023-12-31', 30_000), move('2024-06-01', '1385', '1380', 70_000), entry('2025-01-05', 'Betalning', [['1930', 10_000, 0], ['1380', 0, 10_000]]), undone('2025-01-10', move('', '1385', '1380', 70_000))], [[150_000, 0, -10_000, 140_000], [-30_000, 0, 0, -30_000], 110_000], [PART]],
    ['a part sold the year before, the rest moved and taken back, and then another on its account', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), takenOut('2024-05-01', 35_000), move('2025-01-15', '1385', '1384', 35_000), entry('2025-02-01', 'Bokslut', [['1384', 30_000, 0], ['8282', 0, 30_000]]), paidIn('2025-03-01', 100_000), writtenDown('2025-06-30', 20_000), surrendered('2025-09-01', '1385', 80_000)], [[65_000, 100_000, -100_000, 65_000], [-30_000, -20_000, 50_000, 0], 65_000], []],
  ])('keeps each nedskrivning with its holding: %s', async (_, label, entries, expected, messages) => {
    const { post, told } = await report(entries)
    expect(post(label)).toEqual(expected)
    for (const message of messages) expect(told).toContain(message)
    if (messages.length === 0) expect(told).not.toMatch(/en del av det som står|allt som stod kvar|större än de nedskrivningar|finns inte som nedskrivning|rör nedskrivna innehav/)
  })

  it('tells of a holding raised against the result of a sale by more than its nedskrivning, that year and the next', async () => {
    const raised = (date: string, amount: number) => entry(date, 'Värdeökning', [['1385', amount, 0], ['8223', 0, amount]])
    const inYear = await report([paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), raised('2025-12-31', 50_000)])
    expect(inYear.post(FORDRINGAR)).toEqual([[100_000, 50_000, 0, 150_000], [-30_000, 0, 0, -30_000], 120_000])
    expect(inYear.told).toMatch(/verifikat \S+ \(2025-12-31\) rör nedskrivna innehav/)
    const later = await report([paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), raised('2024-12-31', 50_000)])
    expect(later.told).toMatch(/verifikat \S+ \(2024-12-31\) rör nedskrivna innehav/)
    const unwritten = await report([paidIn('2023-03-01', 100_000), raised('2025-12-31', 50_000)])
    expect(unwritten.told).not.toContain('rör nedskrivna innehav')
  })

  it('takes back no more against the result of a sale, over several verifikat, than was written down by then', async () => {
    const raised = (date: string, amount: number) => entry(date, 'Värdeökning', [['1385', amount, 0], ['8223', 0, amount]])
    const books = (...amounts: number[]) => [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), ...amounts.map((amount, n) => raised(`2025-0${n + 1}-15`, amount)), writtenDown('2025-12-31', 30_000)]
    const beyond = await report(books(20_000, 20_000))
    expect(beyond.post(FORDRINGAR)).toEqual([[100_000, 20_000, 0, 120_000], [-30_000, -30_000, 20_000, -40_000], 80_000])
    expect(beyond.told).toMatch(/verifikat \S+ \(2025-02-15\) rör nedskrivna innehav/)
    const within = await report(books(20_000, 10_000))
    expect(within.post(FORDRINGAR)).toEqual([[100_000, 0, 0, 100_000], [-30_000, -30_000, 30_000, -30_000], 70_000])
    expect(within.told).not.toContain('rör nedskrivna innehav')
    // Nor when an ordinary återföring after it takes most of what there was.
    const between = await report([paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), raised('2025-01-15', 20_000), takenBack('2025-02-15', 20_000), writtenDown('2025-12-31', 30_000)])
    expect(between.post(FORDRINGAR)).toEqual([[100_000, 20_000, 0, 120_000], [-30_000, -30_000, 20_000, -40_000], 80_000])
    expect(between.told).toMatch(/verifikat \S+ \(2025-01-15\) rör nedskrivna innehav/)
    // Also when nothing is left for it.
    const nothingLeft = await report([paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), raised('2025-01-15', 20_000), takenBack('2025-02-15', 30_000), writtenDown('2025-12-31', 30_000)])
    expect(nothingLeft.post(FORDRINGAR)).toEqual([[100_000, 20_000, 0, 120_000], [-30_000, -30_000, 30_000, -30_000], 90_000])
    expect(nothingLeft.told).toMatch(/verifikat \S+ \(2025-01-15\) rör nedskrivna innehav/)
  })

  it('leaves an återföring beyond the nedskrivningar of a holding bought in the books as booked, and says so', async () => {
    const { post, told } = await report([paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 4_000), takenBack('2025-12-31', 10_000)])
    expect(post(FORDRINGAR)).toEqual([[100_000, 6_000, 0, 106_000], [-4_000, 0, 4_000, 0], 106_000])
    expect(told).toContain('årets återföring är 6 000 kr större än de nedskrivningar som bokföringen visar på posten')
  })

  it('reads an återföring on a holding older than the books as a nedskrivning from before them, and says so', async () => {
    const { post, told } = await report([
      entry('2023-01-01', 'Ingående balans', [['1385', 70_000, 0], ['2091', 0, 70_000]], { source_type: 'opening_balance' }),
      takenBack('2025-12-31', 10_000),
    ])
    expect(post(FORDRINGAR)).toEqual([[80_000, 0, 0, 80_000], [-10_000, 0, 10_000, 0], 80_000])
    expect(told).toContain('10 000 kr av årets återförda eller omförda nedskrivningar finns inte som nedskrivning i bokföringen')
  })

  it('knows a holding from before the books by another account, and not what was bought after it was sold', async () => {
    const before = entry('2023-01-01', 'Ingående balans', [['1385', 70_000, 0], ['2091', 0, 70_000]], { source_type: 'opening_balance' })
    const moved = await report([before, entry('2024-02-01', 'Omföring', [['1380', 70_000, 0], ['1385', 0, 70_000]]), entry('2025-12-31', 'Bokslut', [['1380', 10_000, 0], ['8282', 0, 10_000]])])
    expect(moved.post(FORDRINGAR)).toEqual([[80_000, 0, 0, 80_000], [-10_000, 0, 10_000, 0], 80_000])
    const split = await report([before, entry('2024-02-01', 'Omföring', [['1386', 30_000, 0], ['1385', 0, 30_000]]), entry('2025-12-31', 'Bokslut', [['1386', 10_000, 0], ['8282', 0, 10_000]])])
    expect(split.post(FORDRINGAR)).toEqual([[80_000, 0, 0, 80_000], [-10_000, 0, 10_000, 0], 80_000])
    const sold = await report([before, takenOut('2024-02-01', 70_000), paidIn('2024-03-01', 100_000), takenBack('2025-12-31', 10_000)])
    expect(sold.post(FORDRINGAR)).toEqual([[100_000, 10_000, 0, 110_000], [0, 0, 0, 0], 110_000])
    expect(sold.told).toContain('årets återföring är 10 000 kr större än de nedskrivningar som bokföringen visar på posten')
  })

  it('does not take an uttag of more than a holding older than the books stood at for its sale', async () => {
    const { post, told } = await report([
      entry('2023-01-01', 'Ingående balans', [['1385', 70_000, 0], ['2091', 0, 70_000]], { source_type: 'opening_balance' }),
      takenOut('2024-02-01', 80_000),
      paidIn('2024-03-01', 20_000),
      takenBack('2025-12-31', 10_000),
    ])
    expect(post(FORDRINGAR)).toEqual([[20_000, 0, 0, 20_000], [-10_000, 0, 10_000, 0], 20_000])
    expect(told).not.toContain('större än de nedskrivningar')
  })

  const tillskott = [entry('2023-03-01', 'Köp', [['1310', 50_000, 0], ['1930', 0, 50_000]]), entry('2023-06-01', 'Tillskott', [['1310', 100_000, 0], ['1930', 0, 100_000]]), entry('2023-12-31', 'Bokslut', [['8072', 100_000, 0], ['1310', 0, 100_000]])]
  it.each<[string, string, Entry[], Post]>([
    ['a dotterföretag whose tillskott is written down', 'Andelar i koncernföretag', [...tillskott, entry('2025-05-01', 'Försäljning', [['1930', 60_000, 0], ['1310', 0, 50_000], ['8020', 0, 10_000]])], [[150_000, 0, -150_000, 0], [-100_000, 0, 100_000, 0], 0]],
    ['a kapitalförsäkring written down by as much as one payment in', FORDRINGAR, [paidIn('2023-03-01', 100_000), paidIn('2023-06-01', 20_000), writtenDown('2024-12-31', 20_000), takenOut('2025-05-01', 100_000)], [[120_000, 0, -120_000, 0], [-20_000, 0, 20_000, 0], 0]],
    ['andelar beside others that are written down to nothing', PAPPER, [boughtShares('2023-03-01', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 50_000, 0], ['1350', 0, 50_000]]), boughtShares('2024-02-01', 40_000), soldShares('2025-05-01', 40_000)], [[90_000, 0, -90_000, 0], [-50_000, 0, 50_000, 0], 0]],
    ['a claim written down to nothing and then paid in part', FORDRINGAR, [entry('2023-03-01', 'Lån', [['1384', 80_000, 0], ['1930', 0, 80_000]]), entry('2023-12-31', 'Bokslut', [['8272', 80_000, 0], ['1384', 0, 80_000]]), entry('2025-05-01', 'Bokslut', [['1384', 10_000, 0], ['8282', 0, 10_000]]), entry('2025-05-02', 'Betalning', [['1930', 10_000, 0], ['1384', 0, 10_000]])], [[80_000, 0, -80_000, 0], [-80_000, 0, 80_000, 0], 0]],
    ['a claim that is paid down to its redovisat värde, with interest', FORDRINGAR, [paidIn('2023-03-01', 80_000), writtenDown('2024-12-31', 30_000), entry('2025-05-01', 'Betalning', [['1930', 52_000, 0], ['1385', 0, 50_000], ['8250', 0, 2_000]])], [[80_000, 0, -80_000, 0], [-30_000, 0, 30_000, 0], 0]],
    ['a claim at a gain beside another that is written down to nothing', FORDRINGAR, [paidIn('2023-03-01', 50_000), writtenDown('2023-12-31', 50_000), paidIn('2024-02-01', 40_000), entry('2025-05-01', 'Betalning', [['1930', 45_000, 0], ['1385', 0, 40_000], ['8223', 0, 5_000]])], [[90_000, 0, -90_000, 0], [-50_000, 0, 50_000, 0], 0]],
    ['andelar beside two others that are written down to nothing', PAPPER, [boughtShares('2023-03-01', 50_000), boughtShares('2023-04-01', 30_000), entry('2023-12-31', 'Bokslut', [['8271', 80_000, 0], ['1350', 0, 80_000]]), boughtShares('2024-02-01', 40_000), entry('2025-05-01', 'Försäljning', [['1930', 60_000, 0], ['1350', 0, 40_000], ['8221', 0, 20_000]])], [[120_000, 0, -120_000, 0], [-80_000, 0, 80_000, 0], 0]],
  ])('reads all that is left on an account as gone with its nedskrivning, and says so: %s', async (_, label, entries, expected) => {
    const { post, told } = await report(entries)
    expect(post(label)).toEqual(expected)
    expect(told).toContain('allt som stod kvar på ett konto med nedskrivna innehav har sålts, tagits ut eller betalats')
    expect(told).not.toContain('en del av det som står på ett konto')
  })

  it('keeps a holding that is written down to nothing when its nedskrivning is moved to an account of its own, as the user is told to', async () => {
    const { post, told } = await report([
      boughtShares('2023-03-01', 50_000),
      entry('2023-12-31', 'Bokslut', [['8271', 50_000, 0], ['1350', 0, 50_000]]),
      boughtShares('2024-02-01', 40_000),
      soldShares('2025-05-01', 40_000),
      entry('2025-12-31', 'Omföring', [['1350', 50_000, 0], ['1358', 0, 50_000]]),
    ])
    expect(post(PAPPER)).toEqual([[90_000, 0, -40_000, 50_000], [-50_000, 0, 0, -50_000], 0])
    expect(told).toBe('')
  })

  it.each<[string, string, Entry[], Post]>([
    ['andelar', PAPPER, [boughtShares('2023-03-01', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 50_000, 0], ['1350', 0, 50_000]]), boughtShares('2024-02-01', 40_000), soldShares('2025-05-01', 40_000), boughtShares('2025-08-01', 25_000), entry('2025-12-31', 'Omföring', [['1350', 50_000, 0], ['1358', 0, 50_000]])], [[90_000, 25_000, -40_000, 75_000], [-50_000, 0, 0, -50_000], 25_000]],
    ['a claim', FORDRINGAR, [paidIn('2023-03-01', 80_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 50_000), paidIn('2025-03-01', 40_000), entry('2025-12-31', 'Omföring', [['1385', 30_000, 0], ['1389', 0, 30_000]])], [[80_000, 40_000, -50_000, 70_000], [-30_000, 0, 0, -30_000], 40_000]],
    ['a claim, and what came after it written down too', FORDRINGAR, [paidIn('2023-03-01', 80_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 50_000), paidIn('2025-03-01', 40_000), writtenDown('2025-12-31', 10_000), entry('2025-12-31', 'Omföring', [['1385', 30_000, 0], ['1389', 0, 30_000]])], [[80_000, 40_000, -50_000, 70_000], [-30_000, -10_000, 0, -40_000], 30_000]],
    ['a claim whose nedskrivning is moved before what came after it', FORDRINGAR, [paidIn('2023-03-01', 80_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 50_000), entry('2025-02-01', 'Omföring', [['1385', 30_000, 0], ['1389', 0, 30_000]]), paidIn('2025-03-01', 40_000), writtenDown('2025-12-31', 10_000)], [[80_000, 40_000, -50_000, 70_000], [-30_000, -10_000, 0, -40_000], 30_000]],
    ['a claim beside one that is written down by more', FORDRINGAR, [paidIn('2023-03-01', 80_000), writtenDown('2024-12-31', 30_000), takenOut('2025-02-01', 50_000), paidIn('2025-03-01', 100_000), writtenDown('2025-12-31', 40_000), entry('2025-12-31', 'Omföring', [['1385', 30_000, 0], ['1389', 0, 30_000]])], [[80_000, 100_000, -50_000, 130_000], [-30_000, -40_000, 0, -70_000], 60_000]],
  ])('keeps it also when something was bought the same year: %s', async (_, label, entries, expected) => {
    const { post, told } = await report(entries)
    expect(post(label)).toEqual(expected)
    expect(told).not.toContain('allt som stod kvar')
  })

  it.each<[string, Entry[], Post]>([
    ['a kapitalförsäkring taken out in full at a loss', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), entry('2025-05-01', 'Uttag', [['1930', 65_000, 0], ['8220', 5_000, 0], ['1385', 0, 70_000]])], [[100_000, 0, -100_000, 0], [-30_000, 0, 30_000, 0], 0]],
    ['one with its värdeökning in a verifikat of its own', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 30_000), takenOut('2025-05-01', 85_000), entry('2025-05-01', 'Värdeökning', [['1385', 15_000, 0], ['8223', 0, 15_000]])], [[100_000, 0, -100_000, 0], [-30_000, 0, 30_000, 0], 0]],
    ['a claim that is paid in full after all', [paidIn('2023-03-01', 80_000), writtenDown('2024-12-31', 30_000), entry('2025-05-01', 'Betalning', [['1930', 80_000, 0], ['1385', 0, 50_000], ['8282', 0, 30_000]])], [[80_000, 0, -80_000, 0], [-30_000, 0, 30_000, 0], 0]],
  ])('does not ask whether something is left of %s', async (_, entries, expected) => {
    const { post, told } = await report(entries)
    expect(post(FORDRINGAR)).toEqual(expected)
    expect(told).not.toContain('allt som stod kvar')
  })

  it('leaves nothing of a sold dotterföretag in the years after', async () => {
    const { post } = await report([...tillskott.map((one) => ({ ...one })), entry('2024-05-01', 'Försäljning', [['1930', 50_000, 0], ['1310', 0, 50_000]]), entry('2025-03-01', 'Köp', [['1310', 25_000, 0], ['1930', 0, 25_000]])])
    expect(post('Andelar i koncernföretag')).toEqual([[0, 25_000, 0, 25_000], [0, 0, 0, 0], 25_000])
  })

  it('has nothing to say about an uttag from before the holding was written down', async () => {
    const { post, told } = await report([paidIn('2023-03-01', 100_000), takenOut('2025-05-01', 15_000), writtenDown('2025-12-31', 30_000)])
    expect(post(FORDRINGAR)).toEqual([[100_000, 0, -15_000, 85_000], [0, -30_000, 0, -30_000], 55_000])
    expect(told).toBe('')
  })

  it.each<[string, Entry[], Post]>([
    ['the correction of a later uttag', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 20_000), takenOut('2025-02-01', 80_000), paidIn('2025-03-01', 60_000), takenOut('2025-05-01', 10_000), entry('2025-05-02', 'Värdeökning', [['1385', 1_000, 0], ['8220', 0, 1_000]])], [[100_000, 60_000, -109_000, 51_000], [-20_000, 0, 20_000, 0], 51_000]],
    ['its own correction, and an återföring of what was bought since', [paidIn('2023-03-01', 100_000), writtenDown('2024-12-31', 20_000), takenOut('2025-02-01', 85_000), entry('2025-02-01', 'Värdeökning', [['1385', 5_000, 0], ['8223', 0, 5_000]]), paidIn('2025-03-01', 60_000), writtenDown('2025-06-30', 8_000), takenBack('2025-12-31', 6_000)], [[100_000, 60_000, -100_000, 60_000], [-20_000, -8_000, 26_000, -2_000], 58_000]],
  ])('does not bring back what was taken out in full with %s', async (_, entries, expected) => {
    const { post, told } = await report(entries)
    expect(post(FORDRINGAR)).toEqual(expected)
    expect(told).not.toContain('en del av det som står på ett konto')
  })

  it('takes an återföring from the account of nedskrivningar before another holding', async () => {
    const { post } = await report([
      paidIn('2023-03-01', 100_000),
      entry('2023-03-01', 'Lån', [['1384', 50_000, 0], ['1930', 0, 50_000]]),
      entry('2023-12-31', 'Bokslut', [['8272', 50_000, 0], ['1385', 0, 20_000], ['1389', 0, 30_000]]),
      entry('2024-12-31', 'Bokslut', [['1384', 10_000, 0], ['8282', 0, 10_000]]),
      takenOut('2025-05-01', 80_000),
    ])
    expect(post(FORDRINGAR)).toEqual([[150_000, 0, -100_000, 50_000], [-40_000, 0, 20_000, -20_000], 30_000])
  })

  it('says that a part was sold of what was bought after the first holding was, and written down', async () => {
    const { post, told } = await report([
      paidIn('2023-03-01', 100_000),
      writtenDown('2024-12-31', 30_000),
      takenOut('2025-02-01', 70_000),
      paidIn('2025-03-01', 100_000),
      writtenDown('2025-06-30', 20_000),
      takenBack('2025-09-30', 10_000),
      takenOut('2025-10-01', 15_000),
    ])
    expect(post(FORDRINGAR)).toEqual([[100_000, 100_000, -115_000, 85_000], [-30_000, -20_000, 40_000, -10_000], 75_000])
    expect(told).toContain('en del av det som står på ett konto med nedskrivna innehav har sålts eller tagits ut')
  })

  it.each<[string, Entry[], Post]>([
    ['the storno of an uttag that took no nedskrivning along', [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), takenOut('2024-12-20', 10_000), entry('2025-01-10', 'Makulering', [['1385', 10_000, 0], ['1930', 0, 10_000]], { source_type: 'storno', reverses: 'Uttag' })], [[90_000, 10_000, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000]],
    ['a revers for a written down holding, paid since', [boughtShares('2023-02-01', 100_000), entry('2023-03-01', 'Bokslut', [['8271', 40_000, 0], ['1350', 0, 40_000]]), entry('2023-06-01', 'Revers', [['1385', 60_000, 0], ['1350', 0, 60_000]]), takenOut('2024-05-01', 60_000), entry('2024-06-01', 'Deposition', [['1383', 5_000, 0], ['1930', 0, 5_000]])], [[5_000, 0, 0, 5_000], [0, 0, 0, 0], 5_000]],
    ['a revers for a written down holding, paid since, and the account used again', [boughtShares('2023-02-01', 100_000), entry('2023-03-01', 'Bokslut', [['8271', 40_000, 0], ['1350', 0, 40_000]]), entry('2023-06-01', 'Revers', [['1385', 60_000, 0], ['1350', 0, 60_000]]), takenOut('2024-05-01', 60_000), paidIn('2024-06-01', 5_000)], [[5_000, 0, 0, 5_000], [0, 0, 0, 0], 5_000]],
    ['a holding from another post at what was paid for it, its nedskrivning on an account of its own', [boughtShares('2023-03-01', 50_000), entry('2024-12-31', 'Bokslut', [['8271', 20_000, 0], ['1350', 0, 20_000]]), entry('2025-02-01', 'Omföring', [['1385', 50_000, 0], ['1350', 0, 30_000], ['1389', 0, 20_000]])], [[0, 50_000, 0, 50_000], [0, -20_000, 0, -20_000], 30_000]],
  ])('does not say so when it is not: %s', async (_, entries, expected) => {
    const { post, told } = await report(entries)
    expect(post(FORDRINGAR)).toEqual(expected)
    expect(told).not.toContain('rör nedskrivna innehav')
  })

  it('still says so the year after for a holding that was moved on to an account another had been sold from', async () => {
    const { post, told } = await report([boughtShares('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), paidIn('2023-04-01', 40_000), entry('2024-02-01', 'Omföring', [['1384', 70_000, 0], ['1350', 0, 70_000]]), takenOut('2024-04-01', 40_000), entry('2024-06-01', 'Omföring', [['1385', 70_000, 0], ['1384', 0, 70_000]])])
    expect(post(FORDRINGAR)).toEqual([[70_000, 0, 0, 70_000], [0, 0, 0, 0], 70_000])
    expect(told).toMatch(/verifikat \S+ \(2024-02-01\) rör nedskrivna innehav/)
  })

  it.each<[string, string, Entry[], Post]>([
    ['a nedskrivning of two holdings that were sold in its verifikat', PAPPER, [entry('2023-03-01', 'Köp', [['1350', 100_000, 0], ['1385', 100_000, 0], ['2393', 0, 200_000]]), entry('2025-12-31', 'Bokslut', [['8271', 150_000, 0], ['1930', 50_000, 0], ['1350', 0, 100_000], ['1385', 0, 100_000]])], [[100_000, 0, -100_000, 0], [0, -50_000, 50_000, 0], 0]],
    ['a written down holding moved to another post', FORDRINGAR, [boughtShares('2023-03-01', 100_000), entry('2024-12-31', 'Bokslut', [['8271', 40_000, 0], ['1350', 0, 40_000]]), entry('2025-02-01', 'Omföring', [['1385', 60_000, 0], ['1350', 0, 60_000]])], [[0, 60_000, 0, 60_000], [0, 0, 0, 0], 60_000]],
    ['the storno of an earlier year\'s sale of one', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-12-31', 30_000), takenOut('2024-12-20', 70_000), entry('2025-01-10', 'Makulering', [['1385', 70_000, 0], ['1930', 0, 70_000]], { source_type: 'storno', reverses: 'Uttag' })], [[0, 70_000, 0, 70_000], [0, 0, 0, 0], 70_000]],
    ['the storno of such a sale, with a part of the nedskrivning on 1389', FORDRINGAR, [paidIn('2023-03-01', 100_000), writtenDown('2023-06-30', 20_000), entry('2023-12-31', 'Bokslut', [['8272', 30_000, 0], ['1389', 0, 30_000]]), entry('2024-12-20', 'Uttag', [['1930', 50_000, 0], ['1389', 30_000, 0], ['1385', 0, 80_000]]), entry('2025-01-10', 'Makulering', [['1385', 80_000, 0], ['1930', 0, 50_000], ['1389', 0, 30_000]], { source_type: 'storno', reverses: 'Uttag' })], [[0, 80_000, 0, 80_000], [0, -30_000, 0, -30_000], 50_000]],
  ])('says that a nedskrivning is in the anskaffningsvärde: %s', async (_, label, entries, expected) => {
    const { post, told } = await report(entries)
    expect(post(label)).toEqual(expected)
    expect(told).toMatch(new RegExp(`posten ${label}: verifikat \\S+ \\(2025-\\d\\d-\\d\\d\\) rör nedskrivna innehav, och bokföringen visar inte säkert`))
  })

  it.each<[string, Entry[], Post]>([
    ['one of the holdings sold', [boughtShares('2023-03-01', 100_000), boughtShares('2023-03-02', 50_000), entry('2023-12-31', 'Bokslut', [['8271', 40_000, 0], ['1350', 0, 40_000]]), entry('2024-05-01', 'Saknas', [['1930', 60_000, 0], ['1350', 0, 60_000]])], [[50_000, 0, 0, 50_000], [0, 0, 0, 0], 50_000]],
    ['its nedskrivning moved to 1358', [boughtShares('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2024-12-31', 'Saknas', [['1350', 30_000, 0], ['1358', 0, 30_000]])], [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000]],
    ['the account renumbered', [boughtShares('2023-03-01', 100_000), entry('2023-12-31', 'Bokslut', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2024-12-31', 'Saknas', [['1351', 70_000, 0], ['1350', 0, 70_000]])], [[100_000, 0, 0, 100_000], [-30_000, 0, 0, -30_000], 70_000]],
    ['a nedskrivning, taken back since', [boughtShares('2023-03-01', 100_000), entry('2024-12-31', 'Saknas', [['8271', 30_000, 0], ['1350', 0, 30_000]]), entry('2025-12-31', 'Bokslut', [['1350', 30_000, 0], ['8281', 0, 30_000]])], [[100_000, 0, 0, 100_000], [-30_000, 0, 30_000, 0], 100_000]],
  ])('starts from the ingående balans when the books do not have the verifikat: %s', async (_, entries, expected) => {
    const { post, told } = await report(entries, ['Saknas'])
    expect(post(PAPPER)).toEqual(expected)
    expect(told).not.toContain('större än de nedskrivningar')
  })
})

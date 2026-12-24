import { describe, expect, it } from 'vitest'
import {
  bookedDepreciation,
  buildFinancialFixedAssetsNote,
  buildTangibleImpairmentNote,
  combinedAccountsInLedgerNoteWarnings,
  depreciationAccountsOf,
  financialAccountsMovedBothWays,
  financialMoveWithinPostWarnings,
  grossMovementsByPost,
  grossOpeningsByPost,
  hasBothWriteDownMovements,
  holdingRevaluationWarnings,
  holdsFixedAssetImpairments,
  holdsShareImpairments,
  sharedAccountWarnings,
  tangibleImpairmentBalance,
  withoutDepreciation,
  withoutInternalMovements,
  withoutSharedDepreciation,
  writeDownsOutsideRegisterByPost,
  type NoteDepreciation,
  type RegisteredWriteDowns,
  type WriteDownVoucher,
} from '../ledger-fixed-asset-notes'

/** The PDF groups thousands with a no-break space; compare with plain ones. */
const plain = (text: string | undefined) => text?.replace(/\u00a0/g, ' ')

function row(account_number: string, account_name: string, opening: number, debit: number, credit: number) {
  const closing = opening + debit - credit
  return {
    account_number,
    account_name,
    opening_debit: opening > 0 ? opening : 0,
    opening_credit: opening < 0 ? -opening : 0,
    period_debit: debit,
    period_credit: credit,
    closing_debit: closing > 0 ? closing : 0,
    closing_credit: closing < 0 ? -closing : 0,
  }
}

describe('buildFinancialFixedAssetsNote', () => {
  it('rolls each balance sheet post forward, with its impairments', () => {
    const note = buildFinancialFixedAssetsNote(
      [
        row('1310', 'Andelar i koncernföretag', 100000, 50000, 0),
        row('1318', 'Ackumulerade nedskrivningar av andelar i koncernföretag', -20000, 0, 10000),
        row('1350', 'Andelar och värdepapper i andra företag', 5000, 0, 5000),
        row('1930', 'Företagskonto', 1, 1, 1),
      ],
      4,
      { underK3: true },
    )
    expect(note?.number).toBe(4)
    expect(note?.title).toBe('Finansiella anläggningstillgångar')
    expect(plain(note?.body)).toContain('Andelar i koncernföretag\n  Ingående anskaffningsvärde: 100 000 kr')
    expect(plain(note?.body)).toContain('  Tillkommande: 50 000 kr')
    expect(plain(note?.body)).toContain('  Utgående anskaffningsvärde: 150 000 kr')
    expect(plain(note?.body)).toContain('  Årets nedskrivningar: \u221210 000 kr')
    expect(plain(note?.body)).toContain('  Utgående nedskrivningar: \u221230 000 kr')
    expect(plain(note?.body)).toContain('  Utgående redovisat värde: 120 000 kr')
    expect(plain(note?.body)).toContain('Andra långfristiga värdepappersinnehav\n  Ingående anskaffningsvärde: 5 000 kr')
    expect(plain(note?.body)).not.toContain('Företagskonto')
  })

  it('is absent without financial fixed assets, and leaves the deferred tax asset to its own note', () => {
    expect(buildFinancialFixedAssetsNote([row('1930', 'Företagskonto', 1000, 0, 0)], 3, { underK3: true })).toBeNull()
    expect(buildFinancialFixedAssetsNote([row('1370', 'Uppskjuten skattefordran', 4000, 0, 0)], 3, { underK3: true })).toBeNull()
  })

  it('K2: what 1370 holds is in the note, as it is in the post Andra långfristiga fordringar', () => {
    const rows = [row('1370', 'Uppskjuten skattefordran', 4000, 0, 0), row('1385', 'Kapitalförsäkring', 6000, 0, 0)]
    expect(plain(buildFinancialFixedAssetsNote(rows, 3, { underK3: false })?.body)).toContain('  Utgående redovisat värde: 10 000 kr')
    expect(plain(buildFinancialFixedAssetsNote(rows, 3, { underK3: true })?.body)).toContain('  Utgående redovisat värde: 6 000 kr')
  })
})

describe('holdingRevaluationWarnings', () => {
  it('asks about a fund from an ingående balans until the uppskrivningar of the other assets explain it', () => {
    const revaluations = { opening: new Map<string, number>(), changes: [], unexplained: [], unread: [], reserveBroughtIn: 300_000 }
    const asked = (statedElsewhere: number) =>
      holdingRevaluationWarnings([row('1310', 'Andelar i koncernföretag', 800_000, 0, 0)], revaluations, statedElsewhere)
        .some((text) => plain(text)?.startsWith('Uppskrivningsfonden har 300 000 kr från en ingående balans'))
    expect([0, 100_000, 300_000].map(asked)).toEqual([true, true, false])
  })
})

describe('buildFinancialFixedAssetsNote: what came in and went out', () => {
  const voucher = (id: string, lines: Array<[string, number, number]>, more: Partial<WriteDownVoucher> = {}): WriteDownVoucher => ({
    id,
    reverses_id: null,
    source_type: 'manual',
    lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })),
    ...more,
  })
  const bodyOf = (rows: ReturnType<typeof row>[], vouchers: WriteDownVoucher[]) =>
    plain(buildFinancialFixedAssetsNote(rows, 3, { underK3: false, vouchers })?.body)
  const deposit = voucher('deposit', [['1385', 200, 0], ['1930', 0, 200]])

  it('names the accounts to read only for a post that moved both ways', () => {
    expect(financialAccountsMovedBothWays([row('1385', 'Kapitalförsäkring', 1000, 700, 0)], false)).toEqual([])
    expect(financialAccountsMovedBothWays([row('1385', 'Kapitalförsäkring', 1000, 700, 200)], false)).toEqual(['1385'])
    // Two accounts of one post, each moved one way.
    expect(
      financialAccountsMovedBothWays([row('1380', 'Fordringar', 500, 0, 500), row('1385', 'Kapitalförsäkring', 0, 500, 0)], false),
    ).toEqual(['1380', '1385'])
    // A purchase and a write-down are two kinds of movement.
    expect(
      financialAccountsMovedBothWays([row('1385', 'Kapitalförsäkring', 0, 500, 0), row('1389', 'Ackumulerade nedskrivningar', 0, 0, 50)], false),
    ).toEqual([])
  })

  it('leaves out a verifikat and its storno, and keeps a deposit and a withdrawal of the same amount', () => {
    const rows = [row('1385', 'Kapitalförsäkring', 1000, 200, 200)]
    const back = voucher('back', [['1385', 0, 200], ['1930', 200, 0]])
    const reversed = bodyOf(rows, [deposit, { ...back, source_type: 'storno', reverses_id: 'deposit' }])
    expect(reversed).toContain('  Tillkommande: 0 kr\n  Avgående: 0 kr\n  Utgående anskaffningsvärde: 1 000 kr')
    for (const vouchers of [[deposit, back], [deposit, { ...back, reverses_id: 'last-year' }]]) {
      expect(bodyOf(rows, vouchers)).toContain('  Tillkommande: 200 kr\n  Avgående: \u2212200 kr')
    }
  })

  it('leaves out a replaced ingående balans and its storno, and does not read the year\'s own', () => {
    // The trial balance opens with the new one (1 200) and has the old one
    // (1 000) and its storno among the year's debits and credits.
    const rows = [row('1385', 'Kapitalförsäkring', 1200, 1000, 1000)]
    const opening = (id: string, amount: number) =>
      voucher(id, [['1385', amount, 0], ['2091', 0, amount]], { source_type: 'opening_balance' })
    const storno = voucher('storno', [['1385', 0, 1000], ['2091', 1000, 0]], { source_type: 'storno', reverses_id: 'ib-old' })
    expect(bodyOf(rows, [opening('ib-old', 1000), storno, opening('ib-new', 1200)])).toContain(
      '  Ingående anskaffningsvärde: 1 200 kr\n  Tillkommande: 0 kr\n  Avgående: 0 kr',
    )
  })

  it('leaves out a balance moved between two accounts of the post', () => {
    const rows = [row('1380', 'Andra långfristiga fordringar', 500, 0, 500), row('1385', 'Kapitalförsäkring', 0, 500, 0)]
    expect(bodyOf(rows, [voucher('move', [['1385', 500, 0], ['1380', 0, 500]])])).toContain(
      '  Tillkommande: 0 kr\n  Avgående: 0 kr\n  Utgående anskaffningsvärde: 500 kr',
    )
  })

  it('leaves out the move of an impaired holding with its nedskrivningar', () => {
    const rows = [
      row('1380', 'Andra långfristiga fordringar', 500, 0, 500),
      row('1385', 'Kapitalförsäkring', 0, 500, 0),
      row('1388', 'Ackumulerade nedskrivningar', -50, 50, 0),
      row('1389', 'Ackumulerade nedskrivningar', 0, 0, 50),
    ]
    const body = bodyOf(rows, [voucher('move', [['1385', 500, 0], ['1380', 0, 500], ['1388', 50, 0], ['1389', 0, 50]])])
    expect(body).toContain('  Tillkommande: 0 kr\n  Avgående: 0 kr\n  Utgående anskaffningsvärde: 500 kr')
    expect(body).toContain('  Årets nedskrivningar: 0 kr\n  Återförda och avgående nedskrivningar: 0 kr')
  })

  it.each<[string, Array<[string, number, number]>, string, string]>([
    ['at a gain', [['1351', 700, 0], ['1350', 0, 500], ['8220', 0, 200]], '700', '500'],
    ['at a loss', [['1351', 400, 0], ['8230', 100, 0], ['1350', 0, 500]], '400', '500'],
    ['on one account, at a gain', [['1350', 700, 0], ['1350', 0, 500], ['8220', 0, 200]], '700', '500'],
    ['with the rest to the bank', [['1351', 300, 0], ['1930', 200, 0], ['1350', 0, 500]], '300', '500'],
    ['through the bank at the booked value', [['1930', 500, 0], ['1350', 0, 500], ['1351', 500, 0], ['1930', 0, 500]], '500', '500'],
  ])('keeps a holding sold and another bought in one verifikat, %s', (_, lines, bought, sold) => {
    const of = (account: string, side: 1 | 2) =>
      lines.filter((line) => line[0] === account).reduce((sum, line) => sum + line[side], 0)
    const rows = [
      row('1350', 'Andelar i börsnoterade företag', 500, of('1350', 1), of('1350', 2)),
      row('1351', 'Andelar i fonder', 0, of('1351', 1), of('1351', 2)),
    ]
    const switched = voucher('switch', lines)
    expect(bodyOf(rows, [switched])).toContain(`  Tillkommande: ${bought} kr\n  Avgående: \u2212${sold} kr`)
    // Reversed in the year, all of it goes.
    const back = voucher('back', lines.map(([account, debit, credit]) => [account, credit, debit]), {
      source_type: 'storno',
      reverses_id: 'switch',
    })
    const both = rows.map((r) => {
      const total = r.period_debit + r.period_credit
      return row(r.account_number, r.account_name, r.opening_debit, total, total)
    })
    expect(bodyOf(both, [switched, back])).toContain('  Tillkommande: 0 kr\n  Avgående: 0 kr\n  Utgående anskaffningsvärde: 500 kr')
  })

  it('keeps a holding that left for another post and one that came from it, in one verifikat', () => {
    // 500 goes from Andra långfristiga värdepappersinnehav to Andra
    // långfristiga fordringar and another holding of 300 the other way.
    const rows = [
      row('1350', 'Andelar i börsnoterade företag', 500, 0, 500),
      row('1351', 'Andelar i fonder', 0, 300, 0),
      row('1380', 'Andra långfristiga fordringar', 0, 500, 0),
      row('1385', 'Kapitalförsäkring', 300, 0, 300),
    ]
    const swap = voucher('swap', [['1380', 500, 0], ['1350', 0, 500], ['1351', 300, 0], ['1385', 0, 300]])
    const [securities, receivables] = bodyOf(rows, [swap])?.split('\n\n') ?? []
    expect(securities).toContain('  Tillkommande: 300 kr\n  Avgående: \u2212500 kr')
    expect(receivables).toContain('  Tillkommande: 500 kr\n  Avgående: \u2212300 kr')
  })

  it('keeps a new holding taken up at the carrying amount of an impaired one', () => {
    const rows = [
      row('1350', 'Andelar i börsnoterade företag', 500, 0, 500),
      row('1351', 'Andelar i fonder', 0, 450, 0),
      row('1358', 'Ackumulerade nedskrivningar', -50, 50, 0),
    ]
    const exchange = voucher('exchange', [['1351', 450, 0], ['1358', 50, 0], ['1350', 0, 500]])
    const body = bodyOf(rows, [exchange])
    expect(body).toContain('  Tillkommande: 450 kr\n  Avgående: \u2212500 kr')
    expect(body).toContain('  Årets nedskrivningar: 0 kr\n  Återförda och avgående nedskrivningar: 50 kr')
    expect(financialMoveWithinPostWarnings(rows, [exchange], false)).toEqual([])
  })

  it('names the verifikat it read as moved within the post, unless it was reversed', () => {
    const rows = [row('1380', 'Andra långfristiga fordringar', 500, 0, 500), row('1385', 'Kapitalförsäkring', 0, 500, 0)]
    const move = voucher('move', [['1385', 500, 0], ['1380', 0, 500]], { voucher: 'A12' })
    const warnings = financialMoveWithinPostWarnings(rows, [move, deposit], false)
    expect(warnings).toHaveLength(1)
    expect(plain(warnings[0])).toContain('verifikat A12 (500 kr) flyttar belopp mellan konton i posten Andra långfristiga fordringar')
    const back = voucher('back', [['1380', 500, 0], ['1385', 0, 500]], { source_type: 'storno', reverses_id: 'move' })
    expect(financialMoveWithinPostWarnings(rows, [move, back], false)).toEqual([])
  })

  it('has no block for a post that only held a verifikat and its storno', () => {
    const storno = voucher('back', [['1385', 0, 200], ['1930', 200, 0]], { source_type: 'storno', reverses_id: 'deposit' })
    expect(
      buildFinancialFixedAssetsNote([row('1385', 'Kapitalförsäkring', 0, 200, 200)], 3, { underK3: false, vouchers: [deposit, storno] }),
    ).toBeNull()
  })

  it('prints the redovisat värde the balance sheet prints, rounding halves as the statements do', () => {
    const rows = [row('1385', 'Kapitalförsäkring', 10_000.45, 0, 0), row('1389', 'Ackumulerade nedskrivningar', 0, 0, 1_500.5)]
    const note = (printed: number) =>
      plain(buildFinancialFixedAssetsNote(rows, 3, { underK3: false, balanceSheetPost: () => printed })?.body)
    expect(note(8_501)).toContain('  Utgående redovisat värde: 8 501 kr')
    expect(note(8_501)).toContain('  Årets nedskrivningar: \u22121 501 kr')
    // A post that differs by more than rounding keeps the note's own figure.
    expect(note(9_000)).toContain('  Utgående redovisat värde: 8 500 kr')
  })
})

describe('impairments of intangible and tangible fixed assets', () => {
  const rows = [
    row('1220', 'Inventarier och verktyg', 80000, 0, 0),
    row('1229', 'Ackumulerade avskrivningar på inventarier och verktyg', -20000, 0, 16000),
    row('1228', 'Ackumulerade nedskrivningar på inventarier och verktyg', 0, 0, 5000),
  ]

  it('reads the accumulated impairments, which the asset register does not carry', () => {
    expect(tangibleImpairmentBalance(rows)).toBe(-5000)
  })

  it('discloses the year\'s impairments per account', () => {
    const note = buildTangibleImpairmentNote(rows, 5)
    expect(note?.title).toBe('Nedskrivningar av anläggningstillgångar')
    expect(plain(note?.body)).toContain('Ackumulerade nedskrivningar på inventarier och verktyg')
    expect(plain(note?.body)).toContain('  Årets nedskrivningar: \u22125 000 kr')
    expect(plain(note?.body)).not.toContain('avskrivningar på inventarier')
  })

  it('is absent without impairments', () => {
    expect(buildTangibleImpairmentNote(rows.slice(0, 2), 5)).toBeNull()
  })

  // One source per nedskrivning: what the register booked on 1228 is in the
  // register roll-forward, so only the rest is disclosed here.
  it('discloses only what the register did not book, and nothing when it booked it all', () => {
    const booked = (writtenDown: number) =>
      new Map([['1228', { opening: 0, writtenDown, reversed: 0, disposed: 0, closing: writtenDown }]])
    expect(buildTangibleImpairmentNote(rows, 5, booked(5000))).toBeNull()
    expect(tangibleImpairmentBalance(rows, booked(5000))).toBe(0)

    const note = buildTangibleImpairmentNote(rows, 5, booked(3000))
    expect(plain(note?.body)).toContain('utanför anläggningsregistret')
    expect(plain(note?.body)).toContain('  Årets nedskrivningar: \u22122 000 kr')
    expect(tangibleImpairmentBalance(rows, booked(3000))).toBe(-2000)
  })

  it('leaves out an account where the register holds more than the ledger, for the tie-out to report', () => {
    const more = new Map([['1228', { opening: 0, writtenDown: 8000, reversed: 0, disposed: 0, closing: 8000 }]])
    expect(buildTangibleImpairmentNote(rows, 5, more)).toBeNull()
    expect(tangibleImpairmentBalance(rows, more)).toBe(0)
  })
})

// K2: the table of a post shows every nedskrivning of the post, so what the
// ledger holds beyond the register is summed per post, not judged per account.
// What decides the K3 principle for nedskrivningar (pr.nedskrivningar).
describe('holdsFixedAssetImpairments', () => {
  it('reads an impairment account of an immateriell or materiell anläggningstillgång held at the start of the year or moved in it', () => {
    expect(holdsFixedAssetImpairments([row('1118', 'Ackumulerade nedskrivningar på byggnader', -40000, 0, 0)])).toBe(true)
    expect(holdsFixedAssetImpairments([row('1078', 'Ackumulerade nedskrivningar av goodwill', 0, 0, 25000)])).toBe(true)
    expect(holdsFixedAssetImpairments([row('1219', 'Ackumulerade avskrivningar på maskiner', -40000, 0, 8000)])).toBe(false)
    expect(holdsFixedAssetImpairments([row('1218', 'Ackumulerade nedskrivningar på maskiner', 0, 0, 0)])).toBe(false)
    expect(holdsFixedAssetImpairments([])).toBe(false)
  })

  it('sees what the register wrote down, whatever account it is on', () => {
    const nothing = { opening: 0, writtenDown: 0, reversed: 0, disposed: 0, closing: 0 }
    expect(holdsFixedAssetImpairments([], new Map([['1229', nothing]]))).toBe(false)
    expect(holdsFixedAssetImpairments([], new Map([['1229', { ...nothing, writtenDown: 5_000, closing: 5_000 }]]))).toBe(true)
  })

  it('does not read the finansiella anläggningstillgångar, which holdsShareImpairments reads', () => {
    expect(holdsFixedAssetImpairments([row('1318', 'Ackumulerade nedskrivningar av andelar i koncernföretag', -20000, 0, 10000)])).toBe(false)
  })
})

// K3 27.1 c: of the finansiella anläggningstillgångar, chapter 27 covers
// andelar i dotter-, intresse- och gemensamt styrda företag only.
describe('holdsShareImpairments', () => {
  it('reads an impairment account of andelar i koncern-, intresse- or gemensamt styrda företag held at the start of the year or moved in it', () => {
    expect(holdsShareImpairments([row('1318', 'Ackumulerade nedskrivningar av andelar i koncernföretag', -20000, 0, 0)])).toBe(true)
    expect(holdsShareImpairments([row('1332', 'Ackumulerade nedskrivningar av andelar i intresseföretag', 0, 0, 15000)])).toBe(true)
    expect(holdsShareImpairments([row('1334', 'Ackumulerade nedskrivningar av andelar i gemensamt styrda företag', -5000, 0, 0)])).toBe(true)
    expect(holdsShareImpairments([row('1318', 'Ackumulerade nedskrivningar av andelar i koncernföretag', 0, 0, 0)])).toBe(false)
    expect(holdsShareImpairments([row('1310', 'Andelar i koncernföretag', 100000, 0, 0)])).toBe(false)
    expect(holdsShareImpairments([])).toBe(false)
  })

  it('leaves the finansiella anläggningstillgångar chapter 11 values, and the immateriella and materiella', () => {
    expect(holdsShareImpairments([row('1337', 'Ackumulerade nedskrivningar av andelar i övriga företag som det finns ett ägarintresse i', -5000, 0, 0)])).toBe(false)
    expect(holdsShareImpairments([row('1358', 'Ackumulerade nedskrivningar av andra långfristiga värdepappersinnehav', -5000, 0, 0)])).toBe(false)
    expect(holdsShareImpairments([row('1118', 'Ackumulerade nedskrivningar på byggnader', -40000, 0, 0)])).toBe(false)
  })
})

describe('withoutSharedDepreciation', () => {
  const postOf = (account: string) => (account >= '1100' && account < '1200' ? 'ByggnaderMark' : account >= '1200' && account < '1300' ? 'Inventarier' : null)
  const BOTH = 'Ackumulerade av- och nedskrivningar på inventarier'
  const WRITE_DOWNS = 'Ackumulerade nedskrivningar på inventarier'
  const DEPRECIATION = 'Ackumulerade avskrivningar på inventarier'
  const voucher = (...lines: Array<[string, number, number]>): WriteDownVoucher => ({
    id: 'v', reverses_id: null, lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })),
  })

  /** What the accounts hold beyond the avskrivningar in the post. */
  function beyond(
    rows: ReturnType<typeof row>[],
    vouchers: WriteDownVoucher[],
    note: Partial<NoteDepreciation>,
    { accumulated = new Set(['1229']), registered = new Map() }: { accumulated?: Set<string>; registered?: RegisteredWriteDowns } = {},
  ) {
    const accounts = depreciationAccountsOf(rows, accumulated)
    const without = withoutSharedDepreciation(rows, accounts, {
      yearsDepreciation: bookedDepreciation(vouchers, accounts),
      note: new Map([['Inventarier', { opening: 0, written: 0, released: 0, ...note }]]),
      registered,
      postOfAccount: postOf,
    })
    return writeDownsOutsideRegisterByPost(without, registered, postOf).get('Inventarier')
  }

  it('leaves nothing on an account that holds the avskrivningar only, a krona being rounding', () => {
    const year = voucher(['7832', 10_000, 0], ['1229', 0, 10_000])
    expect(beyond([row('1229', BOTH, -20_000, 4_000, 10_000)], [year], { opening: 20_000, released: 4_000 })).toBeUndefined()
    expect(beyond([row('1229', BOTH, -20_000.6, 4_000.3, 10_000)], [year], { opening: 20_000, released: 4_000 })).toBeUndefined()
    // What an asset taken over in a fusion had been depreciated is no cost of the year.
    expect(beyond([row('1229', BOTH, -20_000, 0, 13_000)], [year, voucher(['1220', 9_000, 0], ['1229', 0, 3_000], ['2091', 0, 6_000])], { opening: 20_000, written: 3_000 })).toBeUndefined()
  })

  it('leaves what was written down by hand, in the year and before it', () => {
    const rows = (opening: number) => [row('1229', BOTH, opening, 0, 12_000)]
    const year = [voucher(['7832', 10_000, 0], ['1229', 0, 10_000]), voucher(['7730', 2_000, 0], ['1229', 0, 2_000])]
    expect(beyond(rows(-20_000), year, { opening: 20_000 })).toEqual({ opening: 0, written: 2_000, released: 0, closing: 2_000, accounts: ['1229'] })
    expect(beyond(rows(-25_000), year, { opening: 20_000 })).toEqual({ opening: 5_000, written: 2_000, released: 0, closing: 7_000, accounts: ['1229'] })
  })

  it('reads the year in the verifikat, not in the register: what is planned and not booked takes nothing', () => {
    const rows = [row('1228', WRITE_DOWNS, 0, 0, 1_500), row('1229', DEPRECIATION, -20_000, 0, 0)]
    expect(beyond(rows, [voucher(['7730', 1_500, 0], ['1228', 0, 1_500])], { opening: 20_000 }, { accumulated: new Set(['1228']) })).toMatchObject({ opening: 0, written: 1_500 })
  })

  it('takes first what the accounts of avskrivningar hold, by the register, the name or the number', () => {
    for (const [account, name] of [['1229', 'Värdeminskning'], ['1227', DEPRECIATION], ['1226', 'Datorer, minskning']]) {
      const rows = [row('1228', WRITE_DOWNS, -8_000, 0, 5_000), row(account, name, -20_000, 0, 10_000)]
      const year = [voucher(['7832', 10_000, 0], [account, 0, 10_000]), voucher(['7730', 5_000, 0], ['1228', 0, 5_000])]
      const accumulated = new Set(['1228', '1226'])
      expect(beyond(rows, year, { opening: 20_000 }, { accumulated }), account).toMatchObject({ opening: 8_000, written: 5_000 })
      // Here 6 000 of the note's are not there: they are on 1228.
      expect(beyond(rows, year, { opening: 26_000 }, { accumulated }), account).toMatchObject({ opening: 2_000 })
    }
  })

  it('takes nothing from an account named for nedskrivningar only, also when the note has more than the books', () => {
    const rows = [row('1228', WRITE_DOWNS, -5_000, 0, 0), row('1229', BOTH, -20_000, 0, 0)]
    expect(beyond(rows, [], { opening: 23_000 }, { accumulated: new Set() })).toMatchObject({ opening: 5_000 })
  })

  it('leaves the write-downs of the register to the register', () => {
    const registered = new Map([['1229', { opening: 0, writtenDown: 6_000, reversed: 0, disposed: 0, closing: 6_000 }]])
    const year = [voucher(['7832', 10_000, 0], ['1229', 0, 10_000]), voucher(['7730', 6_000, 0], ['1229', 0, 6_000])]
    expect(beyond([row('1229', BOTH, -20_000, 0, 16_000)], year, { opening: 20_000 }, { registered })).toBeUndefined()
  })

  it('knows the accounts that can hold both by the register and by the name', () => {
    const rows = [row('1228', WRITE_DOWNS, 0, 0, 5_000), row('1229', DEPRECIATION, 0, 0, 10_000), row('1249', 'Ack av- o nedskrivningar bilar', 0, 0, 1_000)]
    expect([...depreciationAccountsOf(rows, new Set(['1229'])).shared]).toEqual(['1249'])
    expect([...depreciationAccountsOf(rows, new Set(['1228'])).shared]).toEqual(['1228', '1249'])
  })

  it('says what it made of each of them, when it had an amount to tell apart', () => {
    const rows = [row('1228', WRITE_DOWNS, -1_000, 0, 0), row('1229', BOTH, -20_000, 0, 12_000), row('1249', BOTH, 0, 0, 0)]
    const without = [rows[0], row('1229', BOTH, -5_000, 0, 2_000), rows[2]]
    const shared = new Set(['1229', '1249'])
    expect(sharedAccountWarnings(shared, rows, without, () => 'Inventarier').map(plain)).toEqual([
      'Anläggningsnoten för Inventarier: konto 1229 kan ha både avskrivningar och nedskrivningar. Av det som fanns där vid årets ingång räknar noten 15 000 kr som avskrivningar, efter anläggningsregistret, och 5 000 kr som nedskrivningar. Av det som bokförts där under året räknar den 2 000 kr som nedskrivningar. Stämmer det inte, rätta registret: en tillgång saknas där, eller så är redan avskrivet belopp fel. Har kontot bara avskrivningar, ge det ett namn utan ordet nedskrivningar.',
    ])
    expect(sharedAccountWarnings(shared, rows, without, () => undefined)).toEqual([])
  })
})

describe('withoutDepreciation', () => {
  const accounts = { own: new Set(['1219', '1239']), shared: new Set(['1229', '1228']) }
  const left = (...lines: Array<[string, number, number]>) =>
    withoutDepreciation({ id: 'v', reverses_id: null, lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })) }, accounts)
      .lines.filter((line) => line.account_number < '1300' && (line.debit || line.credit))
      .map((line) => [line.account_number, line.debit, line.credit])

  it.each<[string, Array<[string, number, number]>, Array<[string, number, number]>]>([
    ['an avskrivning', [['7832', 1_000, 0], ['1229', 0, 1_000]], []],
    ['its storno', [['1229', 1_000, 0], ['7832', 0, 1_000]], []],
    ['the avskrivningar of two posts', [['7831', 400, 0], ['7832', 600, 0], ['1229', 0, 600], ['1219', 0, 400]], []],
    ['one booked on the wrong account and moved', [['7832', 300, 0], ['7831', 0, 300], ['1219', 300, 0], ['1229', 0, 300]], []],
    ['an avskrivning and a nedskrivning', [['7832', 1_000, 0], ['7730', 500, 0], ['1229', 0, 1_500]], [['1229', 0, 500]]],
    ['the same on an account each', [['7832', 1_000, 0], ['7730', 500, 0], ['1228', 0, 500], ['1229', 0, 1_000]], [['1228', 0, 500]]],
    ['the last avskrivning of an asset and its sale', [['7832', 200, 0], ['1229', 0, 200], ['1229', 1_200, 0], ['1220', 0, 5_000], ['1930', 3_800, 0]], [['1229', 1_200, 0], ['1220', 0, 5_000]]],
    ['a nedskrivning', [['7730', 500, 0], ['1229', 0, 500]], [['1229', 0, 500]]],
  ])('%s', (_what, lines, expected) => {
    expect(left(...lines)).toEqual(expected)
  })
})

describe('writeDownsOutsideRegisterByPost', () => {
  const postOf = (account: string) => (account >= '1100' && account < '1200' ? 'ByggnaderMark' : account >= '1200' && account < '1300' ? 'Inventarier' : null)
  const registered = new Map([['1118', { opening: 100_000, writtenDown: 50_000, reversed: 20_000, disposed: 0, closing: 130_000 }]])

  it('sums what each post\'s write-down accounts hold beyond the register', () => {
    const byPost = writeDownsOutsideRegisterByPost(
      [
        row('1118', 'Ackumulerade nedskrivningar på byggnader', -100_000, 20_000, 61_000),
        row('1158', 'Ackumulerade nedskrivningar på markanläggningar', -4_000, 0, 5_000),
        row('1228', 'Ackumulerade nedskrivningar på inventarier', 0, 0, 7_000),
        row('1110', 'Byggnader', 1_000_000, 0, 0),
      ],
      registered,
      postOf,
    )
    expect(byPost.get('ByggnaderMark')).toEqual({ opening: 4_000, written: 16_000, released: 0, closing: 20_000, accounts: ['1118', '1158'] })
    expect(byPost.get('Inventarier')).toEqual({ opening: 0, written: 7_000, released: 0, closing: 7_000, accounts: ['1228'] })
  })

  it('is empty for a post the register explains in full', () => {
    const byPost = writeDownsOutsideRegisterByPost(
      [row('1118', 'Ackumulerade nedskrivningar på byggnader', -100_000, 20_000, 50_000)],
      registered,
      postOf,
    )
    expect(byPost.size).toBe(0)
  })

  it('nets a movement between two accounts of one post, which no single account explains', () => {
    // The register holds 20 000 on 1158; 6 000 of it was moved out by hand,
    // and 1118 holds 40 000 from before, 10 000 of it reversed by hand.
    const byPost = writeDownsOutsideRegisterByPost(
      [
        row('1118', 'Ackumulerade nedskrivningar på byggnader', -40_000, 10_000, 0),
        row('1158', 'Ackumulerade nedskrivningar på markanläggningar', -20_000, 6_000, 0),
      ],
      new Map([['1158', { opening: 20_000, writtenDown: 0, reversed: 0, disposed: 0, closing: 20_000 }]]),
      postOf,
    )
    // 1158 alone would not add up (the register holds more than the ledger).
    expect(byPost.get('ByggnaderMark')).toMatchObject({ opening: 40_000, written: 0, released: 16_000, closing: 24_000 })
  })

  it('leaves out a post whose sum does not add up as a write-down, for the ledger note and the tie-out', () => {
    const byPost = writeDownsOutsideRegisterByPost(
      [row('1118', 'Ackumulerade nedskrivningar på byggnader', -100_000, 20_000, 30_000)],
      registered,
      postOf,
    )
    expect(byPost.size).toBe(0)
  })

  it('keeps the accounts of a post whose remainders cancel, so the ledger note does not show the nedskrivning again', () => {
    // The register holds 50 000 on 1118; the ledger holds it on 1158.
    const rows = [
      row('1118', 'Ackumulerade nedskrivningar på byggnader', 0, 0, 0),
      row('1158', 'Ackumulerade nedskrivningar på markanläggningar', -50_000, 0, 0),
    ]
    const onOtherAccount = new Map([['1118', { opening: 50_000, writtenDown: 0, reversed: 0, disposed: 0, closing: 50_000 }]])
    const byPost = writeDownsOutsideRegisterByPost(rows, onOtherAccount, postOf)
    expect(byPost.get('ByggnaderMark')).toEqual({ opening: 0, written: 0, released: 0, closing: 0, accounts: ['1118', '1158'] })
    // The post's table shows the register's 50 000; without its accounts the
    // ledger note is empty.
    const inTable = new Set(byPost.get('ByggnaderMark')?.accounts)
    expect(buildTangibleImpairmentNote(rows.filter((r) => !inTable.has(r.account_number)), 3, onOtherAccount)).toBeNull()
  })

  it('takes the register\'s write-down off the post also when the trial balance no longer lists its account', () => {
    // 130 000 written down through the register on 1118 and moved by hand to
    // 1158; 1118 has nothing left and is not in the trial balance.
    const rows = [row('1158', 'Ackumulerade nedskrivningar på markanläggningar', -130_000, 0, 0)]
    const moved = new Map([['1118', { opening: 130_000, writtenDown: 0, reversed: 0, disposed: 0, closing: 130_000 }]])
    const byPost = writeDownsOutsideRegisterByPost(rows, moved, postOf)
    expect(byPost.get('ByggnaderMark')).toEqual({ opening: 0, written: 0, released: 0, closing: 0, accounts: ['1158', '1118'] })
  })

  it('reads an account that is in the trial balance by its name only: one the company named itself may hold avskrivningar too', () => {
    // 1238 holds the accumulated avskrivningar of an asset (60 000) and the
    // 30 000 the register wrote down on it. It is no write-down account by
    // name, so nothing on it is read as a nedskrivning beyond the register.
    const rows = [row('1238', 'Ackumulerade avskrivningar, lånade inventarier', -90_000, 0, 30_000)]
    const own = new Map([['1238', { opening: 0, writtenDown: 30_000, reversed: 0, disposed: 0, closing: 30_000 }]])
    expect(writeDownsOutsideRegisterByPost(rows, own, postOf).size).toBe(0)
  })

  it('says what the ledger note cannot tell apart, by the name of the account', () => {
    const rows = [row('1229', 'Ackumulerade av- och nedskrivningar på inventarier', -40_000, 0, 8_000), row('1118', 'Ackumulerade nedskrivningar på byggnader', -10_000, 0, 0)]
    expect(combinedAccountsInLedgerNoteWarnings(rows, new Map())).toEqual([expect.stringContaining('konto 1229 har enligt sitt namn både avskrivningar och nedskrivningar')])
  })

  it('tells when a post was both credited and debited beyond the register', () => {
    expect(hasBothWriteDownMovements({ written: 10_000, released: 10_000 })).toBe(true)
    expect(hasBothWriteDownMovements({ written: 10_000, released: 0 })).toBe(false)
    expect(hasBothWriteDownMovements({ written: 0, released: 10_000 })).toBe(false)
  })
})

describe('grossMovementsByPost', () => {
  const postOf = (account: string) => (account >= '1100' && account < '1200' ? 'ByggnaderMark' : account >= '1200' && account < '1300' ? 'Inventarier' : null)
  const none = { accumulated: new Set<string>(), writeDown: new Set<string>() }

  it('splits the year\'s movement of a post in anskaffningsvärden and accumulated avskrivningar, and leaves the write-down accounts out', () => {
    const rows = [
      row('1110', 'Byggnader', 1_000_000, 80_000, 30_000),
      row('1119', 'Ackumulerade avskrivningar på byggnader', -200_000, 5_000, 45_000),
      row('1118', 'Ackumulerade nedskrivningar på byggnader', -50_000, 0, 10_000),
      row('1930', 'Företagskonto', 100_000, 500, 0),
      row('2099', 'Årets resultat', 0, 0, 1),
    ]
    expect(grossMovementsByPost(rows, postOf, none)).toEqual(new Map([['ByggnaderMark', { cost: 50_000, depreciation: 40_000 }]]))
  })

  it('knows an accumulated account by the register when its name does not say so, and a write-down account the register wrote down on', () => {
    const rows = [
      row('1220', 'Inventarier', 60_000, 8_000, 0),
      row('1225', 'Värdeminskning inventarier', -12_000, 0, 15_000),
      row('1226', 'Värdejustering inventarier', 0, 0, 4_000),
    ]
    const register = { accumulated: new Set(['1225']), writeDown: new Set(['1226']) }
    expect(grossMovementsByPost(rows, postOf, register).get('Inventarier')).toEqual({ cost: 8_000, depreciation: 15_000 })
    // Without the register both are read as anskaffningsvärden: the names say nothing.
    expect(grossMovementsByPost(rows, postOf, none).get('Inventarier')).toEqual({ cost: -11_000, depreciation: 0 })
  })

  it('cannot tell avskrivningar from nedskrivningar on an account that holds both', () => {
    const shared = [row('1220', 'Inventarier', 60_000, 0, 0), row('1228', 'Ackumulerade nedskrivningar på inventarier', -30_000, 0, 12_000)]
    expect(grossMovementsByPost(shared, postOf, { accumulated: new Set(['1228']), writeDown: new Set() }).get('Inventarier')).toEqual({
      cost: 0,
      depreciation: null,
    })
    const combined = [row('1229', 'Ackumulerade av- och nedskrivningar på inventarier', -30_000, 0, 12_000)]
    expect(grossMovementsByPost(combined, postOf, none).get('Inventarier')).toEqual({ cost: 0, depreciation: null })
  })
})

describe('grossOpeningsByPost', () => {
  const postOf = (account: string) => (account >= '1100' && account < '1200' ? 'ByggnaderMark' : account >= '1200' && account < '1300' ? 'Inventarier' : null)
  const none = { accumulated: new Set<string>(), writeDown: new Set<string>() }

  it('splits a post\'s balances at the start of the year as grossMovementsByPost splits its movements, with the write-down accounts on their own', () => {
    const rows = [
      row('1110', 'Byggnader', 1_000_000, 80_000, 30_000),
      row('1119', 'Ackumulerade avskrivningar på byggnader', -200_000, 5_000, 45_000),
      row('1118', 'Ackumulerade nedskrivningar på byggnader', -50_000, 0, 10_000),
      row('1930', 'Företagskonto', 100_000, 500, 0),
    ]
    expect(grossOpeningsByPost(rows, postOf, none)).toEqual(
      new Map([['ByggnaderMark', { cost: 1_000_000, depreciation: 200_000, impairment: 50_000, contra: 250_000 }]]),
    )
  })

  it('reads the register\'s accounts as grossMovementsByPost does, and gives only the sum of an account that holds both', () => {
    const rows = [
      row('1220', 'Inventarier', 60_000, 8_000, 0),
      row('1225', 'Värdeminskning inventarier', -12_000, 0, 15_000),
      row('1226', 'Värdejustering inventarier', -4_000, 0, 0),
    ]
    expect(grossOpeningsByPost(rows, postOf, { accumulated: new Set(['1225']), writeDown: new Set(['1226']) }).get('Inventarier')).toEqual({
      cost: 60_000,
      depreciation: 12_000,
      impairment: 4_000,
      contra: 16_000,
    })
    const combined = [row('1220', 'Inventarier', 60_000, 0, 0), row('1229', 'Ackumulerade av- och nedskrivningar på inventarier', -30_000, 0, 12_000)]
    expect(grossOpeningsByPost(combined, postOf, none).get('Inventarier')).toEqual({ cost: 60_000, depreciation: null, impairment: null, contra: 30_000 })
  })
})

describe('withoutInternalMovements', () => {
  const outside = (written: number, released: number, accounts = ['1118', '1158']) =>
    new Map([['ByggnaderMark', { opening: 30_000, written, released, closing: 30_000 + written - released, accounts }]])
  const voucher = (id: string, lines: Array<[string, number, number]>, reverses_id: string | null = null): WriteDownVoucher => ({
    id,
    reverses_id,
    lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })),
  })

  it('takes out a movement between two write-down accounts of the post: neither a nedskrivning nor an återföring', () => {
    const result = withoutInternalMovements(outside(10_000, 10_000), [voucher('v1', [['1118', 10_000, 0], ['1158', 0, 10_000]])])
    expect(result.get('ByggnaderMark')).toMatchObject({ opening: 30_000, written: 0, released: 0, closing: 30_000 })
  })

  it('takes out a verifikat and its storno, both in the year', () => {
    const result = withoutInternalMovements(outside(5_000, 5_000), [
      voucher('v1', [['7720', 5_000, 0], ['1118', 0, 5_000]]),
      voucher('v2', [['1118', 5_000, 0], ['7720', 0, 5_000]], 'v1'),
    ])
    expect(result.get('ByggnaderMark')).toMatchObject({ written: 0, released: 0 })
  })

  it('keeps a nedskrivning and an återföring that are their own verifikat, whatever their amounts', () => {
    // 10 000 written down in June and 10 000 of an older one reversed in December.
    const result = withoutInternalMovements(outside(10_000, 10_000), [
      voucher('v1', [['7720', 10_000, 0], ['1118', 0, 10_000]]),
      voucher('v2', [['1158', 10_000, 0], ['7780', 0, 10_000]]),
    ])
    expect(result.get('ByggnaderMark')).toMatchObject({ written: 10_000, released: 10_000 })
  })

  it('takes out the moved part of a verifikat only, and never more than the accounts moved beyond the register', () => {
    // One verifikat writes 8 000 down on 1158 and moves 2 000 there from 1118.
    const mixed = withoutInternalMovements(outside(10_000, 2_000), [
      voucher('v1', [['1118', 2_000, 0], ['1158', 0, 10_000], ['7720', 8_000, 0]]),
    ])
    expect(mixed.get('ByggnaderMark')).toMatchObject({ written: 8_000, released: 0 })
    // A register write-down reversed by storno is in neither side beyond the register.
    const capped = withoutInternalMovements(outside(0, 3_000), [
      voucher('v1', [['7720', 5_000, 0], ['1118', 0, 5_000]]),
      voucher('v2', [['1118', 5_000, 0], ['7720', 0, 5_000]], 'v1'),
    ])
    expect(capped.get('ByggnaderMark')).toMatchObject({ written: 0, released: 3_000 })
  })

  it('keeps a nedskrivning and an återföring booked in one verifikat, each against the result', () => {
    // 10 000 written down on 1118 and 6 000 of an older one on 1158 reversed,
    // in the same verifikat. Nothing moved between the two accounts.
    const result = withoutInternalMovements(outside(10_000, 6_000), [
      voucher('v1', [['7720', 10_000, 0], ['1118', 0, 10_000], ['1158', 6_000, 0], ['7780', 0, 6_000]]),
    ])
    expect(result.get('ByggnaderMark')).toMatchObject({ written: 10_000, released: 6_000 })
  })

  it('does not read a year\'s ingående balans as a movement', () => {
    // An opening verifikat that debits one write-down account and credits
    // another (a balance carried in on the wrong side) nets nothing out of
    // the year's own nedskrivning and återföring.
    const opening: WriteDownVoucher = { ...voucher('ib', [['1118', 7_000, 0], ['1158', 0, 7_000]]), source_type: 'opening_balance' }
    const result = withoutInternalMovements(outside(7_000, 7_000), [
      opening,
      voucher('v1', [['7720', 7_000, 0], ['1118', 0, 7_000]]),
      voucher('v2', [['1158', 7_000, 0], ['7780', 0, 7_000]]),
    ])
    expect(result.get('ByggnaderMark')).toMatchObject({ written: 7_000, released: 7_000 })
  })

  it('takes out a replaced ingående balans and its storno', () => {
    const replaced: WriteDownVoucher = { ...voucher('ib-old', [['2091', 7_000, 0], ['1118', 0, 7_000]]), source_type: 'opening_balance' }
    const result = withoutInternalMovements(outside(7_000, 7_000), [
      replaced,
      voucher('v1', [['1118', 7_000, 0], ['2091', 0, 7_000]], 'ib-old'),
    ])
    expect(result.get('ByggnaderMark')).toMatchObject({ written: 0, released: 0 })
  })

  it('reads a storno whose original is not among the year\'s verifikat as it stands', () => {
    const result = withoutInternalMovements(outside(4_000, 5_000), [voucher('v2', [['1118', 5_000, 0], ['7720', 0, 5_000]], 'v-last-year')])
    expect(result.get('ByggnaderMark')).toMatchObject({ written: 4_000, released: 5_000 })
  })

  it('looks only at the post\'s own write-down accounts', () => {
    // A movement between write-down accounts of two posts is a decrease in
    // one and an increase in the other.
    const result = withoutInternalMovements(outside(0, 10_000, ['1118']), [voucher('v1', [['1118', 10_000, 0], ['1228', 0, 10_000]])])
    expect(result.get('ByggnaderMark')).toMatchObject({ written: 0, released: 10_000 })
  })
})

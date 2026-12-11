import { describe, it, expect, vi, beforeEach } from 'vitest'

// ============================================================
// Mock: sequential result queue (mirrors vat-declaration.test.ts)
// ============================================================

let resultIdx: number
let results: Array<{ data?: unknown; error?: unknown }>

function makeBuilder() {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'gte', 'lte', 'lt', 'or', 'not', 'order', 'range']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  b.single = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.then = (resolve: (v: unknown) => void) => resolve(results[resultIdx++] ?? { data: null, error: null })
  return b
}

// get_vat_ruta_source_lines pages, in call order, on a queue of their own so
// the `.from()` queue above keeps its order. Empty: the declaration counts
// none of the unattributed verifikat.
let rpcResults: Array<{ data?: unknown; error?: unknown }>

// journal_entry_eu_buyers reads (the buyer named on a verifikat no invoice
// explains), in call order, on a queue of their own like the RPCs. Empty: no
// buyer named anywhere.
let buyerResults: Array<{ data?: unknown; error?: unknown }>

// customer_merges reads (a named buyer merged into another card), likewise.
let mergeResults: Array<{ data?: unknown; error?: unknown }>

function makeSideBuilder(queue: () => Array<{ data?: unknown; error?: unknown }>) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'is', 'order', 'range']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  b.then = (resolve: (v: unknown) => void) => resolve(queue().shift() ?? { data: [], error: null })
  return b
}

// get_entries_with_account_lines (the period's verifikat on the PS accounts):
// 'missing' answers as a database without the function (PGRST202), so the
// generator reads the paged way and the queue above starts with that
// journal_entries page; 'queue' serves the same page through the function.
let entriesRpc: 'missing' | 'queue'

/** An entry fixture as get_entries_with_account_lines returns it. */
function asRpcRow(entry: { id: string; journal_entry_lines?: unknown[] | null }) {
  const { journal_entry_lines: lines, ...rest } = entry
  return {
    description: '',
    ...rest,
    lines: (lines ?? []).map((line, i) => ({ id: `${entry.id}-line-${i}`, ...(line as object) })),
  }
}

function makeClient() {
  return {
    from: vi.fn().mockImplementation((table: string) =>
      table === 'journal_entry_eu_buyers' ? makeSideBuilder(() => buyerResults)
        : table === 'customer_merges' ? makeSideBuilder(() => mergeResults)
          : makeBuilder()),
    rpc: vi.fn().mockImplementation(async (fn: string) => {
      if (fn === 'get_entries_with_account_lines') {
        if (entriesRpc === 'missing') {
          return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
        }
        const page = results[resultIdx++] ?? { data: [], error: null }
        const rows = (page.data ?? []) as Array<{ id: string; journal_entry_lines?: unknown[] | null }>
        return { data: page.error ? null : rows.map(asRpcRow), error: page.error ?? null }
      }
      return rpcResults.shift() ?? { data: [], error: null }
    }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

/** The get_vat_ruta_source_lines calls, in order (the declaration's drill-down). */
function sourceLineCalls(): unknown[][] {
  return (supabase.rpc as ReturnType<typeof vi.fn>).mock.calls.filter((c: unknown[]) => c[0] === 'get_vat_ruta_source_lines')
}

// The company's own momskoder on its accounts. Empty: the fixed BAS map
// (3308 → ruta 39, 3108 → ruta 35, 3107 → ruta 38) alone.
const dynamicAccounts = vi.hoisted(() => ({
  mappingByAccount: new Map<string, { box: string; side: 'credit' | 'debit' }>(),
  explicitAccounts: new Set<string>(),
}))
vi.mock('../vat-revenue-accounts', async (orig) => ({
  ...(await orig<typeof import('../vat-revenue-accounts')>()),
  fetchDynamicVatAccounts: vi.fn(async () => dynamicAccounts),
}))

// The momsdeklaration rutor the reconciliation compares against.
const declaredRutor = vi.hoisted(() => ({ ruta35: 0, ruta38: 0, ruta39: 0 }))
const calculateVatDeclarationMock = vi.hoisted(() => vi.fn())
vi.mock('../vat-declaration', async (orig) => ({
  ...(await orig<typeof import('../vat-declaration')>()),
  calculateVatDeclaration: calculateVatDeclarationMock,
}))

import {
  findEuSaleFindings,
  generatePeriodiskSammanstallning,
  normalizeVatNumber,
  reconcilePsAgainstVatDeclaration,
} from '../periodisk-sammanstallning'
import { calculatePeriodDates, formatPeriodLabel } from '../period-dates'
import { buildPeriodiskSammanstallningCsv, PsCsvBuildError } from '../periodisk-sammanstallning-csv'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const FILER = {
  vatNumber: 'SE556000016701',
  contactName: 'Test Person',
  contactPhone: '0123-45690',
  contactEmail: 'ps@example.com',
}

let supabase: ReturnType<typeof makeClient>

beforeEach(() => {
  vi.clearAllMocks()
  resultIdx = 0
  results = []
  rpcResults = []
  buyerResults = []
  mergeResults = []
  entriesRpc = 'missing'
  dynamicAccounts.mappingByAccount.clear()
  dynamicAccounts.explicitAccounts.clear()
  supabase = makeClient()
})

// ============================================================
// Pure helpers
// ============================================================

describe('calculatePeriodDates', () => {
  it('monthly January', () => {
    expect(calculatePeriodDates('monthly', 2025, 1)).toEqual({ start: '2025-01-01', end: '2025-01-31' })
  })
  it('monthly December', () => {
    expect(calculatePeriodDates('monthly', 2025, 12)).toEqual({ start: '2025-12-01', end: '2025-12-31' })
  })
  it('quarterly Q2', () => {
    expect(calculatePeriodDates('quarterly', 2025, 2)).toEqual({ start: '2025-04-01', end: '2025-06-30' })
  })
  it('quarterly Q4', () => {
    expect(calculatePeriodDates('quarterly', 2025, 4)).toEqual({ start: '2025-10-01', end: '2025-12-31' })
  })
})

describe('formatPeriodLabel', () => {
  it('monthly', () => expect(formatPeriodLabel('monthly', 2025, 5)).toBe('Maj 2025'))
  it('quarterly', () => expect(formatPeriodLabel('quarterly', 2025, 2)).toBe('Kvartal 2 2025'))
})

describe('normalizeVatNumber', () => {
  it('strips Swedish country prefix', () => {
    expect(normalizeVatNumber('SE556677889901')).toBe('556677889901')
  })
  it('strips whitespace and uppercases', () => {
    expect(normalizeVatNumber('  de 123456789  ')).toBe('123456789')
  })
  it('handles EL prefix', () => {
    expect(normalizeVatNumber('EL123456789')).toBe('123456789')
  })
  it('handles already-stripped numbers', () => {
    expect(normalizeVatNumber('556677889901')).toBe('556677889901')
  })
  it('handles null/empty', () => {
    expect(normalizeVatNumber(null)).toBe('')
    expect(normalizeVatNumber('')).toBe('')
  })
  it('leaves out hyphens, dots and spaces, as Skatteverket asks', () => {
    // "Du ska inte ta med eventuella bindestreck, punkter eller mellanslag."
    expect(normalizeVatNumber('BE 0123.456.749')).toBe('0123456749')
    expect(normalizeVatNumber('nl-123456782-b01')).toBe('123456782B01')
    expect(normalizeVatNumber('DE-')).toBe('')
  })
  it('reads a hyphen pasted as another dash, a minus sign or a soft hyphen as a hyphen, and a no-break space as a space', () => {
    expect(normalizeVatNumber('DE 262\u2013875\u2013793')).toBe('262875793')
    expect(normalizeVatNumber('DE\u2011262\u2212875\u00AD793')).toBe('262875793')
    expect(normalizeVatNumber('FI\u00A00140\u00A09350')).toBe('01409350')
  })

  it('leaves out the invisible characters a paste can carry', () => {
    expect(normalizeVatNumber('\u202ADE\u200B262875793\u202C')).toBe('262875793')
  })
})

// ============================================================
// Generator
// ============================================================

interface InvoiceFx {
  id: string
  customer: {
    id: string
    name: string
    country: string | null
    vat_number: string | null
    vat_number_validated?: boolean
    vat_number_validated_at?: string | null
  } | null
}

interface LineFx {
  account_number: string
  debit_amount: number
  credit_amount: number
}

// Recent validation so VIES_UNVALIDATED warnings don't fire by default.
const RECENT = new Date().toISOString()

// The generator fetches the period's entries with their PS-account lines
// embedded (journal_entries + journal_entry_lines!inner, one page here), then
// resolves each entry's invoice: the engine's own entries by source_id,
// everything else through getInvoiceReferencesForJournalEntries (invoices by
// journal_entry_id, then invoice_payments), and finally loads the invoices
// with their customer. Queue order per test:
//   1. journal_entries page (with embedded lines)
//   2. invoices by journal_entry_id   only when a non-engine entry exists
//   3. invoice_payments               only when a non-engine entry exists
//   4. invoices by id                 only when some invoice id resolved
function je(sourceId: string) {
  return `je-${sourceId}`
}

function entryEU(sourceId: string, lines: LineFx[] = []) {
  return {
    id: je(sourceId),
    entry_date: '2025-05-15',
    status: 'posted',
    source_type: 'invoice_created',
    source_id: sourceId,
    journal_entry_lines: lines,
  }
}

function entryCredit(sourceId: string, lines: LineFx[] = []) {
  return {
    id: je(sourceId),
    entry_date: '2025-05-20',
    status: 'posted',
    source_type: 'credit_note',
    source_id: sourceId,
    journal_entry_lines: lines,
  }
}

/** A verifikat that did not come from the invoice engine (SIE import, manual). */
function entryOther(id: string, sourceType: string, lines: LineFx[] = []) {
  return {
    id,
    entry_date: '2025-05-15',
    status: 'posted',
    source_type: sourceType,
    source_id: null as string | null,
    journal_entry_lines: lines,
  }
}

function lineEU(account: string, credit: number): LineFx {
  return { account_number: account, debit_amount: 0, credit_amount: credit }
}

function lineCredit(account: string, debit: number): LineFx {
  return { account_number: account, debit_amount: debit, credit_amount: 0 }
}

/** A get_vat_ruta_source_lines row: the declaration counts this verifikat. */
function sourceLine(entryId: string, lineId = `line-${entryId}`) {
  return { line_id: lineId, journal_entry_id: entryId, voucher_number: 1, voucher_series: 'A', entry_date: '2025-05-15' }
}

function invDE(id = 'inv-de', customer = 'cust-de', name = 'DE Customer', vat = 'DE123456789'): InvoiceFx {
  return {
    id,
    customer: {
      id: customer,
      name,
      country: 'DE',
      vat_number: vat,
      vat_number_validated: true,
      vat_number_validated_at: RECENT,
    },
  }
}

describe('generatePeriodiskSammanstallning', () => {
  it('empty period returns zero rows and zero warnings', async () => {
    // journal_entries: none match → every lookup is skipped.
    results = [{ data: [], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([])
    expect(report.totals.rowCount).toBe(0)
    expect(report.totals.grand).toBe(0)
    expect(report.period.label).toBe('Maj 2025')
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('single EU service sale → 1 row, type 3 only', async () => {
    results = [
      { data: [entryEU('inv-de', [lineEU('3308', 10000)])], error: null },
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({
      country: 'DE',
      vatNumber: '123456789',
      services: 10000,
      goods: 0,
      triangulation: 0,
    })
    expect(report.totals).toMatchObject({ services: 10000, goods: 0, triangulation: 0, grand: 10000, rowCount: 1 })
    expect(report.warnings).toEqual([])
    // Engine entries resolve by source_id: no invoice-link round trips.
    expect(supabase.from).toHaveBeenCalledTimes(2)
  })

  it('aggregates multiple invoices to same customer', async () => {
    results = [
      {
        data: [
          entryEU('inv1', [lineEU('3308', 4000)]),
          entryEU('inv2', [lineEU('3308', 3500)]),
          entryEU('inv3', [lineEU('3308', 2500)]),
        ],
        error: null,
      },
      {
        data: [
          { ...invDE('inv1') },
          { ...invDE('inv2') },
          { ...invDE('inv3') },
        ],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toHaveLength(1)
    expect(report.rows[0].services).toBe(10000)
  })

  it('one customer with both services and goods → 1 row with both filled', async () => {
    results = [
      {
        data: [
          entryEU('inv1', [lineEU('3308', 7000)]),
          entryEU('inv2', [lineEU('3108', 5000)]),
        ],
        error: null,
      },
      {
        data: [invDE('inv1'), invDE('inv2')],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ services: 7000, goods: 5000, triangulation: 0 })
  })

  it('credit invoice nets against original in same period', async () => {
    results = [
      {
        data: [
          entryEU('inv1', [lineEU('3308', 10000)]),
          entryCredit('cn1', [lineCredit('3308', 3000)]),
        ],
        error: null,
      },
      {
        data: [invDE('inv1'), invDE('cn1')],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toHaveLength(1)
    expect(report.rows[0].services).toBe(7000)
  })

  it('credit fully cancels → the buyer keeps its row, with 0 in the file', async () => {
    // Skatteverket, "Lämna periodisk sammanställning med filöverföring": "Om
    // det sammanlagda beloppet blir 0 kronor anger du 0."
    results = [
      {
        data: [
          entryEU('inv1', [lineEU('3308', 10000)]),
          entryCredit('cn1', [lineCredit('3308', 10000)]),
        ],
        error: null,
      },
      { data: [invDE('inv1'), invDE('cn1')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([
      expect.objectContaining({
        country: 'DE',
        vatNumber: '123456789',
        services: 0,
        goods: 0,
        triangulation: 0,
        booked: { services: true, goods: false, triangulation: false },
        customerId: 'cust-de',
      }),
    ])
    expect(report.warnings).toEqual([])
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n')[2]).toBe('DE123456789;;;0;')
  })

  it("a zero row adds its 0 to another card's row with the same VAT number", async () => {
    // Two customer cards for one buyer: goods sold and credited on one,
    // services invoiced on the other. "Varje VAT-nummer får bara förekomma en
    // gång": one line, with the goods that net to 0 as 0.
    results = [
      {
        data: [
          entryEU('inv-a', [lineEU('3108', 8000)]),
          entryCredit('cn-a', [lineCredit('3108', 8000)]),
          entryEU('inv-b', [lineEU('3308', 5000)]),
        ],
        error: null,
      },
      { data: [invDE('inv-a', 'cust-a'), invDE('cn-a', 'cust-a'), invDE('inv-b', 'cust-b')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([
      expect.objectContaining({
        vatNumber: '123456789',
        goods: 0,
        services: 5000,
        customers: [{ id: 'cust-a', name: 'DE Customer' }, { id: 'cust-b', name: 'DE Customer' }],
      }),
    ])
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n').filter((line) => line.startsWith('DE123456789'))).toEqual(['DE123456789;0;;5000;'])
  })

  it("a card whose only sale its own storno takes out is not one of the row's customers", async () => {
    // The makulerad sale is no sale: the row is the other card's, and no
    // ZERO_NET_EXCLUDED either, since the VAT number has its row.
    results = [
      {
        data: [
          { ...entryEU('inv-a', [lineEU('3308', 8000)]), status: 'reversed' },
          { ...entryOther('je-storno', 'storno', [lineCredit('3308', 8000)]), source_id: 'inv-a', reverses_id: je('inv-a'), correction_of_id: null },
          entryEU('inv-b', [lineEU('3308', 5000)]),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id: the storno
      { data: [], error: null }, // invoice_payments: the storno
      { data: [invDE('inv-a', 'cust-a', 'Card A'), invDE('inv-b', 'cust-b', 'Card B')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toEqual([
      expect.objectContaining({ services: 5000, customerId: 'cust-b', customers: [{ id: 'cust-b', name: 'Card B' }] }),
    ])
  })

  it('a VAT number whose every sale on two cards is makulerad has no row, and the warning names both cards', async () => {
    const storno = (id: string, invoiceId: string, amount: number) => ({
      ...entryOther(id, 'storno', [lineCredit('3308', amount)]),
      source_id: invoiceId,
      reverses_id: je(invoiceId),
      correction_of_id: null,
    })
    results = [
      {
        data: [
          { ...entryEU('inv-a', [lineEU('3308', 8000)]), status: 'reversed' },
          storno('je-storno-a', 'inv-a', 8000),
          { ...entryEU('inv-b', [lineEU('3308', 5000)]), status: 'reversed' },
          storno('je-storno-b', 'inv-b', 5000),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id: the stornos
      { data: [], error: null }, // invoice_payments: the stornos
      { data: [invDE('inv-a', 'cust-a', 'Card A'), invDE('inv-b', 'cust-b', 'Card B')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([
      expect.objectContaining({ code: 'ZERO_NET_EXCLUDED', level: 'warning', customerId: 'cust-a' }),
    ])
    expect(report.warnings[0].message).toMatch(/^Kunderna "Card A" och "Card B" nettar till 0 kr/)
  })

  it('two customer cards with one VAT number are one line, each column the sum of both cards', async () => {
    // Skatteverket, "Periodisk sammanställning för varor och tjänster": "Varje
    // VAT-nummer får bara förekomma en gång i den periodiska
    // sammanställningen. Du ska för varje köpare ange det sammanlagda värdet
    // av varuleveranser, det sammanlagda värdet av trepartshandel och det
    // sammanlagda värdet av tjänster." The second card holds the number as
    // typed, with spaces; the file writes both as DE123456789. The combined
    // value is rounded once: each card alone would round to 4001 and 6000.
    results = [
      {
        data: [
          entryEU('inv-a', [lineEU('3308', 4000.5)]),
          entryEU('inv-b', [lineEU('3308', 5999.5)]),
          entryEU('inv-c', [lineEU('3108', 2500)]),
        ],
        error: null,
      },
      {
        data: [
          invDE('inv-a', 'cust-a', 'Beispiel GmbH'),
          invDE('inv-b', 'cust-b', 'Beispiel GmbH Berlin', 'de 123 456 789'),
          invDE('inv-c', 'cust-b', 'Beispiel GmbH Berlin', 'de 123 456 789'),
        ],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n').filter((line) => line.startsWith('DE'))).toEqual(['DE123456789;2500;;10000;'])
    expect(report.rows).toEqual([
      expect.objectContaining({
        country: 'DE',
        vatNumber: '123456789',
        services: 10000,
        goods: 2500,
        triangulation: 0,
        customerId: 'cust-a',
        customers: [{ id: 'cust-a', name: 'Beispiel GmbH' }, { id: 'cust-b', name: 'Beispiel GmbH Berlin' }],
      }),
    ])
    expect(report.totals).toMatchObject({ services: 10000, goods: 2500, grand: 12500, rowCount: 1 })
    expect(report.warnings).toEqual([])
  })

  it('rounds the combined value by its öre, not by its binary sum', async () => {
    // 15 319,77 + 11 564,97 + 256,76 = 27 141,50 kr, 27 142 in whole kronor;
    // summed as binary floats it is 27 141,499999999996.
    results = [
      {
        data: [
          entryEU('inv1', [lineEU('3308', 15319.77)]),
          entryEU('inv2', [lineEU('3308', 11564.97)]),
          entryEU('inv3', [lineEU('3308', 256.76)]),
        ],
        error: null,
      },
      { data: [invDE('inv1'), invDE('inv2'), invDE('inv3')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([expect.objectContaining({ services: 27142 })])
  })

  it('two cards whose numbers the file writes alike are one line, a stray semicolon included', async () => {
    results = [
      { data: [entryEU('inv-a', [lineEU('3308', 1000)]), entryEU('inv-b', [lineEU('3308', 2000)])], error: null },
      { data: [invDE('inv-a', 'cust-a', 'Card A'), invDE('inv-b', 'cust-b', 'Card B', 'DE123456789;')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n').filter((line) => line.startsWith('DE'))).toEqual(['DE123456789;;;3000;'])
  })

  it('writes a buyer VAT number typed with hyphens, dots or spaces without them, and cards that differ only by them are one line', async () => {
    // Skatteverket, "Periodisk sammanställning för varor och tjänster":
    // "Köparens VAT-nummer består av landskoden med två bokstäver, följd av
    // upp till tolv tecken. Giltiga tecken är siffrorna 0-9 och bokstäverna
    // A-Z. Du ska inte ta med eventuella bindestreck, punkter eller
    // mellanslag." As typed, the e-tjänst marks the row "Felaktigt
    // VAT-nummer", and refuses the whole file past 14 characters.
    const card = (invoiceId: string, customerId: string, country: string, vat: string): InvoiceFx => ({
      id: invoiceId,
      customer: { id: customerId, name: customerId, country, vat_number: vat, vat_number_validated: true, vat_number_validated_at: RECENT },
    })
    results = [
      {
        data: [
          entryEU('inv-be', [lineEU('3308', 2000)]),
          entryEU('inv-nl', [lineEU('3308', 3000)]),
          entryEU('inv-de-a', [lineEU('3108', 1000)]),
          entryEU('inv-de-b', [lineEU('3108', 500)]),
        ],
        error: null,
      },
      {
        data: [
          card('inv-be', 'cust-be', 'BE', 'BE 0123.456.749'),
          card('inv-nl', 'cust-nl', 'NL', 'NL-123456782-B01'),
          card('inv-de-a', 'cust-de-a', 'DE', 'DE262875793'),
          card('inv-de-b', 'cust-de-b', 'DE', 'de-262.875.793'),
        ],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n').slice(2, -1)).toEqual([
      'BE0123456749;;;2000;',
      'DE262875793;1500;;;',
      'NL123456782B01;;;3000;',
    ])
    expect(report.rows.map((row) => [row.country, row.vatNumber])).toEqual([
      ['BE', '0123456749'],
      ['DE', '262875793'],
      ['NL', '123456782B01'],
    ])
    expect(report.warnings).toEqual([])
  })

  it('a hyphen pasted as a dash never reaches the Latin-1 file as a control byte', async () => {
    results = [
      { data: [entryEU('inv-a', [lineEU('3308', 1000)])], error: null },
      { data: [invDE('inv-a', 'cust-a', 'Card A', 'DE 262\u2013875\u2013793')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n')[2]).toBe('DE262875793;;;1000;')
  })

  it('cards without a VAT number keep a row each: there is no number to sum them under', async () => {
    const noVat = (invoiceId: string, customerId: string): InvoiceFx => ({
      id: invoiceId,
      customer: { id: customerId, name: `No VAT ${customerId}`, country: 'DE', vat_number: null, vat_number_validated: false, vat_number_validated_at: null },
    })
    results = [
      { data: [entryEU('inv-a', [lineEU('3308', 1000)]), entryEU('inv-b', [lineEU('3308', 2000)])], error: null },
      { data: [noVat('inv-a', 'cust-a'), noVat('inv-b', 'cust-b')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows.map((row) => [row.customerId, row.services, row.hasBlockingIssue])).toEqual([
      ['cust-a', 1000, true],
      ['cust-b', 2000, true],
    ])
    expect(report.warnings.filter((w) => w.code === 'MISSING_VAT_NUMBER').map((w) => w.customerId)).toEqual(['cust-a', 'cust-b'])
  })

  it('goods sold and credited in a quarter are still goods sold: the quarterly file would carry their 0', async () => {
    results = [
      {
        data: [entryEU('inv-goods', [lineEU('3108', 8000)]), entryCredit('cn-goods', [lineCredit('3108', 8000)])],
        error: null,
      },
      { data: [invDE('inv-goods'), invDE('cn-goods')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)

    expect(report.rows).toEqual([
      expect.objectContaining({ goods: 0, booked: { services: false, goods: true, triangulation: false } }),
    ])
    expect(report.warnings.map((w) => w.code)).toEqual(['GOODS_SOLD_WITH_QUARTERLY_PERIOD'])
  })

  it('customer missing country → MISSING_COUNTRY error and row blocked', async () => {
    results = [
      { data: [entryEU('inv1', [lineEU('3308', 5000)])], error: null },
      {
        data: [{
          id: 'inv1',
          customer: { id: 'c1', name: 'No Country', country: null, vat_number: 'DE123', vat_number_validated: true, vat_number_validated_at: RECENT },
        }],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.some(w => w.code === 'MISSING_COUNTRY' && w.level === 'error')).toBe(true)
    expect(report.rows[0]?.hasBlockingIssue).toBe(true)
  })

  it('customer missing vat_number → MISSING_VAT_NUMBER error', async () => {
    results = [
      { data: [entryEU('inv1', [lineEU('3308', 5000)])], error: null },
      {
        data: [{
          id: 'inv1',
          customer: { id: 'c1', name: 'No VAT', country: 'DE', vat_number: null, vat_number_validated: false, vat_number_validated_at: null },
        }],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.some(w => w.code === 'MISSING_VAT_NUMBER' && w.level === 'error')).toBe(true)
    expect(report.rows[0]?.hasBlockingIssue).toBe(true)
  })

  it('VAT prefix mismatch surfaces COUNTRY_PREFIX_MISMATCH warning, and the file carries the number as registered', async () => {
    results = [
      { data: [entryEU('inv1', [lineEU('3308', 5000)])], error: null },
      {
        data: [{
          id: 'inv1',
          customer: { id: 'c1', name: 'Mixed', country: 'DE', vat_number: 'FR12345678901', vat_number_validated: true, vat_number_validated_at: RECENT },
        }],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([expect.objectContaining({ code: 'COUNTRY_PREFIX_MISMATCH', level: 'warning' })])
    // Not "DE12345678901", which nobody typed.
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n')[2]).toBe('FR12345678901;;;5000;')
  })

  it('checks the prefix the separators hid against the country, as the file reads the number', async () => {
    // Read as filed, "F.R.12345678901" is FR12345678901: a French number on
    // a German card, so the FR prefix is named.
    results = [
      { data: [entryEU('inv1', [lineEU('3308', 5000)])], error: null },
      {
        data: [{
          id: 'inv1',
          customer: { id: 'c1', name: 'Mixed', country: 'DE', vat_number: 'F.R.12345678901', vat_number_validated: true, vat_number_validated_at: RECENT },
        }],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows.map((row) => [row.country, row.vatNumber])).toEqual([['FR', '12345678901']])
    expect(report.warnings).toEqual([
      expect.objectContaining({ code: 'COUNTRY_PREFIX_MISMATCH', level: 'warning' }),
    ])
    expect(report.warnings[0].message).toContain('prefix FR')
  })

  it('non-EU country on EU account → NON_EU_COUNTRY_ON_EU_ACCOUNT and excluded from CSV', async () => {
    results = [
      { data: [entryEU('inv1', [lineEU('3308', 5000)])], error: null },
      {
        data: [{
          id: 'inv1',
          customer: { id: 'c1', name: 'US Co', country: 'US', vat_number: 'US123', vat_number_validated: true, vat_number_validated_at: RECENT },
        }],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.some(w => w.code === 'NON_EU_COUNTRY_ON_EU_ACCOUNT')).toBe(true)
    expect(report.rows[0].hasBlockingIssue).toBe(true)
  })

  it('Greek customer → country code emitted as EL', async () => {
    results = [
      { data: [entryEU('inv1', [lineEU('3308', 4200)])], error: null },
      {
        data: [{
          id: 'inv1',
          customer: { id: 'c1', name: 'Hellas', country: 'GR', vat_number: 'EL123456', vat_number_validated: true, vat_number_validated_at: RECENT },
        }],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows[0].country).toBe('EL')
  })

  it('goods sold in quarterly period → GOODS_SOLD_WITH_QUARTERLY_PERIOD warning', async () => {
    results = [
      { data: [entryEU('inv1', [lineEU('3108', 9000)])], error: null },
      { data: [{ ...invDE('inv1') }], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)

    expect(report.warnings.some(w => w.code === 'GOODS_SOLD_WITH_QUARTERLY_PERIOD')).toBe(true)
  })

  it('cites SFL 35 kap. 3 §, the section that sets a month for goods, in the error and in the settings help', async () => {
    // Skatteförfarandelagen (2011:1244) 35 kap. 3 §: "En periodisk
    // sammanställning ska lämnas för varje 1. kalendermånad för uppgifter om
    // varor som avses i 2 § första stycket 1, eller 2. kalenderkvartal för
    // uppgifter om tjänster [...]". 2 § says what is reported, not when.
    results = [
      { data: [entryEU('inv1', [lineEU('3108', 9000)])], error: null },
      { data: [invDE('inv1')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)

    const goods = report.warnings.find((w) => w.code === 'GOODS_SOLD_WITH_QUARTERLY_PERIOD')
    expect(goods?.message).toContain('månadsvis (35 kap. 3 § SFL)')
    expect(sv.settings_tax_form.periodisk_help).toContain('månadsvis (35 kap. 3 § SFL)')
    expect(en.settings_tax_form.periodisk_help).toContain('monthly (35 ch. 3 § SFL)')
  })

  it('sorts rows by country then vat_number', async () => {
    results = [
      {
        data: [
          entryEU('inv-fr', [lineEU('3308', 1000)]),
          entryEU('inv-de', [lineEU('3308', 2000)]),
          entryEU('inv-at', [lineEU('3308', 3000)]),
        ],
        error: null,
      },
      {
        data: [
          { id: 'inv-fr', customer: { id: 'fr', name: 'FR', country: 'FR', vat_number: 'FR999', vat_number_validated: true, vat_number_validated_at: RECENT } },
          { id: 'inv-de', customer: { id: 'de', name: 'DE', country: 'DE', vat_number: 'DE888', vat_number_validated: true, vat_number_validated_at: RECENT } },
          { id: 'inv-at', customer: { id: 'at', name: 'AT', country: 'AT', vat_number: 'ATU111', vat_number_validated: true, vat_number_validated_at: RECENT } },
        ],
        error: null,
      },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows.map(r => r.country)).toEqual(['AT', 'DE', 'FR'])
  })

  it('an engine entry whose invoice is gone → CUSTOMER_NOT_FOUND error (a data defect, never silence)', async () => {
    results = [
      { data: [entryEU('inv-gone', [lineEU('3308', 5000)])], error: null },
      { data: [], error: null }, // invoices by id: nothing
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.some(w => w.code === 'CUSTOMER_NOT_FOUND' && w.level === 'error')).toBe(true)
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0].hasBlockingIssue).toBe(true)
  })

  it('rejects yearly period type', async () => {
    await expect(
      generatePeriodiskSammanstallning(supabase, 'c1', 'yearly' as 'monthly', 2025, 1),
    ).rejects.toThrow()
  })
})

// ============================================================
// Invoice links beyond the engine's own source columns (#2298)
// ============================================================

describe('invoice links beyond the engine source columns (#2298)', () => {
  it('files a SIE-imported sale matched to its invoice through invoice_payments', async () => {
    // The reported case: the importer wrote debit 1930 / credit 3308 with
    // source_type 'import', the user created the invoice in Accounted and
    // matched it to the imported verifikat (link_invoice_to_voucher). The link
    // lives on invoice_payments only; the entry keeps its source columns.
    results = [
      { data: [entryOther('je-imp', 'import', [lineEU('3308', 12000)])], error: null },
      { data: [], error: null }, // invoices by journal_entry_id: none
      { data: [{ id: 'pay-1', invoice_id: 'inv-de', journal_entry_id: 'je-imp' }], error: null },
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ country: 'DE', vatNumber: '123456789', services: 12000 })
    expect(report.totals.services).toBe(12000)
  })

  it('files a manual verifikat the invoice register points at through invoices.journal_entry_id', async () => {
    results = [
      { data: [entryOther('je-man', 'manual', [lineEU('3308', 8000)])], error: null },
      { data: [{ id: 'inv-de', journal_entry_id: 'je-man' }], error: null },
      { data: [], error: null }, // invoice_payments: none
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ country: 'DE', services: 8000 })
  })

  it('files a kontantmetod inbetalning (invoice_cash_payment) by its source_id', async () => {
    // Cash-method companies book revenue at payment, so this is the only
    // entry that ever carries their 3308 postings.
    const entry = { ...entryOther('je-cash', 'invoice_cash_payment', [lineEU('3308', 6000)]), source_id: 'inv-de' }
    results = [
      { data: [entry], error: null },
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows[0]).toMatchObject({ country: 'DE', services: 6000 })
    expect(supabase.from).toHaveBeenCalledTimes(2)
  })

  it('reports an imported 3308 posting no invoice points at as an UNATTRIBUTED_EU_SALE warning, without an invoice lookup', async () => {
    results = [
      { data: [entryOther('je-loose', 'import', [lineEU('3308', 9000)])], error: null },
      { data: [], error: null }, // invoices by journal_entry_id: none
      { data: [], error: null }, // invoice_payments: none
    ]
    rpcResults = [{ data: [sourceLine('je-loose')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([
      expect.objectContaining({ level: 'warning', code: 'UNATTRIBUTED_EU_SALE', journalEntryId: 'je-loose', amount: 9000 }),
    ])
    // No invoice ids resolved → the invoices-by-id lookup is skipped; the
    // verifikat is asked for a named buyer instead.
    expect(supabase.from).toHaveBeenCalledTimes(4)
  })

  it('aggregates an engine invoice and a linked import to the same customer into one row', async () => {
    results = [
      {
        data: [
          entryEU('inv-a', [lineEU('3308', 4000)]),
          entryOther('je-imp', 'import', [lineEU('3308', 6000)]),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [{ id: 'pay-1', invoice_id: 'inv-b', journal_entry_id: 'je-imp' }], error: null },
      { data: [invDE('inv-a'), invDE('inv-b')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toHaveLength(1)
    expect(report.rows[0].services).toBe(10000)
    expect(report.warnings).toEqual([])
  })

  it('does not double count an entry the engine tagged AND a payment row points at', async () => {
    // invoice_cash_payment entries carry source_id = invoice AND an
    // invoice_payments row: one posting, one attribution.
    const entry = { ...entryOther('je-cash', 'invoice_cash_payment', [lineEU('3308', 6000)]), source_id: 'inv-de' }
    results = [
      { data: [entry, entryOther('je-imp', 'import', [lineEU('3308', 1000)])], error: null },
      { data: [], error: null },
      { data: [
        { id: 'pay-1', invoice_id: 'inv-de', journal_entry_id: 'je-cash' },
        { id: 'pay-2', invoice_id: 'inv-de', journal_entry_id: 'je-imp' },
      ], error: null },
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toHaveLength(1)
    expect(report.rows[0].services).toBe(7000)
  })
})

// ============================================================
// Reconciliation
// ============================================================

describe('reconcilePsAgainstVatDeclaration', () => {
  beforeEach(() => {
    Object.assign(declaredRutor, { ruta35: 0, ruta38: 0, ruta39: 0 })
    calculateVatDeclarationMock.mockImplementation(async () => ({ rutor: { ...declaredRutor } }))
  })

  it('reconciles a quarterly list against the rutor of the same dates, whatever the momsperiod (crm#1336)', async () => {
    // A manual EU service sale no invoice names a buyer for: the list is empty, ruta 39 is not.
    const manual = { ...entryOther('je-manual', 'manual', [lineEU('3308', 4431.88)]), voucher_series: 'A', voucher_number: 66 }
    results = [
      { data: [manual], error: null },
      { data: [], error: null }, // invoices by journal_entry_id: none
      { data: [], error: null }, // invoice_payments: none
    ]
    rpcResults = [{ data: [sourceLine('je-manual')], error: null }]
    declaredRutor.ruta39 = 4432

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)
    const reconciled = await reconcilePsAgainstVatDeclaration(supabase, 'c1', report)

    expect(calculateVatDeclarationMock).toHaveBeenCalledWith(supabase, 'c1', 'quarterly', 2025, 2)
    expect(reconciled.reconciliation).toMatchObject({ ruta39: 4432, matches: false })
    expect(reconciled.warnings.find((w) => w.code === 'UNATTRIBUTED_EU_SALE')).toMatchObject({
      voucher: 'A66',
      ruta: '39',
      resolveWith: 'set_eu_sale_buyer',
      journalEntryId: 'je-manual',
    })
    const difference = reconciled.warnings.find((w) => w.code === 'RUTA_DIFFERENCE')
    expect(difference).toMatchObject({ level: 'warning', ruta: '39', amount: 4432 })
    expect(difference?.message).toContain('ruta 39')
    expect(difference?.message).toContain('A66')
    // A warning, never a new refusal: no error-level finding is added.
    expect(reconciled.warnings.filter((w) => w.level === 'error')).toEqual([])
  })

  it('matches without a difference warning when the listed buyers carry the whole ruta', async () => {
    results = [
      { data: [entryEU('inv-de', [lineEU('3308', 15000)])], error: null },
      { data: [invDE()], error: null },
    ]
    declaredRutor.ruta39 = 15000

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)
    const reconciled = await reconcilePsAgainstVatDeclaration(supabase, 'c1', report)

    expect(reconciled.reconciliation).toMatchObject({ ruta39: 15000, ruta35: 0, ruta38: 0, matches: true })
    expect(reconciled.warnings.map((w) => w.code)).not.toContain('RUTA_DIFFERENCE')
  })

  it('names no verifikat when the difference has another cause', async () => {
    results = [
      { data: [entryEU('inv-de', [lineEU('3108', 10000)])], error: null },
      { data: [invDE()], error: null },
    ]
    declaredRutor.ruta35 = 12000

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)
    const reconciled = await reconcilePsAgainstVatDeclaration(supabase, 'c1', report)

    const difference = reconciled.warnings.find((w) => w.code === 'RUTA_DIFFERENCE')
    expect(difference).toMatchObject({ ruta: '35', amount: 2000 })
    expect(difference?.message).toContain('Kontrollera bokföringen')
  })
})

describe('legacy country names on customers (#2028)', () => {
  it('reads a stored country name as its ISO code: no false warnings, correct CSV country', async () => {
    const legacy = invDE()
    legacy.customer!.country = 'Germany'
    results = [
      { data: [entryEU('inv-de', [lineEU('3308', 15000)])], error: null },
      { data: [legacy], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ country: 'DE', vatNumber: '123456789', services: 15000 })
  })

  it('still names an unmapped country in the warning', async () => {
    const legacy = invDE()
    legacy.customer!.country = 'Atlantis'
    results = [
      { data: [entryEU('inv-de', [lineEU('3308', 15000)])], error: null },
      { data: [legacy], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.map((w) => w.code)).toContain('NON_EU_COUNTRY_ON_EU_ACCOUNT')
    expect(report.warnings.find((w) => w.code === 'NON_EU_COUNTRY_ON_EU_ACCOUNT')?.message).toContain('ATLANTIS')
  })
})

// ============================================================
// One verifikat settling several invoices (#2298 review)
// ============================================================

describe('one verifikat settling several invoices (#2298 review)', () => {
  function invFR(id: string): InvoiceFx {
    return {
      id,
      customer: {
        id: 'cust-fr',
        name: 'FR Customer',
        country: 'FR',
        vat_number: 'FR999',
        vat_number_validated: true,
        vat_number_validated_at: RECENT,
      },
    }
  }

  /** An imported deposit (two PS lines) that a payment row links to two invoices. */
  function settlement(lines: LineFx[]) {
    return {
      ...entryOther('je-imp', 'import', lines),
      voucher_series: 'A',
      voucher_number: 7,
    }
  }
  const twoPayments = [
    { id: 'pay-1', invoice_id: 'inv-a', journal_entry_id: 'je-imp' },
    { id: 'pay-2', invoice_id: 'inv-b', journal_entry_id: 'je-imp' },
  ]

  it('same customer on every linked invoice: filed once, in full', async () => {
    results = [
      { data: [settlement([lineEU('3308', 10000)])], error: null },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: twoPayments, error: null },
      { data: [invDE('inv-a'), invDE('inv-b')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ country: 'DE', vatNumber: '123456789', services: 10000 })
  })

  it('different customers on the linked invoices: blocking MIXED_CUSTOMER_SETTLEMENT, amount left out', async () => {
    results = [
      { data: [settlement([lineEU('3308', 6000), lineEU('3108', 4000)])], error: null },
      { data: [], error: null },
      { data: twoPayments, error: null },
      { data: [invDE('inv-a'), invFR('inv-b')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.totals.grand).toBe(0)
    // Once per verifikat even though it carries two PS lines; blocking, so
    // the CSV route refuses the file (it keys on level === 'error').
    expect(report.warnings).toHaveLength(1)
    expect(report.warnings[0]).toMatchObject({
      level: 'error',
      code: 'MIXED_CUSTOMER_SETTLEMENT',
      journalEntryId: 'je-imp',
      amount: 10000,
    })
    expect(report.warnings[0].message).toContain('A7')
    expect(report.warnings[0].message).toContain('2 olika kunder')
  })

  it('two customer rows with the same VAT number still count as different customers', async () => {
    results = [
      { data: [settlement([lineEU('3308', 10000)])], error: null },
      { data: [], error: null },
      { data: twoPayments, error: null },
      { data: [invDE('inv-a', 'cust-de'), invDE('inv-b', 'cust-de-duplicate')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings.map((w) => w.code)).toEqual(['MIXED_CUSTOMER_SETTLEMENT'])
  })

  it('an engine entry is never a settlement: source_id names exactly one invoice', async () => {
    // Even if a payment row also points at it (invoice_cash_payment does),
    // the engine's own source_id wins and no settlement check runs.
    const entry = { ...entryOther('je-cash', 'invoice_cash_payment', [lineEU('3308', 5000)]), source_id: 'inv-a' }
    results = [
      { data: [entry], error: null },
      { data: [invDE('inv-a')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows[0]).toMatchObject({ services: 5000 })
  })
})

// ============================================================
// Storno and rättelse chains (#2351)
// ============================================================

describe('storno and rättelse chains (#2351)', () => {
  /**
   * What reverseEntry() / correctEntry() write for the storno: source_type
   * 'storno' and reverses_id. reverseEntry() also copies the original's
   * source_id; correctEntry() copies nothing. The resolver follows the link
   * column either way, so the fixtures leave source_id null unless a test
   * says otherwise.
   */
  function entryStorno(id: string, reversesId: string, lines: LineFx[], extra: Record<string, unknown> = {}) {
    return {
      id,
      entry_date: '2025-05-25',
      status: 'posted',
      source_type: 'storno',
      source_id: null as string | null,
      reverses_id: reversesId,
      correction_of_id: null,
      journal_entry_lines: lines,
      ...extra,
    }
  }

  /** The correction correctEntry() writes: source_type 'correction', correction_of_id. */
  function entryCorrection(id: string, correctionOfId: string, lines: LineFx[]) {
    return {
      id,
      entry_date: '2025-05-25',
      status: 'posted',
      source_type: 'correction',
      source_id: null as string | null,
      reverses_id: null,
      correction_of_id: correctionOfId,
      journal_entry_lines: lines,
    }
  }

  /** Table of every `.from()` call, in order: pins which lookups ran. */
  const fromTables = () => (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[0])

  it('a reversed EU invoice voucher and its storno in the same period net to ZERO_NET_EXCLUDED', async () => {
    // The reported case: the registration voucher was stornoed with
    // reverseEntry(). status 'reversed' keeps the original in the fetch; the
    // storno (source_id copied, reverses_id set) must be filed under the same
    // invoice or the makulerad sale is over-reported while ruta 39 nets it.
    results = [
      {
        data: [
          { ...entryEU('inv-de', [lineEU('3308', 10000)]), status: 'reversed' },
          entryStorno('je-storno', je('inv-de'), [lineCredit('3308', 10000)], { source_id: 'inv-de' }),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id: the storno
      { data: [], error: null }, // invoice_payments: the storno
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.totals.grand).toBe(0)
    expect(report.warnings.map((w) => w.code)).toEqual(['ZERO_NET_EXCLUDED'])
    expect(report.warnings[0].message).toContain('makulering')
    // The original is in the batch: no parent fetch.
    expect(fromTables()).toEqual(['journal_entries', 'invoices', 'invoice_payments', 'invoices'])
  })

  it('a rättelse chain (original, storno, correction) is filed once, at the corrected amount', async () => {
    // correctEntry() copies no source_id onto either new entry: only the
    // link columns tie them to the invoice.
    results = [
      {
        data: [
          { ...entryEU('inv-de', [lineEU('3308', 10000)]), status: 'reversed' },
          entryStorno('je-storno', je('inv-de'), [lineCredit('3308', 10000)]),
          entryCorrection('je-correction', je('inv-de'), [lineEU('3308', 12000)]),
        ],
        error: null,
      },
      { data: [], error: null },
      { data: [], error: null },
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ country: 'DE', vatNumber: '123456789', services: 12000 })
  })

  it('a storno booked in a later period is filed under the original\'s customer, like a later credit note', async () => {
    // June holds only the storno; the May original is loaded by id so the
    // PS for June nets the same way ruta 39 does for June.
    results = [
      {
        data: [
          entryStorno('je-storno', 'je-may', [lineCredit('3308', 10000)], { entry_date: '2025-06-03' }),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [{ id: 'je-may', source_type: 'invoice_created', source_id: 'inv-de', reverses_id: null, correction_of_id: null }],
        error: null,
      }, // journal_entries by id: the May original
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.warnings).toEqual([])
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ country: 'DE', vatNumber: '123456789', services: -10000 })
    expect(fromTables()).toEqual(['journal_entries', 'invoices', 'invoice_payments', 'journal_entries', 'invoices'])
  })

  it("a storno and rättelse in a later period that net to 0 are no sale: no row, nothing to file", async () => {
    // The May sale's month is locked, so correctEntry() books both the
    // storno and the rättelse in June; only the counter-account changed.
    // June has no sale and no kreditfaktura for the buyer, so the 0 that
    // "Om det sammanlagda beloppet blir 0 kronor anger du 0" asks for is
    // not owed: the pair shares one chain, back to the May original.
    results = [
      {
        data: [
          entryStorno('je-storno', 'je-may', [lineCredit('3308', 10000)], { entry_date: '2025-06-03' }),
          { ...entryCorrection('je-correction', 'je-may', [lineEU('3308', 10000)]), entry_date: '2025-06-03' },
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [{ id: 'je-may', source_type: 'invoice_created', source_id: 'inv-de', reverses_id: null, correction_of_id: null }],
        error: null,
      }, // journal_entries by id: the May original
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.rows).toEqual([])
    expect(report.warnings.map((w) => w.code)).toEqual(['ZERO_NET_EXCLUDED'])
  })

  it('a rättelse in a later period that moves the sale by öre is no sale either: the file is in whole kronor', async () => {
    results = [
      {
        data: [
          entryStorno('je-storno', 'je-may', [lineCredit('3308', 10000)], { entry_date: '2025-06-03' }),
          { ...entryCorrection('je-correction', 'je-may', [lineEU('3308', 10000.4)]), entry_date: '2025-06-03' },
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [{ id: 'je-may', source_type: 'invoice_created', source_id: 'inv-de', reverses_id: null, correction_of_id: null }],
        error: null,
      }, // journal_entries by id: the May original
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.rows).toEqual([])
    expect(report.warnings.map((w) => w.code)).toEqual(['ZERO_NET_EXCLUDED'])
  })

  it('mirror: a manual 3308 posting no invoice points at and its storno net to nothing, in neither figure', async () => {
    results = [
      {
        data: [
          { ...entryOther('je-man', 'manual', [lineEU('3308', 5000)]), status: 'reversed' },
          entryStorno('je-storno', 'je-man', [lineCredit('3308', 5000)]),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id: both
      { data: [], error: null }, // invoice_payments: both
    ]
    rpcResults = [{ data: [sourceLine('je-man'), sourceLine('je-storno')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([])
    // The original is in the batch and unexplained: no parent fetch, no
    // invoice load, one read for a named buyer. The declaration is asked
    // which of the two it counts (a member it leaves out must not cancel
    // one it counts); it counts both, and the chain nets to zero.
    expect(fromTables()).toEqual(['journal_entries', 'invoices', 'invoice_payments', 'journal_entry_eu_buyers'])
    expect(sourceLineCalls()).toHaveLength(1)
  })

  it('a rättelse chain of a manual EU sale is one UNATTRIBUTED_EU_SALE at the corrected amount, on the correction (crm#1336)', async () => {
    results = [
      {
        data: [
          { ...entryOther('je-man', 'manual', [lineEU('3308', 5000)]), status: 'reversed', voucher_series: 'A', voucher_number: 10 },
          { ...entryStorno('je-storno', 'je-man', [lineCredit('3308', 5000)]), voucher_series: 'A', voucher_number: 11 },
          { ...entryCorrection('je-correction', 'je-man', [lineEU('3308', 6000)]), voucher_series: 'A', voucher_number: 12 },
        ],
        error: null,
      },
      { data: [], error: null },
      { data: [], error: null },
    ]
    rpcResults = [{ data: [sourceLine('je-man'), sourceLine('je-storno'), sourceLine('je-correction')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toHaveLength(1)
    expect(report.warnings[0]).toMatchObject({ code: 'UNATTRIBUTED_EU_SALE', level: 'warning', journalEntryId: 'je-correction', amount: 6000 })
    expect(report.warnings[0].message).toContain('A10, A11, A12')
  })

  it('a storno booked in a later period of an unattributed sale is reported negative, as ruta 39 nets it there', async () => {
    results = [
      {
        data: [entryStorno('je-storno', 'je-may-manual', [lineCredit('3308', 5000)], { entry_date: '2025-06-03' })],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [{ id: 'je-may-manual', source_type: 'manual', source_id: null, reverses_id: null, correction_of_id: null }],
        error: null,
      }, // journal_entries by id: the May original, unexplained too
    ]
    rpcResults = [{ data: [sourceLine('je-storno')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([
      expect.objectContaining({ code: 'UNATTRIBUTED_EU_SALE', journalEntryId: 'je-storno', amount: -5000 }),
    ])
  })

  /**
   * A May EU goods sale no invoice or named buyer explains, corrected in June
   * with correctEntry(): the storno and the rättelse are both booked in June
   * and both point back at the May original.
   */
  function laterMonthCorrection(stornoLines: LineFx[], correctionLines: LineFx[]) {
    results = [
      {
        data: [
          entryStorno('je-storno', 'je-may-manual', stornoLines, { entry_date: '2025-06-03', voucher_series: 'A', voucher_number: 20 }),
          { ...entryCorrection('je-correction', 'je-may-manual', correctionLines), entry_date: '2025-06-03', voucher_series: 'A', voucher_number: 21 },
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [{ id: 'je-may-manual', source_type: 'manual', source_id: null, reverses_id: null, correction_of_id: null }],
        error: null,
      }, // journal_entries by id: the May original, unexplained too
    ]
    rpcResults = [{ data: [sourceLine('je-storno'), sourceLine('je-correction')], error: null }]
  }

  it("a later month's storno and rättelse of an unattributed goods sale that net to 0 are no sale: no finding, the file is not held back", async () => {
    // The rule the rows follow (chainKey, chainCounts): the pair is one
    // booking chain, back to the May original, and it nets to 0 kr. June
    // holds no sale, and ruta 35 nets the pair to 0 as well.
    laterMonthCorrection([lineCredit('3108', 5000)], [lineEU('3108', 5000)])

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([])
    expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).not.toThrow()
  })

  it("the VAT close check's finder reads the same pair as no sale", async () => {
    laterMonthCorrection([lineCredit('3108', 5000)], [lineEU('3108', 5000)])

    expect(await findEuSaleFindings(supabase, 'c1', '2025-06-01', '2025-06-30')).toEqual([])
  })

  it("a later month's rättelse that moves an unattributed goods sale onto another goods account is no sale: the column is the ruta, not the account", async () => {
    dynamicAccounts.explicitAccounts.add('3058')
    dynamicAccounts.mappingByAccount.set('3058', { box: 'ruta35', side: 'credit' })
    laterMonthCorrection([lineCredit('3108', 5000)], [lineEU('3058', 5000)])

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.warnings).toEqual([])
  })

  it("a later month's rättelse that changes an unattributed goods sale is one finding for the difference, on the rättelse", async () => {
    laterMonthCorrection([lineCredit('3108', 5000)], [lineEU('3108', 6000)])

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.warnings).toEqual([
      expect.objectContaining({ code: 'UNATTRIBUTED_EU_SALE', level: 'error', journalEntryId: 'je-correction', amount: 1000, ruta: '35' }),
    ])
    expect(report.warnings[0].message).toContain('Verifikat A20, A21 (2025-06-03)')
    expect(report.warnings[0].message).toContain('konto 3108 (ruta 35)')
  })

  it("a later month's rättelse that moves an unattributed goods sale by öre is no sale either: the file is in whole kronor", async () => {
    laterMonthCorrection([lineCredit('3108', 5000)], [lineEU('3108', 5000.4)])

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.warnings).toEqual([])
  })

  it("a later month's rättelse the declaration does not count never cancels the storno it counts", async () => {
    // A rättelse booked against 2650 is shaped like a momsredovisning, and the
    // declaration leaves it out while it counts the storno: ruta 35 holds
    // -5 000 kr for June, and the finding says so.
    laterMonthCorrection([lineCredit('3108', 5000)], [lineEU('3108', 5000)])
    rpcResults = [{ data: [sourceLine('je-storno')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.warnings).toEqual([
      expect.objectContaining({ code: 'UNATTRIBUTED_EU_SALE', level: 'error', journalEntryId: 'je-storno', amount: -5000 }),
    ])
  })

  it('a storno of a linked import nets it: the link lives on the original', async () => {
    results = [
      {
        data: [
          entryOther('je-imp', 'import', [lineEU('3308', 12000)]),
          entryStorno('je-storno', 'je-imp', [lineCredit('3308', 12000)]),
        ],
        error: null,
      },
      { data: [], error: null },
      { data: [{ id: 'pay-1', invoice_id: 'inv-de', journal_entry_id: 'je-imp' }], error: null },
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings.map((w) => w.code)).toEqual(['ZERO_NET_EXCLUDED'])
  })

  it('a storno of an engine entry whose invoice is gone is reported, never silenced', async () => {
    results = [
      {
        data: [
          { ...entryEU('inv-gone', [lineEU('3308', 5000)]), status: 'reversed' },
          entryStorno('je-storno', je('inv-gone'), [lineCredit('3308', 5000)]),
        ],
        error: null,
      },
      { data: [], error: null },
      { data: [], error: null },
      { data: [], error: null }, // invoices by id: nothing
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    // One blocking error per posting, the same verdict the original gets.
    expect(report.warnings.filter((w) => w.code === 'CUSTOMER_NOT_FOUND' && w.level === 'error')).toHaveLength(2)
  })

  // A booking its own storno or rättelse takes out is no sale and leaves no
  // row; the checks on what the file would carry follow the same rule, so
  // such a booking cannot block the file.
  const noVatInvoice = (id: string): InvoiceFx => ({
    id,
    customer: { id: 'cust-novat', name: 'No VAT', country: 'DE', vat_number: null, vat_number_validated: false, vat_number_validated_at: null },
  })

  it('a goods sale its own storno takes out in a quarter is no goods sale: no GOODS_SOLD_WITH_QUARTERLY_PERIOD', async () => {
    // Skatteverket, "Periodisk sammanställning för varor och tjänster": a
    // sammanställning for "varor: varje kalendermånad", "tjänster: varje
    // kalenderkvartal". With the goods invoice makulerad, the quarter holds
    // services only.
    results = [
      {
        data: [
          { ...entryEU('inv-goods', [lineEU('3108', 8000)]), status: 'reversed' },
          entryStorno('je-storno', je('inv-goods'), [lineCredit('3108', 8000)], { source_id: 'inv-goods' }),
          entryEU('inv-services', [lineEU('3308', 5000)]),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id: the storno
      { data: [], error: null }, // invoice_payments: the storno
      { data: [invDE('inv-goods'), invDE('inv-services')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)

    expect(report.warnings).toEqual([])
    expect(report.rows).toEqual([
      expect.objectContaining({ services: 5000, goods: 0, booked: { services: true, goods: false, triangulation: false } }),
    ])
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n')[2]).toBe('DE123456789;;;5000;')
  })

  it('öre that two rättelser of earlier goods sales move add up to a goods amount in the file: the quarter still raises the goods check', async () => {
    // Each rättelse alone is no sale, but their 0,60 kr is 1 kr of goods in
    // the buyer's row, and the file writes it.
    results = [
      {
        data: [
          entryStorno('je-storno-1', 'je-old-1', [lineCredit('3108', 1000)], { entry_date: '2025-06-03' }),
          { ...entryCorrection('je-correction-1', 'je-old-1', [lineEU('3108', 1000.3)]), entry_date: '2025-06-03' },
          entryStorno('je-storno-2', 'je-old-2', [lineCredit('3108', 2000)], { entry_date: '2025-06-04' }),
          { ...entryCorrection('je-correction-2', 'je-old-2', [lineEU('3108', 2000.3)]), entry_date: '2025-06-04' },
          entryEU('inv-services', [lineEU('3308', 5000)]),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [
          { id: 'je-old-1', source_type: 'invoice_created', source_id: 'inv-goods-1', reverses_id: null, correction_of_id: null },
          { id: 'je-old-2', source_type: 'invoice_created', source_id: 'inv-goods-2', reverses_id: null, correction_of_id: null },
        ],
        error: null,
      }, // journal_entries by id: the earlier originals
      { data: [invDE('inv-goods-1'), invDE('inv-goods-2'), invDE('inv-services')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)

    expect(report.rows).toEqual([
      expect.objectContaining({ goods: 1, services: 5000, booked: { services: true, goods: false, triangulation: false } }),
    ])
    expect(report.warnings.map((w) => w.code)).toEqual(['GOODS_SOLD_WITH_QUARTERLY_PERIOD'])
  })

  it('a sale its own storno takes out raises no MISSING_VAT_NUMBER: the card has no row to file', async () => {
    results = [
      {
        data: [
          { ...entryEU('inv-novat', [lineEU('3308', 7000)]), status: 'reversed' },
          entryStorno('je-storno', je('inv-novat'), [lineCredit('3308', 7000)], { source_id: 'inv-novat' }),
          entryEU('inv-de', [lineEU('3308', 5000)]),
        ],
        error: null,
      },
      { data: [], error: null },
      { data: [], error: null },
      { data: [noVatInvoice('inv-novat'), invDE('inv-de')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.map((w) => w.code)).toEqual(['ZERO_NET_EXCLUDED'])
    expect(report.rows).toEqual([expect.objectContaining({ vatNumber: '123456789', services: 5000 })])
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n')[2]).toBe('DE123456789;;;5000;')
  })

  it('a card without a VAT number is named for the sale that still counts, not for the makulerad one', async () => {
    results = [
      {
        data: [
          { ...entryEU('inv-1', [lineEU('3308', 7000)]), status: 'reversed' },
          entryStorno('je-storno', je('inv-1'), [lineCredit('3308', 7000)], { source_id: 'inv-1' }),
          entryEU('inv-2', [lineEU('3308', 3000)]),
        ],
        error: null,
      },
      { data: [], error: null },
      { data: [], error: null },
      { data: [noVatInvoice('inv-1'), noVatInvoice('inv-2')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([
      expect.objectContaining({ level: 'error', code: 'MISSING_VAT_NUMBER', customerId: 'cust-novat', invoiceId: 'inv-2', amount: 3000 }),
    ])
    expect(report.rows).toEqual([expect.objectContaining({ services: 3000, hasBlockingIssue: true })])
  })

  it("a later month's storno and rättelse of a sale to a card without a country raise nothing: no sale, no row", async () => {
    const noCountry: InvoiceFx = {
      id: 'inv-nocountry',
      customer: { id: 'cust-nocountry', name: 'No Country', country: null, vat_number: 'DE123456789', vat_number_validated: true, vat_number_validated_at: RECENT },
    }
    results = [
      {
        data: [
          entryStorno('je-storno', 'je-may', [lineCredit('3308', 10000)], { entry_date: '2025-06-03' }),
          { ...entryCorrection('je-correction', 'je-may', [lineEU('3308', 10000)]), entry_date: '2025-06-03' },
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [{ id: 'je-may', source_type: 'invoice_created', source_id: 'inv-nocountry', reverses_id: null, correction_of_id: null }],
        error: null,
      }, // journal_entries by id: the May original
      { data: [noCountry], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 6)

    expect(report.rows).toEqual([])
    expect(report.warnings.map((w) => w.code)).toEqual(['ZERO_NET_EXCLUDED'])
  })
})

describe('EU sales the declaration counts but no invoice names a buyer for (crm#1336)', () => {
  /** A manual verifikat, as the bookkeeping form posts it: 1510 / 3308 (only the PS line is embedded). */
  function manualSale(id: string, voucherNumber: number, lines: LineFx[], extra: Record<string, unknown> = {}) {
    return {
      ...entryOther(id, 'manual', lines),
      voucher_series: 'A',
      voucher_number: voucherNumber,
      entry_date: '2025-09-13',
      reverses_id: null,
      correction_of_id: null,
      ...extra,
    }
  }

  it('the reported case: a manual EU service sale in a quarterly PS is a warning naming the verifikat, not an empty report', async () => {
    results = [
      { data: [manualSale('je-a7', 7, [lineEU('3308', 1234.56)])], error: null },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
    ]
    rpcResults = [{ data: [sourceLine('je-a7')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 3)

    // Nothing to file under a buyer...
    expect(report.rows).toEqual([])
    expect(report.totals.grand).toBe(0)
    // ...but the sale is named, with what the declaration holds for it.
    expect(report.warnings).toHaveLength(1)
    const [warning] = report.warnings
    // A warning, not a block: a service is owed a PS row only when the buyer
    // has a VAT number and it is taxed in the buyer's country.
    expect(warning).toMatchObject({ level: 'warning', code: 'UNATTRIBUTED_EU_SALE', journalEntryId: 'je-a7', amount: 1234.56 })
    expect(warning.message).toContain('Verifikat A7 (2025-09-13)')
    expect(warning.message).toContain('konto 3308 (ruta 39)')
    expect(warning.message).toMatch(/1\s234,56\s*kr/)
    expect(warning.message).toContain('kan vara ofullständig')
    expect(warning.message).toContain('Om köparen har ett VAT-nummer och tjänsten beskattas i köparens land')
    // The declaration was asked for the period, on the PS accounts, with
    // the settlement-shape parameters the figure uses.
    expect(sourceLineCalls()).toHaveLength(1)
    expect(supabase.rpc).toHaveBeenCalledWith('get_vat_ruta_source_lines', expect.objectContaining({
      p_company_id: 'c1',
      p_start: '2025-07-01',
      p_end: '2025-09-30',
      p_accounts: expect.arrayContaining(['3308', '3108', '3107']),
      p_net_accounts: ['2650', '1650'],
      p_cursor_date: null,
    }))
  })

  it('a posting the declaration does not count (the posted bokslut zeroing 3308) is in neither figure: no warning', async () => {
    results = [
      { data: [manualSale('je-bokslut', 99, [lineCredit('3308', 50000)], { source_type: 'year_end', entry_date: '2025-12-31' })], error: null },
      { data: [], error: null },
      { data: [], error: null },
    ]
    rpcResults = [{ data: [], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 4)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([])
    expect(sourceLineCalls()).toHaveLength(1)
  })

  it('an invoiced EU service sale is filed next to an unattributed one, and the file is still allowed', async () => {
    results = [
      {
        data: [
          entryEU('inv-de', [lineEU('3308', 10000)]),
          manualSale('je-a8', 8, [lineEU('3308', 2500)]),
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      { data: [invDE()], error: null },
    ]
    rpcResults = [{ data: [sourceLine(je('inv-de')), sourceLine('je-a8')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 3)

    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ country: 'DE', services: 10000, hasBlockingIssue: false })
    expect(report.warnings.map((w) => [w.code, w.level])).toEqual([['UNATTRIBUTED_EU_SALE', 'warning']])
    expect(report.warnings[0].amount).toBe(2500)
    const csv = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('utf-8')
    // Skatteverket's columns: varor, trepartshandel, tjänster.
    expect(csv).toContain('DE123456789;;;10000;')
  })

  it.each([
    ['3108', 'ruta 35', 'goods'],
    ['3107', 'ruta 38', 'triangulation'],
  ])('an unattributed sale on %s (%s) blocks the file, next to an invoiced row', async (account, ruta, bucket) => {
    results = [
      {
        data: [
          entryEU('inv-de', [lineEU(account, 10000)]),
          manualSale('je-a9', 9, [lineEU(account, 2500)]),
        ],
        error: null,
      },
      { data: [], error: null },
      { data: [], error: null },
      { data: [invDE()], error: null },
    ]
    rpcResults = [{ data: [sourceLine(je('inv-de')), sourceLine('je-a9')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 9)

    expect(report.rows).toEqual([expect.objectContaining({ country: 'DE', [bucket]: 10000 })])
    const unattributed = report.warnings.filter((w) => w.code === 'UNATTRIBUTED_EU_SALE')
    expect(unattributed).toEqual([expect.objectContaining({ level: 'error', journalEntryId: 'je-a9', amount: 2500 })])
    expect(unattributed[0].message).toContain(`konto ${account} (${ruta})`)
    expect(unattributed[0].message).toContain('Skatteverkets e-tjänst')
    expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).toThrow(PsCsvBuildError)
  })

  it('pages the declaration\'s source lines until a short page', async () => {
    results = [
      { data: [manualSale('je-late', 9, [lineEU('3308', 700)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
    ]
    const fullPage = Array.from({ length: 500 }, (_, i) => ({
      line_id: `line-${i}`,
      journal_entry_id: `je-other-${i}`,
      voucher_number: i + 1,
      voucher_series: 'A',
      entry_date: '2025-07-01',
    }))
    rpcResults = [
      { data: fullPage, error: null },
      { data: [sourceLine('je-late')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 3)

    expect(report.warnings.map((w) => w.code)).toEqual(['UNATTRIBUTED_EU_SALE'])
    expect(sourceLineCalls()).toHaveLength(2)
    expect(sourceLineCalls()[1][1]).toMatchObject({
      p_cursor_date: '2025-07-01',
      p_cursor_voucher_number: 500,
      p_cursor_entry_id: 'je-other-499',
      p_cursor_line_id: 'line-499',
    })
  })

  it('a failed declaration read fails the report instead of guessing', async () => {
    results = [
      { data: [manualSale('je-a7', 7, [lineEU('3308', 100)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
    ]
    rpcResults = [{ data: null, error: { message: 'boom' } }]

    await expect(generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 3))
      .rejects.toThrow('get_vat_ruta_source_lines failed: boom')
  })
})

describe('the declaration\'s account-to-ruta mapping (crm#1336)', () => {
  /** The account filter the journal_entries fetch was given. */
  function fetchedAccounts(): string[] {
    const builder = (supabase.from as ReturnType<typeof vi.fn>).mock.results[0].value
    const call = builder.in.mock.calls.find((c: unknown[]) => c[0] === 'journal_entry_lines.account_number')
    return call[1]
  }

  it('files a sale on the company\'s own EU goods account under goods, as ruta 35 counts it', async () => {
    dynamicAccounts.explicitAccounts.add('3058')
    dynamicAccounts.mappingByAccount.set('3058', { box: 'ruta35', side: 'credit' })
    results = [
      {
        data: [{ ...entryEU('inv-de', [lineEU('3058', 8000)]), entry_date: '2025-05-15' }],
        error: null,
      },
      { data: [invDE()], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(fetchedAccounts()).toEqual(expect.arrayContaining(['3308', '3108', '3107', '3058']))
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ goods: 8000, services: 0 })
  })

  it('leaves out a BAS EU account the company classified into another ruta, as the declaration does', async () => {
    dynamicAccounts.explicitAccounts.add('3308')
    dynamicAccounts.mappingByAccount.set('3308', { box: 'ruta42', side: 'credit' })
    results = [{ data: [], error: null }]

    await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(fetchedAccounts()).not.toContain('3308')
    expect(fetchedAccounts()).toEqual(expect.arrayContaining(['3108', '3107']))
  })
})

describe('findEuSaleFindings: the PS findings for any date range (crm#1362)', () => {
  /**
   * The reported shape: a bank-booked sale posted on the wrong account, then
   * corrected with correctEntry() onto 3308. Only the correction carries a
   * PS line; its original (status reversed) is fetched as the chain parent,
   * and nothing in the invoice register points at either.
   */
  function bankSaleCorrection(id: string, voucherNumber: number, lines: LineFx[]) {
    return {
      ...entryOther(id, 'correction', lines),
      voucher_series: 'A',
      voucher_number: voucherNumber,
      entry_date: '2026-07-22',
      reverses_id: null,
      correction_of_id: 'je-bank',
    }
  }

  it('names a corrected bank-booked EU service sale over a helårsmoms range, with the PS severity', async () => {
    results = [
      { data: [bankSaleCorrection('je-a210', 210, [lineEU('3308', 1501.71)])], error: null },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [{ id: 'je-bank', source_type: 'bank_transaction', source_id: 'tx-1', reverses_id: null, correction_of_id: null }],
        error: null,
      }, // journal_entries by id: the original, unexplained too
    ]
    rpcResults = [{ data: [sourceLine('je-a210')], error: null }]

    const warnings = await findEuSaleFindings(supabase, 'c1', '2025-10-01', '2026-09-30')

    expect(warnings).toEqual([
      expect.objectContaining({ code: 'UNATTRIBUTED_EU_SALE', level: 'warning', journalEntryId: 'je-a210', amount: 1501.71 }),
    ])
    expect(warnings[0].message).toContain('Verifikat A210 (2026-07-22)')
    expect(warnings[0].message).toContain('konto 3308 (ruta 39)')
    // The range is the caller's, not a PS month or quarter.
    expect(supabase.rpc).toHaveBeenCalledWith('get_vat_ruta_source_lines', expect.objectContaining({
      p_start: '2025-10-01',
      p_end: '2026-09-30',
    }))
  })

  it('an invoiced EU sale to a buyer whose number can be right is no finding, and the declaration is not asked', async () => {
    results = [
      { data: [entryEU('inv-de', [lineEU('3108', 10000)])], error: null },
      { data: [invDE()], error: null }, // invoices by id, for the buyer's number
    ]

    const warnings = await findEuSaleFindings(supabase, 'c1', '2025-05-01', '2025-05-31')

    expect(warnings).toEqual([])
    expect(supabase.from).toHaveBeenCalledTimes(2)
    expect(sourceLineCalls()).toHaveLength(0)
  })

  it('names the card whose VAT number cannot be right, as the report does, and nothing else about its cards', async () => {
    const badNumber = { ...invDE('inv-bad', 'cust-bad', 'Köpare X', 'DE12345678') }
    // Not a close-check finding: a card VIES has not been asked about.
    const unvalidated = invDE('inv-ok')
    unvalidated.customer!.vat_number_validated = false
    const queue = () => {
      resultIdx = 0
      results = [
        { data: [entryEU('inv-bad', [lineEU('3308', 1000)]), entryEU('inv-ok', [lineEU('3308', 500)])], error: null },
        { data: [badNumber, unvalidated], error: null },
      ]
    }

    queue()
    const findings = await findEuSaleFindings(supabase, 'c1', '2025-05-01', '2025-05-31')

    expect(findings).toEqual([
      expect.objectContaining({ level: 'error', code: 'INVALID_VAT_NUMBER', customerId: 'cust-bad', customerName: 'Köpare X' }),
    ])
    queue()
    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)
    expect(report.warnings.filter((w) => w.level === 'error')).toEqual(findings)
  })

  it('names a Norwegian buyer too, whose number is not from another EU country', async () => {
    const buyer: InvoiceFx = {
      id: 'inv-no',
      customer: { id: 'cust-no', name: 'Köpare N', country: 'NO', vat_number: 'NO923609016MVA', vat_number_validated: false, vat_number_validated_at: null },
    }
    results = [
      { data: [entryEU('inv-no', [lineEU('3108', 20000)])], error: null },
      { data: [buyer], error: null },
    ]

    expect(await findEuSaleFindings(supabase, 'c1', '2025-05-01', '2025-05-31')).toEqual([
      expect.objectContaining({ level: 'warning', code: 'INVALID_VAT_NUMBER', customerId: 'cust-no' }),
    ])
  })

  it('names the card of a named buyer whose VAT number cannot be right: the sale has a buyer', async () => {
    results = [
      { data: [entryOther('je-goods', 'manual', [lineEU('3108', 20000)])], error: null },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      {
        data: [{ id: 'cust-dk', name: 'DK Buyer', country: 'DK', vat_number: 'DK1234567', vat_number_validated: false, vat_number_validated_at: null }],
        error: null,
      }, // customers by id: the named buyer
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-goods', customer_id: 'cust-dk' }], error: null }]
    rpcResults = [{ data: [sourceLine('je-goods')], error: null }]

    expect(await findEuSaleFindings(supabase, 'c1', '2025-05-01', '2025-05-31')).toEqual([
      expect.objectContaining({ code: 'INVALID_VAT_NUMBER', customerId: 'cust-dk' }),
    ])
  })

  it('an unattributed goods sale is an error, as it is in the report', async () => {
    results = [
      { data: [{ ...entryOther('je-man', 'manual', [lineEU('3108', 2500)]), voucher_series: 'A', voucher_number: 9 }], error: null },
      { data: [], error: null },
      { data: [], error: null },
    ]
    rpcResults = [{ data: [sourceLine('je-man')], error: null }]

    const warnings = await findEuSaleFindings(supabase, 'c1', '2025-05-01', '2025-05-31')

    expect(warnings).toEqual([expect.objectContaining({ level: 'error', journalEntryId: 'je-man', amount: 2500 })])
  })
})

describe('the period\'s verifikat through get_entries_with_account_lines', () => {
  /**
   * Runs `run` against the same fixtures twice: once with the database
   * answering get_entries_with_account_lines, once without the function (the
   * paged journal_entries read), and pins the two results equal.
   */
  async function bothWays<T>(setup: () => void, run: () => Promise<T>): Promise<T> {
    const read = async (mode: 'missing' | 'queue') => {
      vi.clearAllMocks()
      resultIdx = 0
      results = []
      rpcResults = []
      setup()
      entriesRpc = mode
      supabase = makeClient()
      return run()
    }
    const paged = await read('missing')
    const viaRpc = await read('queue')
    expect(viaRpc).toEqual(paged)
    // The function answered: no paged journal_entries read ran first.
    const tables = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[0])
    expect(tables[0]).not.toBe('journal_entries')
    return viaRpc
  }

  const invFR = (): InvoiceFx => ({
    id: 'inv-fr',
    customer: {
      id: 'cust-fr',
      name: 'FR Customer',
      country: 'FR',
      vat_number: 'FR12345678901',
      vat_number_validated: true,
      vat_number_validated_at: RECENT,
    },
  })

  it('asks for the period\'s posted and reversed verifikat with just their PS-account lines', async () => {
    entriesRpc = 'queue'
    results = [{ data: [], error: null }]

    await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)

    expect(supabase.rpc).toHaveBeenCalledWith('get_entries_with_account_lines', {
      p_company_id: 'c1',
      p_start: '2025-04-01',
      p_end: '2025-06-30',
      p_accounts: expect.arrayContaining(['3308', '3108', '3107']),
      p_statuses: ['posted', 'reversed'],
      p_all_lines: false,
    })
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('files engine invoices, a split verifikat and a credit note the same way', async () => {
    const report = await bothWays(() => {
      results = [
        {
          data: [
            entryEU('inv-de', [lineEU('3308', 10000)]),
            entryEU('inv-fr', [lineEU('3108', 2500), lineEU('3308', 500)]),
            entryCredit('inv-de-credit', [lineCredit('3308', 1000)]),
          ],
          error: null,
        },
        { data: [invDE(), invFR(), invDE('inv-de-credit')], error: null },
      ]
    }, () => generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5))
    expect(report.rows.map((r) => [r.country, r.services, r.goods])).toEqual([['DE', 9000, 0], ['FR', 500, 2500]])
  })

  it('reports an unattributed sale next to an invoiced one the same way', async () => {
    const report = await bothWays(() => {
      results = [
        {
          data: [
            { ...entryOther('je-man', 'manual', [lineEU('3308', 1234.56)]), voucher_series: 'A', voucher_number: 7 },
            entryEU('inv-de', [lineEU('3308', 5000)]),
          ],
          error: null,
        },
        { data: [], error: null }, // invoices by journal_entry_id
        { data: [], error: null }, // invoice_payments
        { data: [invDE()], error: null }, // invoices by id
      ]
      rpcResults = [{ data: [sourceLine('je-man')], error: null }]
    }, () => generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2))
    expect(report.warnings.map((w) => w.code)).toEqual(['UNATTRIBUTED_EU_SALE'])
    expect(report.rows).toHaveLength(1)
  })

  it('nets a reversed sale and its storno the same way', async () => {
    const report = await bothWays(() => {
      results = [
        {
          data: [
            { ...entryEU('inv-de', [lineEU('3308', 10000)]), status: 'reversed' },
            { ...entryOther('je-storno', 'storno', [lineCredit('3308', 10000)]), source_id: 'inv-de', reverses_id: je('inv-de') },
          ],
          error: null,
        },
        { data: [], error: null },
        { data: [], error: null },
        { data: [invDE()], error: null },
      ]
    }, () => generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5))
    expect(report.warnings.map((w) => w.code)).toEqual(['ZERO_NET_EXCLUDED'])
  })

  it('reads the company\'s own EU goods account and the close check\'s findings the same way', async () => {
    dynamicAccounts.explicitAccounts.add('3058')
    dynamicAccounts.mappingByAccount.set('3058', { box: 'ruta35', side: 'credit' })
    const warnings = await bothWays(() => {
      results = [
        { data: [{ ...entryOther('je-goods', 'manual', [lineEU('3058', 2500)]), voucher_series: 'A', voucher_number: 9 }], error: null },
        { data: [], error: null },
        { data: [], error: null },
      ]
      rpcResults = [{ data: [sourceLine('je-goods')], error: null }]
    }, () => findEuSaleFindings(supabase, 'c1', '2025-05-01', '2025-05-31'))
    expect(warnings).toEqual([expect.objectContaining({ level: 'error', journalEntryId: 'je-goods', amount: 2500 })])
  })

  it('a failed read fails the report instead of falling back', async () => {
    entriesRpc = 'queue'
    results = [{ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }]

    await expect(generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5))
      .rejects.toThrow('get_entries_with_account_lines failed: canceling statement due to statement timeout')
    expect(supabase.from).not.toHaveBeenCalled()
  })
})

describe('a buyer named on a verifikat no invoice explains', () => {
  const BUYER = {
    id: 'cust-dk',
    name: 'DK Buyer',
    country: 'DK',
    vat_number: 'DK12345678',
    vat_number_validated: true,
    vat_number_validated_at: RECENT,
  }

  it('files a manual EU service sale under the named buyer, with no UNATTRIBUTED_EU_SALE', async () => {
    results = [
      { data: [{ ...entryOther('je-manual', 'manual', [lineEU('3308', 4200)]), voucher_series: 'A', voucher_number: 12 }], error: null },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      { data: [BUYER], error: null }, // customers by id: the named buyer
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-manual', customer_id: 'cust-dk' }], error: null }]
    rpcResults = [{ data: [sourceLine('je-manual')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)

    expect(report.warnings).toEqual([])
    expect(report.rows).toEqual([
      expect.objectContaining({ country: 'DK', vatNumber: '12345678', services: 4200, customerId: 'cust-dk', hasBlockingIssue: false }),
    ])
    // The declaration is asked once, whether it still counts the named sale;
    // nothing is left unattributed to ask about after that.
    expect(sourceLineCalls()).toHaveLength(1)
  })

  it('files a goods sale (3108) under the named buyer instead of blocking the file', async () => {
    results = [
      { data: [entryOther('je-goods', 'manual', [lineEU('3108', 20000)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [BUYER], error: null },
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-goods', customer_id: 'cust-dk' }], error: null }]
    rpcResults = [{ data: [sourceLine('je-goods')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.filter((w) => w.level === 'error')).toEqual([])
    expect(report.rows).toEqual([expect.objectContaining({ country: 'DK', goods: 20000, services: 0 })])
  })

  it('files the whole rättelse chain under the buyer named on its original, at the corrected amount', async () => {
    results = [
      {
        data: [
          { ...entryOther('je-man', 'manual', [lineEU('3308', 5000)]), status: 'reversed' },
          { ...entryOther('je-storno', 'storno', [lineCredit('3308', 5000)]), reverses_id: 'je-man', correction_of_id: null },
          { ...entryOther('je-correction', 'correction', [lineEU('3308', 6000)]), reverses_id: null, correction_of_id: 'je-man' },
        ],
        error: null,
      },
      { data: [], error: null },
      { data: [], error: null },
      { data: [BUYER], error: null },
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-man', customer_id: 'cust-dk' }], error: null }]
    rpcResults = [{ data: [sourceLine('je-man'), sourceLine('je-storno'), sourceLine('je-correction')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toEqual([expect.objectContaining({ country: 'DK', services: 6000 })])
  })

  it('finds the buyer on an original booked in an earlier period, through the correction in this one', async () => {
    const correction = {
      ...entryOther('je-a12', 'correction', [lineEU('3048', 4200)]),
      voucher_series: 'A',
      voucher_number: 12,
      reverses_id: null,
      correction_of_id: 'je-a5',
    }
    dynamicAccounts.mappingByAccount.set('3048', { box: 'ruta39', side: 'credit' })
    dynamicAccounts.explicitAccounts.add('3048')
    const original = { id: 'je-a5', source_type: 'bank_transaction', source_id: 'tx-1', reverses_id: null, correction_of_id: null }
    results = [
      { data: [correction], error: null },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      { data: [original], error: null }, // the invoice chain walk: the original by id
      { data: [], error: null }, // invoices: the original
      { data: [], error: null }, // invoice_payments: the original
      { data: [original], error: null }, // the buyer chain walk: the original by id
      { data: [BUYER], error: null }, // customers by id
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-a5', customer_id: 'cust-dk' }], error: null }]
    rpcResults = [{ data: [sourceLine('je-a12')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'quarterly', 2025, 2)

    expect(report.warnings).toEqual([])
    expect(report.rows).toEqual([expect.objectContaining({ country: 'DK', services: 4200, customerId: 'cust-dk' })])
    expect(await findEuSaleFindingsAgain()).toEqual([])

    async function findEuSaleFindingsAgain() {
      resultIdx = 0
      buyerResults = [{ data: [{ journal_entry_id: 'je-a5', customer_id: 'cust-dk' }], error: null }]
      rpcResults = [{ data: [sourceLine('je-a12')], error: null }]
      return findEuSaleFindings(supabase, 'c1', '2025-04-01', '2025-06-30')
    }
  })

  it('files a buyer merged into another card under the surviving card, one row with its invoices', async () => {
    const survivor = { ...BUYER, id: 'cust-dk-survivor', name: 'DK Buyer (kept)' }
    results = [
      {
        data: [
          entryOther('je-manual', 'manual', [lineEU('3308', 4200)]),
          { ...entryEU('inv-dk', [lineEU('3308', 1000)]) },
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      { data: [{ id: 'inv-dk', customer: survivor }], error: null }, // invoices by id
      { data: [survivor], error: null }, // customers by id: the survivor
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-manual', customer_id: 'cust-dk' }], error: null }]
    mergeResults = [{ data: [{ id: 'm1', merged_id: 'cust-dk', survivor_id: 'cust-dk-survivor' }], error: null }]
    rpcResults = [{ data: [sourceLine('je-manual')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toEqual([
      expect.objectContaining({ vatNumber: '12345678', services: 5200, customerId: 'cust-dk-survivor' }),
    ])
  })

  it('files nothing for a named sale the declaration no longer counts, as for an unnamed one', async () => {
    // Named while it was a sale; an inline rättelse in an open period made it
    // settlement-shaped, so the declaration leaves it out of ruta 39.
    results = [
      { data: [entryOther('je-manual', 'manual', [lineEU('3308', 1000)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-manual', customer_id: 'cust-dk' }], error: null }]
    rpcResults = [{ data: [], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([])
    // One read of the declaration answers both questions.
    expect(sourceLineCalls()).toHaveLength(1)
  })

  it.each([
    ['Sweden', 'SE', 'SE556677889901'],
    ['a country outside the EU', 'NO', 'NO123456789MVA'],
  ])('blocks a named buyer whose card was changed to %s after it was named', async (_label, country, vat) => {
    results = [
      { data: [entryOther('je-manual', 'manual', [lineEU('3308', 4200)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [{ ...BUYER, country, vat_number: vat }], error: null },
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-manual', customer_id: 'cust-dk' }], error: null }]
    rpcResults = [{ data: [sourceLine('je-manual')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([
      expect.objectContaining({
        level: 'error',
        code: 'NON_EU_COUNTRY_ON_EU_ACCOUNT',
        journalEntryId: 'je-manual',
        customerId: 'cust-dk',
        // The report asks for the buyer again, so the picker is offered on it.
        resolveWith: 'set_eu_sale_buyer',
      }),
    ])
    expect(report.rows).toEqual([expect.objectContaining({ country, hasBlockingIssue: true })])
    expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).toThrow(PsCsvBuildError)
  })

  it.each([
    ['moved to Sweden', { country: 'SE', vat_number: 'SE556677889901' }],
    ['left with its country prefix alone as VAT number', { country: 'DK', vat_number: 'DK' }],
  ])('the close check reports a named goods sale whose buyer card was %s, as the report blocks its file', async (_label, card) => {
    const queue = () => {
      resultIdx = 0
      results = [
        { data: [entryOther('je-goods', 'manual', [lineEU('3108', 20000)])], error: null },
        { data: [], error: null }, // invoices by journal_entry_id
        { data: [], error: null }, // invoice_payments
        { data: [{ ...BUYER, ...card }], error: null }, // customers by id: the named card
      ]
      buyerResults = [{ data: [{ journal_entry_id: 'je-goods', customer_id: 'cust-dk' }], error: null }]
      rpcResults = [{ data: [sourceLine('je-goods')], error: null }]
    }

    queue()
    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)
    expect(report.warnings.filter((w) => w.level === 'error')).not.toEqual([])

    queue()
    expect(await findEuSaleFindings(supabase, 'c1', '2025-05-01', '2025-05-31')).toEqual([
      expect.objectContaining({ level: 'error', code: 'UNATTRIBUTED_EU_SALE', journalEntryId: 'je-goods', resolveWith: 'set_eu_sale_buyer' }),
    ])
  })

  it('the close check finds nothing for a named sale whose buyer card can be filed', async () => {
    results = [
      { data: [entryOther('je-goods', 'manual', [lineEU('3108', 20000)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [BUYER], error: null },
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-goods', customer_id: 'cust-dk' }], error: null }]
    rpcResults = [{ data: [sourceLine('je-goods')], error: null }]

    expect(await findEuSaleFindings(supabase, 'c1', '2025-05-01', '2025-05-31')).toEqual([])
  })

  it('follows five merges to the card at the end of the chain', async () => {
    const cards = ['cust-dk', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6']
    results = [
      { data: [entryOther('je-manual', 'manual', [lineEU('3308', 4200)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [{ ...BUYER, id: 'c-6' }], error: null },
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-manual', customer_id: 'cust-dk' }], error: null }]
    mergeResults = cards.slice(0, 5).map((merged, i) => ({
      data: [{ id: `m${i}`, merged_id: merged, survivor_id: cards[i + 1] }],
      error: null,
    }))
    rpcResults = [{ data: [sourceLine('je-manual')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([])
    expect(report.rows).toEqual([expect.objectContaining({ customerId: 'c-6', services: 4200 })])
  })

  it('never files under a card in the middle of a merge chain longer than it follows', async () => {
    const cards = ['cust-dk', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6', 'c-7']
    results = [
      { data: [entryOther('je-manual', 'manual', [lineEU('3308', 4200)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
    ]
    buyerResults = [{ data: [{ journal_entry_id: 'je-manual', customer_id: 'cust-dk' }], error: null }]
    mergeResults = cards.slice(0, 6).map((merged, i) => ({
      data: [{ id: `m${i}`, merged_id: merged, survivor_id: cards[i + 1] }],
      error: null,
    }))
    rpcResults = [{ data: [sourceLine('je-manual')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings).toEqual([
      expect.objectContaining({ level: 'error', code: 'CUSTOMER_NOT_FOUND', journalEntryId: 'je-manual', resolveWith: 'set_eu_sale_buyer' }),
    ])
    // The cards are all there: the message says the chain did not resolve, not that the buyer is gone.
    expect(report.warnings[0].message).toContain('fler led än rapporten följer')
    expect(report.warnings[0].message).not.toContain('finns inte längre')
    expect(report.rows.filter((row) => row.customerId)).toEqual([])
    const customerReads = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.filter((c: unknown[]) => c[0] === 'customers')
    expect(customerReads).toEqual([])
  })

  it('still reports the sale when no buyer is named anywhere in its chain', async () => {
    results = [
      { data: [entryOther('je-manual', 'manual', [lineEU('3308', 4200)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
    ]
    buyerResults = [{ data: [], error: null }]
    rpcResults = [{ data: [sourceLine('je-manual')], error: null }]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings).toEqual([
      expect.objectContaining({ code: 'UNATTRIBUTED_EU_SALE', journalEntryId: 'je-manual', resolveWith: 'set_eu_sale_buyer' }),
    ])
    expect(report.warnings[0].message).toContain('välj köparen på verifikatet')
  })

  it('never asks for a named buyer when every sale has its invoice', async () => {
    results = [
      { data: [entryEU('inv-de', [lineEU('3308', 1000)])], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [invDE()], error: null },
    ]

    await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    const tables = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[0])
    expect(tables).not.toContain('journal_entry_eu_buyers')
  })
})

// ============================================================
// A buyer VAT number that cannot be right
// ============================================================

describe('a buyer VAT number that cannot be right', () => {
  // Skatteverket, "Lämna periodisk sammanställning med filöverföring"
  // (modified 2026-09-23): "Köparens VAT-nummer är längre än 14 tecken
  // inklusive landskoden" makes the e-tjänst refuse the whole file; one that
  // "är formellt felaktigt, till exempel fel antal tecken" or whose country
  // code "avser inte något av de övriga EU-länderna" draws a question.
  async function reportFor(country: string | null, vat: string, overrides: Record<string, unknown> = {}) {
    results = [
      { data: [entryEU('inv-x', [lineEU('3308', 1000)])], error: null },
      {
        data: [{
          id: 'inv-x',
          customer: { id: 'cust-x', name: 'Köpare X', country, vat_number: vat, vat_number_validated: true, vat_number_validated_at: RECENT, ...overrides },
        }],
        error: null,
      },
    ]
    return generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)
  }

  const UNVALIDATED = { vat_number_validated: false, vat_number_validated_at: null }

  it.each([
    ['a digit missing', 'FI', 'FI1234567', 'FI följt av 8 siffror', 'FI followed by 8 digits'],
    ['a digit too many', 'DE', 'DE1234567890', 'DE följt av 9 siffror', 'DE followed by 9 digits'],
    ['longer than the 14 characters Skatteverket takes', 'FR', 'FR40303265045000', 'FR följt av', 'FR followed by'],
    ['a letter where a digit belongs', 'DE', 'DE26287579X', 'DE följt av 9 siffror', 'DE followed by 9 digits'],
    ['the letter O for a zero', 'FR', 'FRO2303265045', 'FR följt av', 'FR followed by'],
    ['no letter where one belongs', 'ES', 'ES123456789', 'ES följt av 9 tecken', 'ES followed by 9 characters'],
    ['a length between the two its country has', 'LT', 'LT1234567890', 'LT följt av 9 eller 12 siffror', 'LT followed by 9 or 12 digits'],
    ['another character in it', 'DE', 'DE 123/456/789', 'DE följt av 9 siffror', 'DE followed by 9 digits'],
    ['text typed with it', 'IT', 'VAT IT:12345678901', 'IT följt av 11 siffror', 'IT followed by 11 digits'],
    ['no country code, and too short', 'DK', '1234567', 'DK följt av 8 siffror', 'DK followed by 8 digits'],
    ['the country code of a state outside the EU', 'DE', 'GB123456789', 'DE följt av 9 siffror', 'DE followed by 9 digits'],
    ['another member state\'s country code before too few characters', 'DE', 'FR123456789', 'FR följt av', 'or DE followed by 9 digits'],
  ])('%s: one error names the card, the number and what it should be, and no file is made', async (_label, country, vat, sv, en) => {
    const report = await reportFor(country, vat, UNVALIDATED)

    expect(report.warnings).toEqual([
      expect.objectContaining({ level: 'error', code: 'INVALID_VAT_NUMBER', customerId: 'cust-x', customerName: 'Köpare X' }),
    ])
    const [finding] = report.warnings
    expect(finding.message).toContain(`Kund "Köpare X" har VAT-nummer "${vat}", som inte kan stämma`)
    expect(finding.message).toContain(sv)
    expect(finding.messageEn).toContain(`Customer "Köpare X" has VAT number "${vat}", which cannot be right`)
    expect(finding.messageEn).toContain(en)
    expect(report.rows).toEqual([expect.objectContaining({ hasBlockingIssue: true })])
    expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).toThrow(PsCsvBuildError)
  })

  it('an XI number is held to what the file takes: past 12 characters Skatteverket refuses the whole file', async () => {
    const report = await reportFor('GB', 'XI1234567890123', UNVALIDATED)

    const errors = report.warnings.filter((w) => w.level === 'error')
    expect(errors).toEqual([expect.objectContaining({ code: 'INVALID_VAT_NUMBER' })])
    expect(errors[0].message).toContain('det ska vara XI följt av högst 12 siffror och bokstäver.')
  })

  it('the Swedish country code on a card in another EU country: an error, with what the number should be', async () => {
    const report = await reportFor('DE', 'SE556000016701', UNVALIDATED)

    expect(report.warnings).toEqual([expect.objectContaining({ level: 'error', code: 'INVALID_VAT_NUMBER', customerId: 'cust-x' })])
    expect(report.warnings[0].message).toBe(
      'Kund "Köpare X" har ett svenskt VAT-nummer, som inte kan stämma: det ska vara DE följt av 9 siffror. ' +
      'Rätta numret på kundkortet innan periodisk sammanställning lämnas.',
    )
    expect(report.warnings[0].messageEn).toBe(
      'Customer "Köpare X" has a Swedish VAT number, which cannot be right: it should be DE followed by 9 digits. ' +
      'Correct it on the customer card before the periodisk sammanställning is filed.',
    )
  })

  it.each([
    ['a Swedish buyer', 'SE', 'SE556677889901', 'ett svenskt VAT-nummer', 'a Swedish VAT number'],
    ['a Swedish buyer without a country code', 'SE', '556677889901', 'ett svenskt VAT-nummer', 'a Swedish VAT number'],
    ['a buyer outside the EU', 'NO', 'NO923609016MVA', 'VAT-nummer "NO923609016MVA"', 'VAT number "NO923609016MVA"'],
    ['a buyer in Great Britain', 'GB', 'GB980780684', 'VAT-nummer "GB980780684"', 'VAT number "GB980780684"'],
  ])('%s: no number would be right, so one warning names the card and the file is not held back', async (_label, country, vat, sv, en) => {
    const report = await reportFor(country, vat)

    const findings = report.warnings.filter((w) => w.code === 'INVALID_VAT_NUMBER')
    expect(findings).toEqual([expect.objectContaining({ level: 'warning', customerId: 'cust-x', customerName: 'Köpare X' })])
    expect(findings[0].message).toBe(
      `Kund "Köpare X" har ${sv}, som inte kan stämma: det är inte från ett annat EU-land. ` +
      'Kontrollera kunden och bokföringen innan periodisk sammanställning lämnas.',
    )
    expect(findings[0].messageEn).toBe(
      `Customer "Köpare X" has ${en}, which cannot be right: it is not from another EU country. ` +
      'Check the customer and the booking before the periodisk sammanställning is filed.',
    )
    expect(report.warnings.filter((w) => w.level === 'error')).toEqual([])
    expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).not.toThrow()
  })

  it.each([
    ['longer than Skatteverket takes, which refuses the whole file', 'CH', 'CHE-123.456.789 MWST'],
    ['with a character the file does not take', 'NO', 'NO 923609016/MVA'],
    ['typed without a country code, on a card whose country cannot be read', 'Atlantis', '123456789'],
  ])('a number %s is an error, whoever the buyer is: it can be corrected on the card', async (_label, country, vat) => {
    const report = await reportFor(country, vat, UNVALIDATED)

    const errors = report.warnings.filter((w) => w.level === 'error')
    expect(errors).toEqual([expect.objectContaining({ code: 'INVALID_VAT_NUMBER', customerId: 'cust-x' })])
    expect(errors[0].message).toContain('det ska vara landskoden med två bokstäver följd av högst 12 siffror och bokstäver.')
    expect(errors[0].messageEn).toContain('it should be the two-letter country code followed by at most 12 digits and letters.')
    expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).toThrow(PsCsvBuildError)
  })

  it('a card with no country, and no country code on its number, is asked for its country alone', async () => {
    const report = await reportFor(null, '12345678')

    expect(report.warnings.map((w) => w.code)).toEqual(['MISSING_COUNTRY'])
  })

  it.each([
    ["a Swedish sole trader's VAT number", 'SE 800101-1234 01'],
    ['one without its last two digits', 'SE800101-1234'],
    ['a personnummer typed as the VAT number', '19800101-1234'],
  ])('never shows %s in full: it is a personnummer', async (_label, vat) => {
    const report = await reportFor('DE', vat, UNVALIDATED)

    const [finding] = report.warnings.filter((w) => w.code === 'INVALID_VAT_NUMBER')
    expect(finding.message).toContain('det ska vara DE följt av 9 siffror.')
    expect(`${finding.message} ${finding.messageEn}`).not.toContain('1234')
  })

  describe('a sale credited in full', () => {
    async function credited(country: string, vat: string) {
      const buyer = (id: string): InvoiceFx => ({
        id,
        customer: { id: 'cust-x', name: 'Köpare X', country, vat_number: vat, vat_number_validated: true, vat_number_validated_at: RECENT },
      })
      results = [
        {
          data: [
            entryEU('inv-x', [lineEU('3308', 1000)]),
            entryCredit('cn-x', [lineCredit('3308', 1000)]),
            entryEU('inv-de', [lineEU('3308', 5000)]),
          ],
          error: null,
        },
        { data: [buyer('inv-x'), buyer('cn-x'), invDE()], error: null },
      ]
      return generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)
    }

    it.each([
      ['a buyer whose number can be right', 'FI', 'FI01409351'],
      ['one registered in another member state than its address', 'CH', 'NL000099998B57'],
      ['a Norwegian buyer', 'NO', 'NO923609016MVA'],
      ['a Swedish buyer', 'SE', 'SE556677889901'],
    ])('to %s: the file is made, with the 0, since crediting is how a sent invoice is taken back', async (_label, country, vat) => {
      const report = await credited(country, vat)

      const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
      expect(text.split('\r\n').slice(2, -1)).toEqual(['DE123456789;;;5000;', `${vat};;;0;`])
    })

    it('to a buyer whose number is to be corrected: the file waits for it', async () => {
      const report = await credited('FI', 'FI1234567')

      expect(report.warnings).toContainEqual(expect.objectContaining({ level: 'error', code: 'INVALID_VAT_NUMBER', customerId: 'cust-x' }))
      expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).toThrow(PsCsvBuildError)
    })
  })

  it('two cards with the same wrong number, one sold to and one credited, are both named, and no file is made without them', async () => {
    const junk = (invoiceId: string, customerId: string, country: string): InvoiceFx => ({
      id: invoiceId,
      customer: { id: customerId, name: customerId, country, vat_number: 'saknas', vat_number_validated: false, vat_number_validated_at: null },
    })
    results = [
      { data: [entryEU('inv-fr', [lineEU('3108', 1000)]), entryCredit('cn-de', [lineCredit('3108', 1000)])], error: null },
      { data: [junk('inv-fr', 'cust-fr', 'FR'), junk('cn-de', 'cust-de', 'DE')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.filter((w) => w.code === 'INVALID_VAT_NUMBER').map((w) => [w.level, w.customerId])).toEqual([
      ['error', 'cust-fr'],
      ['error', 'cust-de'],
    ])
    expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).toThrow(PsCsvBuildError)
  })

  it('two cards in different countries with one number are one row: the number is registered in one place', async () => {
    const card = (invoiceId: string, customerId: string, country: string): InvoiceFx => ({
      id: invoiceId,
      customer: { id: customerId, name: customerId, country, vat_number: 'DE262875793', vat_number_validated: true, vat_number_validated_at: RECENT },
    })
    results = [
      { data: [entryEU('inv-de', [lineEU('3308', 1000)]), entryEU('inv-at', [lineEU('3308', 500)])], error: null },
      { data: [card('inv-de', 'cust-de', 'DE'), card('inv-at', 'cust-at', 'AT')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n').slice(2, -1)).toEqual(['DE262875793;;;1500;'])
  })

  // Every form the Commission (VIES FAQ, question 11) and Skatteverket
  // ("Momsregistreringsnummer (VAT-nummer) i EU-länderna") publish.
  it.each([
    ['AT', 'ATU12345678', 'ATU12345678'],
    ['AT', 'U12345678', 'ATU12345678'],
    ['BE', 'BE0123456749', 'BE0123456749'],
    ['BE', 'BE1000000021', 'BE1000000021'],
    ['BG', 'BG123456789', 'BG123456789'],
    ['BG', 'BG1234567890', 'BG1234567890'],
    ['CY', 'CY12345678X', 'CY12345678X'],
    ['CZ', 'CZ12345678', 'CZ12345678'],
    ['CZ', 'CZ123456789', 'CZ123456789'],
    ['CZ', 'CZ1234567890', 'CZ1234567890'],
    ['DE', 'de 262 875 793', 'DE262875793'],
    ['DE', '\u200EDE262\u200B875793', 'DE262875793'],
    ['DK', 'DK 31 28 35 22', 'DK31283522'],
    ['EE', 'EE123456789', 'EE123456789'],
    ['ES', 'ESX1234567L', 'ESX1234567L'],
    ['ES', 'ES-B12345678', 'ESB12345678'],
    ['ES', '12345678Z', 'ES12345678Z'],
    ['FI', 'FI01409351', 'FI01409351'],
    ['FR', 'FR40303265045', 'FR40303265045'],
    ['FR', 'FR K7 399859412', 'FRK7399859412'],
    ['FR', 'FRAB123456789', 'FRAB123456789'],
    ['HR', 'HR12345678901', 'HR12345678901'],
    ['HU', 'HU12345678', 'HU12345678'],
    ['IE', 'IE8Z49289F', 'IE8Z49289F'],
    ['IE', 'IE8+49289F', 'IE8+49289F'],
    ['IE', 'IE1234567FA', 'IE1234567FA'],
    ['IT', 'IT12345678901', 'IT12345678901'],
    ['LT', 'LT123456789', 'LT123456789'],
    ['LT', 'LT123456789012', 'LT123456789012'],
    ['LU', 'LU12345678', 'LU12345678'],
    ['LV', 'LV40003521600', 'LV40003521600'],
    ['MT', 'MT12345678', 'MT12345678'],
    ['NL', 'NL000099998B57', 'NL000099998B57'],
    ['PL', 'PL1234567890', 'PL1234567890'],
    ['PT', 'PT123456789', 'PT123456789'],
    ['RO', 'RO12', 'RO12'],
    ['RO', 'RO1234567890', 'RO1234567890'],
    ['SI', 'SI12345678', 'SI12345678'],
    ['SK', 'SK1234567890', 'SK1234567890'],
    // Greece files as EL, whichever of its two codes is typed.
    ['GR', 'EL094014201', 'EL094014201'],
    ['GR', 'GR094014201', 'EL094014201'],
    ['GR', '094014201', 'EL094014201'],
    // Northern Ireland, in the forms Skatteverket lists for XI.
    ['GB', 'XI980780684', 'XI980780684'],
    ['XI', 'XI 980 7806 84 001', 'XI980780684001'],
    ['XI', 'XIGD123', 'XIGD123'],
    // Registered in another country than the address: the number's own code.
    ['CH', 'DE262875793', 'DE262875793'],
    ['MC', 'FR40303265045', 'FR40303265045'],
    ['MC', '40303265045', 'FR40303265045'],
    ['SE', 'DK31283522', 'DK31283522'],
    ['LT', 'LV40003521600', 'LV40003521600'],
    ['Atlantis', 'DE262875793', 'DE262875793'],
  ])('%s card, number %s: never held back, filed as %s', async (country, vat, filed) => {
    const report = await reportFor(country, vat)

    expect(report.warnings.filter((w) => w.level === 'error')).toEqual([])
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text.split('\r\n')[2]).toBe(`${filed};;;1000;`)
  })

  it('a Greek number typed GR raises no prefix warning: EL and GR are one country', async () => {
    expect((await reportFor('GR', 'GR094014201')).warnings).toEqual([])
  })

  it('never files a number nobody typed: a British number on a German card is not a German one', async () => {
    // Before, the two letters were dropped and the card's country written in
    // their place: DE262875793, another company's number, and no error.
    const report = await reportFor('DE', 'GB262875793')

    expect(report.rows.map((row) => `${row.country}${row.vatNumber}`)).toEqual(['GB262875793'])
    expect(report.warnings.map((w) => [w.level, w.code])).toEqual([['error', 'INVALID_VAT_NUMBER']])
  })

  it('says it once per card, however many sales the card has, and for each card that has one', async () => {
    const invoiceTo = (invoiceId: string, customerId: string): InvoiceFx => ({
      id: invoiceId,
      customer: { id: customerId, name: customerId, country: 'DE', vat_number: 'DE12345678', vat_number_validated: false, vat_number_validated_at: null },
    })
    results = [
      {
        data: [
          entryEU('inv-a1', [lineEU('3308', 1000), lineEU('3108', 500)]),
          entryEU('inv-a2', [lineEU('3308', 2000)]),
          entryEU('inv-b', [lineEU('3308', 3000)]),
        ],
        error: null,
      },
      { data: [invoiceTo('inv-a1', 'cust-a'), invoiceTo('inv-a2', 'cust-a'), invoiceTo('inv-b', 'cust-b')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.warnings.map((w) => [w.code, w.customerId])).toEqual([
      ['INVALID_VAT_NUMBER', 'cust-a'],
      ['INVALID_VAT_NUMBER', 'cust-b'],
    ])
  })

  it('says nothing of a card whose only sale its own storno takes out: the file has no row for it', async () => {
    results = [
      {
        data: [
          { ...entryEU('inv-x', [lineEU('3308', 7000)]), status: 'reversed' },
          { ...entryOther('je-storno', 'storno', [lineCredit('3308', 7000)]), source_id: 'inv-x', reverses_id: je('inv-x') },
        ],
        error: null,
      },
      { data: [], error: null }, // invoices by journal_entry_id
      { data: [], error: null }, // invoice_payments
      { data: [invDE('inv-x', 'cust-x', 'Köpare X', 'DE12345678')], error: null },
    ]

    const report = await generatePeriodiskSammanstallning(supabase, 'c1', 'monthly', 2025, 5)

    expect(report.rows).toEqual([])
    expect(report.warnings.map((w) => w.code)).toEqual(['ZERO_NET_EXCLUDED'])
  })
})

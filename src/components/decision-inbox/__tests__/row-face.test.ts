import { describe, expect, it } from 'vitest'
import { buildToBookRows, type ToBookBankRow, type ToBookDocument, type ToBookSuggestionSources } from '@/lib/bookkeeping/to-book'
import { makeItem, reading } from '@/lib/inkorg/__tests__/fixtures'
import type { InkorgItem } from '@/lib/inkorg/items'
import type { AppQuestion } from '@/lib/questions/app-answer'
import { buildNextStepList, type NextStepList, type NextStepRow, type NextStepSources } from '@/lib/worklist/next-step-list'
import type { PendingOperation } from '@/types'
import { questionAbout, rowFace, sharedAsk, shownTitle, type RowFaceSources } from '../row-face'

const TODAY = '2026-12-16'

function bank(id: string, overrides: Partial<ToBookBankRow> = {}): ToBookBankRow {
  return { id, date: '2026-12-10', description: `Rad ${id}`, amount: -100, currency: 'SEK', cash_account_id: 'ca-1', document_id: null, ...overrides }
}

function documentOf(item: InkorgItem): ToBookDocument {
  return { id: item.id, name: item.extracted_data?.supplier?.name ?? item.id, date: '2026-12-01', amount: 250, currency: 'SEK', bankMatchTransactionId: null, kind: null }
}

function question(id: string, overrides: Partial<AppQuestion> = {}): AppQuestion {
  return { question_id: id, question: `Fråga ${id}?`, why: null, options: [], evidence: [], asked_at: '2026-12-15T09:00:00.000Z', ...overrides }
}

function proposal(
  id: string,
  previewData: Record<string, unknown>,
  staged: Partial<Pick<PendingOperation, 'operation_type' | 'params'>> = {},
): Pick<PendingOperation, 'operation_type' | 'preview_data' | 'params'> & { id: string } {
  return { id, operation_type: 'create_supplier_invoice_from_inbox', params: {}, preview_data: previewData as PendingOperation['preview_data'], ...staged }
}

/** The list and the faces' reads from one set of sources, as the page builds them. */
function build(
  overrides: Partial<NextStepSources> & {
    bankRows?: ToBookBankRow[]
    items?: InkorgItem[]
    suggestions?: ToBookSuggestionSources
    appQuestions?: AppQuestion[]
    ops?: Array<ReturnType<typeof proposal>>
  } = {},
): { list: NextStepList; faces: RowFaceSources } {
  const bankRows = overrides.bankRows ?? []
  const items = overrides.items ?? []
  const appQuestions = overrides.appQuestions ?? []
  const ops = overrides.ops ?? []
  const list = buildNextStepList({
    toBook: overrides.toBook ?? buildToBookRows(bankRows, items.filter((item) => item.status !== 'processing').map(documentOf), [], overrides.suggestions ?? {}),
    bankRows,
    inboxItems: items,
    missingUnderlag: overrides.missingUnderlag ?? new Set(),
    onTheWay: overrides.onTheWay ?? new Set(),
    exact: overrides.exact ?? new Set(),
    supplierInvoices: overrides.supplierInvoices ?? [],
    attests: overrides.attests,
    questions: appQuestions.map((q) => ({
      id: q.question_id,
      text: q.question,
      askedAt: q.asked_at,
      transactionIds: q.evidence.filter((line) => line.kind === 'transaction' && line.found).map((line) => line.id),
    })),
    proposals: ops.map((op) => ({ id: op.id, title: `Förslag ${op.id}`, createdAt: '2026-12-15T09:00:00.000Z', operationType: op.operation_type, params: op.params })),
    today: TODAY,
  })
  return {
    list,
    faces: {
      items: new Map(items.map((item) => [item.id, item])),
      questions: new Map(appQuestions.map((q) => [q.question_id, q])),
      proposals: new Map(ops.map((op) => [op.id, op])),
      today: TODAY,
    },
  }
}

function rowOf(list: NextStepList, key: string): NextStepRow {
  const row = [...list.groups.flatMap((g) => g.rows), ...list.onTheWay].find((r) => r.key === key)
  if (!row) throw new Error(`no row ${key}`)
  return row
}

const evidence = (overrides: Record<string, unknown>) =>
  ({ kind: 'transaction', id: 'tx-q', found: true, date: '2026-12-03', label: 'Restaurang Pelikan', detail: null, amount: -1640, currency: 'SEK', href: null, ...overrides }) as AppQuestion['evidence'][number]

describe('a question row', () => {
  it('is named for what it is about, as its opened sheet is, with the question under it and its amount', () => {
    const { list, faces } = build({ appQuestions: [question('q-1', { evidence: [evidence({})] })] })
    const face = rowFace(rowOf(list, list.groups[0].rows[0].key), faces)
    expect(face.title).toBe('Restaurang Pelikan')
    expect(face.counterpart).toEqual({ name: 'Restaurang Pelikan', logoUrl: null, skatteverket: false })
    expect(face.ask).toEqual({ kind: 'text', text: 'Fråga q-1?' })
    expect(face.figure).toEqual({ kind: 'bank', amount: -1640, currency: 'SEK' })
  })

  it('leads with the question, why under it, and no mark of a party, when it is about nothing named', () => {
    const { list, faces } = build({ appQuestions: [question('q-2', { why: 'Svaret avgör momsen.' })] })
    const face = rowFace(list.groups[0].rows[0], faces)
    expect(face).toMatchObject({ title: 'Fråga q-2?', counterpart: null, ask: { kind: 'text', text: 'Svaret avgör momsen.' } })
  })

  it('prefers the document a question names over the first record, as the sheet does', () => {
    const doc = evidence({ kind: 'document', id: 'doc-9', label: 'Kvitto Pelikan' })
    expect(questionAbout({ evidence: [evidence({}), doc] })).toEqual({ document: doc, record: evidence({}) })
    expect(questionAbout({ evidence: [evidence({ found: false })] })).toEqual({ document: null, record: null })
  })
})

describe('a bank row', () => {
  it("says Koppla to the match Att bokföra has for it", () => {
    const { list, faces } = build({ bankRows: [bank('inv', { amount: 500 })], suggestions: { invoices: new Map([['inv', { number: '1042' }]]) } })
    expect(rowFace(rowOf(list, 'tx:inv'), faces).ask).toEqual({ kind: 'match', suggestion: { kind: 'invoice', number: '1042' } })
  })

  it('says Bokför betalningen and never names an account the list has not read', () => {
    const { list, faces } = build({ bankRows: [bank('plain', { document_id: 'doc-on-row' })] })
    expect(rowFace(rowOf(list, 'tx:plain'), faces).ask).toEqual({ kind: 'book_payment' })
  })

  it('names the salary run a payout is booked on', () => {
    const { list, faces } = build({ bankRows: [bank('pay')], suggestions: { salaryToBook: new Map([['pay', { href: '/salary/run-1', period: '2026-11' }]]) } })
    expect(rowFace(rowOf(list, 'tx:pay'), faces).ask).toEqual({ kind: 'book_salary', period: '2026-11' })
  })

  it('says the underlag is missing under Hitta, and that it is on its way under På väg', () => {
    const { list, faces } = build({ bankRows: [bank('taxi'), bank('cafe')], missingUnderlag: new Set(['taxi', 'cafe']), onTheWay: new Set(['cafe']) })
    expect(rowFace(rowOf(list, 'tx:taxi'), faces).ask).toEqual({ kind: 'missing' })
    expect(rowFace(rowOf(list, 'tx:cafe'), faces).ask).toEqual({ kind: 'expected' })
  })

  it('wears Skatteverket\'s own mark when the row names Skatteverket', () => {
    const { list, faces } = build({ bankRows: [bank('skv', { description: 'SKATTEVERKET' })] })
    expect(rowFace(rowOf(list, 'tx:skv'), faces).counterpart).toEqual({ name: 'SKATTEVERKET', logoUrl: null, skatteverket: true })
  })
})

describe('a skattekonto event', () => {
  it("is Skatteverket's, whatever its text says, and asks how it is booked", () => {
    const { list, faces } = build({
      toBook: buildToBookRows([], [], [{ id: 'skv-1', date: '2026-12-12', text: 'Debiterad preliminärskatt', amount: -3000 }], {}),
    })
    const face = rowFace(rowOf(list, 'skv:skv-1'), faces)
    expect(face.title).toBe('Debiterad preliminärskatt')
    expect(face.counterpart).toEqual({ name: 'Skatteverket', logoUrl: null, skatteverket: true })
    expect(face.ask).toEqual({ kind: 'skattekonto' })
  })
})

describe('a document addressed to another company', () => {
  it('asks about that before its own question', () => {
    const item = makeItem({
      id: 'doc-other',
      extracted_data: {
        ...reading({ documentKind: 'receipt', supplier: { name: 'Butiken AB' }, totals: { total: 120 } }),
        buyer: { name: 'Annat AB', orgNumber: '5590123450', vatNumber: null },
        buyerIsOtherCompany: true,
      },
    })
    const { list, faces } = build({ items: [item] })
    const row = list.groups.flatMap((g) => g.rows).find((r) => r.subject.kind === 'to_book')
    expect(row).toBeDefined()
    expect(rowFace(row!, faces).ask).toEqual({ kind: 'other_company' })
  })
})

describe('a document', () => {
  it("asks the Inkorg's own question for it, with the sender's stored icon", () => {
    const receipt = makeItem({ id: 'r', logo_url: '/vendor-logos/abc.png', extracted_data: reading({ documentKind: 'receipt', supplier: { name: 'Clas Ohlson' }, totals: { total: 249 } }) })
    const { list, faces } = build({ items: [receipt] })
    const face = rowFace(rowOf(list, 'doc:r'), faces)
    expect(face.counterpart).toEqual({ name: 'Clas Ohlson', logoUrl: '/vendor-logos/abc.png', skatteverket: false })
    expect(face.ask).toEqual({ kind: 'document', question: 'who_paid', paidOn: null, copyOf: null })
  })

  it('knows which verifikat booked the invoice it is a copy of', () => {
    const copy = makeItem({ id: 'c', extracted_data: reading({ documentKind: 'supplier_invoice', supplier: { name: 'Clas Ohlson' }, totals: { total: 249 } }) })
    const askOf = (handled_voucher?: string) => {
      const { list, faces } = build({ items: [{ ...copy, same_invoice: { item_ids: ['first'], handled_item_id: 'first', handled_voucher } }] })
      return rowFace(rowOf(list, 'doc:c'), faces).ask
    }
    expect(askOf('A12')).toEqual({ kind: 'document', question: 'same_invoice_handled', paidOn: null, copyOf: 'A12' })
    expect(askOf()).toEqual({ kind: 'document', question: 'same_invoice_handled', paidOn: null, copyOf: null })
  })

  it('says when an unpaid invoice under Betala falls due, as the supplier invoices beside it do', () => {
    const bill = makeItem({ id: 'bill', extracted_data: reading({ documentKind: 'supplier_invoice', invoice: { dueDate: '2026-12-01' }, totals: { total: 900 } }) })
    const { list, faces } = build({ items: [bill] })
    expect(rowFace(rowOf(list, 'doc:bill'), faces).ask).toEqual({ kind: 'pay', dueDate: '2026-12-01', overdue: true })
  })

  it('says it is being read while it is', () => {
    const { list, faces } = build({ items: [makeItem({ id: 'new', status: 'processing', email_from: 'faktura@exempel.se' })] })
    expect(rowFace(rowOf(list, 'reading:new'), faces).ask).toEqual({ kind: 'reading' })
  })
})

describe('a supplier invoice', () => {
  const invoice = { id: 'si-1', supplierName: 'Fortum Värme AB', number: '7731', dueDate: '2026-12-10', remaining: 1875, currency: 'SEK', isCreditNote: false }

  it('says when it falls due, and that it is late once it has', () => {
    const { list, faces } = build({ supplierInvoices: [invoice] })
    expect(rowFace(rowOf(list, 'si:si-1'), faces).ask).toEqual({ kind: 'pay', dueDate: '2026-12-10', overdue: true })
  })

  it('names the verifikat that already books its payment', () => {
    const { list, faces } = build({ supplierInvoices: [{ ...invoice, bookedPayment: { journalEntryId: 'je-1', voucher: 'A214', date: '2026-12-01' } }] })
    expect(rowFace(rowOf(list, 'si:si-1'), faces).ask).toEqual({ kind: 'link_paid', voucher: 'A214' })
  })
})

describe('a proposal', () => {
  it('shows the amount its review heads with, beside the party it names, and asks nothing its title does not say', () => {
    const { list, faces } = build({ ops: [proposal('op-1', { supplier_name: 'Kaffekompaniet', total: 640, currency: 'SEK' })] })
    const face = rowFace(list.groups[0].rows[0], faces)
    expect(face.counterpart).toEqual({ name: 'Kaffekompaniet', logoUrl: null, skatteverket: false })
    expect(face.ask).toBeNull()
    expect(face.figure).toEqual({ kind: 'document', amount: 640, currency: 'SEK' })
  })

  it('wears the payment it would book, also when it brings the receipt', () => {
    const { list, faces } = build({
      bankRows: [bank('tx-1', { description: 'TELIA SVERIGE AB', amount: -349 })],
      items: [makeItem({ id: 'item-1', document_id: 'file-1', extracted_data: reading({ documentKind: 'receipt', totals: { total: 349 } }) })],
      ops: [proposal('op-1', {}, { operation_type: 'categorize_transaction', params: { transaction_id: 'tx-1', document_id: 'file-1' } })],
    })
    const row = list.groups[0].rows[0]
    expect(row.takenIn).toHaveLength(2)
    expect(rowFace(row, faces)).toMatchObject({ counterpart: { name: 'TELIA SVERIGE AB' }, figure: { kind: 'bank', amount: -349 } })
  })

  it('names no party it does not have, and no amount', () => {
    const { list, faces } = build({ ops: [proposal('op-2', {})] })
    expect(rowFace(list.groups[0].rows[0], faces)).toMatchObject({ counterpart: null, ask: null })
  })

  it('names the account an invoice lands on: the largest of its rows', () => {
    const items = [{ account_number: '6110', line_total: 90 }, { account_number: '4010', line_total: 500 }]
    const { list, faces } = build({ ops: [proposal('op-1', {}, { params: { items } })] })
    expect(rowFace(list.groups[0].rows[0], faces).ask).toEqual({ kind: 'account', account: '4010' })
  })

  it('names the account a bank row is booked against, on the side its direction gives', () => {
    const preview = { debit_account: '6212', credit_account: '1930' }
    const sale = { debit_account: '1930', credit_account: '3001' }
    const staged = (id: string) => ({ operation_type: 'categorize_transaction' as const, params: { transaction_id: id } })
    const { list, faces } = build({
      bankRows: [bank('out', { amount: -349 }), bank('in', { amount: 900 })],
      ops: [proposal('op-1', preview, staged('out')), proposal('op-2', sale, staged('in')), proposal('op-3', preview, staged('gone'))],
    })
    expect(list.groups[0].rows.map((row) => rowFace(row, faces).ask)).toEqual([{ kind: 'account', account: '6212' }, { kind: 'account', account: '3001' }, null])
  })
})

describe('a letter to handle', () => {
  it("wears its sender's mark and says it is a letter to handle", () => {
    const letter = makeItem({
      id: 'brev',
      email_from: 'Skatteverket',
      extracted_data: reading({ documentKind: 'government_letter', supplier: { name: 'Skatteverket' } }),
      sorted_as: 'task',
      sort_reason: 'letter_to_handle',
      sorted_at: '2026-12-14T10:01:00.000Z',
      handled_at: null,
    } as Partial<InkorgItem>)
    const { list, faces } = build({ items: [letter] })
    const face = rowFace(rowOf(list, 'task:brev'), faces)
    expect(face).toMatchObject({ title: 'Skatteverket', counterpart: { name: 'Skatteverket', skatteverket: true }, ask: { kind: 'task' } })
  })
})

describe('the ask a group says once', () => {
  it('is the ask every asking row shares, two or more of them', () => {
    expect(sharedAsk(['Vem betalade?', 'Vem betalade?', 'Vem betalade?'])).toBe('Vem betalade?')
    expect(sharedAsk(['Vem betalade?', null, 'Vem betalade?'])).toBe('Vem betalade?')
  })

  it('is none when only some rows share it: it would read as the whole group\'s question', () => {
    expect(sharedAsk(['Vem betalade?', 'Vem betalade?', 'Vem betalade?', 'Koppla till A214'])).toBeNull()
    expect(sharedAsk(['Vilken faktura krediterar den?', 'Vilken faktura krediterar den?', 'Vilken faktura krediterar den?', 'Hur bokförs händelsen?', 'Hur bokförs händelsen?', null])).toBeNull()
  })

  it('is none when each row asks its own, or a single row asks it', () => {
    expect(sharedAsk(['Koppla till A214', 'Koppla till A215', 'Koppla till A216'])).toBeNull()
    expect(sharedAsk(['Vem betalade?'])).toBeNull()
    expect(sharedAsk(['Vem betalade?', 'Vem betalade?', 'A', 'B', 'C'])).toBeNull()
    expect(sharedAsk([null, null])).toBeNull()
    expect(sharedAsk([])).toBeNull()
  })
})

describe('shownTitle', () => {
  it("sets a bank's capitals as a person reads them, without the card token", () => {
    expect(shownTitle('KONTORSBUTIKEN K4821')).toBe('Kontorsbutiken')
    expect(shownTitle('MOLNTJANSTEN STOCKHOLM')).toBe('Molntjansten Stockholm')
    expect(shownTitle('Kategorisera: Kontorsbutiken K4821')).toBe('Kategorisera: Kontorsbutiken')
  })

  it('is null for a row without a name', () => {
    expect(shownTitle('')).toBeNull()
    expect(shownTitle('  ')).toBeNull()
    expect(shownTitle(null)).toBeNull()
  })
})

describe('an invoice to attest', () => {
  const due = { supplier_invoice_id: 'a', supplier_name: 'Kontorsvaror AB', supplier_invoice_number: 'F-1', arrival_number: 1, total: 500, currency: 'SEK', due_date: '2099-01-01' }
  const face = (rejected: { comment: string | null } | null, attestFacts?: RowFaceSources['attestFacts']) => {
    const { list, faces } = build({ attests: [{ ...due, rejected }] })
    return rowFace(rowOf(list, 'attest:a'), { ...faces, attestFacts })
  }

  it('says the account and why once they are read', () => {
    const account = { account: '5410', name: 'Förbrukningsinventarier', amount: 400, item_ids: [] }
    expect(face(null, new Map([['a', { accounts: [account], reason: { kind: 'same', count: 3 } }]])).ask).toEqual({ kind: 'attest', account, reason: { kind: 'same', count: 3 } })
    expect(face(null, new Map([['a', { accounts: [], reason: null }]])).ask).toEqual({ kind: 'attest', account: null, reason: null })
    expect(face(null).ask).toBeNull()
  })

  it('says why it was rejected before anything else', () => {
    expect(face({ comment: 'Fel konto' }, new Map([['a', { accounts: [], reason: null }]])).ask).toEqual({ kind: 'rejected', comment: 'Fel konto' })
  })
})

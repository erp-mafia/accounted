import { describe, expect, it } from 'vitest'
import type { ToBookRow } from '@/lib/bookkeeping/to-book'
import type { FocusKeyInput } from '@/lib/inkorg/focus'
import {
  decisionCount,
  foldKeyOf,
  fromSource,
  groupCount,
  inboxKeyAction,
  listPlaces,
  nextPlace,
  openableKeys,
  ownWorkHref,
  placeCounts,
  placeRows,
  removableItemId,
  rowInboxItemId,
  rowKeyOfItem,
  rowKeys,
  rowsByKey,
  shownPlace,
  sourcesOf,
  stageOf,
  withoutItems,
  doorOfSourceKey,
  mailboxOfSourceKey,
  type SourceKey,
} from '../decision-inbox'
import type { NextStepList, NextStepPlace, NextStepRow, NextStepSubject } from '../next-step-list'

function toBookRow(overrides: Partial<ToBookRow> = {}): ToBookRow {
  return {
    key: 'tx:t-1',
    kind: 'bank',
    transactionId: 't-1',
    skattekontoId: null,
    inboxItemId: null,
    date: '2026-12-10',
    name: 'Kontorsbutiken',
    amount: -250,
    currency: 'SEK',
    cashAccountId: 'ca-1',
    underlag: 'missing',
    foundKind: null,
    suggestion: null,
    ...overrides,
  }
}

function row(key: string, place: NextStepPlace, subject: NextStepSubject, overrides: Partial<NextStepRow> = {}): NextStepRow {
  return {
    key,
    place,
    subject,
    date: '2026-12-10',
    name: key,
    figure: { kind: 'document', amount: null, currency: null },
    overdue: false,
    exact: false,
    takenIn: [],
    ...overrides,
  }
}

const KEYS: Omit<FocusKeyInput, 'key'> = { targetIsEditable: false, overlayOpen: false }

describe('the stage a row opens on', () => {
  it("opens a document as Inkommande opens it, and one still being read too", () => {
    const doc = toBookRow({ key: 'doc:i-1', kind: 'document', transactionId: null, inboxItemId: 'i-1', underlag: 'document' })
    expect(stageOf(row('doc:i-1', 'bokfor', { kind: 'to_book', row: doc }))).toEqual({ kind: 'document', inboxItemId: 'i-1' })
    expect(stageOf(row('reading:i-2', 'pa_vag', { kind: 'reading', inboxItemId: 'i-2' }))).toEqual({ kind: 'document', inboxItemId: 'i-2' })
  })

  it('opens a bank row whose found document is decided in Inkommande (a supplier invoice) on that document', () => {
    const bank = toBookRow({ underlag: 'found', foundKind: 'supplier_invoice', inboxItemId: 'i-9' })
    expect(stageOf(row('tx:t-1', 'koppla', { kind: 'to_book', row: bank }))).toEqual({ kind: 'document', inboxItemId: 'i-9' })
  })

  it('opens a bank row on its door: the booking screen, the existing-verifikat matcher, Bankrader, the salary run', () => {
    const plain = toBookRow({ underlag: 'attached' })
    expect(stageOf(row('tx:t-1', 'bokfor', { kind: 'to_book', row: plain }))).toEqual({ kind: 'bank', row: plain, door: 'screen' })
    const voucher = toBookRow({ suggestion: { kind: 'voucher', journalEntryId: 'je-1', voucher: 'A12' } })
    expect(stageOf(row('tx:t-1', 'koppla', { kind: 'to_book', row: voucher }))).toMatchObject({ kind: 'bank', door: 'match_voucher' })
    const invoice = toBookRow({ suggestion: { kind: 'invoice', number: '1042' } })
    expect(stageOf(row('tx:t-1', 'koppla', { kind: 'to_book', row: invoice }))).toMatchObject({ kind: 'bank', door: 'bank_rows' })
    const salary = toBookRow({ suggestion: { kind: 'salary_to_book', href: '/salary/run-1', period: '2026-11' } })
    expect(stageOf(row('tx:t-1', 'bokfor', { kind: 'to_book', row: salary }))).toMatchObject({ kind: 'bank', door: 'salary_run' })
  })

  it("opens a purchase under Hitta as Saknar underlag opens it, and the same bank row under Bokför on the booking screen", () => {
    const missing = toBookRow({ underlag: 'missing' })
    expect(stageOf(row('tx:t-1', 'hitta', { kind: 'to_book', row: missing }))).toEqual({ kind: 'missing', transactionId: 't-1' })
    expect(stageOf(row('tx:t-1', 'bokfor', { kind: 'to_book', row: missing }))).toMatchObject({ kind: 'bank', door: 'screen' })
  })

  it('opens a skattekonto event in its own booking, and nothing for one without its id', () => {
    const skv = toBookRow({ key: 'skv:s-1', kind: 'skattekonto', transactionId: null, skattekontoId: 's-1', underlag: 'skatteverket' })
    expect(stageOf(row('skv:s-1', 'bokfor', { kind: 'to_book', row: skv }))).toEqual({ kind: 'skattekonto', skattekontoId: 's-1' })
    expect(stageOf(row('skv:s-2', 'bokfor', { kind: 'to_book', row: { ...skv, skattekontoId: null } }))).toBeNull()
  })

  it('opens a supplier invoice to pay, or on the verifikat that already books its payment', () => {
    expect(stageOf(row('si:s-1', 'betala', { kind: 'supplier_invoice', supplierInvoiceId: 's-1' }))).toEqual({
      kind: 'supplier_invoice',
      supplierInvoiceId: 's-1',
      bookedVerifikat: null,
    })
    const booked = { journalEntryId: 'je-1', voucher: 'A123' }
    expect(stageOf(row('si:s-1', 'koppla', { kind: 'supplier_invoice', supplierInvoiceId: 's-1', bookedVerifikat: booked }))).toEqual({
      kind: 'supplier_invoice',
      supplierInvoiceId: 's-1',
      bookedVerifikat: booked,
    })
  })

  it('opens a question, a proposal and a letter to handle on their own stages', () => {
    expect(stageOf(row('q:q-1', 'svara', { kind: 'question', questionId: 'q-1' }))).toEqual({ kind: 'question', questionId: 'q-1' })
    expect(stageOf(row('attest:s-1', 'attestera', { kind: 'attest', supplierInvoiceId: 's-1', rejected: false }))).toEqual({ kind: 'attest', supplierInvoiceId: 's-1' })
    expect(stageOf(row('op:o-1', 'godkann', { kind: 'proposal', operationId: 'o-1' }))).toEqual({ kind: 'proposal', operationId: 'o-1' })
    expect(stageOf(row('task:i-3', 'hantera', { kind: 'task', inboxItemId: 'i-3', documentId: 'd-3' }))).toEqual({
      kind: 'task',
      inboxItemId: 'i-3',
      documentId: 'd-3',
    })
  })
})

describe('the order the keys step through', () => {
  const list: NextStepList = {
    groups: [
      { group: 'svara', rows: [row('q:1', 'svara', { kind: 'question', questionId: '1' })] },
      { group: 'betala', rows: [row('si:2', 'betala', { kind: 'supplier_invoice', supplierInvoiceId: '2' })] },
    ],
    onTheWay: [row('reading:3', 'pa_vag', { kind: 'reading', inboxItemId: '3' })],
  }

  it('runs the groups in order, and På väg only while it is unfolded', () => {
    expect(rowKeys(list, false)).toEqual(['q:1', 'si:2'])
    expect(rowKeys(list, true)).toEqual(['q:1', 'si:2', 'reading:3'])
  })

  it('finds every row by its key, På väg included', () => {
    expect([...rowsByKey(list).keys()]).toEqual(['q:1', 'si:2', 'reading:3'])
  })
})

describe('one place at a time', () => {
  const list: NextStepList = {
    groups: [
      { group: 'svara', rows: [row('q:1', 'svara', { kind: 'question', questionId: '1' }), row('q:4', 'svara', { kind: 'question', questionId: '4' })] },
      { group: 'betala', rows: [row('si:2', 'betala', { kind: 'supplier_invoice', supplierInvoiceId: '2' })] },
    ],
    onTheWay: [row('reading:3', 'pa_vag', { kind: 'reading', inboxItemId: '3' })],
  }

  it('has a tab per group that holds rows, in the list order, and På väg last', () => {
    expect(listPlaces(list)).toEqual(['svara', 'betala', 'pa_vag'])
    expect(listPlaces({ groups: list.groups, onTheWay: [] })).toEqual(['svara', 'betala'])
  })

  it('shows the place asked for while it holds rows, else the most urgent one', () => {
    expect(shownPlace(list, 'betala')).toBe('betala')
    expect(shownPlace(list, 'pa_vag')).toBe('pa_vag')
    expect(shownPlace(list, null)).toBe('svara')
    // Its last row decided, the group is gone: the first that still waits is shown.
    expect(shownPlace(list, 'koppla')).toBe('svara')
    expect(shownPlace({ groups: [], onTheWay: list.onTheWay }, 'svara')).toBe('pa_vag')
    expect(shownPlace({ groups: [], onTheWay: [] }, 'svara')).toBeNull()
  })

  it('counts each place as the menu rows and the heading show it, På väg last', () => {
    expect(placeCounts(list, 0)).toEqual([
      { place: 'svara', count: 2 },
      { place: 'betala', count: 1 },
      { place: 'pa_vag', count: 1 },
    ])
  })

  it('names the next group that waits, from the last back to the first, never På väg', () => {
    expect(nextPlace(list, 'svara')).toBe('betala')
    expect(nextPlace(list, 'betala')).toBe('svara')
    expect(nextPlace(list, 'pa_vag')).toBe('svara')
    expect(nextPlace({ groups: [list.groups[0]], onTheWay: [] }, 'svara')).toBeNull()
  })

  it("steps through the shown place's rows only", () => {
    expect(placeRows(list, 'svara').map((r) => r.key)).toEqual(['q:1', 'q:4'])
    expect(placeRows(list, 'pa_vag').map((r) => r.key)).toEqual(['reading:3'])
    expect(placeRows(list, 'bokfor')).toEqual([])
    expect(placeRows(list, null)).toEqual([])
  })
})

describe("the list's keys", () => {
  it('J and the down arrow move to the next row, K and the up arrow to the one before', () => {
    expect(inboxKeyAction({ ...KEYS, key: 'j' })).toBe('next')
    expect(inboxKeyAction({ ...KEYS, key: 'ArrowDown' })).toBe('next')
    expect(inboxKeyAction({ ...KEYS, key: 'k' })).toBe('previous')
    expect(inboxKeyAction({ ...KEYS, key: 'ArrowUp' })).toBe('previous')
  })

  it("leave Enter to the row in focus, and Esc and the left and right arrows to an open row", () => {
    expect(inboxKeyAction({ ...KEYS, key: 'Enter' })).toBeNull()
    expect(inboxKeyAction({ ...KEYS, key: 'Escape' })).toBeNull()
    expect(inboxKeyAction({ ...KEYS, key: 'ArrowLeft' })).toBeNull()
    expect(inboxKeyAction({ ...KEYS, key: 'ArrowRight' })).toBeNull()
  })

  it('do nothing while typing, under a dialog or with a modifier held', () => {
    expect(inboxKeyAction({ key: 'j', targetIsEditable: true, overlayOpen: false })).toBeNull()
    expect(inboxKeyAction({ key: 'j', targetIsEditable: false, overlayOpen: true })).toBeNull()
    expect(inboxKeyAction({ ...KEYS, key: 'k', metaKey: true })).toBeNull()
    expect(inboxKeyAction({ ...KEYS, key: 'ArrowDown', ctrlKey: true })).toBeNull()
  })
})

describe('the rows of an inbox item on its way', () => {
  const doc = toBookRow({ key: 'doc:i-1', kind: 'document', transactionId: null, inboxItemId: 'i-1', underlag: 'document' })
  const bankWithInvoice = toBookRow({ key: 'tx:t-2', transactionId: 't-2', underlag: 'found', foundKind: 'supplier_invoice', inboxItemId: 'i-2' })
  const list: NextStepList = {
    groups: [
      {
        group: 'bokfor',
        rows: [row('doc:i-1', 'bokfor', { kind: 'to_book', row: doc }), row('tx:t-2', 'bokfor', { kind: 'to_book', row: bankWithInvoice })],
      },
      { group: 'svara', rows: [row('q:1', 'svara', { kind: 'question', questionId: '1' })] },
    ],
    onTheWay: [row('reading:i-3', 'pa_vag', { kind: 'reading', inboxItemId: 'i-3' })],
  }

  it('names the item each row stands for', () => {
    expect(list.groups[0].rows.map(rowInboxItemId)).toEqual(['i-1', 'i-2'])
    expect(rowInboxItemId(list.groups[1].rows[0])).toBeNull()
  })

  it('leave the list while a booking is held for Ångra, and an emptied group goes with them', () => {
    const left = withoutItems(list, new Set(['i-1', 'i-2', 'i-3']))
    expect(left.groups.map((g) => g.group)).toEqual(['svara'])
    expect(left.onTheWay).toEqual([])
    expect(withoutItems(list, new Set())).toBe(list)
  })

  it('come back to the row they stand in', () => {
    expect(rowKeyOfItem(list, 'i-2')).toBe('tx:t-2')
    expect(rowKeyOfItem(list, 'i-3')).toBe('reading:i-3')
    expect(rowKeyOfItem(list, 'nope')).toBeNull()
  })

  it('open the proposal that took them in', () => {
    const taken = { ...row('op:1', 'godkann', { kind: 'proposal', operationId: '1' }), takenIn: [{ inboxItemId: null }, { inboxItemId: 'i-9' }] as never }
    expect(rowKeyOfItem({ groups: [...list.groups, { group: 'godkann', rows: [taken] }], onTheWay: [] }, 'i-9')).toBe('op:1')
  })
})

describe('how many decisions wait', () => {
  const list: NextStepList = {
    groups: [
      { group: 'svara', rows: [row('q:1', 'svara', { kind: 'question', questionId: '1' })] },
      {
        group: 'godkann',
        rows: [row('op:1', 'godkann', { kind: 'proposal', operationId: '1' }), row('op:2', 'godkann', { kind: 'proposal', operationId: '2' })],
      },
    ],
    onTheWay: [row('reading:3', 'pa_vag', { kind: 'reading', inboxItemId: '3' })],
  }

  it('counts every group as its heading says it, and leaves På väg out', () => {
    expect(decisionCount(list, 2)).toBe(3)
  })

  it('counts every proposal waiting in Att godkänna, beyond the ones the list read', () => {
    expect(groupCount('godkann', 2, 140)).toBe(140)
    expect(decisionCount(list, 140)).toBe(141)
    // A count read before the latest proposals never makes the group smaller than its rows.
    expect(groupCount('godkann', 2, 0)).toBe(2)
    expect(groupCount('svara', 1, 140)).toBe(1)
  })

  it('is nothing for an empty list', () => {
    expect(decisionCount({ groups: [], onTheWay: [] }, 0)).toBe(0)
  })
})

describe("where a person does a proposal's work themselves", () => {
  const back = '/att-gora?rad=op%3Ao-1'
  const TX = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f'

  it('books the one bank row a booking proposal is about on the booking screen, returning to the inbox', () => {
    const href = ownWorkHref({ operation_type: 'categorize_transaction', params: { transaction_id: TX } }, { back, inkorgV2Enabled: true })
    expect(href).toBe(`/bokfor?transaktion=${TX}&tillbaka=${encodeURIComponent(back)}`)
    expect(ownWorkHref({ operation_type: 'bulk_book_transactions', params: { tx_ids: [TX] } }, { back, inkorgV2Enabled: true })).toContain(`transaktion=${TX}`)
  })

  it('opens the document a registration is about in Inkommande', () => {
    expect(ownWorkHref({ operation_type: 'create_supplier_invoice_from_inbox', params: { inbox_item_id: 'i-1' } }, { back, inkorgV2Enabled: true })).toBe('/inkorg?fokus=i-1')
  })

  it('has no editor for a batch of rows, a match to an invoice, or anything else', () => {
    expect(ownWorkHref({ operation_type: 'bulk_book_transactions', params: { tx_ids: [TX, TX + 'x'] } }, { back, inkorgV2Enabled: true })).toBeNull()
    expect(ownWorkHref({ operation_type: 'match_ready_supplier_payments', params: { matches: [{ transaction_id: TX }] } }, { back, inkorgV2Enabled: true })).toBeNull()
    expect(ownWorkHref({ operation_type: 'submit_vat_declaration', params: {} }, { back, inkorgV2Enabled: true })).toBeNull()
  })
})

describe('the ways in, and taking documents out several at once', () => {
  const doc = (id: string, place: NextStepPlace) =>
    row(`doc:${id}`, place, { kind: 'to_book', row: toBookRow({ key: `doc:${id}`, kind: 'document', transactionId: null, inboxItemId: id }) })
  const bankWithDoc = row('tx:t-9', 'koppla', { kind: 'to_book', row: toBookRow({ key: 'tx:t-9', transactionId: 't-9', inboxItemId: 'i-9' }) })
  const list: NextStepList = {
    groups: [
      { group: 'svara', rows: [doc('i-1', 'svara'), row('q:1', 'svara', { kind: 'question', questionId: '1' })] },
      { group: 'koppla', rows: [bankWithDoc] },
      { group: 'bokfor', rows: [doc('i-2', 'bokfor'), row('tx:t-1', 'bokfor', { kind: 'to_book', row: toBookRow() })] },
    ],
    onTheWay: [row('reading:i-3', 'pa_vag', { kind: 'reading', inboxItemId: 'i-3' })],
  }
  const doors: Record<string, 'mailbox' | 'upload' | 'kivra'> = { 'i-1': 'mailbox', 'i-2': 'upload', 'i-3': 'mailbox', 'i-9': 'kivra' }
  const doorOfItem = (id: string) => doors[id] ?? null

  it('lists the ways in its rows came through, in the intake order, with their rows', () => {
    expect(sourcesOf(list, doorOfItem)).toEqual([
      { source: 'mailbox', rows: 2 },
      { source: 'upload', rows: 1 },
      { source: 'kivra', rows: 1 },
    ])
  })

  it("keeps only one way in's rows, dropping the groups it empties; none keeps them all", () => {
    const mail = fromSource(list, 'mailbox', doorOfItem)
    expect(mail.groups.map((entry) => [entry.group, entry.rows.map((r) => r.key)])).toEqual([['svara', ['doc:i-1']]])
    expect(mail.onTheWay.map((r) => r.key)).toEqual(['reading:i-3'])
    // A bank row with its document found came in the document's way.
    expect(fromSource(list, 'kivra', doorOfItem).groups.map((entry) => entry.group)).toEqual(['koppla'])
    expect(fromSource(list, null, doorOfItem)).toBe(list)
  })

  it('lists each connected mailbox on its own, by address, in the mailbox door\'s place', () => {
    const keys: Record<string, SourceKey> = {
      'i-1': 'mailbox:jakob@gmail.example',
      'i-2': 'upload',
      'i-3': 'mailbox:faktura@foretaget.example',
      'i-9': 'kivra',
    }
    const keyOf = (id: string) => keys[id] ?? null
    expect(sourcesOf(list, keyOf)).toEqual([
      { source: 'mailbox:faktura@foretaget.example', rows: 1 },
      { source: 'mailbox:jakob@gmail.example', rows: 1 },
      { source: 'upload', rows: 1 },
      { source: 'kivra', rows: 1 },
    ])
    const one = fromSource(list, 'mailbox:jakob@gmail.example', keyOf)
    expect(one.groups.map((entry) => [entry.group, entry.rows.map((r) => r.key)])).toEqual([['svara', ['doc:i-1']]])
    expect(one.onTheWay).toEqual([])
    expect(doorOfSourceKey('mailbox:jakob@gmail.example')).toBe('mailbox')
    expect(mailboxOfSourceKey('mailbox:jakob@gmail.example')).toBe('jakob@gmail.example')
    expect(mailboxOfSourceKey('upload')).toBeNull()
  })

  it("picks a document's own row for removal, never a bank row, a question or a document being read", () => {
    expect(removableItemId(doc('i-1', 'svara'))).toBe('i-1')
    expect(removableItemId(bankWithDoc)).toBeNull()
    expect(removableItemId(row('q:1', 'svara', { kind: 'question', questionId: '1' }))).toBeNull()
    expect(removableItemId(row('reading:i-3', 'pa_vag', { kind: 'reading', inboxItemId: 'i-3' }))).toBeNull()
  })
})

describe('folds in the list', () => {
  const member = (id: string): NextStepRow => ({
    key: `tx:${id}`,
    place: 'bokfor',
    subject: { kind: 'to_book', row: { key: `tx:${id}`, kind: 'bank', transactionId: id, skattekontoId: null, inboxItemId: null, date: '2026-12-10', name: id, amount: -1, currency: 'SEK', cashAccountId: 'ca-stripe', underlag: 'missing', foundKind: null, suggestion: null } },
    date: '2026-12-10',
    name: id,
    figure: { kind: 'bank', amount: -1, currency: 'SEK' },
    overdue: false,
    exact: false,
    takenIn: [],
  })
  const fold: NextStepRow = {
    ...member('x'),
    key: 'feed:ca-stripe',
    subject: { kind: 'fold', fold: { kind: 'feed', cashAccountId: 'ca-stripe', source: 'stripe', members: [member('a'), member('b')] } },
  }
  const list: NextStepList = { groups: [{ group: 'bokfor', rows: [member('rent'), fold] }], onTheWay: [] }

  it('opens never a fold, and its rows in its place while it is unfolded', () => {
    expect(stageOf(fold)).toBeNull()
    expect(openableKeys(list.groups[0].rows, new Set())).toEqual(['tx:rent'])
    expect(openableKeys(list.groups[0].rows, new Set(['feed:ca-stripe']))).toEqual(['tx:rent', 'tx:a', 'tx:b'])
  })

  it("finds a fold's rows by key, and the fold a row was gathered into", () => {
    expect(rowsByKey(list).get('tx:b')?.name).toBe('b')
    expect(foldKeyOf(list, 'tx:a')).toBe('feed:ca-stripe')
    expect(foldKeyOf(list, 'tx:rent')).toBeNull()
  })
})

import { beforeEach, describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { INBOX_ITEM_SORTED_PLACE } from '@/lib/intake/sorted-place'
import {
  afterCursor,
  attestRow,
  bookingRow,
  comparePositions,
  decodeGjortCursor,
  duplicateRow,
  encodeGjortCursor,
  instantKey,
  mergeGjortReads,
  proposalRow,
  readGjortPage,
  removedRow,
  underlagRow,
  withoutEchoes,
  type GjortPosition,
  type GjortRow,
  type KindRead,
} from '../gjort'

const VIEWER = 'aaaaaaaa-0000-4000-8000-000000000001'
const OTHER = 'aaaaaaaa-0000-4000-8000-000000000002'
const COMPANY = 'cccccccc-0000-4000-8000-000000000001'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const entry = (over: Record<string, unknown> = {}) => ({
  id: id(900),
  voucher_series: 'A',
  voucher_number: 218,
  status: 'posted',
  committed_actor_type: 'user',
  committed_actor_label: null,
  commit_method: 'user_accept',
  committed_by: VIEWER,
  user_id: VIEWER,
  ...over,
})

const item = (over: Record<string, unknown> = {}) => ({
  id: id(1),
  user_id: VIEWER,
  created_at: '2026-12-16T13:02:00.000000+00:00',
  updated_at: '2026-12-16T14:10:00.123456+00:00',
  status: 'received',
  source: 'upload',
  channel_context: null,
  kind_hint: null,
  email_subject: null,
  extracted_data: { supplier: { name: 'CLAS OHLSON AB' }, documentKind: 'receipt' },
  document_id: id(500),
  created_journal_entry_id: null,
  created_supplier_invoice_id: null,
  matched_transaction_id: null,
  routed_to_arkiv_at: null,
  routed_doc_type: null,
  created_entry: null,
  created_si: null,
  matched_tx: null,
  document_hold: { file_name: 'kvitto.jpg', upload_source: 'file_upload', doc_type: null, journal_entry_id: null, entry: null },
  ...over,
})

const pos = (at: string, kind: GjortPosition['kind'], n: number): GjortPosition => ({ at, kind, id: id(n) })

describe('the order', () => {
  it('keeps the microseconds a Date drops', () => {
    expect(instantKey('2026-12-16T14:02:03.123456+00:00')).toBe('2026-12-16T14:02:03.123456')
    expect(instantKey('2026-12-16T15:02:03.5+01:00')).toBe('2026-12-16T14:02:03.500000')
    expect(instantKey('2026-12-16T14:02:03+00:00')).toBe('2026-12-16T14:02:03.000000')
  })

  it('lists newest first, then by kind, then by id', () => {
    const a = pos('2026-12-16T14:02:03.000002+00:00', 'booking', 1)
    const b = pos('2026-12-16T14:02:03.000001+00:00', 'underlag', 9)
    expect(comparePositions(a, b)).toBeLessThan(0)
    const sameMoment = '2026-12-16T14:02:03.000001+00:00'
    expect(comparePositions(pos(sameMoment, 'underlag', 1), pos(sameMoment, 'booking', 9))).toBeLessThan(0)
    expect(comparePositions(pos(sameMoment, 'booking', 9), pos(sameMoment, 'booking', 1))).toBeLessThan(0)
    expect(comparePositions(pos(sameMoment, 'booking', 1), pos(sameMoment, 'booking', 1))).toBe(0)
  })
})

describe('the cursor', () => {
  it('reads back the position it was made from', () => {
    const at = pos('2026-12-16T14:02:03.123456+00:00', 'proposal', 7)
    expect(decodeGjortCursor(encodeGjortCursor(at))).toEqual(at)
  })

  it('starts over on anything a page did not give', () => {
    expect(decodeGjortCursor(null)).toBeNull()
    expect(decodeGjortCursor('not base64 json')).toBeNull()
    const forged = (value: Record<string, unknown>) => Buffer.from(JSON.stringify(value)).toString('base64url')
    expect(decodeGjortCursor(forged({ t: '2026-02-30T00:00:00Z', k: 'booking', i: id(1) }))).toBeNull()
    expect(decodeGjortCursor(forged({ t: '2026-12-16T00:00:00Z', k: 'mail', i: id(1) }))).toBeNull()
    expect(decodeGjortCursor(forged({ t: '2026-12-16T00:00:00Z', k: 'booking', i: '1),id.gt.(0' }))).toBeNull()
  })

  it('reads each kind strictly after the cursor in the list order', () => {
    const calls: Array<[string, ...string[]]> = []
    const builder = {
      lt: (c: string, v: string) => (calls.push(['lt', c, v]), builder),
      lte: (c: string, v: string) => (calls.push(['lte', c, v]), builder),
      or: (f: string) => (calls.push(['or', f]), builder),
    }
    const at = '2026-12-16T14:02:03.5+00:00'
    const cursor = pos(at, 'proposal', 7)
    afterCursor(builder, 'proposal', 'resolved_at', 'id', cursor)
    afterCursor(builder, 'booking', 'committed_at', 'id', cursor)
    afterCursor(builder, 'underlag', 'updated_at', 'id', cursor)
    afterCursor(builder, 'underlag', 'updated_at', 'id', null)
    expect(calls).toEqual([
      ['or', `resolved_at.lt.${at},and(resolved_at.eq.${at},id.lt.${id(7)})`],
      // A kind listed after the cursor's at the same moment: its rows of that moment come next.
      ['lte', 'committed_at', at],
      // A kind listed before it: they were shown already.
      ['lt', 'updated_at', at],
    ])
  })
})

describe('mergeGjortReads', () => {
  const row = (key: string, at: string): GjortRow => ({
    key,
    kind: 'booking',
    at,
    name: key,
    doc_kind: null,
    door: null,
    arrived_at: null,
    sent_by_viewer: false,
    outcome: { kind: 'booked', voucher: 'A1', journal_entry_id: id(1) },
    actor: null,
    href: null,
    proposal: null,
  })
  const read = (full: boolean, ...rows: Array<[number, string, boolean?]>): KindRead => ({
    full,
    rows: rows.map(([n, at, hidden]) => ({ position: pos(at, 'booking', n), row: hidden ? null : row(`r${n}`, at) })),
  })

  it('stops where a full read stopped, so nothing older is skipped', () => {
    const full = read(true, [1, '2026-12-16T12:00:00Z'], [2, '2026-12-16T10:00:00Z'])
    const short = read(false, [3, '2026-12-16T11:00:00Z'], [4, '2026-12-16T09:00:00Z'])
    const merged = mergeGjortReads([full, short], 30)
    expect(merged.rows.map((r) => r.key)).toEqual(['r1', 'r3', 'r2'])
    expect(merged.next).toEqual(pos('2026-12-16T10:00:00Z', 'booking', 2))
  })

  it('shows a page and goes on from its last row', () => {
    const merged = mergeGjortReads([read(false, [1, '2026-12-16T12:00:00Z'], [2, '2026-12-16T11:00:00Z'], [3, '2026-12-16T10:00:00Z'])], 2)
    expect(merged.rows.map((r) => r.key)).toEqual(['r1', 'r2'])
    expect(merged.next).toEqual(pos('2026-12-16T11:00:00Z', 'booking', 2))
  })

  it('counts a record that is not listed for where its kind was read down to', () => {
    const merged = mergeGjortReads([read(true, [1, '2026-12-16T12:00:00Z', true], [2, '2026-12-16T10:00:00Z', true]), read(false, [3, '2026-12-16T11:00:00Z'])], 30)
    expect(merged.rows.map((r) => r.key)).toEqual(['r3'])
    expect(merged.next).toEqual(pos('2026-12-16T10:00:00Z', 'booking', 2))
  })

  it('has no next page once every kind is read to its end', () => {
    expect(mergeGjortReads([read(false, [1, '2026-12-16T12:00:00Z'])], 30).next).toBeNull()
  })
})

describe('underlagRow', () => {
  it('names an upload booked by the viewer by its verifikat, and opens it', () => {
    const row = underlagRow(item({ created_journal_entry_id: id(900), created_entry: entry() }), VIEWER)
    expect(row).toMatchObject({
      key: `underlag:${id(1)}`,
      at: '2026-12-16T14:10:00.123456+00:00',
      name: 'Clas Ohlson AB',
      doc_kind: 'doc_kind_receipt',
      door: 'upload',
      arrived_at: '2026-12-16T13:02:00.000000+00:00',
      sent_by_viewer: true,
      outcome: { kind: 'booked', voucher: 'A218', journal_entry_id: id(900) },
      actor: null,
      href: `/bookkeeping/${id(900)}`,
    })
  })

  it('says who booked it when it was not the viewer', () => {
    const agent = entry({ committed_actor_type: 'mcp_oauth', committed_actor_label: 'Claude (Anthropic)', committed_by: OTHER })
    expect(underlagRow(item({ created_journal_entry_id: id(900), created_entry: agent }), VIEWER)?.actor).toEqual({
      type: 'mcp_oauth',
      label: 'Claude (Anthropic)',
      user_id: OTHER,
    })
    const colleague = entry({ committed_by: OTHER })
    expect(underlagRow(item({ created_journal_entry_id: id(900), created_entry: colleague }), VIEWER)?.actor).toEqual({
      type: 'user',
      label: null,
      user_id: OTHER,
    })
  })

  it('reads a booked bank row it was matched to, and leaves out one that still waits', () => {
    const booked = underlagRow(item({ matched_transaction_id: id(70), matched_tx: { journal_entry_id: id(901), booked: entry({ id: id(901), voucher_number: 217 }) } }), VIEWER)
    expect(booked?.outcome).toEqual({ kind: 'booked', voucher: 'A217', journal_entry_id: id(901) })
    expect(underlagRow(item({ matched_transaction_id: id(70), matched_tx: { journal_entry_id: null, booked: null } }), VIEWER)).toBeNull()
    const reversed = entry({ id: id(901), status: 'reversed' })
    expect(underlagRow(item({ matched_transaction_id: id(70), matched_tx: { journal_entry_id: id(901), booked: reversed } }), VIEWER)).toBeNull()
  })

  it('opens a registered supplier invoice', () => {
    const row = underlagRow(item({ created_supplier_invoice_id: id(40), created_si: { id: id(40), registration_entry: entry() } }), VIEWER)
    expect(row?.outcome).toEqual({ kind: 'registered', supplier_invoice_id: id(40) })
    expect(row?.href).toBe(`/supplier-invoices/${id(40)}`)
  })

  it('shelves what Arkiv took in its folder, with the mail it came in', () => {
    const row = underlagRow(
      item({
        source: 'email',
        email_subject: 'Hyresavtal 2027',
        extracted_data: null,
        routed_to_arkiv_at: '2026-12-16T14:00:00Z',
        routed_doc_type: 'agreement.lease',
      }),
      VIEWER,
    )
    expect(row).toMatchObject({ name: 'Hyresavtal 2027', door: 'intake_email', outcome: { kind: 'saved', folder: 'agreements', document_id: id(500) }, href: `/arkiv/dokument/${id(500)}` })
  })
})

describe('removedRow', () => {
  it('names a removed item from the copy its decision kept', () => {
    const row = removedRow(
      {
        id: id(60),
        created_at: '2026-12-16T09:00:00Z',
        actor_type: 'user',
        resolved_by: VIEWER,
        document_id: id(501),
        removed_source: 'email',
        removed_created_at: '2026-12-15T08:00:00Z',
        removed_user_id: OTHER,
        removed_kind_hint: 'supplier_invoice',
        removed_subject: null,
        removed_channel: null,
        removed_reading: { supplier: { name: 'Telia' } },
        document: { file_name: 'faktura.pdf', upload_source: 'email' },
      },
      VIEWER,
    )
    expect(row).toMatchObject({
      kind: 'removed',
      name: 'Telia',
      doc_kind: 'doc_kind_supplier_invoice',
      door: 'intake_email',
      sent_by_viewer: false,
      outcome: { kind: 'removed', document_id: id(501) },
      actor: null,
      href: `/arkiv/dokument/${id(501)}`,
    })
  })
})

describe('duplicateRow', () => {
  const event = { event_id: id(80), occurred_at: '2026-12-16T14:02:00Z', actor: { type: 'user', id: VIEWER }, payload: { channel: 'upload', inbox_item_id: id(1), reason: 'duplicate_content' } }

  it('places a copy by the earlier one: its date and the verifikat that holds it', () => {
    const earlier = { ...item({ created_at: '2026-12-03T10:00:00Z' }), created_journal_entry_id: id(902), created_entry: entry({ id: id(902), voucher_number: 201 }) }
    const row = duplicateRow(event, earlier, VIEWER)
    expect(row).toMatchObject({
      kind: 'duplicate',
      name: 'Clas Ohlson AB',
      door: 'upload',
      sent_by_viewer: true,
      outcome: { kind: 'same_file', earlier_at: '2026-12-03T10:00:00Z', earlier: 'booked', voucher: 'A201' },
      href: `/bookkeeping/${id(902)}`,
    })
  })

  it('sends a copy of something still in the inbox to it', () => {
    const row = duplicateRow(event, item(), VIEWER)
    expect(row.outcome).toMatchObject({ earlier: 'inbox', voucher: null })
    expect(row.href).toBe(`/inkorg?fokus=${id(1)}`)
  })

  it('still lists a copy whose earlier item is gone', () => {
    expect(duplicateRow(event, null, VIEWER)).toMatchObject({ name: null, href: null, outcome: { earlier: null } })
  })
})

describe('bookingRow and proposalRow', () => {
  it('lists a verifikat the system booked from a bank row', () => {
    const row = bookingRow(
      { ...entry({ committed_actor_type: 'system', committed_actor_label: 'Kundbetalning med OCR' }), description: 'SPOTIFY', source_type: 'bank_transaction', committed_at: '2026-12-16T06:00:00Z' },
      VIEWER,
    )
    expect(row).toMatchObject({ name: 'Spotify', door: 'bank_feed', outcome: { kind: 'booked', voucher: 'A218' }, actor: { type: 'system', label: 'Kundbetalning med OCR' } })
  })

  it('opens the one verifikat an approved proposal posted', () => {
    const op = { id: id(30), operation_number: 128, title: 'Bokför kvitto', title_i18n: null, status: 'committed', resolved_at: '2026-12-16T08:00:00Z', result_data: { journal_entry_id: id(903) } }
    expect(proposalRow(op).row.href).toBe(`/bookkeeping/${id(903)}`)
    expect(proposalRow({ ...op, status: 'rejected' }).row).toMatchObject({ href: null, outcome: { kind: 'decided', status: 'rejected' } })
  })
})

describe('withoutEchoes', () => {
  it('keeps the row that says the most about one verifikat', () => {
    const underlagBooked = underlagRow(item({ created_journal_entry_id: id(900), created_entry: entry() }), VIEWER)
    const underlag: KindRead = { full: false, rows: [{ position: pos('2026-12-16T10:00:00Z', 'underlag', 1), row: underlagBooked }] }
    const echoed = proposalRow({ id: id(31), operation_number: 1, title: 'x', title_i18n: null, status: 'committed', resolved_at: '2026-12-16T10:00:00Z', result_data: { journal_entry_id: id(900) } })
    const own = proposalRow({ id: id(32), operation_number: 2, title: 'y', title_i18n: null, status: 'committed', resolved_at: '2026-12-16T09:00:00Z', result_data: { journal_entry_id: id(904) } })
    const proposals: KindRead = {
      full: false,
      rows: [
        { position: pos('2026-12-16T10:00:00Z', 'proposal', 31), row: echoed.row },
        { position: pos('2026-12-16T09:00:00Z', 'proposal', 32), row: own.row },
      ],
    }
    const bookings: KindRead = {
      full: false,
      rows: [
        { position: pos('2026-12-16T10:00:00Z', 'booking', 900), row: { ...own.row, key: 'b900' } },
        { position: pos('2026-12-16T09:00:00Z', 'booking', 904), row: { ...own.row, key: 'b904' } },
        { position: pos('2026-12-16T08:00:00Z', 'booking', 905), row: { ...own.row, key: 'b905' } },
      ],
    }
    const entryIdsByRow = new Map([
      [echoed.row.key, echoed.entryIds],
      [own.row.key, own.entryIds],
    ])
    withoutEchoes({ underlag, proposals, entryIdsByRow, bookings })
    expect(proposals.rows.map((r) => r.row?.key ?? null)).toEqual([null, own.row.key])
    expect(bookings.rows.map((r) => r.row?.key ?? null)).toEqual([null, null, 'b905'])
  })
})

describe('readGjortPage', () => {
  let mock: ReturnType<typeof createTableMockSupabase>

  beforeEach(() => {
    mock = createTableMockSupabase({
      invoice_inbox_items: { data: [item({ created_journal_entry_id: id(900), created_entry: entry() })] },
      suggestion_log: { data: [] },
      processing_history: { data: [] },
      journal_entries: {
        data: [{ ...entry({ id: id(905), committed_actor_type: 'cron' }), description: 'Avskrivning', source_type: 'depreciation', committed_at: '2026-12-16T15:00:00Z' }],
      },
      pending_operations: { data: [] },
    })
  })

  it('lists every kind newest first, each read for the company alone', async () => {
    const page = await readGjortPage(mock.supabase as never, COMPANY, VIEWER)
    expect(page.rows.map((r) => r.key)).toEqual([`booking:${id(905)}`, `underlag:${id(1)}`])
    expect(page.next_cursor).toBeNull()
    for (const table of ['invoice_inbox_items', 'suggestion_log', 'processing_history', 'journal_entries', 'pending_operations']) {
      expect(mock.findCalls(table, 'eq')).toContainEqual(['company_id', COMPANY])
      expect(mock.findCalls(table, 'limit')).toEqual([[30]])
    }
    expect(mock.findCalls('suggestion_log', 'eq')).toContainEqual(['outcome', 'dismissed'])
    expect(mock.findCalls('processing_history', 'eq')).toContainEqual(['event_type', 'DocumentDuplicateSkipped'])
  })

  it('reads the earlier copies of the duplicates in one read', async () => {
    mock.setTable('processing_history', {
      data: [
        { event_id: id(80), occurred_at: '2026-12-16T16:00:00Z', actor: { type: 'user', id: VIEWER }, payload: { channel: 'upload', inbox_item_id: id(1), reason: 'duplicate_content' } },
        { event_id: id(81), occurred_at: '2026-12-16T16:01:00Z', actor: { type: 'system', id: 'resend-inbound' }, payload: { channel: 'email', inbox_item_id: id(1), reason: 'duplicate_delivery' } },
      ],
    })
    mock.setTable('invoice_inbox_items', (calls) =>
      calls.some((c) => c.method === 'in')
        ? { data: [{ ...item(), created_journal_entry_id: id(900), created_entry: entry() }] }
        : { data: [] },
    )
    const page = await readGjortPage(mock.supabase as never, COMPANY, VIEWER)
    expect(page.rows.map((r) => r.key)).toEqual([`duplicate:${id(80)}`, `booking:${id(905)}`])
    expect(mock.findCalls('invoice_inbox_items', 'in')).toEqual([['id', [id(1)]]])
  })

  it('goes on below the cursor it is given', async () => {
    const cursor = encodeGjortCursor(pos('2026-12-16T15:00:00Z', 'booking', 905))
    mock.setTable('journal_entries', { data: [] })
    await readGjortPage(mock.supabase as never, COMPANY, VIEWER, { cursor })
    expect(mock.findCalls('journal_entries', 'or')).toContainEqual([`committed_at.lt.2026-12-16T15:00:00Z,and(committed_at.eq.2026-12-16T15:00:00Z,id.lt.${id(905)})`])
    expect(mock.findCalls('invoice_inbox_items', 'lt')).toEqual([['updated_at', '2026-12-16T15:00:00Z']])
  })

  it('fails the page when a read fails', async () => {
    mock.setTable('pending_operations', { error: { message: 'boom' } })
    await expect(readGjortPage(mock.supabase as never, COMPANY, VIEWER)).rejects.toThrow(/proposals read failed/)
  })
})

describe('Gjort with the inflow sorter on', () => {
  const linked = (over: Record<string, unknown> = {}) =>
    item({
      source: 'email',
      extracted_data: { supplier: { name: 'Påhittad Leverantör AB' }, documentKind: 'supplier_invoice', invoice: { invoiceNumber: '1234' } },
      sorted_as: 'link_invoice',
      sort_reason: 'reminder_invoice_number',
      concerns_supplier_invoice_id: id(700),
      document_hold: { file_name: 'paminnelse.pdf', upload_source: 'email', doc_type: null, journal_entry_id: null, entry: null },
      ...over,
    })

  it('lists a reminder or a copy the sorter linked as linked, opening its invoice, with what Ångra needs', () => {
    expect(underlagRow(linked() as never, VIEWER)).toMatchObject({
      key: `underlag:${id(1)}`,
      outcome: { kind: 'linked', inbox_item_id: id(1), supplier_invoice_id: id(700), role: 'reminder', number: '1234' },
      href: `/supplier-invoices/${id(700)}`,
      actor: null,
    })
    expect(underlagRow(linked({ sort_reason: 'copy_same_document' }) as never, VIEWER)?.outcome).toMatchObject({ kind: 'linked', role: 'copy' })
  })

  it('leaves out a credit note it linked: it still waits to be credited', () => {
    expect(underlagRow(linked({ sort_reason: 'credit_billing_reference' }) as never, VIEWER)).toBeNull()
  })

  it('lists a letter marked Klar as handled, saying who when it was not the viewer', () => {
    const letter = item({ sorted_as: 'task', sort_reason: 'authority_letter', handled_at: '2026-12-16T14:10:00Z', handled_by: VIEWER })
    expect(underlagRow(letter as never, VIEWER)).toMatchObject({ outcome: { kind: 'handled', inbox_item_id: id(1) }, actor: null, href: `/arkiv/dokument/${id(500)}` })
    expect(underlagRow({ ...letter, handled_by: OTHER } as never, VIEWER)?.actor).toEqual({ type: 'user', label: null, user_id: OTHER })
    // An open task still waits, in Att göra.
    expect(underlagRow(item({ sorted_as: 'task', sort_reason: 'authority_letter' }) as never, VIEWER)).toBeNull()
  })

  it('reads the sorted items only with the switch on, and reads as before without it', async () => {
    const mock = createTableMockSupabase({
      invoice_inbox_items: { data: [linked()] },
      suggestion_log: { data: [] },
      processing_history: { data: [] },
      journal_entries: { data: [] },
      pending_operations: { data: [] },
    })
    const on = await readGjortPage(mock.supabase as never, COMPANY, VIEWER, { sorter: true })
    expect(on.rows.map((r) => r.outcome.kind)).toEqual(['linked'])
    expect(mock.findCalls('invoice_inbox_items', 'or')[0][0]).toContain('concerns_supplier_invoice_id.not.is.null,handled_at.not.is.null')
    expect(String(mock.findCalls('invoice_inbox_items', 'select')[0][0])).toContain(INBOX_ITEM_SORTED_PLACE)

    mock.reset()
    await readGjortPage(mock.supabase as never, COMPANY, VIEWER)
    expect(mock.findCalls('invoice_inbox_items', 'or')[0][0]).not.toContain('concerns_supplier_invoice_id')
    expect(String(mock.findCalls('invoice_inbox_items', 'select')[0][0])).not.toContain('sorted_as')
  })
})

describe('what the viewer attested', () => {
  const attest = (invoice: Record<string, unknown> = {}) => ({
    id: id(70),
    decided_at: '2026-12-18T09:00:00+00:00',
    supplier_invoice_id: id(71),
    invoice: { status: 'approved', paid_amount: 0, bank_entered_at: null, supplier: { name: 'KONTORSVAROR AB' }, ...invoice },
  })

  it('opens the invoice, and may be undone while nothing is paid', () => {
    expect(attestRow(attest())).toMatchObject({
      key: `attest:${id(70)}`,
      kind: 'attest',
      name: 'Kontorsvaror AB',
      href: `/supplier-invoices/${id(71)}`,
      outcome: { kind: 'attested', supplier_invoice_id: id(71), undoable: true },
    })
    expect(attestRow(attest({ status: 'paid', paid_amount: 100 })).outcome).toMatchObject({ undoable: false })
    expect(attestRow(attest({ bank_entered_at: '2026-12-18T10:00:00Z' })).outcome).toMatchObject({ undoable: false })
  })

  it("reads only the viewer's own standing yes", async () => {
    const mock = createTableMockSupabase({ supplier_invoice_attestations: { data: [attest()] } })
    const page = await readGjortPage(mock.supabase as never, COMPANY, VIEWER)
    expect(page.rows.map((row) => row.key)).toEqual([`attest:${id(70)}`])
    expect(mock.findCalls('supplier_invoice_attestations', 'eq')).toEqual([['company_id', COMPANY], ['user_id', VIEWER], ['decision', 'approved']])
  })
})

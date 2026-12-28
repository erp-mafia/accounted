import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RECEIVE_SYNC_LEASE_MS, type DigitalMailboxConnection } from '../connections'
import type { MailboxReceiver, ReceiveAccount } from '../types'

const fileInboxDelivery = vi.hoisted(() => vi.fn())
const registryGet = vi.hoisted(() => vi.fn())
const recordArrival = vi.hoisted(() => vi.fn())
const recordDocumentArrival = vi.hoisted(() => vi.fn())
const linkArrivalOutputs = vi.hoisted(() => vi.fn())
const uploadDocument = vi.hoisted(() => vi.fn())

vi.mock('@/lib/extensions/registry', () => ({ extensionRegistry: { get: registryGet } }))
vi.mock('@/lib/intake/arrivals', () => ({
  recordArrival,
  recordDocumentArrival,
  linkArrivalOutputs,
  sanitiseArrivalJson: (v: unknown) => v,
}))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  uploadDocument,
}))

import { UNREADABLE_FILE_ERROR } from '@/lib/documents/inbox-error-text'
import { deliverAnnouncedDocument, deliverMailboxDocument, InboxUnavailableError, resolveInboxOwner, syncConnection } from '../receive'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never

/**
 * A chainable stub of the few service-role reads and writes receive.ts makes:
 * arrivals lookups answer from `knownArrivals`, company_members from
 * `members`, connection updates and inserted rows are recorded. The connection's run lease
 * (receive_sync_lease_until) is one value: a claim or a release lands only
 * when its condition holds at the moment it resolves, as one conditional
 * UPDATE does under Postgres row locking.
 */
function serviceStub(opts: { knownArrivals?: Set<string>; members?: Array<{ user_id: string; role: string }>; leaseUntil?: string } = {}) {
  const known = opts.knownArrivals ?? new Set<string>()
  const members = opts.members ?? [{ user_id: 'owner-1', role: 'owner' }]
  const updates: Array<Record<string, unknown>> = []
  const inserted: Array<Record<string, unknown>> = []
  const lease = { until: opts.leaseUntil ?? '1970-01-01T00:00:00.000Z' }
  const from = (table: string) => {
    const filters: Record<string, unknown> = {}
    const atMost: Record<string, string> = {}
    let leasePatch: string | null = null
    const chain: Record<string, unknown> = {}
    const self = () => chain
    chain.select = self
    chain.order = self
    chain.limit = self
    chain.eq = (col: string, val: unknown) => {
      filters[col] = val
      return chain
    }
    chain.lte = (col: string, val: string) => {
      atMost[col] = val
      return chain
    }
    chain.update = (patch: Record<string, unknown>) => {
      if (table === 'digital_mailbox_connections' && 'receive_sync_lease_until' in patch) leasePatch = String(patch.receive_sync_lease_until)
      else updates.push(patch)
      return chain
    }
    chain.insert = (row: Record<string, unknown>) => {
      inserted.push({ table, ...row })
      return chain
    }
    chain.single = async () => ({ data: { id: `row-${inserted.length}` }, error: null })
    chain.maybeSingle = async () => {
      if (table === 'arrivals') return { data: known.has(String(filters.source_ref)) ? { id: 'a' } : null, error: null }
      if (table === 'company_members') {
        const hit = members.find((m) => (filters.user_id ? m.user_id === filters.user_id : m.role === filters.role))
        return { data: hit ? { user_id: hit.user_id } : null, error: null }
      }
      return { data: null, error: null }
    }
    // Awaiting an update chain.
    chain.then = (resolve: (v: unknown) => unknown) => {
      if (leasePatch !== null) {
        const holds =
          'receive_sync_lease_until' in atMost
            ? Date.parse(lease.until) <= Date.parse(atMost.receive_sync_lease_until)
            : filters.receive_sync_lease_until === lease.until
        if (holds) lease.until = leasePatch
        return resolve({ data: holds ? [{ id: filters.id }] : [], error: null })
      }
      return resolve({ data: null, error: null })
    }
    return chain
  }
  return { client: { from } as unknown as SupabaseClient, updates, inserted, lease }
}

const connection: DigitalMailboxConnection = {
  id: 'conn-1',
  company_id: '11111111-1111-4111-8111-111111111111',
  provider: 'kivra',
  receive_state: 'active',
  account_ref: 'ck1',
  mailbox_ref: null,
  receive_since: '2026-09-01T00:00:00Z',
  receive_connected_by: 'user-1',
  receive_connected_at: '2026-10-01T00:00:00Z',
  receive_ended_at: null,
  last_synced_at: null,
  send_state: 'off',
  tenant_ref: null,
  send_activated_by: null,
  send_activated_at: null,
  last_error: null,
  last_error_at: null,
  provider_meta: {},
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
}

const pdf = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer

function receiver(overrides: Partial<MailboxReceiver> = {}): MailboxReceiver {
  return {
    listDocuments: vi.fn(async () => []),
    getDocument: vi.fn(async (_account, ref: string) => ({
      document: {
        ref,
        receivedAt: '2026-10-10T00:00:00Z',
        subject: `Faktura ${ref}`,
        senderName: 'Leverantör AB',
        senderOrgNumber: '4420059216',
        kind: 'invoice' as const,
        meta: { type: 'invoice' },
      },
      files: [
        { name: `${ref}.pdf`, contentType: 'application/pdf', bytes: pdf('%PDF-1.4 main') },
        { name: `${ref}-spec.pdf`, contentType: 'application/pdf', bytes: pdf('%PDF-1.4 spec') },
      ],
    })),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  registryGet.mockResolvedValue({ services: { fileInboxDelivery } })
  fileInboxDelivery.mockResolvedValue({ document_id: 'doc-1', inbox_item_id: 'item-1', deduplicated: false })
  recordDocumentArrival.mockResolvedValue({ arrival: { id: 'arr-1', company_id: connection.company_id }, created: true })
  uploadDocument.mockResolvedValue({ id: 'doc-2' })
})

describe('deliverMailboxDocument', () => {
  it('files the first part as the inbox item, archives the rest under the same arrival', async () => {
    const { client } = serviceStub()
    const outcome = await deliverMailboxDocument(client, {
      connection,
      receiver: receiver(),
      ref: 'c1',
      ownerId: 'user-1',
      actor: { type: 'cron', label: 'Kivra' },
      log,
    })
    expect(outcome).toBe('filed')
    expect(fileInboxDelivery).toHaveBeenCalledWith(client, expect.objectContaining({
      userId: 'user-1',
      companyId: connection.company_id,
      kindHint: 'supplier_invoice',
      senderName: 'Leverantör AB',
      channelContext: { intake_source: 'kivra', external_ref: 'c1', mailbox_kind: 'invoice' },
      // The mailbox's fetch, never the person who connected it: a repeat is Kivra's, not their upload.
      systemActorId: 'kivra-mailbox',
      file: expect.objectContaining({ name: 'c1.pdf', type: 'application/pdf' }),
    }))
    expect(recordDocumentArrival).toHaveBeenCalledWith(client, expect.objectContaining({
      source: 'kivra',
      sourceRef: 'c1',
      documentId: 'doc-1',
      inboxItemId: 'item-1',
      sender: { name: 'Leverantör AB', org_number: '4420059216' },
    }))
    expect(uploadDocument).toHaveBeenCalledTimes(1)
    expect(linkArrivalOutputs).toHaveBeenCalledWith(client, { id: 'arr-1', company_id: connection.company_id }, [
      { kind: 'document', id: 'doc-2', role: 'attachment' },
    ])
  })

  it('answers already without calling the provider when an arrival records the document', async () => {
    const { client } = serviceStub({ knownArrivals: new Set(['c1']) })
    const r = receiver()
    await expect(
      deliverMailboxDocument(client, { connection, receiver: r, ref: 'c1', ownerId: 'user-1', actor: { type: 'cron' }, log }),
    ).resolves.toBe('already')
    expect(r.getDocument).not.toHaveBeenCalled()
    expect(fileInboxDelivery).not.toHaveBeenCalled()
  })

  it('files each part as what its bytes show, whatever type the mailbox gives, and leaves a web page out', async () => {
    const { client } = serviceStub()
    const { document } = await receiver().getDocument({} as never, 'c1')
    const r = receiver({
      getDocument: vi.fn(async () => ({
        document,
        files: [
          { name: 'c1', contentType: 'application/octet-stream', bytes: pdf('%PDF-1.4 main') },
          { name: 'c1-foto.pdf', contentType: 'application/pdf', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]).buffer },
          { name: 'c1.pdf', contentType: 'image/pdf', bytes: pdf('<html>%PDF-1.4</html>') },
        ],
      })),
    })
    await expect(
      deliverMailboxDocument(client, { connection, receiver: r, ref: 'c1', ownerId: 'user-1', actor: { type: 'cron' }, log }),
    ).resolves.toBe('filed')
    expect(fileInboxDelivery.mock.calls.map(([, delivery]) => [delivery.file.name, delivery.file.type])).toEqual([['c1', 'application/pdf']])
    expect(uploadDocument.mock.calls.map(([, , , file]) => [file.name, file.type])).toEqual([['c1-foto.pdf', 'image/jpeg']])
  })

  describe('a file called a PDF, or nothing that says what it is, whose content is neither a PDF nor a picture', () => {
    const PAGE = '<!DOCTYPE html><html>Logga in</html>'
    const WEB_PAGE = { name: 'faktura.pdf', contentType: 'application/pdf', bytes: pdf(PAGE) }

    /** One delivery of these files, and the rows it left in the Inkorg. */
    async function deliver(files: Array<{ name: string; contentType: string; bytes: ArrayBuffer }>) {
      recordArrival.mockResolvedValue({ arrival: { id: 'arr-1', company_id: connection.company_id }, created: true })
      const { client, inserted } = serviceStub()
      const { document } = await receiver().getDocument({} as never, 'c1')
      const outcome = await deliverMailboxDocument(client, {
        connection,
        receiver: receiver({ getDocument: vi.fn(async () => ({ document, files })) }),
        ref: 'c1',
        ownerId: 'user-1',
        actor: { type: 'cron' },
        log,
      })
      return { outcome, inserted }
    }
    const ROW = {
      table: 'invoice_inbox_items',
      company_id: connection.company_id,
      user_id: 'user-1',
      source: 'upload',
      status: 'error',
      error_message: UNREADABLE_FILE_ERROR,
      email_subject: 'Faktura c1',
      raw_email_payload: { attachment_name: 'faktura.pdf', mime: 'application/pdf' },
      channel_context: { intake_source: 'kivra', external_ref: 'c1', mailbox_kind: 'invoice' },
    }

    it.each([
      ['a web page called a PDF', WEB_PAGE],
      ['a web page called image/pdf', { ...WEB_PAGE, contentType: 'image/pdf' }],
      ['a web page called nothing that says what it is', { ...WEB_PAGE, name: 'c1', contentType: 'application/octet-stream' }],
      ['an empty file', { ...WEB_PAGE, bytes: new ArrayBuffer(0) }],
    ])('%s leaves a row that says so, and an arrival, so no run fetches it again', async (_what, file) => {
      const { outcome, inserted } = await deliver([file])

      expect(outcome).toBe('no_file')
      expect(fileInboxDelivery).not.toHaveBeenCalled()
      expect(recordArrival).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sourceRef: 'c1', sourceMeta: expect.objectContaining({ skipped: 'unreadable_file' }) }),
      )
      expect(inserted).toEqual([expect.objectContaining({ ...ROW, raw_email_payload: { attachment_name: file.name, mime: file.contentType } })])
      expect(linkArrivalOutputs).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'arr-1' }), [
        { kind: 'inbox_item', id: 'row-1', role: 'attachment' },
      ])
    })

    it('a file of a type the Inkorg does not take leaves none', async () => {
      const { outcome, inserted } = await deliver([{ name: 'avtal.docx', contentType: 'application/octet-stream', bytes: pdf('PK') }])
      expect(outcome).toBe('no_file')
      expect(inserted).toEqual([])
    })

    it('does not keep the readable file of the same delivery out', async () => {
      const { outcome, inserted } = await deliver([WEB_PAGE, { name: 'spec.pdf', contentType: 'application/pdf', bytes: pdf('%PDF-1.4 spec') }])

      expect(outcome).toBe('filed')
      expect(fileInboxDelivery.mock.calls.map(([, delivery]) => delivery.file.name)).toEqual(['spec.pdf'])
      expect(inserted).toEqual([expect.objectContaining(ROW)])
    })
  })

  it('records a letter with no file part as an arrival, so it is not fetched again', async () => {
    const { client } = serviceStub()
    const r = receiver({
      getDocument: vi.fn(async () => ({
        document: { ref: 'c2', receivedAt: null, subject: 'Hej', senderName: null, senderOrgNumber: null, kind: 'other' as const, meta: {} },
        files: [],
      })),
    })
    await expect(
      deliverMailboxDocument(client, { connection, receiver: r, ref: 'c2', ownerId: 'user-1', actor: { type: 'cron' }, log }),
    ).resolves.toBe('no_file')
    expect(recordArrival).toHaveBeenCalledWith(client, expect.objectContaining({ source: 'kivra', sourceRef: 'c2', sourceMeta: expect.objectContaining({ skipped: 'no_file_part' }) }))
    expect(fileInboxDelivery).not.toHaveBeenCalled()
  })

  it('refuses when the deployment has no inbox extension', async () => {
    registryGet.mockResolvedValue(undefined)
    const { client } = serviceStub()
    await expect(
      deliverMailboxDocument(client, { connection, receiver: receiver(), ref: 'c1', ownerId: 'user-1', actor: { type: 'cron' }, log }),
    ).rejects.toBeInstanceOf(InboxUnavailableError)
  })
})

describe('syncConnection', () => {
  it('files what is new, skips what is known, caps the run and records the sync', async () => {
    const { client, updates } = serviceStub({ knownArrivals: new Set(['known']) })
    const r = receiver({
      listDocuments: vi.fn(async () => [
        { ref: 'c3', receivedAt: '2026-10-12T00:00:00Z' },
        { ref: 'known', receivedAt: '2026-10-01T00:00:00Z' },
        { ref: 'c1', receivedAt: '2026-10-10T00:00:00Z' },
        { ref: 'c2', receivedAt: '2026-10-11T00:00:00Z' },
      ]),
    })
    const result = await syncConnection(client, { connection, receiver: r, actor: { type: 'cron' }, log, maxDocuments: 2 })
    expect(result).toEqual({ filed: 2, already: 1, noFile: 0, failed: 0, more: true })
    expect(r.listDocuments).toHaveBeenCalledWith({ accountRef: 'ck1', mailboxRef: null }, new Date('2026-09-01T00:00:00Z'))
    // Oldest first.
    expect((r.getDocument as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual(['c1', 'c2'])
    expect(updates.at(-1)).toMatchObject({ last_error: null })
    expect(updates.at(-1)?.last_synced_at).toEqual(expect.any(String))
  })

  it('counts a failing document and keeps going, with the reason on the connection', async () => {
    const { client, updates } = serviceStub()
    const r = receiver({
      listDocuments: vi.fn(async () => [
        { ref: 'bad', receivedAt: '2026-10-10T00:00:00Z' },
        { ref: 'good', receivedAt: '2026-10-11T00:00:00Z' },
      ]),
    })
    ;(r.getDocument as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('provider down'))
    const result = await syncConnection(client, { connection, receiver: r, actor: { type: 'cron' }, log })
    expect(result).toMatchObject({ filed: 1, failed: 1 })
    expect(updates.at(-1)).toMatchObject({ last_error: 'provider down' })
  })

  it('files a document once when two runs of the mailbox start together', async () => {
    // Production, 2026-11-30 and 2026-12-01: right after Kivra confirmed a connection the page
    // asked for a run two or three times within seconds, and every run filed the same Kivra
    // documents, so the Inkorg showed each one two or three times.
    const { client, updates } = serviceStub()
    const r = receiver({
      listDocuments: vi.fn(async () => [
        { ref: 'c1', receivedAt: '2026-10-10T00:00:00Z' },
        { ref: 'c2', receivedAt: '2026-10-11T00:00:00Z' },
      ]),
    })
    const [first, second] = await Promise.all([
      syncConnection(client, { connection, receiver: r, actor: { type: 'user', user_id: 'user-1' }, log }),
      syncConnection(client, { connection, receiver: r, actor: { type: 'user', user_id: 'user-1' }, log }),
    ])
    expect(fileInboxDelivery.mock.calls.map((c) => c[1].channelContext.external_ref)).toEqual(['c1', 'c2'])
    expect(first).toEqual({ filed: 2, already: 0, noFile: 0, failed: 0, more: false })
    // The run that found the mailbox taken files nothing and says the rest follows.
    expect(second).toEqual({ filed: 0, already: 0, noFile: 0, failed: 0, more: true })
    expect(r.listDocuments).toHaveBeenCalledTimes(1)
    expect(updates.filter((u) => 'last_synced_at' in u)).toHaveLength(1)
  })

  it('gives the mailbox back when the run ends, also when the listing fails', async () => {
    const { client, lease } = serviceStub()
    await syncConnection(client, { connection, receiver: receiver(), actor: { type: 'cron' }, log })
    expect(Date.parse(lease.until)).toBeLessThanOrEqual(Date.now())
    const failing = receiver({ listDocuments: vi.fn(async () => Promise.reject(new Error('kivra down'))) })
    await expect(syncConnection(client, { connection, receiver: failing, actor: { type: 'cron' }, log })).rejects.toThrow('kivra down')
    expect(Date.parse(lease.until)).toBeLessThanOrEqual(Date.now())
    // The next run is not kept out.
    const next = receiver({ listDocuments: vi.fn(async () => [{ ref: 'c1', receivedAt: '2026-10-10T00:00:00Z' }]) })
    await expect(syncConnection(client, { connection, receiver: next, actor: { type: 'cron' }, log })).resolves.toMatchObject({ filed: 1 })
  })

  it('starts no document past half its lease and leaves the rest to the next run', async () => {
    const { client } = serviceStub()
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    const base = receiver()
    const r = receiver({
      listDocuments: vi.fn(async () => [
        { ref: 'c1', receivedAt: '2026-10-10T00:00:00Z' },
        { ref: 'c2', receivedAt: '2026-10-11T00:00:00Z' },
      ]),
      // Filing c1 takes the run past half its lease.
      getDocument: vi.fn(async (account: ReceiveAccount, ref: string) => {
        clock.mockReturnValue(start + RECEIVE_SYNC_LEASE_MS / 2 + 1)
        return base.getDocument(account, ref)
      }),
    })
    try {
      await expect(syncConnection(client, { connection, receiver: r, actor: { type: 'cron' }, log })).resolves.toMatchObject({ filed: 1, more: true })
    } finally {
      clock.mockRestore()
    }
    expect(fileInboxDelivery.mock.calls.map((c) => c[1].channelContext.external_ref)).toEqual(['c1'])
  })

  it('leaves a mailbox to the run that holds it, and takes one whose holder died', async () => {
    const held = serviceStub({ leaseUntil: new Date(Date.now() + 60_000).toISOString() })
    const r = receiver({ listDocuments: vi.fn(async () => [{ ref: 'c1', receivedAt: '2026-10-10T00:00:00Z' }]) })
    await expect(syncConnection(held.client, { connection, receiver: r, actor: { type: 'cron' }, log })).resolves.toMatchObject({ filed: 0, more: true })
    expect(r.listDocuments).not.toHaveBeenCalled()
    const expired = serviceStub({ leaseUntil: new Date(Date.now() - 1_000).toISOString() })
    await expect(syncConnection(expired.client, { connection, receiver: r, actor: { type: 'cron' }, log })).resolves.toMatchObject({ filed: 1 })
  })

  it('does nothing for a connection that is not active', async () => {
    const { client } = serviceStub()
    const r = receiver()
    await expect(
      syncConnection(client, { connection: { ...connection, receive_state: 'pending' }, receiver: r, actor: { type: 'cron' }, log }),
    ).resolves.toEqual({ filed: 0, already: 0, noFile: 0, failed: 0, more: false })
    expect(r.listDocuments).not.toHaveBeenCalled()
  })
})

describe('deliverAnnouncedDocument', () => {
  const webhook = { type: 'webhook' as const, label: 'Kivra' }

  /** Arrivals that recordDocumentArrival records, as the arrivals table does. */
  function recording(known: Set<string>) {
    recordDocumentArrival.mockImplementation(async (_service: unknown, a: { sourceRef: string }) => {
      known.add(a.sourceRef)
      return { arrival: { id: `arr-${a.sourceRef}`, company_id: connection.company_id }, created: true }
    })
  }

  it('files a document once when its webhook arrives while a run of the mailbox files it', async () => {
    const known = new Set<string>()
    recording(known)
    const { client } = serviceStub({ knownArrivals: known })
    const base = receiver()
    const r = receiver({
      listDocuments: vi.fn(async () => [{ ref: 'c1', receivedAt: '2026-10-10T00:00:00Z' }]),
      // Fetching the document takes a moment, so each side has read "no arrival" before either records one.
      getDocument: vi.fn(async (account: ReceiveAccount, ref: string) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return base.getDocument(account, ref)
      }),
    })
    const [, announced] = await Promise.all([
      syncConnection(client, { connection, receiver: r, actor: { type: 'cron' }, log }),
      deliverAnnouncedDocument(client, { connection, receiver: r, ref: 'c1', ownerId: 'owner-1', actor: webhook, log }, { retryMs: 10 }),
    ])
    expect(fileInboxDelivery.mock.calls.map((c) => c[1].channelContext.external_ref)).toEqual(['c1'])
    expect(['filed', 'already']).toContain(announced)
  })

  it('waits for a mailbox another webhook holds, so two documents announced together are both filed', async () => {
    const known = new Set<string>()
    recording(known)
    const { client, lease } = serviceStub({ knownArrivals: known })
    const r = receiver()
    const outcomes = await Promise.all(
      ['c1', 'c2'].map((ref) => deliverAnnouncedDocument(client, { connection, receiver: r, ref, ownerId: 'owner-1', actor: webhook, log }, { retryMs: 10 })),
    )
    expect(outcomes).toEqual(['filed', 'filed'])
    expect(fileInboxDelivery.mock.calls.map((c) => c[1].channelContext.external_ref).sort()).toEqual(['c1', 'c2'])
    expect(Date.parse(lease.until)).toBeLessThanOrEqual(Date.now())
  })

  it('leaves a mailbox still held after the wait, and gives the mailbox back after filing', async () => {
    const held = serviceStub({ leaseUntil: new Date(Date.now() + 60_000).toISOString() })
    const r = receiver()
    await expect(
      deliverAnnouncedDocument(held.client, { connection, receiver: r, ref: 'c1', ownerId: 'owner-1', actor: webhook, log }, { waitMs: 30, retryMs: 10 }),
    ).resolves.toBe('left_to_run')
    expect(r.getDocument).not.toHaveBeenCalled()
    const free = serviceStub()
    await expect(deliverAnnouncedDocument(free.client, { connection, receiver: r, ref: 'c1', ownerId: 'owner-1', actor: webhook, log })).resolves.toBe('filed')
    expect(Date.parse(free.lease.until)).toBeLessThanOrEqual(Date.now())
  })
})

describe('resolveInboxOwner', () => {
  it('prefers the member who connected, else the first owner', async () => {
    expect(await resolveInboxOwner(serviceStub({ members: [{ user_id: 'user-1', role: 'admin' }, { user_id: 'owner-1', role: 'owner' }] }).client, connection)).toBe('user-1')
    expect(await resolveInboxOwner(serviceStub({ members: [{ user_id: 'owner-1', role: 'owner' }] }).client, connection)).toBe('owner-1')
    expect(await resolveInboxOwner(serviceStub({ members: [] }).client, connection)).toBeNull()
  })
})

/**
 * What the Kivra and Billo door files, pinned for the inflow sorter's move
 * (lib/intake/sorter.ts): the inbox delivery it hands the pipeline, the
 * arrival, the further parts, and for a letter with no file part an arrival
 * with nothing filed. The door never reads the inflow_sorter switch: it files
 * the same with the switch off and on, and the sorter places the item where
 * the reading lands (uploadAndExtract), from the item it reads back. The move
 * added one key to what it files: the mailbox's own kind in channel_context
 * (mailbox_kind), the door's word the sorter reads below the reading.
 */
describe('the digital mailbox door, pinned', () => {
  const BILLO: DigitalMailboxConnection = { ...connection, id: 'conn-2', provider: 'billo' }

  function deliveryOf(kind: 'invoice' | 'receipt' | 'letter' | 'other', files: Array<{ name: string; bytes: ArrayBuffer }>) {
    return receiver({
      getDocument: vi.fn(async (_account, ref: string) => ({
        document: { ref, receivedAt: '2026-10-10T00:00:00Z', subject: `Brev ${ref}`, senderName: 'Avsändare AB', senderOrgNumber: '4420059216', kind, meta: { type: kind } },
        files: files.map((f) => ({ name: f.name, contentType: 'application/pdf', bytes: f.bytes })),
      })),
    })
  }

  /** Everything the door handed on, file bytes aside. */
  function handedOn() {
    return {
      delivered: fileInboxDelivery.mock.calls.map(([, input]) => ({ ...input, file: { name: input.file.name, type: input.file.type } })),
      documentArrivals: recordDocumentArrival.mock.calls.map(([, input]) => ({ ...input })),
      bareArrivals: recordArrival.mock.calls.map(([, input]) => ({ ...input })),
      parts: uploadDocument.mock.calls.map(([, userId, companyId, file, options]) => ({ userId, companyId, name: file.name, options })),
    }
  }

  const SWITCH = ['INFLOW_SORTER_COMPANY_IDS', 'ATT_GORA_LIST_COMPANY_IDS', 'BOOKING_SCREEN_COMPANY_IDS'] as const

  it.each([
    ['off', ''],
    ['on', connection.company_id],
  ])('files the same with the inflow sorter %s', async (_state, companies) => {
    for (const name of SWITCH) vi.stubEnv(name, companies)
    try {
      const cases = [
        { conn: connection, kind: 'invoice' as const, ref: 'k-invoice', kindHint: 'supplier_invoice' },
        { conn: connection, kind: 'letter' as const, ref: 'k-letter', kindHint: null },
        { conn: connection, kind: 'other' as const, ref: 'k-other', kindHint: null },
        { conn: BILLO, kind: 'receipt' as const, ref: 'b-receipt', kindHint: 'receipt' },
        { conn: BILLO, kind: 'letter' as const, ref: 'b-letter', kindHint: null },
      ]
      for (const c of cases) {
        vi.clearAllMocks()
        registryGet.mockResolvedValue({ services: { fileInboxDelivery } })
        fileInboxDelivery.mockResolvedValue({ document_id: 'doc-1', inbox_item_id: 'item-1', deduplicated: false })
        recordDocumentArrival.mockResolvedValue({ arrival: { id: 'arr-1', company_id: connection.company_id }, created: true })
        uploadDocument.mockResolvedValue({ id: 'doc-2' })
        const { client } = serviceStub()
        const r = deliveryOf(c.kind, [
          { name: `${c.ref}.pdf`, bytes: pdf('%PDF-1.4 main') },
          { name: `${c.ref}-bilaga.pdf`, bytes: pdf('%PDF-1.4 part') },
        ])
        await expect(
          deliverMailboxDocument(client, { connection: c.conn, receiver: r, ref: c.ref, ownerId: 'user-1', actor: { type: 'cron', label: 'run' }, log }),
        ).resolves.toBe('filed')
        const provider = c.conn.provider
        expect(handedOn()).toEqual({
          delivered: [
            {
              userId: 'user-1',
              companyId: connection.company_id,
              file: { name: `${c.ref}.pdf`, type: 'application/pdf' },
              kindHint: c.kindHint,
              senderName: 'Avsändare AB',
              subject: `Brev ${c.ref}`,
              receivedAt: '2026-10-10T00:00:00Z',
              // The one key the inflow sorter's move added: the mailbox's own kind, the door's word, never a kind hint.
              channelContext: { intake_source: provider, external_ref: c.ref, mailbox_kind: c.kind },
              systemActorId: `${provider}-mailbox`,
            },
          ],
          documentArrivals: [
            {
              companyId: connection.company_id,
              source: provider,
              documentId: 'doc-1',
              inboxItemId: 'item-1',
              sourceRef: c.ref,
              fetchedBy: { type: 'cron', label: 'run' },
              sender: { name: 'Avsändare AB', org_number: '4420059216' },
              subject: `Brev ${c.ref}`,
              receivedAt: '2026-10-10T00:00:00Z',
              sourceMeta: { kind: c.kind, provider_meta: { type: c.kind } },
            },
          ],
          bareArrivals: [],
          parts: [{ userId: 'user-1', companyId: connection.company_id, name: `${c.ref}-bilaga.pdf`, options: { upload_source: 'api', dedupeByContent: true } }],
        })
      }

      // A letter with no file part: an arrival with nothing filed, so it is not fetched again.
      vi.clearAllMocks()
      const { client } = serviceStub()
      await expect(
        deliverMailboxDocument(client, { connection: BILLO, receiver: deliveryOf('letter', []), ref: 'b-text', ownerId: 'user-1', actor: { type: 'cron', label: 'run' }, log }),
      ).resolves.toBe('no_file')
      expect(handedOn()).toEqual({
        delivered: [],
        documentArrivals: [],
        bareArrivals: [
          {
            companyId: connection.company_id,
            source: 'billo',
            sourceRef: 'b-text',
            receivedAt: '2026-10-10T00:00:00Z',
            sender: { name: 'Avsändare AB', org_number: '4420059216' },
            subject: 'Brev b-text',
            fetchedBy: { type: 'cron', label: 'run' },
            sourceMeta: { kind: 'letter', provider_meta: { type: 'letter' }, skipped: 'no_file_part' },
          },
        ],
        parts: [],
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

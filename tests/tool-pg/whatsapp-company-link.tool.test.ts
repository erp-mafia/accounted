/**
 * A customer with no login links their WhatsApp number to a byrå's client
 * company (#5188), end to end over a real PostgREST and Postgres with every
 * migration: the bookkeeper makes the link in settings, the customer's phone
 * sends the code it carries to the webhook, the number is bound to that
 * company alone and the customer is told which company, their receipt is
 * filed there as the member who made the link, and the link stops once that
 * member no longer keeps the books there. The member's own WhatsApp link is
 * left as it was. Only Meta is stood in for (its sends and its media), and
 * the shared upload funnel, whose storage is not part of this harness.
 */
import crypto from 'node:crypto'
import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const harness = vi.hoisted(() => ({ client: null as unknown, url: 'http://whatsapp-company-link.invalid' }))

// The app makes its service clients from the environment: here both are the
// harness's real client over PostgREST.
vi.mock('@/lib/supabase/service-client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supabase/service-client')>('@/lib/supabase/service-client')
  return {
    ...actual,
    createServiceRoleClient: vi.fn((url: string, key: string, options?: unknown) =>
      url === harness.url ? harness.client : actual.createServiceRoleClient(url, key, options as never),
    ),
  }
})
vi.mock('@/lib/supabase/server', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supabase/server')>('@/lib/supabase/server')
  return { ...actual, createServiceClient: vi.fn(() => harness.client) }
})

vi.mock('@/extensions/general/whatsapp-inbox/lib/graph-api', async () => {
  const actual = await vi.importActual<typeof import('@/extensions/general/whatsapp-inbox/lib/graph-api')>(
    '@/extensions/general/whatsapp-inbox/lib/graph-api',
  )
  return {
    ...actual,
    sendText: vi.fn().mockResolvedValue({ ok: true, wamid: 'wamid.OUT', errorDetail: null, failure: null }),
    sendReaction: vi.fn().mockResolvedValue(undefined),
    markReadWithTyping: vi.fn().mockResolvedValue(undefined),
    downloadMedia: vi.fn(),
    lookupMedia: vi.fn(),
    getDisplayPhoneNumber: vi.fn().mockResolvedValue(null),
  }
})
// The webhook defers media processing; the test runs it itself, in order.
vi.mock('@/extensions/general/whatsapp-inbox/lib/process-inbound', async () => {
  const actual = await vi.importActual<typeof import('@/extensions/general/whatsapp-inbox/lib/process-inbound')>(
    '@/extensions/general/whatsapp-inbox/lib/process-inbound',
  )
  return { ...actual, kickInboundProcessing: vi.fn() }
})
vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', () => ({ uploadAndExtract: vi.fn() }))

import { whatsappInboxExtension } from '@/extensions/general/whatsapp-inbox'
import { downloadMedia, sendText } from '@/extensions/general/whatsapp-inbox/lib/graph-api'
import { kickInboundProcessing, processInboundMessage } from '@/extensions/general/whatsapp-inbox/lib/process-inbound'
import { mintLinkCode } from '@/extensions/general/whatsapp-inbox/lib/linking'
import { TEMPLATE } from '@/extensions/general/whatsapp-inbox/lib/messages'
import { resolveRoutedCompany } from '@/extensions/general/whatsapp-inbox/lib/routing'
import { uploadAndExtract } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import type { ExtensionContext } from '@/lib/extensions/types'
import type { WhatsAppPhoneLink } from '@/types'
import { insertAuthUser, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { testRoutes } from '@/tests/helpers'
import { createToolPgClient } from './client'

const SECRET = 'meta-app-secret'
const sendTextMock = vi.mocked(sendText)
const kickMock = vi.mocked(kickInboundProcessing)
const uploadMock = vi.mocked(uploadAndExtract)

function route(method: string, path: string) {
  return testRoutes(whatsappInboxExtension).find((r) => r.method === method && r.path === path)!
}

/** A number no other test uses: 4670 and seven random digits. */
function phone(): string {
  return `4670${String(crypto.randomInt(0, 10_000_000)).padStart(7, '0')}`
}

/** What Meta posts when a phone sends a message: signed with the app secret. */
function webhook(from: string, message: Record<string, unknown>, profileName = 'Kund'): Request {
  const raw = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '46760507339', phone_number_id: 'pnid' },
              contacts: [{ wa_id: from, profile: { name: profileName } }],
              messages: [{ from, id: `wamid.${randomUUID()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
            },
          },
        ],
      },
    ],
  })
  const signature = 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw, 'utf8').digest('hex')
  return new Request('http://localhost:3000/api/extensions/ext/whatsapp-inbox/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature },
    body: raw,
  })
}

function ctx(userId: string, companyId: string): ExtensionContext {
  return { userId, companyId, extensionId: 'whatsapp-inbox', supabase: harness.client } as unknown as ExtensionContext
}

async function activeLinks(where: string, value: string) {
  const { rows } = await getPool().query<{
    id: string
    user_id: string | null
    company_id: string | null
    created_by: string | null
    wa_profile_name: string | null
  }>(
    `SELECT id, user_id, company_id, created_by, wa_profile_name FROM public.whatsapp_phone_links
      WHERE ${where} = $1 AND revoked_at IS NULL`,
    [value],
  )
  return rows
}

describe('a customer links their WhatsApp to a client company, over a real PostgREST', () => {
  let client: SupabaseClient
  let companyId: string
  let companyName: string
  let ownerId: string
  let memberId: string
  const ownerPhone = phone()
  const customerPhone = phone()
  const secondCustomerPhone = phone()
  let customerLinkId: string

  beforeAll(async () => {
    client = createToolPgClient()
    harness.client = client
    process.env.NEXT_PUBLIC_SUPABASE_URL = harness.url
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'unused: the harness client signs its own'
    process.env.WHATSAPP_APP_SECRET = SECRET
    process.env.WHATSAPP_PHONE_HASH_KEY = 'tool-pg-pepper'
    process.env.WHATSAPP_PHONE_ENCRYPTION_KEY = 'a'.repeat(64)
    process.env.WHATSAPP_ACCESS_TOKEN = 'tool-pg-token'
    process.env.WHATSAPP_PHONE_NUMBER_ID = 'pnid'
    process.env.WHATSAPP_PUBLIC_NUMBER = '46760507339'

    const seed = await seedCompany()
    companyId = seed.companyId
    ownerId = seed.userId
    memberId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: memberId, role: 'member' })
    const { rows } = await getPool().query<{ name: string }>(`SELECT name FROM public.companies WHERE id = $1`, [companyId])
    companyName = rows[0].name
  })

  beforeEach(() => {
    sendTextMock.mockClear()
    kickMock.mockClear()
    uploadMock.mockReset()
  })

  it("the member's own number is linked to their login first, as before", async () => {
    const { code } = await mintLinkCode(client, ownerId)
    const response = await route('POST', '/webhook').handler(webhook(ownerPhone, { type: 'text', text: { body: code } }, 'Ägaren'))
    expect(response.status).toBe(200)

    const links = await activeLinks('user_id', ownerId)
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({ user_id: ownerId, company_id: null })
    expect(sendTextMock.mock.calls.at(-1)?.[1].template).toBe(TEMPLATE.m3Linked)
  })

  it('the bookkeeper makes a link in settings: a wa.me link carrying a 10-character code', async () => {
    const response = await route('POST', '/company-link/start').handler(
      new Request('http://localhost:3000/api/extensions/ext/whatsapp-inbox/company-link/start', { method: 'POST' }),
      ctx(ownerId, companyId),
    )
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as { data: { code: string; waLink: string; expiresAt: string } }
    expect(data.code).toMatch(/^AC-[A-Z2-9]{10}$/)
    expect(data.waLink).toBe(`https://wa.me/46760507339?text=${encodeURIComponent(data.code)}`)

    // The customer taps the link and sends the message WhatsApp filled in.
    const text = decodeURIComponent(new URL(data.waLink).searchParams.get('text')!)
    const sent = await route('POST', '/webhook').handler(webhook(customerPhone, { type: 'text', text: { body: text } }))
    expect(sent.status).toBe(200)

    // Bound to the company alone, on the authority of the member who made it.
    const [link] = await activeLinks('company_id', companyId)
    expect(link).toMatchObject({ user_id: null, company_id: companyId, created_by: ownerId, wa_profile_name: 'Kund' })
    customerLinkId = link.id
    const { rows: codes } = await getPool().query<{ used_at: string | null }>(
      `SELECT used_at FROM public.whatsapp_link_codes WHERE company_id = $1`,
      [companyId],
    )
    expect(codes.map((c) => c.used_at != null)).toEqual([true])

    // The customer is told which company, and nothing about a login.
    expect(sendTextMock).toHaveBeenCalledTimes(1)
    const reply = sendTextMock.mock.calls[0][1]
    expect(reply.template).toBe(TEMPLATE.m3Linked)
    expect(reply.body).toContain(`Klart! Ditt nummer är kopplat till *${companyName}*.`)
    expect(reply.body).not.toContain('standardföretag')

    // The member's own link is untouched.
    expect(await activeLinks('user_id', ownerId)).toHaveLength(1)
  })

  it("the customer's receipt routes to the company and is filed as the member who made the link", async () => {
    const response = await route('POST', '/webhook').handler(
      webhook(customerPhone, { type: 'image', image: { id: 'media-1', mime_type: 'image/jpeg', sha256: 'abc' } }),
    )
    expect(response.status).toBe(200)
    const { rows: messages } = await getPool().query<{ id: string; phone_link_id: string | null }>(
      `SELECT id, phone_link_id FROM public.whatsapp_messages
        WHERE phone_link_id = $1 AND direction = 'inbound' AND message_type = 'image'`,
      [customerLinkId],
    )
    expect(messages).toHaveLength(1)
    expect(kickMock.mock.calls.flatMap((call) => call[0])).toContain(messages[0].id)

    vi.mocked(downloadMedia).mockResolvedValue({
      buffer: new TextEncoder().encode(`receipt ${randomUUID()}`).buffer as ArrayBuffer,
      mime: 'image/jpeg',
      fileSize: 44,
    })
    // Storage is not part of this harness: the stand-in for the upload funnel
    // records what it was handed and stops there.
    uploadMock.mockRejectedValue(new Error('tool-pg: no storage'))
    await processInboundMessage(client, messages[0].id)

    expect(uploadMock).toHaveBeenCalledTimes(1)
    const [, uploaderId, filedInto, file, channel] = uploadMock.mock.calls[0]
    expect(filedInto).toBe(companyId)
    expect(uploaderId).toBe(ownerId)
    expect(channel).toBe('whatsapp')
    expect((file as { type: string }).type).toBe('image/jpeg')
  })

  it('a link stops when the member who made it no longer keeps the books there, and settings say so', async () => {
    // A colleague links a second customer, then is made a viewer.
    const start = await route('POST', '/company-link/start').handler(
      new Request('http://localhost:3000/api/extensions/ext/whatsapp-inbox/company-link/start', { method: 'POST' }),
      ctx(memberId, companyId),
    )
    const { data } = (await start.json()) as { data: { code: string } }
    await route('POST', '/webhook').handler(webhook(secondCustomerPhone, { type: 'text', text: { body: data.code } }, 'Kund två'))
    const colleagues = (await activeLinks('company_id', companyId)).filter((l) => l.created_by === memberId)
    expect(colleagues).toHaveLength(1)

    await getPool().query(`UPDATE public.company_members SET role = 'viewer' WHERE company_id = $1 AND user_id = $2`, [
      companyId,
      memberId,
    ])

    const { data: rows } = await client.from('whatsapp_phone_links').select('*').eq('company_id', companyId).is('revoked_at', null)
    const byId = new Map((rows as WhatsAppPhoneLink[]).map((l) => [l.id, l]))
    expect(await resolveRoutedCompany(client, byId.get(customerLinkId)!, null)).toEqual({ companyId, via: 'default' })
    expect(await resolveRoutedCompany(client, byId.get(colleagues[0].id)!, null)).toBeNull()

    const list = await route('GET', '/company-link').handler(
      new Request('http://localhost:3000/api/extensions/ext/whatsapp-inbox/company-link'),
      ctx(ownerId, companyId),
    )
    expect(list.status).toBe(200)
    const { data: listed } = (await list.json()) as {
      data: { links: Array<{ id: string; profileName: string | null; stopped: boolean }> }
    }
    expect(Object.fromEntries(listed.links.map((l) => [l.profileName, l.stopped]))).toEqual({ Kund: false, 'Kund två': true })
  })
})

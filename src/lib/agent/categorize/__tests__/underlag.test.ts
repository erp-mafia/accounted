import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { gatherUnderlag } from '../underlag'

function makeSupabase(opts: {
  receipts?: unknown[]
  inbox?: unknown[]
  doc?: unknown | null
  throwOn?: string
}): SupabaseClient {
  return {
    from(table: string) {
      const rejects = opts.throwOn === table
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => {
          if (rejects) throw new Error('db down')
          return { data: table === 'document_attachments' ? (opts.doc ?? null) : null }
        },
        // The awaited list query resolves with rows - or rejects async, exactly
        // how a real supabase query fails (never a synchronous throw from .from).
        then: (resolve: (v: { data: unknown[] }) => unknown, reject: (e: unknown) => unknown) => {
          if (rejects) return reject(new Error('db down'))
          return resolve({
            data:
              table === 'receipts' ? (opts.receipts ?? []) : table === 'invoice_inbox_items' ? (opts.inbox ?? []) : [],
          })
        },
      }
      return chain
    },
  } as unknown as SupabaseClient
}

describe('gatherUnderlag', () => {
  it('renders a matched receipt with amount, VAT and flags', async () => {
    const supabase = makeSupabase({
      receipts: [
        {
          merchant_name: 'Biltema',
          receipt_date: '2026-08-12',
          total_amount: 499,
          vat_amount: 99.8,
          currency: 'SEK',
          is_restaurant: false,
          is_systembolaget: false,
        },
      ],
    })
    const out = await gatherUnderlag(supabase, 'c1', 't1')
    expect(out).toContain('Kvitto: Biltema')
    expect(out).toContain('2026-08-12')
    expect(out).toContain('totalt 499 SEK')
    expect(out).toContain('moms 99.8 SEK')
  })

  it('renders an inbox invoice with supplier + line items', async () => {
    const supabase = makeSupabase({
      inbox: [
        {
          extracted_data: {
            supplier: { name: 'Vercel Inc' },
            invoice: { invoiceDate: '2026-08-01', currency: 'USD' },
            totals: { total: 20, vatAmount: 0 },
            lineItems: [{ description: 'Pro plan' }, { description: 'Bandwidth' }],
          },
        },
      ],
    })
    const out = await gatherUnderlag(supabase, 'c1', 't1')
    expect(out).toContain('leverantör Vercel Inc')
    expect(out).toContain('totalt 20 USD')
    expect(out).toContain('Rader: "Pro plan"; "Bandwidth"')
  })

  it('renders the transaction attached document when a documentId is given', async () => {
    const supabase = makeSupabase({
      doc: { extracted_data: { supplier: { name: 'Telia' }, invoice: { currency: 'SEK' }, totals: { total: 349 } } },
    })
    const out = await gatherUnderlag(supabase, 'c1', 't1', 'doc-9')
    expect(out).toContain('Bifogat underlag: leverantör Telia')
    expect(out).toContain('totalt 349 SEK')
  })

  const reading = (over: Record<string, unknown> = {}) => ({
    supplier: {
      name: 'Trattoria Prova',
      orgNumber: '556677-8899',
      vatNumber: 'SE556677889901',
      address: 'Storgatan 1\n111 22 Stockholm',
      bankgiro: '123-4567',
      iban: 'SE00 0000',
    },
    invoice: { invoiceDate: '2026-08-01', currency: 'SEK', paymentReference: '998877' },
    totals: { total: 349, vatAmount: 42 },
    vatBreakdown: [
      { rate: 12, base: 200, amount: 24 },
      { rate: 25, base: 72, amount: 18 },
    ],
    merchantCategory: 'restaurant',
    lineItems: [{ description: 'Lunch' }],
    ...over,
  })
  const render = (ex: unknown) => gatherUnderlag(makeSupabase({ doc: { extracted_data: ex } }), 'c1', 't1', 'doc-9')

  it('says where the seller is, what it is and the VAT per rate', async () => {
    const out = await render(reading())
    expect(out).toContain('säljaren finns i Sverige')
    expect(out).toContain('typ av säljare restaurang')
    expect(out).toContain('moms 12 %: 24 SEK på 200 SEK')
    expect(out).toContain('moms 25 %: 18 SEK på 72 SEK')
    expect(out).toContain('Rader: "Lunch"')
  })

  const supplierText = async (supplier: Record<string, unknown>) =>
    (await render({ supplier, invoice: { currency: 'SEK' }, totals: { total: 100 } })).replace('Bifogat underlag: ', '')

  it('names the country by the one rule the rest of the app uses', async () => {
    const place = async (supplier: Record<string, unknown>) =>
      (await supplierText(supplier)).match(/säljaren finns [^,.]+/)?.[0] ?? null
    expect(await place({ vatNumber: 'IT12345678901', address: 'Via Roma 1\n00184 Roma\nItalia' })).toBe('säljaren finns i ett annat EU-land (IT)')
    expect(await place({ address: 'Via Roma 1, 00184 Roma, Italien' })).toBe('säljaren finns i ett annat EU-land (IT)')
    // Northern Ireland is the United Kingdom for the services this decides.
    expect(await place({ vatNumber: 'XI123456789' })).toBe('säljaren finns utanför EU (GB)')
    expect(await place({ address: 'San Francisco, CA 94107' })).toBe('säljaren finns utanför EU (US)')
    // The one-stop shop's number for a seller outside the EU: a region, no country.
    expect(await place({ vatNumber: 'EU372000000' })).toBe('säljaren finns utanför EU')
  })

  it('says nothing of the place when the reading contradicts itself or does not tell', async () => {
    expect(await supplierText({ vatNumber: 'SE556677889901', address: 'Hauptstr. 1, 10117 Berlin, DE' })).toBe('totalt 100 SEK.')
    expect(await supplierText({ vatNumber: 'SESL000D', address: 'Industrivägen 4, 111 22 Stockholm' })).toBe('totalt 100 SEK.')
    expect(await supplierText({ vatNumber: 12, address: { street: 'x' }, orgNumber: null })).toBe('totalt 100 SEK.')
  })

  it('never writes the address or the numbers of the seller', async () => {
    // A private landlord, and a personal number in every form an address may print it.
    const home = 'c/o Anna Andersson, Storgatan 12 lgh 1102, 111 22 Stockholm'
    const printed = [
      '900101 - 0000',
      `900101${String.fromCharCode(0x2013)}0000`,
      '900101+0000',
      '19900101-0000',
      'f. 1990-01-01',
      'anna@example.com',
      '070 123 456',
    ]
    for (const extra of printed) {
      expect(await supplierText({ name: 'Hyresvärd', address: `${home}, ${extra}` })).toBe('leverantör Hyresvärd, totalt 100 SEK.')
    }
    expect(
      await supplierText({
        name: 'Hyresvärd',
        address: home,
        orgNumber: '900101-0000',
        vatNumber: 'SE900101000001',
        bankgiro: '123-4567',
        iban: 'SE00 0000',
      }),
    ).toBe('leverantör Hyresvärd, säljaren finns i Sverige, totalt 100 SEK.')
  })

  it('leaves out what the reading does not have, or has in another shape', async () => {
    const out = await render({
      supplier: { name: 'Telia', address: '  ', vatNumber: null },
      invoice: { currency: 'SEK' },
      totals: { total: 349 },
      vatBreakdown: [{ rate: '25' }, null, { rate: 25, base: null, amount: 70 }],
      merchantCategory: 'other',
    })
    expect(out).toBe('Bifogat underlag: leverantör Telia, totalt 349 SEK.')
  })

  it('keeps the facts of every document when the line texts pass the cap', async () => {
    const lineItems = Array.from({ length: 8 }, (_, i) => ({ description: `${i} ${'x'.repeat(600)}` }))
    const supabase = makeSupabase({
      inbox: [{ extracted_data: reading({ lineItems }) }],
      doc: { extracted_data: reading({ lineItems: [{ description: 'Annan rad' }], supplier: { name: 'Osteria Test', vatNumber: 'IT12345678901' } }) },
    })
    const out = await gatherUnderlag(supabase, 'c1', 't1', 'doc-9')
    expect(out.length).toBeLessThanOrEqual(2500)
    expect(out).toContain('leverantör Trattoria Prova, typ av säljare restaurang, säljaren finns i Sverige')
    expect(out).toContain('leverantör Osteria Test, typ av säljare restaurang, säljaren finns i ett annat EU-land (IT)')
    expect(out.indexOf('Osteria Test')).toBeLessThan(out.indexOf('Rader:'))
  })

  it('lists the line texts once when the inbox item and the document are the same reading', async () => {
    const out = await gatherUnderlag(
      makeSupabase({ inbox: [{ extracted_data: reading() }], doc: { extracted_data: reading() } }),
      'c1',
      't1',
      'doc-9',
    )
    expect(out.match(/Rader:/g)).toHaveLength(1)
  })

  it('returns empty string when there is no underlag', async () => {
    const out = await gatherUnderlag(makeSupabase({}), 'c1', 't1')
    expect(out).toBe('')
  })

  it('is best-effort: a failing query yields empty string, not a throw', async () => {
    const out = await gatherUnderlag(makeSupabase({ throwOn: 'receipts' }), 'c1', 't1')
    expect(out).toBe('')
  })
})

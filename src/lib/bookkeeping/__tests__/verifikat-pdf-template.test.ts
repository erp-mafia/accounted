import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { VerifikatPDF } from '../verifikat-pdf-template'
import type { VerifikatPdfData } from '../verifikat-pdf'
import { pdfTextStrings } from '@/tests/pdf-text'
import { UNICODE_MINUS } from '@/lib/pdf/number-text'

// Real @react-pdf/renderer layout is CPU-heavy; under a fully parallel test
// run it can exceed the 5s default on a saturated machine.
const RENDER_TIMEOUT = 30_000

function data(over: Partial<VerifikatPdfData> = {}): VerifikatPdfData {
  return {
    companyName: 'Testbolaget AB',
    companyOrgNumber: '5566778899',
    voucher: 'A12',
    entryDate: '2026-03-04',
    description: 'Inköp kontorsmaterial',
    status: 'posted',
    postedOn: '2026-03-05',
    sourceVoucher: null,
    lines: [
      {
        account_number: '4010',
        account_name: 'Inköp material',
        text: null,
        dimensions: null,
        foreign_amount: null,
        debit: 800,
        credit: 0,
        struck: { at: '2026-03-05T09:00:00Z', by: 'Anna Ek', imported: false },
      },
      {
        account_number: '6110',
        account_name: 'Kontorsmateriel',
        text: 'Papper',
        dimensions: 'Kostnadsställe: Butik',
        foreign_amount: null,
        debit: 800,
        credit: 0,
        struck: null,
      },
      {
        account_number: '2641',
        account_name: 'Debiterad ingående moms',
        text: null,
        dimensions: null,
        foreign_amount: null,
        debit: 200,
        credit: 0,
        struck: null,
      },
      {
        account_number: '1930',
        account_name: 'Företagskonto',
        text: null,
        dimensions: null,
        // As foreignAmountText writes it for a storno: sv-SE, with U+2212.
        foreign_amount: `${UNICODE_MINUS}90,00 EUR`,
        debit: 0,
        credit: 1000,
        struck: null,
      },
    ],
    totalDebit: 1000,
    totalCredit: 1000,
    documents: [
      { fileName: 'kvitto.pdf', struck: null },
      { fileName: 'fel-kvitto.pdf', struck: { at: '2026-03-05T10:00:00Z', by: 'Bo Ek', reason: 'Fel kvitto' } },
    ],
    references: ['Leverantörsfaktura F-88'],
    links: [],
    rattelser: [
      {
        at: '2026-03-05T09:00:00Z',
        by: 'Anna Ek',
        imported: false,
        kind: 'lines',
        description: null,
        date: null,
        struckLines: [{ account_number: '4010', debit: 800, credit: 0 }],
        addedLines: [{ account_number: '6110', debit: 800, credit: 0 }],
      },
    ],
    generatedAt: '2026-12-07T09:00:00.000Z',
    ...over,
  }
}

const render = async (d: VerifikatPdfData) => pdfTextStrings(await renderToBuffer(VerifikatPDF({ data: d }))).join('\n')

describe('VerifikatPDF', () => {
  it('prints the voucher, the company, the lines with sums and the underlag', async () => {
    const text = await render(data())

    expect(text).toContain('Verifikation A12')
    expect(text).toContain('Testbolaget AB')
    expect(text).toContain('Org.nr 556677-8899')
    expect(text).toContain('Inköp kontorsmaterial')
    expect(text).toContain('Kontorsmateriel')
    expect(text).toContain('Kostnadsställe: Butik')
    expect(text).toContain('-90,00 EUR')
    expect(text).toContain('1 000,00')
    expect(text).toContain('Summa')
    expect(text).toContain('kvitto.pdf')
    expect(text).toContain('fel-kvitto.pdf (struken)')
    expect(text).toContain('Kopplingen ströks 2026-03-05 av Bo Ek: Fel kvitto.')
    expect(text).toContain('Leverantörsfaktura F-88')
  }, RENDER_TIMEOUT)

  it('keeps a struck line on the page with who struck it and when, and lists the rättelse', async () => {
    const text = await render(data())
    expect(text).toContain('Inköp material')
    expect(text).toContain('Struken 2026-03-05 av Anna Ek')
    expect(text).toContain('Rättelsehistorik')
    expect(text).toContain('rader strukna och ersatta')
    expect(text).toContain('Struken: 4010 800,00 D')
    expect(text).toContain('Ny: 6110 800,00 D')
  }, RENDER_TIMEOUT)

  it('lists every underlag of a verifikat matched against more invoices than a page holds', async () => {
    const references = Array.from({ length: 150 }, (_, i) => `Kundfaktura ${1000 + i}`)
    const pages = pdfTextStrings(await renderToBuffer(VerifikatPDF({ data: data({ references }) })))
    const text = pages.join('\n')
    for (const reference of references) expect(text).toContain(reference)
    // The list breaks across pages. As one unbreakable block it was laid out
    // past the bottom of a single page, where the viewer cuts it off.
    const pageOf = (reference: string) => pages.findIndex((page) => page.includes(reference))
    expect(pageOf('Kundfaktura 1149')).not.toBe(pageOf('Kundfaktura 1000'))
  }, RENDER_TIMEOUT)

  it('prints a minus typed into free text', async () => {
    const text = await render(data({ description: `Justering ${UNICODE_MINUS}50 kr` }))
    expect(text).toContain('Justering -50 kr')
  }, RENDER_TIMEOUT)

  it('says when nothing is attached, and names a reversed verifikat and its storno', async () => {
    const text = await render(
      data({ documents: [], references: [], rattelser: [], status: 'reversed', links: ['Stornerad genom A9'] }),
    )
    expect(text).toContain('Inget underlag kopplat.')
    expect(text).toContain('Omförd')
    expect(text).toContain('Stornerad genom A9')
    expect(text).not.toContain('Rättelsehistorik')
  }, RENDER_TIMEOUT)
})

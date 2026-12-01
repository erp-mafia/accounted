import { describe, it, expect, vi } from 'vitest'
import type { SalesInvoiceDto, SalesInvoiceLineDto, SupplierInvoiceDto } from '@/lib/providers/dto'
import { getAccountDescription } from '@/lib/bookkeeping/account-descriptions'
import { nameVoucherRows, rowText } from '../voucher-row-names'

/**
 * The name of a row a provider read off an invoice's own voucher (Björn
 * Lundén): what the provider sent, else the company's own name for the
 * account, else the account number. Never blank, never a guess, and never a
 * name put on a row another provider sent as its own.
 */

const amount = (value: number) => ({ value, currencyCode: 'SEK' })

/** A row as the BL mapper states it when BL names nothing for the account. */
const voucherRow = (accountNumber: string, over: Partial<SalesInvoiceLineDto> = {}): SalesInvoiceLineDto =>
  ({ id: '1', lineExtensionAmount: amount(1000), taxPercent: 25, accountNumber, voucherRow: true, ...over })

function invoice(lines: SalesInvoiceLineDto[]): SalesInvoiceDto {
  return {
    id: '7', invoiceNumber: '1', issueDate: '2026-03-14', currencyCode: 'SEK', status: 'paid',
    supplier: { name: '', identifications: [] }, customer: { name: 'Kund AB', identifications: [] },
    lines,
    taxTotal: { taxAmount: amount(250) },
    legalMonetaryTotal: { lineExtensionAmount: amount(1000), taxInclusiveAmount: amount(1250), payableAmount: amount(1250) },
    paymentStatus: { paid: true, balance: amount(0) },
  }
}

/** The company's chart, as chartAccountNamesLoader answers it. */
const chart = (names: Record<string, string>) =>
  vi.fn(async (accounts: readonly string[]) => new Map(accounts.filter((account) => account in names).map((account) => [account, names[account]])))

describe('nameVoucherRows', () => {
  it('names a row the provider sent no text for by the company\'s own name for the account', async () => {
    // 3011 is in no reference chart: the name is the company's, carried over by its SIE import.
    expect(getAccountDescription('3011')).toBeUndefined()
    const load = chart({ '3011': 'Arvoden, löpande uppdrag' })

    const named = await nameVoucherRows(invoice([voucherRow('3011')]), load)

    expect(named.lines).toEqual([voucherRow('3011', { description: 'Arvoden, löpande uppdrag' })])
    expect(load).toHaveBeenCalledWith(['3011'])
  })

  it('takes the company\'s name for an account the reference chart names too', async () => {
    expect(getAccountDescription('3001')?.name).toBeTruthy()

    const named = await nameVoucherRows(invoice([voucherRow('3001')]), chart({ '3001': 'Försäljning verkstad' }))

    expect(named.lines[0].description).toBe('Försäljning verkstad')
  })

  it('keeps the name the provider sent, and reads no chart for it', async () => {
    const load = chart({ '3011': 'Arvoden, löpande uppdrag' })
    const dto = invoice([voucherRow('3011', { description: 'Försäljning tjänster' })])

    expect(await nameVoucherRows(dto, load)).toBe(dto)
    expect(load).not.toHaveBeenCalled()
  })

  it('asks for each account once, and only for the rows without a text', async () => {
    const load = chart({ '3011': 'Arvoden', '3012': 'Varor' })

    const named = await nameVoucherRows(invoice([
      voucherRow('3011', { id: '1' }),
      voucherRow('3010', { id: '2', description: 'Försäljning tjänster' }),
      voucherRow('3012', { id: '3' }),
      voucherRow('3011', { id: '4' }),
    ]), load)

    expect(load).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith(['3011', '3012'])
    expect(named.lines.map((line) => line.description)).toEqual(['Arvoden', 'Försäljning tjänster', 'Varor', 'Arvoden'])
  })

  it('leaves a row whose account the company\'s chart does not hold to its account number, never to the reference chart', async () => {
    // The reference chart calls 3001 a sale at 25 %. A company without the
    // account in its own chart may book something else there, and the row is
    // written once: it says the number, which is true whatever the account is.
    expect(getAccountDescription('3001')?.name).toContain('25')

    const named = await nameVoucherRows(invoice([voucherRow('3001', { id: '1', taxPercent: 12 }), voucherRow('3597', { id: '2' })]), chart({}))

    expect(named.lines.map((line) => line.description)).toEqual([undefined, undefined])
    expect(named.lines.map(rowText)).toEqual(['3001', '3597'])
  })

  it('reads a chart name that is only whitespace as no name, and trims the one it takes', async () => {
    const named = await nameVoucherRows(invoice([
      voucherRow('3597', { id: '1' }), voucherRow('3011', { id: '2' }),
    ]), chart({ '3597': '   ', '3011': ' Arvoden ' }))

    expect(named.lines.map(rowText)).toEqual(['3597', 'Arvoden'])
  })

  it('never names a row another provider sent as its own, with or without a text', async () => {
    // A Fortnox row carries its account too, and its empty description is the document's.
    const load = chart({ '3001': 'Försäljning verkstad' })
    const dto = invoice([
      { id: '1', description: 'Konsulttid', lineExtensionAmount: amount(1000), taxPercent: 25, accountNumber: '3001' },
      { id: '2', lineExtensionAmount: amount(0), accountNumber: '3001' },
      { id: '3', description: '', quantity: 1, unitPrice: amount(0), lineExtensionAmount: amount(0), accountNumber: '3001' },
    ])

    expect(await nameVoucherRows(dto, load)).toBe(dto)
    expect(load).not.toHaveBeenCalled()
    expect(dto.lines.map(rowText)).toEqual(['Konsulttid', '', ''])
  })

  it('throws when the chart cannot be read, so the caller writes nothing', async () => {
    const unreadable = vi.fn(async () => { throw new Error('chart_of_accounts: connection refused') })

    await expect(nameVoucherRows(invoice([voucherRow('3011')]), unreadable)).rejects.toThrow('connection refused')
  })

  it('names the rows of a supplier invoice the same way', async () => {
    const dto: SupplierInvoiceDto = {
      id: '7', invoiceNumber: '5530', issueDate: '2026-06-01', currencyCode: 'SEK', status: 'booked',
      supplier: { name: 'Leverantör AB', identifications: [] }, buyer: { name: '', identifications: [] },
      lines: [{ id: '1', lineExtensionAmount: amount(1080), taxPercent: 0.25, taxAmount: amount(270), accountNumber: '6530', voucherRow: true }],
      taxTotal: { taxAmount: amount(270) },
      legalMonetaryTotal: { lineExtensionAmount: amount(1080), taxInclusiveAmount: amount(1350), payableAmount: amount(1350) },
      paymentStatus: { paid: false, balance: amount(1350) },
    }

    const named = await nameVoucherRows(dto, chart({ '6530': 'Redovisning och bokslut' }))

    expect(named.lines).toEqual([{ ...dto.lines[0], description: 'Redovisning och bokslut' }])
    expect(named).toEqual({ ...dto, lines: named.lines })
  })
})

describe('rowText', () => {
  it('is what the provider sent: the description, else the item name, else nothing', () => {
    const line = { id: '1', lineExtensionAmount: amount(100) }
    expect(rowText({ ...line, description: 'Konsulttid', itemName: 'Artikel' })).toBe('Konsulttid')
    expect(rowText({ ...line, itemName: 'Artikel' })).toBe('Artikel')
    expect(rowText({ ...line, accountNumber: '3001' })).toBe('')
    expect(rowText({ ...line, description: ' ', accountNumber: '3001' })).toBe(' ')
  })

  it('is never blank for a voucher row: with no text it is the account number', () => {
    expect(rowText(voucherRow('3011'))).toBe('3011')
    expect(rowText(voucherRow('3011', { description: '  ' }))).toBe('3011')
    expect(rowText(voucherRow('3011', { description: 'Arvoden' }))).toBe('Arvoden')
    expect(rowText(voucherRow('3011', { itemName: 'Arvoden' }))).toBe('Arvoden')
  })
})

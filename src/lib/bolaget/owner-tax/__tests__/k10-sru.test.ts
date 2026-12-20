/**
 * The K10 SRU file: one K10 blankettblock under the owner's personnummer,
 * per Skatteverket's "Teknisk information om filöverföring" (block order,
 * #IDENTITET as personnummer + framställningsdatum + tid, CRLF, ISO 8859-1),
 * and who may download it (an owner or administrator: it carries the
 * personnummer).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'
import type { OperationContext } from '@/lib/operations/types'
import type { K10Blankett } from '../k10-blankett'

vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: vi.fn() }))
vi.mock('../k10', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../k10')>()
  return {
    k10NotApplicableReason: actual.k10NotApplicableReason,
    k10OwnerPdfBlockedReason: actual.k10OwnerPdfBlockedReason,
    k10PdfBlockedReason: actual.k10PdfBlockedReason,
    loadK10Year: vi.fn(),
  }
})
vi.mock('../../capital/ku31', () => ({ companyIdentity: vi.fn() }))
vi.mock('../../people', () => ({ loadFullPersonnummer: vi.fn(), loadRegisterParties: vi.fn() }))

const { requireCompanyAdmin } = await import('@/lib/operations/access')
const { loadK10Year } = await import('../k10')
const { companyIdentity } = await import('../../capital/ku31')
const { loadFullPersonnummer, loadRegisterParties } = await import('../../people')
const { buildK10Sru, generateK10SruFile } = await import('../k10-sru')

const ANNA = '00000000-0000-4000-8000-0000000a0001'
const ctx = { supabase: {} as never, companyId: 'company-1', userId: 'user-1', log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never } as OperationContext

const BLANKETT: K10Blankett = {
  blankett: 'K10-2026P4',
  edition: 'K10_SKV2110-39-04-26-01',
  filoverforing_opens: '2027-01-07',
  fields: [
    { point: null, code: '4531', label_sv: 'Antal ägda aktier vid årets ingång', value: 500 },
    { point: null, code: '4532', label_sv: 'Totala antalet aktier i företaget vid årets ingång', value: 500 },
    { point: '1.1', code: '4511', label_sv: 'Grundbelopp', value: 322_400 },
    { point: '1.6', code: '4524', label_sv: 'Gränsbelopp', value: 322_400 },
  ],
  owner_completes_sv: [],
}

const VIEW = {
  income_year: 2026,
  supported: true,
  unsupported_reason_sv: null,
  not_applicable: null,
  famansforetag: { value: true, confirmed: true, top_four_votes_pct: 100 },
  unbooked_dividends: 0,
  unlinked_dividend_payouts: [],
  owners: [{ party_id: ANNA, name: 'Åsa Öberg', qualified: { value: true, source: 'owner' }, result: { lines: [] }, blankett: BLANKETT }],
}

describe('buildK10Sru', () => {
  it('writes one K10 blankettblock under the personnummer, the company in 4530, then the fields', () => {
    const now = new Date('2027-01-15T09:30:05Z')
    const { infoSru, blanketterSru } = buildK10Sru({ blankett: BLANKETT, identity12: '198001011234', name: 'Åsa Öberg', address: { line1: 'Storgatan 1', postal_code: '111 22', city: 'Stockholm' }, company12: '165560000001', now })
    expect(blanketterSru.split('\r\n')).toEqual([
      '#BLANKETT K10-2026P4',
      '#IDENTITET 198001011234 20270115 103005',
      '#NAMN Åsa Öberg',
      '#UPPGIFT 4530 165560000001',
      '#UPPGIFT 4531 500',
      '#UPPGIFT 4532 500',
      '#UPPGIFT 4511 322400',
      '#UPPGIFT 4524 322400',
      '#BLANKETTSLUT',
      '#FIL_SLUT',
      '',
    ])
    // INFO.SRU names the owner as uppgiftslämnare; the postal code without its space.
    expect(infoSru).toContain('#ORGNR 198001011234\r\n#NAMN Åsa Öberg\r\n#ADRESS Storgatan 1\r\n#POSTNR 11122\r\n#POSTORT Stockholm')
    expect(infoSru).toContain('#FILNAMN BLANKETTER.SRU')
  })

  it('leaves INFO.SRU out when the owner has no postnummer and postort, as the NE does: the import reads BLANKETTER.SRU alone', () => {
    const now = new Date('2027-01-15T09:30:05Z')
    for (const address of [null, { line1: 'Storgatan 1', postal_code: null, city: null }]) {
      const { infoSru, blanketterSru } = buildK10Sru({ blankett: BLANKETT, identity12: '198001011234', name: 'Åsa Öberg', address, company12: '165560000001', now })
      expect(infoSru).toBeNull()
      expect(blanketterSru).toContain('#BLANKETT K10-2026P4')
    }
  })
})

describe('generateK10SruFile', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireCompanyAdmin).mockResolvedValue(null)
    vi.mocked(loadK10Year).mockResolvedValue(VIEW as never)
    vi.mocked(companyIdentity).mockResolvedValue({ name: 'Exempel AB', org_number: '5560000001' })
    vi.mocked(loadFullPersonnummer).mockResolvedValue(new Map([[ANNA, '19800101-1234']]))
    vi.mocked(loadRegisterParties).mockResolvedValue(new Map([[ANNA, { address: { line1: 'Storgatan 1', postal_code: '11122', city: 'Stockholm' } }]]) as never)
  })

  it('refuses anyone but an owner or administrator before reading a personnummer', async () => {
    vi.mocked(requireCompanyAdmin).mockResolvedValue({ ok: false, code: 'FORBIDDEN', messageSv: 'x' })
    expect(await generateK10SruFile(ctx, 2026, ANNA)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(loadFullPersonnummer).not.toHaveBeenCalled()
  })

  it('answers K10_OWNER_NOT_FOUND for someone who is no owner that year', async () => {
    expect(await generateK10SruFile(ctx, 2026, '00000000-0000-4000-8000-0000000a0009')).toMatchObject({ ok: false, code: 'K10_OWNER_NOT_FOUND' })
  })

  it('waits for the year\'s edition, the owner\'s personnummer and the company\'s org number', async () => {
    vi.mocked(loadK10Year).mockResolvedValueOnce({ ...VIEW, owners: [{ ...VIEW.owners[0], blankett: null }] } as never)
    const edition = await generateK10SruFile(ctx, 2026, ANNA)
    expect(edition).toMatchObject({ ok: false, code: 'K10_SRU_NOT_READY' })
    expect(!edition.ok && edition.messageSv).toContain('inte publicerat blankett K10')

    vi.mocked(loadFullPersonnummer).mockResolvedValueOnce(new Map())
    const pnr = await generateK10SruFile(ctx, 2026, ANNA)
    expect(!pnr.ok && pnr.messageSv).toContain('saknar ett läsbart personnummer')

    vi.mocked(companyIdentity).mockResolvedValueOnce({ name: 'Exempel AB', org_number: null })
    const org = await generateK10SruFile(ctx, 2026, ANNA)
    expect(!org.ok && org.messageSv).toContain('organisationsnummer saknas')
  })

  it('waits like the PDF on shares not yet answered as kvalificerade', async () => {
    vi.mocked(loadK10Year).mockResolvedValueOnce({ ...VIEW, owners: [{ ...VIEW.owners[0], qualified: { value: null, source: null } }] } as never)
    expect(await generateK10SruFile(ctx, 2026, ANNA)).toMatchObject({ ok: false, code: 'K10_QUALIFIED_UNANSWERED' })
  })

  it('zips INFO.SRU and BLANKETTER.SRU in ISO 8859-1 under the owner\'s name', async () => {
    const out = await generateK10SruFile(ctx, 2026, ANNA)
    if (!out.ok || out.dryRun) throw new Error('expected a file')
    expect(out.data.filename).toBe('K10_2026_Åsa_Öberg.zip')
    const zip = await JSZip.loadAsync(out.data.zip)
    expect(Object.keys(zip.files).sort()).toEqual(['BLANKETTER.SRU', 'INFO.SRU'])
    const bytes = await zip.file('BLANKETTER.SRU')!.async('uint8array')
    const text = new TextDecoder('latin1').decode(bytes)
    expect(text).toContain('#NAMN Åsa Öberg\r\n#UPPGIFT 4530 165560000001\r\n')
    expect(text).toMatch(/^#BLANKETT K10-2026P4\r\n#IDENTITET 198001011234 \d{8} \d{6}\r\n/)
    // Å is one byte (0xC5) in ISO 8859-1, never UTF-8's two.
    expect(bytes.includes(0xc5)).toBe(true)
  })
})

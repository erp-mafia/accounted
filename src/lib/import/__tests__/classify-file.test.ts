import { describe, it, expect } from 'vitest'
import { classifyImportFile, classifyImportFiles, type ImportFileVerdict } from '../classify-file'

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer
}

function classify(filename: string, content: string | ArrayBuffer = '', mimeType?: string) {
  return classifyImportFile({
    filename,
    mimeType,
    head: typeof content === 'string' ? bytes(content) : content,
  })
}

const SKATTEKONTO_CSV = [
  '"Testbolaget AB";"556677-8899";""',
  '"";"";""',
  '"";"Ingående saldo 2026-05-03";"-500"',
  '"2026-06-06";"Kostnadsränta";"-10"',
  '"2026-07-11";"Inbetalning bokförd 260710";"24 000"',
  '"";"Utgående saldo 2026-08-01";"23 490"',
  '',
].join('\r\n')

const SEB_BANK_CSV = [
  'Bokföringsdag;Valutadag;Verifikationsnummer;Text;Belopp;Saldo',
  '2024-01-15;2024-01-15;12345;SPOTIFY AB;-99,00;12345,67',
  '2024-01-14;2024-01-14;12346;HEMKÖP FRIDHEMSPLAN;-432,50;12444,67',
].join('\n')

const CUSTOMER_CSV = ['Kundnummer;Kundnamn;Organisationsnummer', '1;Exempelkund AB;556000-0000'].join('\n')

const ZIP_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]).buffer as ArrayBuffer

describe('classifyImportFile', () => {
  it('takes a SIE file by its name, without reading it', () => {
    expect(classify('Bokforing_2025.se')).toEqual({ kind: 'sie' })
    expect(classify('export.SIE', 'not sie content at all')).toEqual({ kind: 'sie' })
    expect(classify('lon.si')).toEqual({ kind: 'sie' })
  })

  it('names SIE content that arrives under another name', () => {
    expect(classify('bokforing.txt', '#FLAGGA 0\n#FORMAT PC8\n#SIETYP 4\n')).toEqual({ kind: 'sie_misnamed' })
    expect(classify('bokforing', '\n#FLAGGA 0\n')).toEqual({ kind: 'sie_misnamed' })
  })

  it('sends a skattekontoutdrag to the skattekonto import, never to the bank import', () => {
    expect(classify('Kontoutdrag 556677-8899 2026-05-03--2026-08-01.csv', SKATTEKONTO_CSV)).toEqual({ kind: 'skattekonto' })
    expect(classify('utdrag.csv', SKATTEKONTO_CSV)).toEqual({ kind: 'skattekonto' })
    expect(classify('utdrag.skv', '2024-01-12;Debiterad preliminärskatt;-8000;-8000')).toEqual({ kind: 'skattekonto' })
  })

  it('sends a file a bank reader recognises to the bank import', () => {
    expect(classify('seb.csv', SEB_BANK_CSV)).toEqual({ kind: 'bank' })
    expect(classify('kontoutdrag', SEB_BANK_CSV)).toEqual({ kind: 'bank' })
  })

  it('sends a deposit specification to the bank import', () => {
    const bgmax = '01BGMAX               0120260301120000000000LEVERANS  P'.padEnd(80, ' ')
    expect(classify('BgMaxfil.txt', bgmax)).toEqual({ kind: 'bank' })
  })

  it('sends a name only the bank import takes to the bank import', () => {
    expect(classify('statement.xml', '<?xml version="1.0"?><Document></Document>')).toEqual({ kind: 'bank' })
    expect(classify('export.dat', 'something the readers do not know')).toEqual({ kind: 'bank' })
  })

  it("sends a PAXml personnel register (Fortnox Lön's employee export) to the employee import", () => {
    // Not a real personnummer: the classifier only looks for the attribute.
    const pax = '<?xml version="1.0" encoding="iso-8859-1"?><paxml><personal><person anstid="1" persnr="000000000000"><fornamn>A</fornamn></person></personal></paxml>'
    expect(classify('LONIN (1).pax', pax)).toEqual({ kind: 'employees' })
    expect(classify('personal.xml', pax)).toEqual({ kind: 'employees' })
    // A PAXml time file names no personnummer: not claimed.
    const time = '<paxml><personal><person anstid="1"><fornamn>A</fornamn></person></personal><tidtransaktioner/></paxml>'
    expect(classify('tid.pax', time)).toEqual({ kind: 'unsupported' })
  })

  it('never guesses what the rows of an unclaimed table are', () => {
    expect(classify('Kunder.csv', CUSTOMER_CSV)).toEqual({ kind: 'table', spreadsheet: false })
    expect(classify('data.txt', 'a;b;c\n1;2;3')).toEqual({ kind: 'table', spreadsheet: false })
  })

  it('reads a workbook as a spreadsheet by its name or by its bytes under a data name', () => {
    expect(classify('Kunder.xlsx', ZIP_MAGIC)).toEqual({ kind: 'table', spreadsheet: true })
    expect(classify('balanser.ods')).toEqual({ kind: 'table', spreadsheet: true })
    expect(classify('bank.csv', ZIP_MAGIC)).toEqual({ kind: 'table', spreadsheet: true })
  })

  it('reads a PDF or a picture as an underlag', () => {
    expect(classify('Faktura 123.pdf')).toEqual({ kind: 'underlag' })
    expect(classify('kvitto', '', 'image/jpeg')).toEqual({ kind: 'underlag' })
    expect(classify('IMG_0042.HEIC')).toEqual({ kind: 'underlag' })
  })

  it('asks for the file inside a zip archive', () => {
    expect(classify('export.zip', ZIP_MAGIC)).toEqual({ kind: 'archive' })
  })

  it('refuses a document no import reads, zipped or not', () => {
    expect(classify('Avtal.docx', ZIP_MAGIC)).toEqual({ kind: 'unsupported' })
    expect(classify('notes.md', 'hello')).toEqual({ kind: 'unsupported' })
  })
})

describe('classifyImportFiles: files chosen at the same time', () => {
  const SIE: ImportFileVerdict = { kind: 'sie' }
  const UNDERLAG: ImportFileVerdict = { kind: 'underlag' }
  const BANK: ImportFileVerdict = { kind: 'bank' }
  const TABLE: ImportFileVerdict = { kind: 'table', spreadsheet: true }

  it('one file goes where it belongs', () => {
    for (const verdict of [SIE, UNDERLAG, BANK, TABLE]) expect(classifyImportFiles([verdict])).toEqual(verdict)
  })

  it("several SIE files, a company's fiscal years, open their import together", () => {
    expect(classifyImportFiles([SIE, SIE, SIE])).toEqual({ kind: 'sie' })
  })

  it('several PDFs or pictures are answered as one is', () => {
    expect(classifyImportFiles([UNDERLAG, UNDERLAG])).toEqual({ kind: 'underlag' })
  })

  it.each([
    ['two bank files', [BANK, BANK]],
    ['two spreadsheets', [TABLE, TABLE]],
    ['a SIE file and a bank file', [SIE, BANK]],
    ['a bank file and a SIE file', [BANK, SIE]],
    ['a SIE file and a PDF', [SIE, UNDERLAG]],
  ])('%s are refused, not cut down to the first', (_name, verdicts) => {
    expect(classifyImportFiles(verdicts)).toEqual({ kind: 'several' })
  })
})

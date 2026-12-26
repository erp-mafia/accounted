/**
 * Reading pay files (lib/salary/pay-import): PAXml 2.x and 1.x as time and
 * HR systems export them, a CSV from a spreadsheet, telling the two apart,
 * and naming the sender.
 */
import { describe, expect, it } from 'vitest'
import { looksLikePayCsv, parsePayCsv } from '../csv'
import { isPaxml, parsePaxml } from '../paxml'
import { payFileSource, readPayFile } from '../read-file'
import type { ParsedPayFile } from '../types'

const PAXML_2 = `<?xml version="1.0" encoding="ISO-8859-1"?>
<paxml xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.paxml.se/2.0/paxml.xsd">
  <header>
    <version>2.0</version>
    <datum>2026-12-01T08:00:00</datum>
    <foretagorgnr>5561234567</foretagorgnr>
    <programnamn>Planday</programnamn>
  </header>
  <tidtransaktioner>
    <tidtrans anstid="117" persnr="199001011234">
      <tidkod>ARB</tidkod>
      <datum>2026-11-14</datum>
      <starttid>16:00:00</starttid>
      <sluttid>23:30:00</sluttid>
      <timmar>7.5</timmar>
      <resenheter><resenhet dim="1" id="100"/></resenheter>
    </tidtrans>
    <!-- <tidtrans anstid="117"><tidkod>ARB</tidkod><datum>2026-11-15</datum><timmar>8</timmar></tidtrans> -->
    <tidtrans anstid="117">
      <tidkod>SJK</tidkod>
      <datum>2026-11-03</datum>
      <timmar>8</timmar>
    </tidtrans>
    <tidtrans anstid="204">
      <tidkod>FPE</tidkod>
      <datumfrom>2026-11-16</datumfrom>
      <datumtom>2026-11-20</datumtom>
      <omfattning>50</omfattning>
    </tidtrans>
    <tidtrans anstid="117">
      <tidkod>ARB</tidkod>
      <datum>2026-13-01</datum>
      <timmar>8</timmar>
    </tidtrans>
  </tidtransaktioner>
  <lonetransaktioner>
    <lonetrans anstid="117">
      <lonart>310</lonart>
      <benamning>OB kväll &amp; natt</benamning>
      <datum>2026-11-14</datum>
      <antal>5,5</antal>
    </lonetrans>
    <lonetrans anstid="204">
      <lonkod>BONUS</lonkod>
      <datumfrom>2026-11-01T00:00:00</datumfrom>
      <datumtom>2026-11-30T00:00:00</datumtom>
      <belopp>2500.00</belopp>
    </lonetrans>
    <lonetrans anstid="204">
      <lonart>410</lonart>
      <datum>2026-11-30</datum>
    </lonetrans>
  </lonetransaktioner>
  <personal>
    <person anstid="117" persnr="199001011234"><fornamn>Omar</fornamn><efternamn>Haddad</efternamn></person>
  </personal>
</paxml>`

describe('PAXml', () => {
  const file = parsePaxml(PAXML_2)

  it('reads the header and the names, never the personnummer', () => {
    expect(file).toMatchObject({ format: 'paxml', version: '2.0', program: 'Planday', orgNumber: '5561234567' })
    expect(file.people).toEqual({ '117': 'Omar Haddad' })
    expect(JSON.stringify(file)).not.toContain('199001011234')
  })

  it('reads a worked shift with its window and its dimensions', () => {
    expect(file.transactions[0]).toMatchObject({
      section: 'time',
      code: 'ARB',
      employeeNumber: '117',
      date: '2026-11-14',
      startTime: '16:00:00',
      endTime: '23:30:00',
      quantity: 7.5,
      dimensions: { '1': '100' },
    })
  })

  it('leaves a commented-out row out', () => {
    expect(file.transactions.filter((t) => t.date === '2026-11-15')).toEqual([])
  })

  it('reads an absence over several days with its extent', () => {
    expect(file.transactions.find((t) => t.code === 'FPE')).toMatchObject({
      date: null,
      from: '2026-11-16',
      to: '2026-11-20',
      extentPercent: 50,
    })
  })

  it('reads a pay row by its lonart, a decimal comma and an entity in the name', () => {
    expect(file.transactions.find((t) => t.code === '310')).toMatchObject({
      section: 'pay',
      name: 'OB kväll & natt',
      quantity: 5.5,
      date: '2026-11-14',
    })
  })

  it('reads a standard lonkod over a period by its dates', () => {
    expect(file.transactions.find((t) => t.code === 'BONUS')).toMatchObject({
      from: '2026-11-01',
      to: '2026-11-30',
      amount: 2500,
    })
  })

  it('names each row it cannot use and reads the others', () => {
    expect(file.problems).toEqual([
      { position: 4, message: 'ARB: a date is not a valid date.' },
      { position: 7, message: '410: the pay row has neither antal nor belopp.' },
    ])
    expect(file.transactions).toHaveLength(5)
  })

  it('reads a 1.x file, whose times are date-times', () => {
    const old = parsePaxml(`<paxml><header><version>1.2</version></header><tidtransaktioner>
      <tidtrans anstid="9"><tidkod>ARB</tidkod><datum>2026-11-02</datum><starttid>2026-11-02T22:00:00</starttid><sluttid>2026-11-03T06:00:00</sluttid><timmar>8</timmar></tidtrans>
    </tidtransaktioner></paxml>`)
    expect(old.transactions[0]).toMatchObject({ startTime: '22:00:00', endTime: '06:00:00', startsNextDay: false, quantity: 8 })
  })

  it('reads which day a start is on from its date, and nothing from a date that only fills it out', () => {
    const starts = ['2026-11-02T22:00:00', '2026-11-03T02:30:00', '0001-01-01T02:30:00', '02:30:00']
    const night = parsePaxml(`<paxml><header><version>2.0</version></header><tidtransaktioner>${starts
      .map((start) => `<tidtrans anstid="9"><tidkod>ARB</tidkod><datum>2026-11-02</datum><starttid>${start}</starttid><sluttid>06:00:00</sluttid><timmar>1</timmar></tidtrans>`)
      .join('')}</tidtransaktioner></paxml>`)
    expect(night.transactions.map((row) => row.startsNextDay)).toEqual([false, true, null, null])
    expect(night.transactions.map((row) => row.startTime)).toEqual(['22:00:00', '02:30:00', '02:30:00', '02:30:00'])
  })
})

describe('CSV', () => {
  it('reads a semicolon file with a decimal comma and its dimension columns', () => {
    const file = parsePayCsv(
      '\uFEFFAnställningsnummer;Datum;Kod;Antal;À-pris;Belopp;Benämning;Kostnadsställe;Projekt\r\n' +
        '117;2026-11-14;310;6,5;;;OB kväll;100;\r\n' +
        '117;2026-11-03;SJK;8;;;;;\r\n' +
        '204;2026-11-30;BONUS;;;2 500,00;Bonus;;P17\r\n',
    )
    expect(file.problems).toEqual([])
    expect(file.transactions).toEqual([
      expect.objectContaining({ section: 'pay', code: '310', quantity: 6.5, name: 'OB kväll', dimensions: { '1': '100' } }),
      expect.objectContaining({ section: 'time', code: 'SJK', quantity: 8, employeeNumber: '117' }),
      expect.objectContaining({ section: 'pay', code: 'BONUS', amount: 2500, dimensions: { '6': 'P17' } }),
    ])
  })

  it('reads a comma file with decimal points and English headers', () => {
    const file = parsePayCsv('employee_number,date,code,hours,start,end\n9,2026-11-02,ARB,8.25,22:00,06:15\n')
    expect(file.transactions[0]).toMatchObject({ code: 'ARB', quantity: 8.25, startTime: '22:00:00', endTime: '06:15:00' })
  })

  it('names a missing column and reads nothing', () => {
    const file = parsePayCsv('Datum;Kod;Antal\n2026-11-02;ARB;8\n')
    expect(file.transactions).toEqual([])
    expect(file.problems[0].message).toContain('anställningsnummer')
  })

  it('names a row without a valid date or number', () => {
    const file = parsePayCsv('Anstnr;Datum;Kod;Antal\n1;2026-02-30;ARB;8\n1;2026-11-02;ARB;åtta\n1;2026-11-03;ARB;8\n')
    expect(file.problems.map((p) => p.position)).toEqual([1, 2])
    expect(file.transactions).toHaveLength(1)
  })
})

describe('telling the files apart', () => {
  it('reads PAXml and CSV, and refuses anything else', () => {
    expect(isPaxml(PAXML_2)).toBe(true)
    expect(looksLikePayCsv('Anstnr;Datum;Kod;Antal\n')).toBe(true)
    expect(readPayFile(PAXML_2)).toMatchObject({ ok: true, file: { format: 'paxml' } })
    expect(readPayFile('Anstnr;Datum;Kod;Antal\n1;2026-11-02;ARB;8\n')).toMatchObject({ ok: true, file: { format: 'csv' } })
    expect(readPayFile('Konto;Belopp\n1930;100\n')).toEqual({ ok: false, reason: 'unknown_format' })
    expect(readPayFile('   ')).toEqual({ ok: false, reason: 'empty' })
  })

  it('names the sender by the exporting program, else by the format', () => {
    const base: ParsedPayFile = { format: 'paxml', version: '2.0', program: null, orgNumber: null, people: {}, transactions: [], problems: [] }
    expect(payFileSource({ ...base, program: 'Planday' })).toBe('planday')
    expect(payFileSource({ ...base, program: 'Tidrapport Örebro AB' })).toBe('tidrapport-orebro-ab')
    expect(payFileSource(base)).toBe('paxml')
    expect(payFileSource({ ...base, format: 'csv', program: '***' })).toBe('csv')
  })
})

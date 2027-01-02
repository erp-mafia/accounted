/**
 * The approval card of an operation without a dedicated preview (crm#1104).
 * Reported: "Bokför 4 skattekontohändelser" showed "rows: 4 rader, row count:
 * 4, total amount: 192264, skattekonto account: 1630", nothing about the
 * verifikat it posts. The card must show the verifikat (the executor's lines,
 * staged as journal_entry / journal_entries), state plain fields only under
 * a label the approver reads, and write money as money.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { formatCurrency, formatKronor } from '@/lib/utils'
import { buildManualFilingRows } from '@/lib/reports/vat-manual-filing'
import { ABSENCE_TYPES } from '@/lib/salary/absence-types'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import type { VatDeclarationRutor } from '@/types'
import { currencyForField, formatPreviewNumber, isMoneyField } from '../preview-facts'

// The real Swedish strings, so a field without a label really has none.
vi.mock('next-intl', async () => {
  const sv = (await import('@/messages/sv.json')).default as { pending: Record<string, unknown> }
  const lookup = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], sv.pending)
  const t = (key: string, values?: Record<string, unknown>) => {
    const text = lookup(key)
    const say = (_: string, name: string, number?: string) => (number ? new Intl.NumberFormat('sv-SE').format(Number(values?.[name])) : String(values?.[name]))
    return typeof text === 'string' ? text.replace(/\{(\w+)(, number)?\}/g, say) : key
  }
  return {
    useTranslations: () => Object.assign(t, { has: (key: string) => typeof lookup(key) === 'string' }),
    useLocale: () => 'sv',
  }
})

const { OperationPreview } = await import('../OperationPreview')

const render = (operation_type: string, preview_data: Record<string, unknown>, detail = false) =>
  renderToStaticMarkup(createElement(OperationPreview, { op: { operation_type, preview_data }, detail }))

/** What stands on the card, one string per label and value. */
const texts = (html: string) => [...html.matchAll(/>([^<>]+)</g)].map((match) => match[1])

/** A skattekonto event as the executor books it: one verifikat per row. */
function skattekontoEntry(date: string, text: string, amount: number, counter: string) {
  return {
    entry_date: date,
    description: `Skattekonto: ${text}`,
    lines: [
      { account_number: '1630', debit_amount: amount, credit_amount: 0, line_description: text },
      { account_number: counter, debit_amount: 0, credit_amount: amount, line_description: text },
    ],
    total_debit: amount,
    total_credit: amount,
    balanced: true,
    note: 'Lines as the entry generator builds them.',
  }
}

const SKATTEKONTO_BATCH = {
  row_count: 4,
  total_amount: 192264,
  skattekonto_account: '1630',
  rows: [{ skattekonto_transaction_id: 'skv-1', amount: 192264 }],
  journal_entries: [
    skattekontoEntry('2026-09-12', 'Inbetalning bokförd 260912', 150000, '1930'),
    skattekontoEntry('2026-09-12', 'Intäktsränta', 12, '8314'),
    skattekontoEntry('2026-09-19', 'Inbetalning bokförd 260919', 40000, '1930'),
    skattekontoEntry('2026-09-30', 'Intäktsränta', 2252, '8314'),
  ],
}

describe('the approval card of a skattekonto booking (crm#1104)', () => {
  it('shows each verifikat the approval posts: date, text, accounts, debit and credit in kronor', () => {
    const html = render('book_skattekonto_rows', SKATTEKONTO_BATCH, true)

    expect(html).toContain('Verifikat som bokförs: 4')
    expect(html).toContain('2026-09-19')
    expect(html).toContain('Skattekonto: Inbetalning bokförd 260919')
    for (const account of ['1630', '1930', '8314']) expect(html).toContain(account)
    for (const amount of [150000, 12, 40000, 2252]) expect(html).toContain(formatCurrency(amount, 'SEK'))
    expect(html).toContain('Totalt belopp')
    expect(html).toContain(formatCurrency(192264, 'SEK'))
  })

  it('never shows a staging field name or an unformatted amount', () => {
    const html = render('book_skattekonto_rows', SKATTEKONTO_BATCH, true)
    for (const raw of ['skattekonto account', 'skattekonto_account', 'row count', 'total amount', '4 rader', '192264']) {
      expect(html).not.toContain(raw)
    }
  })

  it('stops after three verifikat outside the review panel, and says how many more', () => {
    const html = render('book_skattekonto_rows', SKATTEKONTO_BATCH)
    expect(html).toContain('Skattekonto: Inbetalning bokförd 260919')
    expect(html).not.toContain('2026-09-30')
    expect(html).toContain('och 1 till')
  })

  it('shows the one verifikat of a single-row booking', () => {
    const html = render('book_skattekonto_row', {
      transaction_date: '2026-09-30',
      amount: -2252,
      journal_entry: skattekontoEntry('2026-09-30', 'Kostnadsränta', 2252, '8423'),
    })
    expect(html).toContain('Skattekonto: Kostnadsränta')
    expect(html).toContain('8423')
    expect(html).toContain(formatCurrency(-2252, 'SEK'))
  })
})

describe('the approval card of a booking that opens a räkenskapsår', () => {
  it('names the year, whatever the operation', () => {
    const html = render('book_mileage_period', { trip_count: 2, total_amount: 571.25, opens_fiscal_year: { start: '2027-01-01', end: '2027-12-31' } })
    expect(texts(html)).toEqual(expect.arrayContaining(['Nytt räkenskapsår', '2027-01-01 till 2027-12-31, läggs upp när du godkänner']))
    expect(texts(render('book_mileage_period', { trip_count: 2, total_amount: 571.25 }))).not.toContain('Nytt räkenskapsår')
  })
})

describe('the approval card of an absence', () => {
  it('says how many days it registers and which weekend dates it leaves out', () => {
    const html = render('register_absence', {
      employee_id: '44444444-4444-4444-8444-444444444444',
      employee_name: 'Anna Andersson',
      absence_type: 'sick',
      from: '2026-03-06',
      to: '2026-03-09',
      day_count: 2,
      hours_per_day: 8,
      dates_sample: ['2026-03-06', '2026-03-09'],
      late_days: [],
      carried_to_run_id: null,
      skipped_weekend_dates: ['2026-03-07', '2026-03-08'],
    })
    expect(html).toContain('Antal dagar')
    expect(html).toContain('Timmar per dag')
    expect(html).toContain('Lördagar och söndagar som inte tas med')
    expect(html).toContain('2026-03-07, 2026-03-08')
  })

  it('states its note, the days a later salary run takes, and each registered day it writes over', () => {
    // The keys in the order the database returns them in: the shortest first.
    const html = render('register_absence', {
      to: '2026-12-22',
      from: '2026-12-21',
      notes: 'Feber',
      day_count: 2,
      late_days: ['2026-12-21'],
      absence_type: 'sick',
      employee_name: 'Anna Andersson',
      hours_per_day: 8,
      overwritten_days: [
        { absence_date: '2026-12-21', hours: 2.5, notes: 'Tandläkare' },
        { absence_date: '2026-12-22', hours: 4, notes: null },
      ],
    })
    expect(texts(html)).toEqual([
      'Anställd', 'Anna Andersson', 'Typ av frånvaro', 'Sjukfrånvaro', 'Timmar per dag', '8', 'Antal dagar', '2', 'Anteckningar', 'Feber',
      'Dagar som tas med i en senare lönekörning', '2026-12-21',
      'Redan registrerade dagar som skrivs över', '2026-12-21 · 2,5 h · Tandläkare, 2026-12-22 · 4 h',
    ])
  })

  it('stops after a week of overwritten days outside the review panel, and cuts a long note there', () => {
    const long = 'a'.repeat(400)
    const overwritten_days = Array.from({ length: 10 }, (_, i) => ({ absence_date: `2026-12-${String(i + 1).padStart(2, '0')}`, hours: 4, notes: i ? null : long }))
    const card = render('register_absence', { absence_type: 'sick', overwritten_days })
    expect(card).toContain(`2026-12-01 · 4 h · ${'a'.repeat(160)}…, 2026-12-02 · 4 h`)
    expect(card).toContain('2026-12-07 · 4 h, och 3 till')
    const panel = render('register_absence', { absence_type: 'sick', overwritten_days }, true)
    expect(panel).toContain(long)
    expect(panel).toContain('2026-12-10 · 4 h')
    expect(panel).not.toContain('till')
  })
})

describe('the approval card of days that a key without payroll:read proposed', () => {
  const dates = Array.from({ length: 9 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`)
  const LABEL = 'Redan registrerade dagar som skrivs över'

  it('says on which dates registered absence is written over', () => {
    const html = render('register_absence', { absence_type: 'sick', overwritten_dates: ['2026-12-21', '2026-12-22'], day_count: 2 })
    expect(texts(html)).toEqual(['Typ av frånvaro', 'Sjukfrånvaro', 'Antal dagar', '2', LABEL, '2026-12-21, 2026-12-22'])
  })

  it('says on which dates registered hours are written over, after the days', () => {
    const days = [{ work_date: '2026-12-01', hours: 8 }, { work_date: '2026-12-10', hours: 8 }]
    const html = render('set_worked_days', { days, overwritten_dates: ['2026-12-01'] })
    expect(texts(html)).toEqual(['2026-12-01', '8 h', '2026-12-10', '8 h', LABEL, '2026-12-01'])
  })

  it('stops after a week outside the review panel, and says how many more', () => {
    for (const card of [['register_absence', { absence_type: 'sick' }], ['set_worked_days', { days: [{ work_date: '2026-12-01', hours: 8 }] }]] as const) {
      const preview = { ...card[1], overwritten_dates: dates }
      expect(texts(render(card[0], preview)).at(-1)).toBe('2026-12-01, 2026-12-02, 2026-12-03, 2026-12-04, 2026-12-05, 2026-12-06, 2026-12-07, och 2 till')
      expect(texts(render(card[0], preview, true)).at(-1)).toBe(dates.join(', '))
    }
  })
})

describe('the approval card of a supplier\'s new bank details', () => {
  it('says the decision in words', () => {
    const html = render('confirm_supplier_payee', { supplier_name: 'Leverantören AB', decision: 'confirmed', invoice_account: 'BG 9020-0001' })
    expect(texts(html).slice(0, 4)).toEqual(['Leverantör', 'Leverantören AB', 'Beslut', 'Godkänns'])
  })
})

describe('the approval card of worked hours', () => {
  const shift = (start_time: string, end_time: string) => ({ start_time, end_time })
  const day = (work_date: string, hours: number, shifts: ReturnType<typeof shift>[] = []) => ({
    work_date,
    hours,
    start_time: shifts[0]?.start_time ?? null,
    end_time: shifts.at(-1)?.end_time ?? null,
    shifts,
    notes: null,
    carried_to_run_id: null,
  })
  const NONE = 'Förslaget har ingen detaljerad förhandsvisning'

  it('says whose they are, and the hours and the times of each day', () => {
    const html = render('set_worked_days', {
      employee_id: '44444444-4444-4444-8444-444444444444',
      employee_name: 'Anna Andersson',
      count: 2,
      from: '2026-12-14',
      to: '2026-12-15',
      days: [day('2026-12-14', 8, [shift('08:00', '12:00'), shift('13:00', '17:00')]), day('2026-12-15', 7.5)],
      note: 'A date already registered is overwritten.',
    })
    expect(texts(html)).toEqual(['Anställd', 'Anna Andersson', '2026-12-14', '8 h · 08:00-12:00, 13:00-17:00', '2026-12-15', '7,5 h'])
  })

  it('stops after a week outside the review panel, and says how many more', () => {
    const days = Array.from({ length: 10 }, (_, i) => day(`2026-12-${String(i + 1).padStart(2, '0')}`, 8))
    const card = render('set_worked_days', { days })
    expect(card).toContain('2026-12-07')
    expect(card).not.toContain('2026-12-08')
    expect(card).toContain('och 3 till')
    expect(render('set_worked_days', { days }, true)).toContain('2026-12-10')
  })

  it('strikes the registered hours a day writes over, before the new ones', () => {
    const replaces = { hours: 6, shifts: [shift('10:00:00', '16:00:00')], notes: 'Inventering' }
    const html = render('set_worked_days', { days: [{ ...day('2026-12-14', 8, [shift('08:00', '16:00')]), replaces }, day('2026-12-15', 8)] })
    expect(html).toMatch(/<del[^>]*>6 h · 10:00-16:00 · Inventering<\/del> → <ins[^>]*>8 h · 08:00-16:00<\/ins>/)
    expect(html.match(/<del/g)).toHaveLength(1)
  })

  it('says a day\'s note, and that a later salary run pays the hours', () => {
    const days = [{ ...day('2026-12-14', 8), notes: 'Inventering' }, { ...day('2026-12-15', 8), carried_to_run_id: '77777777-7777-4777-8777-777777777777' }]
    expect(texts(render('set_worked_days', { days }))).toEqual([
      '2026-12-14', '8 h · Inventering', '2026-12-15', '8 h · betalas i en senare lönekörning',
    ])
    const long = [{ ...day('2026-12-14', 8), notes: 'a'.repeat(400) }]
    expect(render('set_worked_days', { days: long })).toContain(`${'a'.repeat(160)}…`)
    expect(render('set_worked_days', { days: long }, true)).toContain('a'.repeat(400))
  })

  it('says how many of the days it does not list write over registered hours', () => {
    const days = Array.from({ length: 10 }, (_, i) => ({ ...day(`2026-12-${String(i + 1).padStart(2, '0')}`, 8), ...(i === 0 || i > 7 ? { replaces: { hours: 6 } } : {}) }))
    expect(render('set_worked_days', { days })).toContain('och 3 till, varav 2 skriver över registrerade timmar')
    expect(render('set_worked_days', { days }, true)).not.toContain('skriver över registrerade timmar')
  })

  it('shows the day an employee reported, the decision, and what the two say to each other', () => {
    const html = render('decide_worked_hours_report', {
      worked_hours_report_id: '55555555-5555-4555-8555-555555555555',
      decision: 'reject',
      employee_name: 'Anna Andersson',
      ...day('2026-12-14', 8, [shift('22:00', '06:00')]),
      days_to_register: 0,
      employee_note: 'Bytte pass',
      decision_note: 'Fel dag',
    })
    expect(texts(html)).toEqual([
      'Beslut', 'Avslås', 'Anställd', 'Anna Andersson', '2026-12-14', '8 h · 22:00-06:00',
      'Meddelande från den anställda', 'Bytte pass', 'Meddelande till den anställda', 'Fel dag',
    ])
  })

  it('says what an employee wrote once, and on the day too when it takes a registered note\'s place', () => {
    const replaces = { hours: 6, shifts: [], notes: null }
    const reported = { employee_note: 'Bytte pass', ...day('2026-12-14', 8), notes: 'Bytte pass' }
    const hours = (data: Record<string, unknown>) => texts(render('decide_worked_hours_report', data)).slice(1, -2).join('')
    expect(hours(reported)).toBe('8 h')
    expect(hours({ ...reported, replaces })).toBe('6 h → 8 h')
    expect(hours({ ...reported, replaces: { ...replaces, notes: 'Butik' } })).toBe('6 h · Butik → 8 h · Bytte pass')
    // A registered note that stays reads the same on both sides.
    const kept = { ...reported, employee_note: null, notes: 'Butik', replaces: { ...replaces, notes: 'Butik' } }
    expect(texts(render('decide_worked_hours_report', kept)).slice(1).join('')).toBe('6 h · Butik → 8 h · Butik')
  })

  it('states no decision it has no word for', () => {
    expect(texts(render('decide_worked_hours_report', { decision: 'postpone', ...day('2026-12-14', 8) }))).toEqual(['2026-12-14', '8 h'])
  })

  it('shows absence an employee reported, and hours that are removed', () => {
    // The keys in the order the database returns them in: the shortest first.
    const absence = render('decide_absence_request', {
      date_to: '2026-12-22',
      decision: 'approve',
      date_from: '2026-12-21',
      absence_type: 'care_relative',
      decision_note: 'Krya på er',
      employee_name: 'Anna Andersson',
      employee_note: 'Halva dagar',
      hours_per_day: 4,
      days_to_register: 2,
      overwritten_days: [{ absence_date: '2026-12-22', hours: 8, notes: 'Vabbar' }],
      absence_request_id: '66666666-6666-4666-8666-666666666666',
    })
    expect(texts(absence)).toEqual([
      'Beslut', 'Godkänns', 'Anställd', 'Anna Andersson', 'Typ av frånvaro', 'Närståendepenning', 'Från och med', '2026-12-21', 'Till och med', '2026-12-22',
      'Timmar per dag', '4', 'Dagar som registreras', '2', 'Redan registrerade dagar som skrivs över', '2026-12-22 · 8 h · Vabbar',
      'Meddelande från den anställda', 'Halva dagar', 'Meddelande till den anställda', 'Krya på er',
    ])
    const removed = render('delete_worked_days', { employee_name: 'Anna Andersson', from: '2026-12-01', to: '2026-12-31', would_delete_count: 12 })
    expect(texts(removed)).toEqual(['Anställd', 'Anna Andersson', 'Dagar som tas bort', '12'])
    // A source's rows in the löneunderlag are counted in the same field, and are no days.
    const rows = render('delete_pay_inputs', { source: 'planday', from: '2026-12-01', to: '2026-12-31', would_delete_count: 14 })
    expect(texts(rows)).toContain('Rader som tas bort')
    expect(texts(rows)).not.toContain('Dagar som tas bort')
  })

  it('shows a message shaped like a uuid: it is what somebody wrote, not a handle', () => {
    const message = '12345678-1234-4234-8234-123456789abc'
    const absence = render('decide_absence_request', {
      absence_request_id: '66666666-6666-4666-8666-666666666666',
      decision: 'reject',
      employee_name: 'Anna Andersson',
      employee_note: message,
      decision_note: message,
    })
    expect(texts(absence)).toEqual([
      'Beslut', 'Avslås', 'Anställd', 'Anna Andersson', 'Meddelande från den anställda', message, 'Meddelande till den anställda', message,
    ])
    const hours = render('decide_worked_hours_report', { employee_name: 'Anna Andersson', ...day('2026-12-14', 8), decision_note: message })
    expect(texts(hours)).toContain(message)
  })

  it('has a word for every type of absence, in both languages', () => {
    for (const messages of [sv, en]) {
      expect(Object.keys(messages.pending.preview_value.absence_type).sort()).toEqual([...ABSENCE_TYPES].sort())
    }
  })

  it('says that there is nothing to show when a proposal states no days, or only whom it is about', () => {
    expect(render('set_worked_days', { days: [] })).toContain(NONE)
    for (const about of [{ employee_name: 'Anna Andersson' }, { date_from: '2026-12-01', date_to: '2026-12-31' }]) {
      const html = render('set_run_salary', { ...about, salary_run_id: '99999999-9999-4999-8999-999999999999' })
      expect(html).toContain(Object.values(about)[0])
      expect(html).toContain(NONE)
      expect(render('set_run_salary', { ...about, total_amount: 5000 })).not.toContain(NONE)
    }
  })

  it('says so as well when it only names an employee and their terms, and gives hourly pay no monthly salary', () => {
    const hours = render('set_run_salary', { employee_name: 'Anna Ek', salary_type: 'hourly', hourly_rate: 200, previous_hours_worked: 10, new_hours_worked: 12 })
    const added = render('add_salary_run_employee', { salary_type: 'hourly', employment_degree: 100, monthly_salary: 0, hours_worked: 12, tax_table_number: 33, tax_column: 1 })
    const left = render('delete_employee', { first_name: 'Anna', last_name: 'Ek', currently_active: true, would_deactivate: true })
    for (const html of [hours, added, left]) expect(html).toContain(NONE)
    expect(texts(added)).toContain('Skattetabell')
    expect(texts(added)).not.toContain('Månadslön')
    const monthly = render('add_salary_run_employee', { salary_type: 'monthly', monthly_salary: 35000 })
    expect(texts(monthly)).toContain(formatCurrency(35000))
  })
})

describe('the generic approval card', () => {
  it('states labelled fields with their label, money as money, yes/no in words', () => {
    const html = render('mark_invoice_sent', {
      customer_name: 'Kunden AB',
      total: 1234.5,
      currency: 'EUR',
      will_be_ignored: true,
      some_new_field: 'internal',
      nested: { a: 1 },
    })
    expect(html).toContain('Kund')
    expect(html).toContain('Kunden AB')
    expect(html).toContain('Totalt')
    expect(html).toContain(formatCurrency(1234.5, 'EUR'))
    expect(html).toContain('Ignoreras')
    expect(html).toContain('Ja')
    expect(html).not.toContain('some new field')
    expect(html).not.toContain('internal')
    expect(html).not.toContain('&quot;a&quot;')
  })

  it('shows the changes of an update field by field, not as JSON', () => {
    const html = render('update_customer', {
      current: { name: 'Kunden AB', email: 'old@example.se' },
      changes: { email: 'new@example.se', internal_flag: true },
    })
    expect(html).toContain('Ändringar')
    expect(html).toContain('E-post')
    expect(html).toContain('new@example.se')
    expect(html).not.toContain('internal_flag')
    expect(html).not.toContain('&quot;email&quot;')
  })

  it('shows the lines of a payment preview without empty date and text rows', () => {
    const html = render('mark_invoice_paid', {
      journal_entry_preview: {
        lines: [
          { account_number: '1930', debit_amount: 1250, credit_amount: 0, line_description: 'Inbetalning' },
          { account_number: '1510', debit_amount: 0, credit_amount: 1250, line_description: 'Kundfordran' },
        ],
        total_debit: 1250,
        total_credit: 1250,
      },
    })
    expect(html).toContain('1510')
    expect(html).toContain(formatCurrency(1250, 'SEK'))
    expect(html).not.toContain('Datum')
    // No series staged: none stated, never a guessed A.
    expect(html).not.toContain('Serie')
  })

  it('shows the set-off of a supplier credit: which invoices by how much, what is left of the credit, and the rows on 2440', () => {
    const line = (debit_amount: number, credit_amount: number, line_description: string) => ({ account_number: '2440', debit_amount, credit_amount, line_description })
    const html = render('set_off_supplier_credit', {
      supplier_invoice_id: '44444444-4444-4444-8444-444444444444',
      supplier_invoice_number: 'K-778',
      arrival_number: 8,
      supplier_name: 'Dryck och Back AB',
      currency: 'SEK',
      setoff_date: '2026-05-20',
      amount: 480,
      set_off_against: [`4711: ${formatCurrency(400, 'SEK')}`, `ankomstnr 9: ${formatCurrency(80, 'SEK')}`],
      credit_remaining_after: 20,
      invoices: [{ supplier_invoice_id: '55555555-5555-4555-8555-555555555555', supplier_invoice_number: '4711', amount: 400, remaining_after: 850 }],
      journal_entry: {
        entry_date: '2026-05-20',
        description: 'Kvittning kreditfaktura K-778, Dryck och Back AB',
        lines: [line(400, 0, 'Leverantörsfaktura 4711'), line(80, 0, 'Leverantörsfaktura ankomstnr 9'), line(0, 480, 'Kreditfaktura K-778')],
        total_debit: 480,
        total_credit: 480,
      },
      fingerprint: 'ab12'.repeat(16),
    })
    expect(html).toContain('Kvittas mot')
    expect(html).toContain(`4711: ${formatCurrency(400, 'SEK')}, ankomstnr 9: ${formatCurrency(80, 'SEK')}`)
    expect(html).toContain('Kvar av kreditfakturan efteråt')
    expect(html).toContain(formatCurrency(20, 'SEK'))
    expect(html).toContain('2440')
    expect(html).not.toContain('44444444-4444')
    expect(html).not.toContain('55555555-5555')
    expect(html).not.toContain('ab12')
  })

  it('shows a supplier invoice marked as paid: whose invoice, the payment rows, and the account the approval adds', () => {
    const html = render('mark_supplier_invoice_paid', {
      supplier_invoice_id: '44444444-4444-4444-8444-444444444444',
      supplier_invoice_number: 'F-1001',
      supplier_name: 'Kontorsbolaget AB',
      currency: 'SEK',
      payment_amount: 1250,
      will_activate_accounts: ['2893'],
      journal_entry: {
        entry_date: '2026-05-12',
        description: 'Utbetalning leverantörsfaktura F-1001, Kontorsbolaget AB',
        lines: [
          { account_number: '2440', debit_amount: 1250, credit_amount: 0, line_description: null },
          { account_number: '2893', debit_amount: 0, credit_amount: 1250, line_description: null },
        ],
        total_debit: 1250,
        total_credit: 1250,
        voucher_series: 'A',
      },
    })
    expect(html).toContain('Kontorsbolaget AB')
    expect(html).toContain('2440')
    expect(html).toContain('2893')
    expect(html).toContain('2026-05-12')
    expect(html).toContain(formatCurrency(1250, 'SEK'))
    expect(html).not.toContain('44444444-4444')
  })

  it('names the series a payment preview states', () => {
    const html = render('mark_invoice_paid', {
      journal_entry_preview: {
        lines: [
          { account_number: '1930', debit_amount: 1250, credit_amount: 0, line_description: 'Inbetalning' },
          { account_number: '1510', debit_amount: 0, credit_amount: 1250, line_description: 'Kundfordran' },
        ],
        total_debit: 1250,
        total_credit: 1250,
        voucher_series: 'C',
      },
    })
    expect(html).toMatch(/Serie<\/[a-z]+>.*?>C</)
  })

  it('names the series a webshop booking states, beside the date and text of its verifikat', () => {
    const journal_entry = {
      entry_date: '2026-10-14',
      description: 'Dagsförsäljning 2026-10-14 Butiken (shopify_payments)',
      lines: [
        { account_number: '1686', debit_amount: 125, credit_amount: 0, line_description: null },
        { account_number: '3001', debit_amount: 0, credit_amount: 100, line_description: null },
        { account_number: '2611', debit_amount: 0, credit_amount: 25, line_description: null },
      ],
      total_debit: 125,
      total_credit: 125,
    }
    const html = render('book_webshop_day', { journal_entry: { ...journal_entry, voucher_series: 'O' } })
    expect(html).toContain('2026-10-14')
    expect(html).toMatch(/Serie<\/[a-z]+>.*?>O</)
    expect(render('book_webshop_day', { journal_entry })).not.toContain('Serie')
  })

  it('says there is no detailed preview rather than showing an empty box', () => {
    const html = render('some_operation', { some_new_field: 'internal', id: '44444444-4444-4444-8444-444444444444' })
    expect(html).toContain('Förslaget har ingen detaljerad förhandsvisning')
  })
})

/**
 * Reported (crm#1300): an agent's change to a customer or an article showed
 * only the new value, so the approver opened the kundkort or artikelkort to
 * see what it replaced. Each changed field states what it held, struck, then
 * what it becomes, whichever way the staging tool said the old value.
 */
describe('the approval card of an update (crm#1300)', () => {
  const struck = (before: string, after: string) =>
    `<del class="text-muted-foreground">${before}</del> → <ins class="no-underline">${after}</ins>`

  it('shows an article price change against the stored price, in the article’s currency', () => {
    const html = render('update_article', {
      article_id: '44444444-4444-4444-8444-444444444444',
      name: 'Takarbete',
      article_number: '920',
      current: { name: 'Takarbete', price_excl_vat: 1180, currency: 'EUR', vat_rate: 25 },
      changes: { price_excl_vat: 1220 },
    })
    expect(html).toContain('Artikelnummer')
    expect(html).toContain('Ändringar')
    expect(html).toContain('Pris exkl. moms')
    expect(html).toContain(struck(formatCurrency(1180, 'EUR'), formatCurrency(1220, 'EUR')))
    // The stored fields the update leaves alone are not listed as changes.
    expect(html).not.toContain('Momssats')
  })

  it('reads a customer’s old values from the stored record beside the changes', () => {
    const html = render('update_customer', {
      current: { name: 'Kunden AB', email: 'old@example.se', customer_type: 'swedish_business', contact_person: 'Anna' },
      changes: { email: 'new@example.se', customer_type: 'eu_business', contact_person: null },
      proposed: { name: 'Kunden AB', email: 'new@example.se', customer_type: 'eu_business', contact_person: null },
    })
    expect(html).toContain(struck('old@example.se', 'new@example.se'))
    // A code reads as its word, and a cleared field shows as cleared.
    expect(html).toContain(struck('Svenskt företag eller organisation', 'EU-företag'))
    expect(html).toContain('Kontaktperson')
    expect(html).toContain(struck('Anna', '-'))
  })

  it('reads a supplier’s { from, to } pairs, which used to show nothing', () => {
    const html = render('update_supplier', {
      name: 'Leverantören AB',
      email: 'ny@leverantor.se',
      changes: { email: { from: 'gammal@leverantor.se', to: 'ny@leverantor.se' } },
    })
    expect(html).toContain(struck('gammal@leverantor.se', 'ny@leverantor.se'))
    expect(html).not.toContain('&quot;from&quot;')
  })

  it('reads a settings change’s old values from previous', () => {
    const html = render('update_company_settings', {
      changes: { iban: 'SE4550000000058398257466' },
      previous: { iban: 'SE3550000000054910000003' },
    })
    expect(html).toContain(struck('SE3550000000054910000003', 'SE4550000000058398257466'))
  })

  it('shows the new value alone when the update was staged without the old one', () => {
    const html = render('update_cash_account', { changes: { name: 'Företagskonto' } })
    expect(html).toContain('Företagskonto')
    expect(html).not.toContain('<del')
  })
})

/**
 * An inline rättelse of a posted verifikat's text or date stages the old and
 * new values side by side (the dry run of correct_entry_metadata). The review
 * showed only the voucher number: the approver could not see what the
 * approval changes in a posted verifikat.
 */
describe('the approval card of an inline rättelse of text or date', () => {
  const struck = (before: string, after: string) =>
    `<del class="text-muted-foreground">${before}</del> → <ins class="no-underline">${after}</ins>`
  // As previewMetadataCorrection stages it.
  const staged = (changes: { description?: string; entry_date?: string }) => ({
    journal_entry_id: '55555555-5555-4555-8555-555555555555',
    voucher: 'A1',
    changed: true,
    old_description: 'Hyra februari',
    new_description: changes.description ?? 'Hyra februari',
    old_entry_date: '2026-02-06',
    new_entry_date: changes.entry_date ?? '2026-02-06',
    fiscal_period_id: '66666666-6666-4666-8666-666666666666',
    will: 'correct the text/date inside the same verifikat and log the old and new values with who and when (BFL 5 kap 5 § and 9 §); no new verifikat, no voucher number',
  })
  const review = (data: Record<string, unknown>) =>
    renderToStaticMarkup(createElement(OperationPreview, { op: { operation_type: 'correct_entry_metadata', preview_data: data }, detail: true, template: true }))

  it('shows the old and the new date and text in the review', () => {
    const html = review(staged({ description: 'Lokalhyra februari', entry_date: '2026-02-09' }))
    expect(html).toContain('A1')
    expect(html).toContain('Verifikatdatum')
    expect(html).toContain(struck('2026-02-06', '2026-02-09'))
    expect(html).toContain('Verifikattext')
    expect(html).toContain(struck('Hyra februari', 'Lokalhyra februari'))
  })

  it('lists only what changes', () => {
    const html = review(staged({ entry_date: '2026-02-09' }))
    expect(html).toContain(struck('2026-02-06', '2026-02-09'))
    expect(html).not.toContain('Verifikattext')
  })

  it('shows the change on the compact card too, never a staging field name', () => {
    const html = render('correct_entry_metadata', staged({ description: 'Lokalhyra februari' }))
    expect(html).toContain(struck('Hyra februari', 'Lokalhyra februari'))
    for (const raw of ['old_description', 'new_entry_date', 'old description']) expect(html).not.toContain(raw)
  })

  it('shows a new text shaped like a uuid: it is the text, not a handle', () => {
    const text = '77777777-7777-4777-8777-777777777777'
    const html = review(staged({ description: text }))
    expect(html).toContain('Verifikattext')
    expect(html).toContain(struck('Hyra februari', text))
  })
})

/**
 * A periodisering an agent sets up or changes: the approver sees the day its
 * months book on, and the name, end and day a change gives it.
 */
describe('the approval card of a periodisering', () => {
  const struck = (before: string, after: string) =>
    `<del class="text-muted-foreground">${before}</del> → <ins class="no-underline">${after}</ins>`
  // As planReplan stages it.
  const replan = (after: { description_after?: string; period_end_after?: string; release_day_after?: number | null }) =>
    render('replan_accrual_schedule', {
      accrual_schedule_id: '55555555-5555-4555-8555-555555555555',
      period_start: '2026-01-01',
      period_end_before: '2026-12-31',
      period_end_after: '2026-12-31',
      release_day_before: null,
      release_day_after: null,
      description_before: 'Hyra',
      description_after: 'Hyra',
      remaining_amount: 6000,
      before: [],
      after: [],
      ...after,
    })
  const created = (data: Record<string, unknown>) =>
    render('create_accrual_schedule', { direction: 'expense', balanceAccount: '1710', description: 'Hyra', installments: [], ...data })

  it('shows a new name, and nothing it leaves alone', () => {
    const html = replan({ description_after: 'Lokalhyra' })
    expect(html).toContain(struck('Hyra', 'Lokalhyra'))
    expect(html).not.toContain('Bokförs den')
    expect(html).not.toContain('Periodens sista dag')
  })

  it('shows a new end and day in words, and which periodisering they are of', () => {
    const html = replan({ period_end_after: '2026-10-31', release_day_after: 31 })
    expect(html).toContain('Hyra')
    expect(html).toContain(struck('2026-12-31', '2026-10-31'))
    expect(html).toContain(struck('Den 1', 'Sista dagen i månaden'))
  })

  it.each([
    [{ releaseDay: 31 }, 'Sista dagen i månaden'],
    [{ releaseDay: null }, 'Den 1'],
    [{ releaseDay: null, balanceAccount: '2990' }, 'Sista dagen i månaden'],
  ])('states the day a new one books on: %o', (data, day) => {
    const html = created(data)
    expect(html).toContain('Bokförs den')
    expect(html).toContain(day)
  })
})

/**
 * Reported (crm#1605): the card of a staged company-settings change listed the
 * company's city, email, phone, country, bankgiro, org number, VAT number,
 * postal code, name and address, none of which changed, and not the two
 * invoice texts the change set. settings.update stages the resulting record
 * (the agent's dry-run answer) beside changes and previous; a supplier update
 * does the same with { from, to } pairs. The card states the changes only,
 * long texts included.
 */
describe('the approval card of an update staged as its resulting record (crm#1605)', () => {
  const struck = (before: string, after: string) =>
    `<del class="text-muted-foreground">${before}</del> → <ins class="no-underline">${after}</ins>`
  const FOOTER = 'Tack för att du handlar hos oss'
  const LATE_FEE =
    'Vid betalning efter förfallodagen debiteras dröjsmålsränta enligt räntelagen, för närvarande referensränta plus åtta procentenheter.'
  /** The settings resource the dry run answers, two invoice texts changed. */
  const SETTINGS_RECORD = {
    company_id: '44444444-4444-4444-8444-444444444444',
    company_name: 'Exempel AB',
    org_number: '5560000000',
    vat_number: 'SE556000000001',
    address_line1: 'Gatan 1',
    postal_code: '111 22',
    city: 'Staden',
    country: 'SE',
    phone: '08-123 45 67',
    email: 'info@example.se',
    bankgiro: '991-2346',
    invoice_footer_text: FOOTER,
    invoice_late_fee_text: LATE_FEE,
    send_invoice_reminders: true,
    changes: { invoice_footer_text: FOOTER, invoice_late_fee_text: LATE_FEE },
    previous: { invoice_footer_text: null, invoice_late_fee_text: null },
    deadlines_will_regenerate: false,
    dimension_codes_will_import: false,
    warnings: [],
  }

  it('shows the changed invoice texts and none of the fields the change leaves alone', () => {
    const html = render('update_company_settings', SETTINGS_RECORD, true)
    expect(html).toContain('Ändringar')
    expect(html).toContain('Sidfot på fakturan')
    expect(html).toContain(FOOTER)
    expect(html).toContain('Text om dröjsmålsränta')
    expect(html).toContain(LATE_FEE)
    for (const unchanged of ['Ort', 'Staden', 'E-post', 'info@example.se', 'Bankgiro', '991-2346', 'Organisationsnummer', '5560000000', 'Momsregistreringsnummer', 'Företagsnamn', 'Exempel AB', 'Gatan 1', '111 22', 'Telefon', 'Land']) {
      expect(html, unchanged).not.toContain(unchanged)
    }
    expect(html).not.toContain('Förslaget har ingen detaljerad förhandsvisning')
  })

  it('shows a short text change on one line, old struck before new', () => {
    const html = render('update_company_settings', {
      ...SETTINGS_RECORD,
      invoice_footer_text: 'Ny sidfot',
      changes: { invoice_footer_text: 'Ny sidfot' },
      previous: { invoice_footer_text: 'Gammal sidfot' },
    })
    expect(html).toContain(struck('Gammal sidfot', 'Ny sidfot'))
  })

  it('shows a long text whole in the review panel and cut elsewhere, the old text struck above it', () => {
    const before = `Gammal text. ${'x'.repeat(200)}`
    const after = `Ny text. ${'y'.repeat(200)}`
    const data = {
      ...SETTINGS_RECORD,
      invoice_late_fee_text: after,
      changes: { invoice_late_fee_text: after },
      previous: { invoice_late_fee_text: before },
    }
    const full = render('update_company_settings', data, true)
    expect(full).toContain(`<del class="block whitespace-pre-wrap text-muted-foreground">${before}</del>`)
    expect(full).toContain(`<ins class="block whitespace-pre-wrap no-underline">${after}</ins>`)
    const compact = render('update_company_settings', data)
    expect(compact).not.toContain(after)
    expect(compact).toContain(`${after.slice(0, 160)}…`)
  })

  it('shows a structured change (the per-currency payment accounts) as changed, not as nothing', () => {
    const accounts = { SEK: { bankgiro: '5050-1055', iban: null } }
    const html = render('update_company_settings', {
      ...SETTINGS_RECORD,
      invoice_payment_accounts: accounts,
      changes: { invoice_payment_accounts: accounts },
      previous: { invoice_payment_accounts: { SEK: { bankgiro: '991-2346' } } },
    })
    expect(html).toContain('Betalningsuppgifter per valuta')
    expect(html).toContain('Ändras')
    expect(html).not.toContain('5050-1055')
    expect(html).not.toContain('Förslaget har ingen detaljerad förhandsvisning')
  })

  it('shows a supplier’s change without the supplier’s unchanged fields, and still says whether bank details move', () => {
    const html = render('update_supplier', {
      supplier_id: '44444444-4444-4444-8444-444444444444',
      name: 'Leverantören AB',
      email: 'info@leverantor.se',
      city: 'Staden',
      org_number: '5560000001',
      bankgiro: '5050-1055',
      bank_account: '1234567',
      changes: { bankgiro: { from: '991-2346', to: '5050-1055' } },
      payment_details_changed: true,
    })
    expect(html).toContain(struck('991-2346', '5050-1055'))
    expect(html).toContain('Bankuppgifter ändras')
    for (const unchanged of ['info@leverantor.se', 'Staden', '5560000001', '1234567']) {
      expect(html, unchanged).not.toContain(unchanged)
    }
  })

  it('has a label in both languages for every field a settings or supplier update can change', async () => {
    const { GENERAL_SETTINGS_FIELDS, TAX_PROFILE_FIELDS, BOOKKEEPING_LOCK_FIELDS } = await import('@/lib/operations/company-settings')
    const { WRITABLE_FIELDS } = await import('@/lib/suppliers/update-supplier')
    const sv = (await import('@/messages/sv.json')).default.pending.preview_field as Record<string, string>
    const en = (await import('@/messages/en.json')).default.pending.preview_field as Record<string, string>
    const fields = [...GENERAL_SETTINGS_FIELDS, ...TAX_PROFILE_FIELDS, ...BOOKKEEPING_LOCK_FIELDS, 'contact_person', ...WRITABLE_FIELDS]
    for (const field of fields) {
      expect(sv[field], `sv preview_field.${field}`).toBeTruthy()
      expect(en[field], `en preview_field.${field}`).toBeTruthy()
    }
  })
})

describe('preview field formatting', () => {
  it('reads money from the field name', () => {
    for (const key of ['amount', 'total', 'total_amount', 'vat_amount', 'invoice_remaining', 'remaining_after', 'price_excl_vat', 'monthly_salary', 'reminder_fee_amount']) {
      expect(isMoneyField(key)).toBe(true)
    }
    for (const key of ['row_count', 'pair_count', 'vat_rate', 'exchange_rate', 'default_payment_terms', 'account_class', 'file_size_bytes']) {
      expect(isMoneyField(key)).toBe(false)
    }
  })

  it('takes the field’s own currency, then the preview’s, then SEK when none is named', () => {
    expect(currencyForField('transaction_amount', { transaction_currency: 'EUR', currency: 'USD' })).toBe('EUR')
    expect(currencyForField('total', { currency: 'NOK' })).toBe('NOK')
    expect(currencyForField('total_amount', {})).toBe('SEK')
    // Another field's currency only: which applies is unknown, so no unit.
    expect(currencyForField('payment_amount', { invoice_currency: 'EUR' })).toBeNull()
    expect(formatPreviewNumber('payment_amount', 1234.5, { invoice_currency: 'EUR' })).toBe('1 234,50')
  })

  it('writes a count as a plain number', () => {
    expect(formatPreviewNumber('row_count', 4, {})).toBe('4')
    expect(formatPreviewNumber('total_amount', 192264, {})).toBe(formatCurrency(192264, 'SEK'))
  })
})

describe('Peppol send approval card (crm#1640)', () => {
  // invoices.send-peppol's dry run as staged: the invoice, the sender and the
  // recipient as groups. It once read "ingen detaljerad förhandsvisning".
  const PEPPOL_SEND = {
    invoice: {
      invoice_id: '3fc55f5f-0000-4000-8000-000000000001',
      invoice_number: '(allocated atomically on commit)',
      status: 'draft',
      invoice_date: '2026-10-28',
      due_date: '2026-11-27',
      currency: 'SEK',
      total: 12500,
      customer_name: 'Kund AB',
    },
    sender: { scheme: '0007', identifier: '5560160680' },
    recipient: { scheme: '0007', identifier: '5566778899' },
    transport_provider: 'connector',
    remaining_sends: 10,
    will_issue_invoice: true,
    attachments: [],
    network_submitted: false,
    recipient_lookup: 'on_commit',
  }

  it('shows the customer, the amount, the recipient Peppol id and that the draft is issued', () => {
    const html = render('send_invoice_peppol', PEPPOL_SEND)
    expect(html).not.toContain('Förslaget har ingen detaljerad förhandsvisning')
    expect(html).toContain('Kund AB')
    expect(html).toContain(formatCurrency(12500, 'SEK'))
    expect(html).toContain('Mottagare (Peppol)')
    expect(html).toContain('5566778899')
    expect(html).toContain('Utkastet får nummer, skickas och bokförs')
    // The number a draft gets on approval, in the approver's words.
    expect(html).toContain('Tilldelas när du godkänner')
    expect(html).not.toContain('allocated atomically')
    // Agent plumbing stays off the card; a send count is no amount.
    expect(html).not.toContain('connector')
    expect(html).not.toContain('on_commit')
    expect(html).not.toContain(formatCurrency(10, 'SEK'))
  })
})

describe("a salary run's approval card", () => {
  const NONE = 'ingen detaljerad förhandsvisning'
  const RUN = '44444444-4444-4444-8444-444444444444'
  /** The card's label and value pairs, in order. */
  const facts = (html: string) =>
    [...html.matchAll(/<span class="min-w-0 break-words text-muted-foreground">([^<]*)<\/span><span[^>]*>([^<]*)<\/span>/g)].map((m) => [m[1], m[2]])
  const kr = (amount: number) => formatCurrency(amount, 'SEK')
  /** preview_data as Postgres answers a jsonb column: shorter keys first, then by letter. */
  const stored = (data: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(data).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)))
  const card = (type: string, data: Record<string, unknown>, detail = false) => render(type, stored(data), detail)

  it('states what a booking posts: the month, the payday, how many employees and the totals', () => {
    const html = card('book_salary_run', {
      salary_run_id: RUN,
      period: '2026-12',
      current_status: 'approved',
      payment_date: '2026-12-23',
      employee_count: 2,
      total_gross: 80000,
      total_tax: 20000,
      total_avgifter: 25136,
      total_net: 60000,
      overrides_applied: false,
      warnings: ['Bo Lind: E-post saknas, lönebesked kan inte skickas'],
    })
    expect(html).not.toContain(NONE)
    expect(facts(html)).toEqual([
      ['Löneperiod', '2026-12'],
      ['Utbetalningsdag', '2026-12-23'],
      ['Antal anställda', '2'],
      ['Bruttolön', kr(80000)],
      ['Skatteavdrag', kr(20000)],
      ['Arbetsgivaravgifter', kr(25136)],
      ['Nettolön', kr(60000)],
      ['Varningar', 'Bo Lind: E-post saknas, lönebesked kan inte skickas'],
    ])
  })

  it('states the run an approval, a payout mark or a new run is about', () => {
    const approved = card('approve_salary_run', {
      salary_run_id: RUN,
      period: '2026-12',
      payment_date: '2026-12-23',
      employee_count: 2,
      total_net: 60000,
      would_advance_status_from: 'review',
      would_advance_status_to: 'approved',
      note: 'Approves the run for payment.',
    })
    expect(facts(approved)).toEqual([
      ['Löneperiod', '2026-12'],
      ['Utbetalningsdag', '2026-12-23'],
      ['Antal anställda', '2'],
      ['Nettolön', kr(60000)],
    ])
    // The dry run of marking paid states the month as two numbers.
    const paid = card('mark_salary_run_paid', {
      salary_run_id: RUN,
      would_advance_status_from: 'approved',
      would_advance_status_to: 'paid',
      period_year: 2026,
      period_month: 3,
      payment_date: '2026-03-25',
      total_net: 60000,
      note: 'Records that the salaries were paid.',
    })
    expect(facts(paid)).toEqual([
      ['Löneperiod', '2026-03'],
      ['Utbetalningsdag', '2026-03-25'],
      ['Nettolön', kr(60000)],
    ])
    const created = card('create_salary_run', {
      period: '2027-01',
      payment_date: '2027-01-25',
      deviation_period_start: '2026-12-01',
      deviation_period_end: '2026-12-31',
      deviation_period_source: 'settings',
      voucher_series: 'L',
      employee_count: 2,
    })
    expect(facts(created)).toEqual([
      ['Löneperiod', '2027-01'],
      ['Utbetalningsdag', '2027-01-25'],
      ['Antal anställda', '2'],
      ['Serie', 'L'],
    ])
  })

  /** sendPayslips' dry run: one row per employee, and who has no address. */
  const payslips = (names: string[], missing: string[]) => ({
    salary_run_id: RUN,
    period_year: 2026,
    period_month: 12,
    would_email: names.length - missing.length,
    would_skip_missing_email: missing.length,
    recipients: names.map((name) => ({ employee_id: RUN, employee_name: name, has_email: !missing.includes(name) })),
    employees_missing_email: missing,
    delivery: 'A secure link per employee (no attachment).',
    channel: 'email',
  })

  it('names whose payslips are sent, and who has no e-mail address', () => {
    const html = card('send_payslips', payslips(['Anna Ek', 'Bo Lind'], ['Bo Lind']))
    expect(html).not.toContain(NONE)
    expect(facts(html)).toEqual([
      ['Löneperiod', '2026-12'],
      ['Lönebesked för', 'Anna Ek, Bo Lind'],
      ['Saknar e-postadress', 'Bo Lind'],
    ])
    expect(html).not.toContain('secure link')
    // Everyone has an address: no line about it.
    expect(card('send_payslips', payslips(['Anna Ek'], []))).not.toContain('Saknar e-postadress')
  })

  it('counts a long list of employees on the card and names them all in the review panel', () => {
    const names = Array.from({ length: 11 }, (_, i) => `Person ${i + 1}`)
    const data = payslips(names, ['Person 11'])
    expect(facts(card('send_payslips', data))).toEqual([
      ['Löneperiod', '2026-12'],
      ['Antal anställda', '11'],
      ['Saknar e-postadress', 'Person 11'],
    ])
    expect(facts(card('send_payslips', data, true))).toContainEqual(['Lönebesked för', names.join(', ')])
  })
})

// Each read "ingen detaljerad förhandsvisning, avvisa det om du är osäker",
// on what is sent to Skatteverket. As gnubok_vat_declaration_submit,
// gnubok_generate_agi and gnubok_agi_submit stage them.
describe('the approval card of a declaration to Skatteverket', () => {
  const NONE = 'ingen detaljerad förhandsvisning'
  /** The labels and values in the order they are read. */
  const facts = (operation_type: string, preview_data: Record<string, unknown>) => texts(render(operation_type, preview_data, true))

  it('states the days and the rows of the momsdeklaration, the sum last', () => {
    const vat = (rutor: Partial<VatDeclarationRutor>) =>
      facts('submit_vat_declaration', {
        redovisningsperiod: '202612',
        redovisare: '165560000000',
        period_start: '2026-10-01',
        period_end: '2026-12-31',
        filing_rows: buildManualFilingRows(rutor as VatDeclarationRutor),
        rutor: { summaMoms: 21000 },
        kontrollresultat: { status: 'OK' },
        commit_action: 'Skickar för BankID-signering; lämnas inte in förrän du signerat.',
      })
    expect(vat({ ruta05: 100000, ruta10: 25000, ruta48: 4000.9 })).toEqual([
      'Periodens första dag', '2026-10-01',
      'Periodens sista dag', '2026-12-31',
      '05 Momspliktig försäljning', formatKronor(100000),
      '10 Utgående moms 25%', formatKronor(25000),
      '48 Ingående moms att dra av', formatKronor(4000),
      '49 Moms att betala', formatKronor(21000),
    ])
    expect(vat({ ruta48: 4000 }).slice(-2)).toEqual(['49 Moms att återfå', formatKronor(4000)])
  })

  it('states the run an arbetsgivardeklaration declares, its tax and its fees', () => {
    const run = { period: '2026-12', earned_period: '2026-11', payment_date: '2026-12-05', retention_years: 7 }
    expect(facts('generate_agi', { ...run, status: 'booked' })).toEqual(['Löneperiod', '2026-11', 'Utbetalningsdag', '2026-12-05'])
    expect(
      facts('submit_agi', {
        ...run,
        employee_count: 2,
        total_gross: 70000,
        total_tax: 16800,
        avgifter_to_pay_amount: 21994,
        salary_run_status: 'booked',
        agi_declaration_id: '99999999-9999-4999-8999-999999999999',
        commit_action: 'Skickar underlag + returnerar BankID-signeringslänk; lämnas inte in förrän du signerat.',
      }),
    ).toEqual([
      'Löneperiod', '2026-11',
      'Utbetalningsdag', '2026-12-05',
      'Antal anställda', '2',
      'Bruttolön', formatCurrency(70000),
      'Skatteavdrag', formatCurrency(16800),
      'Arbetsgivaravgifter att betala', formatCurrency(21994),
    ])
  })

  it('falls back to the plain review for a declaration staged before its figures were', () => {
    expect(render('submit_vat_declaration', { redovisningsperiod: '202609', rutor: { summaMoms: 1 } })).toContain(NONE)
    expect(render('submit_agi', { period: '2026-10', earned_period: '2026-09', salary_run_status: 'booked' })).toContain(NONE)
  })

  it('says what approving an arbetsgivardeklaration does: for the month of the payout, from its salaries as they are then', () => {
    for (const [messages, payout, again] of [
      [sv, 'för månaden då lönen betalas ut', 'tas arbetsgivardeklarationen fram på nytt från månadens löner som de är då'],
      [en, 'for the month the salary is paid out', "is made again from the month's payroll as it is then"],
    ] as const) {
      expect(messages.pending.warning_generate_agi).toContain(payout)
      expect(messages.pending.warning_submit_agi).toContain(again)
    }
  })
})

describe("a recurring schedule's lines for the next invoice only", () => {
  const RENT = { line_type: 'product', description: 'Hyra', quantity: 1, unit: 'st', unit_price: 8000, vat_rate: null }
  const KEY = { description: 'Nyckel', quantity: 2, unit: 'st', unit_price: 200 }
  const current = (waiting: unknown[]) => ({ name: 'Hyra lgh 12', currency: 'SEK', items: [RENT], one_off_items: waiting })

  it('lists them with their amounts: an auto-sending schedule sends them with no further approval', () => {
    const proposed = { customer_name: 'Kund AB', next_run_date: '2027-01-25', currency: 'SEK' }
    const html = render('update_recurring_schedule', { current: current([]), changes: { one_off_items: [KEY] }, proposed })
    expect(html).toContain('Kund AB')
    expect(html).toContain('Endast på nästa faktura (2027-01-25, exkl. moms)')
    expect(html).toContain('Nyckel (2 st)')
    expect(html).toContain(formatCurrency(400, 'SEK'))
    expect(html).not.toContain('Engångsrader som tas bort')
    expect(html).not.toContain('ingen detaljerad förhandsvisning')
  })

  it('takes off only the ones the change leaves out', () => {
    const DEPOSIT = { ...KEY, description: 'Deposition' }
    const html = render('update_recurring_schedule', { current: current([KEY]), changes: { one_off_items: [KEY, DEPOSIT] }, proposed: {} })
    expect(html).toContain('Deposition (2 st)')
    expect(html).not.toContain('Engångsrader som tas bort')
  })

  it('says that one of two alike comes off', () => {
    const html = render('update_recurring_schedule', { current: current([KEY, KEY]), changes: { one_off_items: [KEY] }, proposed: {} })
    expect(html).toContain('Engångsrader som tas bort')
    expect(html.split('Nyckel (2 st)')).toHaveLength(3)
  })

  it('says that a line is periodiserad, and that one no longer is', () => {
    const accrued = { ...KEY, accrue_to_period: true }
    const on = render('update_recurring_schedule', { current: current([KEY]), changes: { one_off_items: [accrued] }, proposed: {} })
    expect(on).toContain('periodiseras till fakturans period')
    expect(on).toContain('Engångsrader som tas bort')
    const off = render('update_recurring_schedule', { current: current([accrued]), changes: { one_off_items: [KEY] }, proposed: {} })
    expect(off.split('periodiseras till fakturans period')).toHaveLength(2)
    expect(off.indexOf('periodiseras')).toBeGreaterThan(off.indexOf('Engångsrader som tas bort'))
  })

  it.each([
    ['unit', { unit: 'tim' }],
    ['VAT rate', { vat_rate: 6 }],
    ['article', { article_id: 'a-1' }],
    ['tag', { dimensions: { '6': 'P001' } }],
  ])('a line with another %s replaces the one that waits', (_case, change) => {
    const html = render('update_recurring_schedule', { current: current([KEY]), changes: { one_off_items: [{ ...KEY, ...change }] }, proposed: {} })
    expect(html).toContain('Engångsrader som tas bort')
  })

  it('shows the article and the tags of the new line and of the one it replaces', () => {
    const before = { ...KEY, article_id: 'a-1', article_name: 'Avgift', dimensions: { '6': 'P001' } }
    const after = { ...KEY, article_id: 'a-2', article_name: 'Deposition', dimensions: { '6': 'P002' } }
    const html = render('update_recurring_schedule', { current: current([before]), changes: { one_off_items: [after] }, proposed: {} })
    expect(html).toContain('artikel Deposition · 6: P002')
    expect(html.indexOf('artikel Avgift · 6: P001')).toBeGreaterThan(html.indexOf('Engångsrader som tas bort'))
  })

  it('keeps a line stored without an article or a tag', () => {
    const waiting = [{ ...KEY, article_id: null, dimensions: {} }]
    const html = render('update_recurring_schedule', { current: current(waiting), changes: { one_off_items: [KEY] }, proposed: {} })
    expect(html).not.toContain('Engångsrader som tas bort')
  })

  it('keeps a line stored without a VAT rate of its own, and a text row stored as zeroes', () => {
    const text = { line_type: 'text', description: 'Utan zon' }
    const waiting = [{ ...KEY, line_type: 'product', vat_rate: null }, { ...text, quantity: 0, unit: '', unit_price: 0, vat_rate: null }]
    const html = render('update_recurring_schedule', { current: current(waiting), changes: { one_off_items: [KEY, { ...text, quantity: 1, unit: 'st', unit_price: 0 }] }, proposed: {} })
    expect(html).not.toContain('Engångsrader som tas bort')
  })

  it('says which waiting ones the change takes off', () => {
    const html = render('update_recurring_schedule', { current: current([KEY]), changes: { one_off_items: [] }, proposed: {} })
    expect(html).toContain('Engångsrader som tas bort')
    expect(html).toContain('Nyckel (2 st)')
    expect(html).not.toContain('Endast på nästa faktura')
  })

  it('shows each line in the currency it is priced in when the change is to another', () => {
    const text = { line_type: 'text', description: 'Utan zon', quantity: 0, unit: '', unit_price: 0 }
    const html = render('update_recurring_schedule', {
      current: current([KEY, text]),
      changes: { currency: 'EUR', one_off_items: [KEY, text] },
      proposed: { currency: 'EUR' },
    })
    const [added, removed] = html.split('Engångsrader som tas bort')
    expect(added).toContain(formatCurrency(400, 'EUR'))
    expect(removed).toContain(formatCurrency(400, 'SEK'))
    expect(removed).not.toContain(formatCurrency(400, 'EUR'))
    expect(removed).not.toContain('Utan zon')
  })

  it('reads as any update when the change names none', () => {
    const data = { current: current([KEY]), changes: { status: 'paused' }, proposed: { status: 'paused' } }
    const html = render('update_recurring_schedule', data)
    expect(html).not.toContain('Nyckel')
    expect(html).not.toContain('Engångsrader')
  })
})

describe("an employee's friskvård on an expense claim", () => {
  it('states what the person has used and the limit in kronor, also for a receipt in another currency', () => {
    const html = render('create_expense_claim', {
      claimant_name: 'Anna Svensson',
      currency: 'EUR',
      friskvard_allowance: { year: 2026, limit_sek: 5000, used_before_sek: 3000, used_after_sek: 4130.5, over_limit: false },
    }).replace(/\s/g, ' ')
    for (const text of ['Friskvård under året', 'Registrerat sedan tidigare (kr)', '3 000', 'Med det här utlägget (kr)', '4 130,5', 'Skattefritt per år (kr)', '5 000']) {
      expect(html).toContain(text)
    }
    expect(html).not.toContain('EUR 3')
    expect(html).not.toContain('2 026')
  })
})

describe('the approval card of utlägg linked to a verifikat already booked', () => {
  it('states who was repaid, how much and by which verifikat', async () => {
    const { expenseClaimsLinkPayout } = await import('@/lib/operations/expense-claims')
    const preview = expenseClaimsLinkPayout.mcp!.stage!.preview!(
      {},
      {
        journal_entry_id: '4d2a4c86-0000-4000-8000-000000000002',
        voucher_series: 'A',
        voucher_number: 118,
        entry_date: '2026-09-05',
        description: 'Återbetalning lån och utlägg',
        claimant_name: 'Anna Svensson',
        total_sek: 1350.5,
        claim_count: 3,
      },
    )
    // What the key's amount limit reads.
    expect(preview.total_sek).toBe(1350.5)

    const html = render('link_expense_payout', preview)
    for (const text of ['Anna Svensson', formatCurrency(1350.5), 'A118', '2026-09-05', 'Återbetalning lån och utlägg']) {
      expect(html).toContain(text)
    }
    expect(html).not.toContain('4d2a4c86')
  })
})

describe('the warnings of a proposed webshop order booking', () => {
  it('says in words that the payment method is not booked here, and keeps a code without words', () => {
    const html = render('book_webshop_order', { order_number: '104', warnings: ['not_booked_here_refund', 'country_unknown'] })
    expect(html).toContain('Varningar')
    expect(html).toContain('Bokför återbetalningen bara om ordern är bokförd här, och på samma betalkonto som ordern.')
    expect(html).not.toContain('not_booked_here_refund')
    expect(html).toContain('country_unknown')
  })
})

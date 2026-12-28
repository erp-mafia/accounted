import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps, type ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'
import type { IngestResult } from '@/types'
import BankFileResultStep from '../BankFileResultStep'
import BankFilePreviewStep from '../BankFilePreviewStep'
import RegisterResultStep from '../RegisterResultStep'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

function render(step: ReactElement): string {
  return renderToString(createElement(IntlProvider, { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' }, step))
}

function bank(over: Partial<IngestResult>, props: Partial<ComponentProps<typeof BankFileResultStep>> = {}): string {
  const result = { imported: 0, duplicates: 0, errors: 0, auto_matched_invoices: 0, ...over } as IngestResult
  return render(createElement(BankFileResultStep, { result, onNewImport: () => {}, ...props }))
}

describe('BankFileResultStep', () => {
  it('names what came in and leads to booking it', () => {
    const html = bank({ imported: 12, duplicates: 3 })
    expect(html).toContain('12 transaktioner importerade')
    expect(html).toContain('3 rader fanns redan och hoppades över.')
    expect(html).toContain('Bokför transaktionerna')
  })

  it('says nothing was new when every row was there already, and never that they were booked', () => {
    const html = bank({ duplicates: 40 })
    expect(html).toContain('Inga nya transaktioner i filen')
    expect(html).not.toContain('bokfördes automatiskt')
    expect(html).not.toContain('Bokför transaktionerna')
  })

  it('says when some rows could not be saved although others were', () => {
    const html = bank({ imported: 5, errors: 2, first_error: { message: 'value too long' } as IngestResult['first_error'] })
    expect(html).toContain('5 transaktioner importerade')
    expect(html).toContain('2 rader kunde inte sparas.')
    expect(html).toContain('value too long')
  })

  it('is a failure when no row could be saved', () => {
    const html = bank({ errors: 5 })
    expect(html).toContain('role="alert"')
    expect(html).toContain('Inga transaktioner kunde sparas')
  })

  it('opens the card rows after a card import', () => {
    const html = bank({ imported: 1 }, { card: { name: 'Kortet' }, transactionsHref: '/transactions?account=x' })
    expect(html).toContain('href="/transactions?account=x"')
    expect(html).toContain(sv.transactions.import_card_book_purchases)
  })
})

describe('RegisterResultStep', () => {
  const base = { success: true, created: 0, updated: 0, skipped: 0, failed: 0, errors: [], warnings: [] }
  function register(over: object): string {
    const result = { ...base, ...over } as unknown as ComponentProps<typeof RegisterResultStep>['result']
    return render(createElement(RegisterResultStep, { entity: 'customers', result, onNewImport: () => {} }))
  }

  it('sums the import up in one sentence, without the counts that are zero', () => {
    const html = register({ created: 8, updated: 2 })
    expect(html).toContain('Kunder importerade')
    expect(html).toContain('8 skapade, 2 uppdaterade.')
  })

  it('is done with a list of what is left when only some rows failed', () => {
    const html = register({ success: false, created: 8, failed: 1, errors: [{ row_index: 4, name: 'Bageriet', reason: 'Ogiltigt organisationsnummer' }] })
    expect(html).toContain('Klart, men några rader kom inte med')
    expect(html).toContain('Ogiltigt organisationsnummer')
    expect(html).not.toContain('role="alert"')
  })
})

describe('BankFilePreviewStep', () => {
  // The rows were sent with the signs shown when the import was pressed.
  it('locks the card sign switch while the rows are imported', () => {
    const parseResult = {
      format: 'generic_csv', format_name: 'CSV', transactions: [], issues: [], date_from: null, date_to: null,
      stats: { total_rows: 0, parsed_rows: 0, skipped_rows: 0, total_income: 0, total_expenses: 0 },
    } as unknown as ComponentProps<typeof BankFilePreviewStep>['parseResult']
    const card = { name: 'Företagskort', ledger_account: '2890' }
    const signSwitch = (importing: boolean) =>
      /<button[^>]*id="card-sign-switch"[^>]*>/.exec(render(createElement(BankFilePreviewStep, { parseResult, card, importing })))?.[0]
    expect(signSwitch(false)).not.toContain('disabled=""')
    expect(signSwitch(true)).toContain('disabled=""')
  })
})

/**
 * Bankrader goes by the width of its LIST (list-widths.ts). Measured in Chrome
 * with one odd row among ordinary ones, the Obokförda table was wider than its
 * box in every window from 640 to 1440px: the columns asked the screen, and
 * the menus take 356 to 456px of it. The amount and the row's button lay in
 * the part one has to scroll to, and a note beside the description could push
 * the name out altogether.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTransaction } from '@/tests/helpers'
import { ACCOUNT_NAME_CLASS, BUTTON_LABEL_CLASS, COLUMN_CHOOSER_CLASS, COLUMN_SHOWN_CLASS, NARROW_LINE_CLASS, ROW_BADGE_CLASS, ROW_NOTE_CLASS } from '../list-widths'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => Object.assign(t, { has: () => true }), useLocale: () => 'sv' }
})

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement('a', { href, ...rest }, children),
}))

const canWrite = { value: true }
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: canWrite.value }) }))

const { default: TransactionInboxCard } = await import('../TransactionInboxCard')
const { default: SkattekontoInboxCard } = await import('../SkattekontoInboxCard')
const { default: TransactionHistoryList } = await import('../TransactionHistoryList')

type BankProps = ComponentProps<typeof TransactionInboxCard>
type SkattekontoProps = ComponentProps<typeof SkattekontoInboxCard>

const noop = () => undefined
const COLUMNS: BankProps['columns'] = new Set(['date', 'description', 'category', 'account', 'amount', 'status'])

/** One row under Obokförda: `transaction` on the bank row, `props` on the card. */
function bankRow(transaction: Partial<BankProps['transaction']> = {}, props: Partial<BankProps> = {}): string {
  return renderToStaticMarkup(
    createElement(TransactionInboxCard, {
      transaction: { ...makeTransaction(), ...transaction },
      processingId: null,
      isSelected: false,
      isExpanded: false,
      onToggleExpand: noop,
      onCategorize: async () => null,
      onOpenMatchDialog: noop,
      onOpenMatchInvoicePicker: noop,
      onOpenMatchVoucher: noop,
      onOpenCategoryDialog: noop,
      onOpenSalaryRun: noop,
      onToggleSelect: noop,
      columns: COLUMNS,
      ...props,
    } as BankProps),
  )
}

function skattekontoRow(props: Partial<SkattekontoProps> = {}): string {
  return renderToStaticMarkup(
    createElement(SkattekontoInboxCard, {
      row: { id: 'skv-1', transaktionsdatum: '2026-11-12', transaktionstext: 'Inbetalning bokförd', belopp_skatteverket: 25000 },
      processing: false,
      onBokfor: noop,
      onMatch: noop,
      columns: COLUMNS,
      ...props,
    } as SkattekontoProps),
  )
}

const cells = (row: string) => row.match(/<td[^]*?<\/td>/g) ?? []
/** What the row's button says: [short word, whole label], or the one label it always says. */
function buttonSays(row: string): { title: string | null; words: [string, string][] } {
  const button = cells(row).at(-1)!.match(/<button[^]*?<\/button>/)![0]
  return {
    title: button.match(/^<button[^>]* title="([^"]*)"/)?.[1] ?? null,
    words: [...button.matchAll(/<span class="([^"]*)">([^<]+)<\/span>/g)].map((m) => [m[2], m[1]]),
  }
}

/** The list width, in rem, a class shows something from. */
const CONTAINER_REM: Record<string, number> = { xl: 36, '2xl': 42, '3xl': 48, '4xl': 56, '5xl': 64, '6xl': 72 }
function shownFrom(classes: string): number {
  const match = classes.match(/(?:^| )@(?:\[([\d.]+)rem\]|(\w+)):(?:table-cell|inline-flex|inline|block|hidden)(?= |$)/)
  expect(match, classes).not.toBeNull()
  return match![1] ? Number(match![1]) : CONTAINER_REM[match![2]]
}

beforeEach(() => {
  canWrite.value = true
})

describe('the columns of Obokförda', () => {
  const page = readFileSync(join(process.cwd(), 'src/app/(dashboard)/transactions/page.tsx'), 'utf8')
  const head = page.slice(page.indexOf('<div className="@container overflow-x-auto'), page.indexOf('</thead>'))

  it('show from the same list width in the head and in both kinds of row', () => {
    for (const column of ['date', 'category', 'account'] as const) {
      expect(head, column).toContain(`COLUMN_SHOWN_CLASS.${column}`)
      for (const row of [bankRow(), skattekontoRow()]) {
        const classes = cells(row).map((cell) => cell.match(/class="([^"]*)"/)?.[1] ?? '')
        expect(classes.filter((c) => c.includes(COLUMN_SHOWN_CLASS[column])), column).toHaveLength(1)
      }
    }
  })

  it('ask the list, never the screen, and give way one at a time: Konto, Kategori, Datum', () => {
    const widths = [COLUMN_SHOWN_CLASS.account, COLUMN_SHOWN_CLASS.category, COLUMN_SHOWN_CLASS.date].map((classes) => {
      expect(classes).toMatch(/^hidden @\S+:table-cell$/)
      return shownFrom(classes)
    })
    expect(widths).toEqual([...widths].sort((a, b) => b - a))
    expect(new Set(widths).size).toBe(3)
  })

  it('leave the description its width: a long account name and a long category are cut', () => {
    for (const row of [bankRow(), skattekontoRow()]) {
      expect(cells(row).find((c) => c.includes(COLUMN_SHOWN_CLASS.category))).toContain('max-w-[min(16rem,18cqw)]')
    }
    expect(ACCOUNT_NAME_CLASS).toMatch(/^flex max-w-\[min\(16rem,\d+cqw\)\] /)
  })

  it("cut the bank's name and never the last digits, which tell two accounts at one bank apart", () => {
    const account = (row: string) => cells(row).find((c) => c.includes(COLUMN_SHOWN_CLASS.account))!.match(/<span class="flex [^]*<\/span>(?=<\/span><\/td>)/)?.[0]
    const name = (bank: string, tail: string) =>
      `<span class="${ACCOUNT_NAME_CLASS}">${bank && `<span class="truncate">${bank} </span>`}<span class="shrink-0">${tail}</span></span>`
    expect(account(bankRow({}, { accountLabel: 'Länsförsäkringar Bank ••1234' }))).toBe(name('Länsförsäkringar Bank', '••1234'))
    expect(account(skattekontoRow({ accountLabel: 'Skatteverket 1630' }))).toBe(name('Skatteverket', '1630'))
    // An account nothing names is its tail alone; a row on no known account says nothing.
    expect(account(bankRow({}, { accountLabel: '••1234' }))).toBe(name('', '••1234'))
    expect(account(bankRow({}, { accountLabel: null }))).toBeUndefined()
  })

  it('are offered by the chooser where all of them fit, and to a person who hid one where the first does', () => {
    const at = head.indexOf("aria-label={t('columns_button')}")
    const button = head.slice(head.lastIndexOf('<Button', at), at)
    expect(button).toContain(' hidden ')
    expect(button).toContain("COLUMN_CHOOSER_CLASS[txColumns.size < TX_COLUMNS.length ? 'someHidden' : 'allShown']")
    expect(shownFrom(COLUMN_CHOOSER_CLASS.allShown)).toBe(shownFrom(COLUMN_SHOWN_CLASS.account))
    expect(shownFrom(COLUMN_CHOOSER_CLASS.someHidden)).toBe(shownFrom(COLUMN_SHOWN_CLASS.date))
  })

  it('leave a hidden Datum out under the description too, but not on a skattekonto row: it has no drawer to say it', () => {
    const columns = new Set([...COLUMNS].filter((column) => column !== 'date'))
    expect(bankRow({}, { columns })).not.toContain('date-figures')
    expect(skattekontoRow({ columns }).match(/date-figures/g)).toHaveLength(1)
  })
})

describe("the row's button", () => {
  const { normal, long } = BUTTON_LABEL_CLASS
  const invoice = { id: 'i1', invoice_number: '1042' } as never
  const supplierInvoice = { id: 's1', supplier_invoice_number: '2026-104233' } as never

  it('says a short word until its whole label fits', () => {
    expect(buttonSays(bankRow()).words).toEqual([['review', normal.short], ['review_and_book', normal.whole]])
    expect(buttonSays(bankRow({ amount: 500, potential_invoice: invoice })).words).toEqual([
      ['match', normal.short],
      ['match_invoice_btn', normal.whole],
    ])
    expect(buttonSays(bankRow({}, { salaryRunPeriod: '2026-10' })).words).toEqual([
      ['match', normal.short],
      ['match_salary_run_btn', normal.whole],
    ])
    // The run is opened and booked on its own page, so the short word is not Bokför.
    expect(buttonSays(bankRow({}, { salaryRunToBook: { salary_run_id: 'r1', period: '2026-11' } as never })).words).toEqual([
      ['review', normal.short],
      ['book_salary_run_btn', normal.whole],
    ])
  })

  it('keeps the short word longer where the label is long', () => {
    const rows: [string, string][] = [
      ['match_supplier_invoice_btn', bankRow({ potential_supplier_invoice: supplierInvoice })],
      ['match_rot_rut_payout_btn', bankRow({ amount: 15000, potential_rot_rut_payout: { requests: [{ id: 'r1', name: 'Andersson' }] } as never })],
      ['match_rot_rut_payout_set_btn', bankRow({ amount: 45000, potential_rot_rut_payout: { requests: [{ id: 'r1', name: 'A' }, { id: 'r2', name: 'B' }] } as never })],
    ]
    for (const [label, row] of rows) {
      // No hover: the label names people and invoices, and a session replay records a title unmasked.
      expect(buttonSays(row), label).toEqual({ title: null, words: [['match', long.short], [label, long.whole]] })
    }
    // "Bokför återbetalning av utlägg till ...": its dialog books a new verifikat, so the short word is not
    // Matcha, nor when a booked salary run matches the row too: the click opens the utlägg.
    for (const alsoSalary of [{}, { salaryRunPeriod: '2026-10' }]) {
      expect(buttonSays(bankRow({ potential_expense_payout: { claimant_name: 'Maria Lindqvist' } as never }, alsoSalary))).toEqual({
        title: null,
        words: [['review', long.short], ['match_expense_payout_btn', long.whole]],
      })
    }
    expect(buttonSays(skattekontoRow({ matchSuggestion: { journal_entry_id: 'e1' } as never }))).toEqual({
      title: 'link_to_voucher',
      words: [['link', long.short], ['link_to_voucher', long.whole]],
    })
    expect(shownFrom(long.whole)).toBeGreaterThan(shownFrom(normal.whole))
  })

  it('shows exactly one of the two at every width', () => {
    for (const { short, whole } of [normal, long]) {
      expect(short).toMatch(/^@\S+:hidden$/)
      expect(whole).toMatch(/^hidden /)
      expect(shownFrom(short)).toBe(shownFrom(whole))
    }
  })

  it('says a bare Bokför only where the click books, at every width', () => {
    const booksOnClick = bankRow({}, { proposal: { label: 'Kontor', hue: 'slate', confidence: 0.9, why: '', direct: true } as never, onBookProposal: noop })
    expect(cells(booksOnClick).at(-1)).toMatch(/>book</)
    expect(buttonSays(booksOnClick).words).toEqual([])

    // A skattekonto row no rule matches opens a verifikat to fill in.
    expect(buttonSays(skattekontoRow({ bookingSuggestion: null })).words).toEqual([['review', normal.short], ['review_and_book', normal.whole]])
    const withRule = skattekontoRow({ bookingSuggestion: { account: '2510' } })
    expect(cells(withRule).at(-1)).toMatch(/>book</)
    expect(buttonSays(withRule).words).toEqual([])
  })

  it("keeps a viewer's reason for the locked button over the label", () => {
    canWrite.value = false
    expect(buttonSays(bankRow({ potential_supplier_invoice: supplierInvoice })).title).toBe('viewer_disabled_tooltip')
  })
})

describe('what stands beside the description', () => {
  it('gives way before the name does', () => {
    const row = bankRow(
      {
        description: 'SKATTEVERKET',
        title_edited_at: '2026-11-04',
        billing_country: 'DE',
        stripe_managed_payments: true,
        parts_count: [{ count: 14 }],
      } as never,
      {
        preMigration: true,
        skvCounterpartDate: '2026-11-05',
        giroCounterparty: { kind: 'supplier', scheme: 'bankgiro', giro: '5555-1234', name: 'Byggmaterial AB' } as never,
      },
    )
    const beside = cells(row).find((cell) => cell.includes('SKATTEVERKET'))!
    expect(beside.split(`class="${ROW_NOTE_CLASS}`)).toHaveLength(7)
    expect(beside).toContain(ROW_BADGE_CLASS)
    // Only an icon may hold its size.
    expect(beside.replace(/<span data-icon[^>]*>/g, '')).not.toContain('shrink-0')
    for (const classes of [ROW_NOTE_CLASS, ROW_BADGE_CLASS]) expect(classes).toMatch(/ min-w-\S+ shrink-\[9999\] /)
    // A badge cut to its icon still says itself on hover.
    expect(beside).toMatch(new RegExp(`class="[^"]*${ROW_BADGE_CLASS.split(' ')[1]}[^"]*" title="skv_counterpart"`))
  })

  it('shows from the width where the line under the description ends, whatever the screen', () => {
    expect(shownFrom(ROW_NOTE_CLASS)).toBe(shownFrom(NARROW_LINE_CLASS))
    expect(shownFrom(ROW_BADGE_CLASS)).toBe(shownFrom(NARROW_LINE_CLASS))
    for (const classes of [ROW_NOTE_CLASS, ROW_BADGE_CLASS, NARROW_LINE_CLASS, ...Object.values(COLUMN_SHOWN_CLASS), ...Object.values(BUTTON_LABEL_CLASS).flatMap((l) => [l.short, l.whole])]) {
      expect(classes).not.toMatch(/(?:^|[ :])(?:max-)?(?:sm|md|lg|xl|2xl):/)
    }
  })

  it("is an icon for the underlag, whose word waits for a list with room, and the line under the description has no word", () => {
    const row = bankRow({ document_id: 'd1' })
    const words = [...row.matchAll(/<span class="([^"]*)">attached_label<\/span>/g)].map((m) => m[1])
    expect(words).toHaveLength(2)
    expect(shownFrom(words[0])).toBeGreaterThan(shownFrom(COLUMN_SHOWN_CLASS.account))
    expect(words[1]).toBe('hidden')
    expect(row.match(/aria-label="attached_aria"/g)).toHaveLength(2)
  })

  it('says that a skattekonto row may be a duplicate at every width: beside the text, or on the line under it', () => {
    const row = skattekontoRow({ matchSuggestion: { journal_entry_id: 'e1', voucher_series: 'A', voucher_number: 12 } as never })
    const at = row.indexOf(`class="${NARROW_LINE_CLASS}"`)
    const badge = /class="([^"]*)" title="duplicate_title_with_voucher">/
    expect(row.slice(0, at).match(badge)?.[1]).toContain(ROW_BADGE_CLASS.split(' ').at(-1))
    const line = row.slice(at, row.indexOf('</td>', at))
    expect(line.match(badge)?.[1]).not.toContain('hidden')
    expect(shownFrom(NARROW_LINE_CLASS)).toBe(shownFrom(COLUMN_SHOWN_CLASS.date))
  })
})

describe('Alla', () => {
  it('says a bare Bokför on a skattekonto row only when a rule says what to book', () => {
    const actions = (booking_suggestion: { account: string } | null) =>
      renderToStaticMarkup(
        createElement(TransactionHistoryList, {
          transactions: [],
          skvRows: [{ id: 'skv-1', transaktionsdatum: '2026-11-12', transaktionstext: 'Omprövad avgift', belopp_skatteverket: -400, booking_suggestion } as never],
          sourceFilter: 'all',
          sort: { column: 'date', direction: 'desc' },
          onSort: noop,
          filter: 'all',
          onFilterChange: noop,
          onOpenMatchDialog: noop,
          onOpenCategoryDialog: noop,
          onSkvBokfor: noop,
        }),
      )
    expect(actions({ account: '2510' })).toMatch(/>book</)
    const noRule = actions(null)
    expect(noRule).not.toMatch(/>book</)
    expect(noRule).toMatch(/>review<.*>review_and_book</)
  })

  it('keeps the invoice a hover names out of the session replays, which record attributes unmasked', () => {
    const html = renderToStaticMarkup(
      createElement(TransactionHistoryList, {
        transactions: [{ ...makeTransaction({ id: 'tx-1', amount: 500 }), potential_invoice: { id: 'i1', invoice_number: '1042' } } as never],
        sourceFilter: 'all',
        sort: { column: 'date', direction: 'desc' },
        onSort: noop,
        filter: 'all',
        onFilterChange: noop,
        onOpenMatchDialog: noop,
        onOpenCategoryDialog: noop,
      }),
    )
    const badge = html.match(/<(?:div|span)[^>]*data-ph-mask=""[^>]* title="[^"]*"[^>]*>/)
    expect(badge?.[0]).toMatch(/class="[^"]*\bph-no-capture\b/)
  })

  it('wraps the verifikat of a split row instead of widening the table', () => {
    const links = Array.from({ length: 6 }, (_, i) => ({
      journal_entry_id: `je-${i}`,
      journal_entry: { voucher_series: 'A', voucher_number: 1200 + i },
    }))
    const html = renderToStaticMarkup(
      createElement(TransactionHistoryList, {
        transactions: [{ ...makeTransaction({ id: 'tx-1', journal_entry_id: 'je-0', is_business: true }), transaction_voucher_links: links } as never],
        sourceFilter: 'all',
        sort: { column: 'date', direction: 'desc' },
        onSort: noop,
        filter: 'all',
        onFilterChange: noop,
        onOpenMatchDialog: noop,
        onOpenCategoryDialog: noop,
      }),
    )
    const wrap = html.match(/<span class="(flex w-max max-w-[^"]*)">([^]*?)<\/td>/)
    expect(wrap![1]).toContain('flex-wrap')
    expect(wrap![2].match(/<(?:a|button) /g)!.length).toBeGreaterThanOrEqual(6)
  })
})

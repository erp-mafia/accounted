import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const FORM_SRC = fs.readFileSync(path.resolve(__dirname, '../JournalEntryForm.tsx'), 'utf8')

const stripComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

/** The effect that reads each account's saldo on the voucher date, code only. */
function saldoEffect(): string {
  const end = FORM_SRC.indexOf('}, [accountsKey, entryDate])')
  const start = FORM_SRC.lastIndexOf('useEffect(() => {', end)
  expect(end).toBeGreaterThan(-1)
  expect(start).toBeGreaterThan(-1)
  return stripComments(FORM_SRC.slice(start, end))
}

/** The saldo column's cell, code only. */
function saldoCell(): string {
  const start = FORM_SRC.indexOf("label: t('col_saldo'),")
  const end = FORM_SRC.indexOf('renderRowActions=', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return stripComments(FORM_SRC.slice(start, end))
}

/**
 * The saldo column of the voucher form. A voucher dated after today had its
 * balance read refused, and the form showed 0 kr on every account: to the
 * person about to book, an empty bank account. The repo does not render
 * components in tests, so the source shape is pinned, as for the trailing row.
 */
describe('JournalEntryForm: the saldo column', () => {
  it('never shows 0 for a balance it could not read', () => {
    const effect = saldoEffect()
    expect(effect).not.toMatch(/next\[[^\]]+\]\s*=\s*0\b/)
    expect(effect).not.toMatch(/\?\?\s*0\b|\|\|\s*0\b/)
  })

  it('marks every account unknown when the read is refused or fails', () => {
    const effect = saldoEffect()
    expect(effect).toMatch(/if \(!res\.ok\) \{\s*setAccountBalances\(unknown\(\)\)\s*return\s*\}/)
    expect(effect).toMatch(/catch \{\s*if \(!cancelled\) setAccountBalances\(unknown\(\)\)\s*\}/)
    expect(effect).toContain("Object.fromEntries(accountList.map((a) => [a, 'unknown' as const]))")
  })

  it('marks an account unknown when the read has no balance for it', () => {
    expect(saldoEffect()).toContain("next[row.account_number] = row.balance ?? 'unknown'")
  })

  it('asks only for a whole, real date, never for one still being typed', () => {
    const effect = saldoEffect()
    const guard = effect.indexOf('if (!isSaneDateString(entryDate)) {')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(effect.indexOf('fetch('))
    expect(FORM_SRC).toContain("import { isSaneDateString } from '@/lib/invariants/iso-date'")
  })

  // A calendar pick moves the date in one step: the previous date's figures
  // must not stand as the new date's while its read runs.
  it('keeps a figure in view during the next read only on the date it was read for', () => {
    const effect = saldoEffect()
    expect(effect).toContain('const sameDate = saldoReadFor.current === entryDate')
    expect(effect).toContain("next[a] = sameDate && typeof known === 'number' ? known : null")
    expect(FORM_SRC).toContain('const saldoReadFor = useRef<string | null>(null)')
  })

  it('writes nothing from a read the form has moved on from, and records the date of one it keeps', () => {
    const effect = saldoEffect()
    const afterFetch = effect.slice(effect.indexOf('fetch('))
    expect(afterFetch).toMatch(/^[^]*?if \(cancelled\) return\s*if \(!res\.ok\)/)
    expect(afterFetch).toMatch(/res\.json\(\)[^]*?if \(cancelled\) return\s*saldoReadFor\.current = entryDate\s*setAccountBalances\(\(prev\)/)
  })

  it('shows no figure for an unknown balance, before any amount is formatted', () => {
    const cell = saldoCell()
    const noFigure = cell.indexOf("if (bal === 'unknown') return null")
    expect(noFigure).toBeGreaterThan(-1)
    expect(noFigure).toBeLessThan(cell.indexOf('formatAmount(bal)'))
  })
})

/**
 * The saldo figure opens the account's posted lines for the period (Fortnox's
 * saldo window): the main reason a person clicks the figure is to see what
 * makes it up while keying the next verifikat.
 */
describe('JournalEntryForm: the saldo figure opens the account history', () => {
  it('shows a known saldo as a button that opens the dialog for its account', () => {
    const cell = saldoCell()
    expect(cell).toContain('type="button"')
    expect(cell).toContain('onClick={() => setSaldoHistoryAccount(accountNumber)}')
    expect(cell).toContain("aria-label={t('saldo_history_open'")
  })

  it('keeps the saldo button out of session replay: its label and title carry the account and amount', () => {
    expect(saldoCell()).toContain('ph-no-capture')
  })

  it('keeps Enter on the figure out of the form review', () => {
    const cell = saldoCell()
    const start = cell.indexOf('<button')
    const end = cell.indexOf('</button>', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(cell.slice(start, end)).toMatch(
      /onKeyDown=\{\(e\) => \{\s*if \(e\.key === 'Enter'\) e\.stopPropagation\(\)\s*\}\}/,
    )
  })

  it('renders a plain span, with no dialog trigger, when no fiscal period holds the date', () => {
    const cell = saldoCell()
    const guard = cell.indexOf('if (!selectedPeriodObj || periodMismatch) {')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(cell.indexOf('<button'))
    expect(cell.slice(guard, cell.indexOf('<button'))).toContain('<span translate="no"')
  })

  it('mounts the dialog over the fiscal period through the voucher date, with the clicked saldo', () => {
    expect(FORM_SRC).toContain(
      "import AccountHistoryDialog from '@/components/bookkeeping/AccountHistoryDialog'",
    )
    const start = FORM_SRC.indexOf('<AccountHistoryDialog')
    const end = FORM_SRC.indexOf('onClose={() => setSaldoHistoryAccount(null)}', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const dialog = FORM_SRC.slice(start, end)
    expect(dialog).toContain('accountNumber={saldoHistoryAccount}')
    expect(dialog).toContain('periodId={selectedPeriodObj.id}')
    expect(dialog).toContain('fromDate={selectedPeriodObj.period_start}')
    expect(dialog).toContain('toDate={entryDate}')
    expect(dialog).toContain('balance={saldoHistoryBalance}')
  })
})

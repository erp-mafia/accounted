/**
 * GitHub #3967: the note the match dialog shows under a booked salary run's
 * verifikat read as a warning that Matcha would count the salary twice. What
 * to do ("Matcha raden") and what not to do ("bokförs raden igen") shared one
 * sentence. Matching only links the bank row to the run's verifikat
 * (/api/reconciliation/bank/link) and books nothing new, so the note now says
 * that, and keeps the warning in a sentence of its own. Components are not
 * rendered in this suite (vitest runs in `node`), so the wiring is pinned on
 * the source and the copy on the message files.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const dialog = read('../MatchVoucherDialog.tsx')
const toBookList = read('../../bookkeeping/ToBookList.tsx')
const transactionsPage = read('../../../app/(dashboard)/transactions/page.tsx')

describe('the salary payout note in the match dialog', () => {
  it('shows only while the run verifikat is the one picked, so "the selected voucher" is that verifikat', () => {
    expect(dialog).toContain(
      'preferredNote && selectedLine && selectedLine.journal_entry_id === preferredJournalEntryId',
    )
  })

  it('is the note both doors give the dialog for a booked run payout', () => {
    expect(toBookList).toContain(
      "if (suggestion?.kind === 'salary') return t('match_note_salary', { period: suggestion.period })",
    )
    expect(transactionsPage).toContain(
      "t('salary_run_payout_note', { period: matchVoucherSalaryPayout.period })",
    )
  })
})

describe('salary payout note copy', () => {
  const sentences = (text: string) => text.split(/(?<=\.)\s+/)

  it.each([
    ['sv', sv.to_book_list.match_note_salary, sv.transactions.salary_run_payout_note, 'Klicka Matcha', 'utan ny bokföring', 'Bokför inte', 'två gånger'],
    ['en', en.to_book_list.match_note_salary, en.transactions.salary_run_payout_note, 'Click Match', 'without a new entry', 'Do not book', 'twice'],
  ] as const)(
    '%s says what to do and what not to do in sentences of their own',
    (_locale, toBookNote, transactionsNote, doIt, noNewEntry, dont, twice) => {
      // One text behind both doors.
      expect(transactionsNote).toBe(toBookNote)
      expect(toBookNote).toContain('{period}')
      // The old text joined the two with a semicolon.
      expect(toBookNote).not.toContain(';')
      expect(toBookNote).not.toMatch(/[–—]/)

      const parts = sentences(toBookNote)
      const instruction = parts.find((s) => s.startsWith(doIt))
      const warning = parts.find((s) => s.startsWith(dont))
      expect(instruction).toBeDefined()
      expect(instruction).toContain(noNewEntry)
      expect(instruction).not.toContain(twice)
      expect(warning).toBeDefined()
      expect(warning).toContain(twice)
      expect(parts.indexOf(instruction as string)).toBeLessThan(parts.indexOf(warning as string))
    },
  )
})

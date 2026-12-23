import type { BankFileFormat, BankFileParseIssue, BankFileParseResult, ParsedBankTransaction } from '../types'
import { BOKIO_STATEMENT_MARKER } from '../pdf-statement'
import { accountIdentity } from '../account-identity'
import { roundOre } from '@/lib/money'
import { isSaneDateString } from '@/lib/invariants'

/**
 * Bokio Företagskonto "Kontoutdrag" (PDF), read by pdf-statement.ts into marked text:
 * "Kontonummer;9660-…", then "Transaktionsdatum;Bokföringsdatum;Text;Belopp;Saldo" rows with
 * dot decimals. The booking date is the row's date; the balance after it is kept.
 */
export const bokioFormat: BankFileFormat = {
  id: 'bokio',
  name: 'Bokio Företagskonto',
  description: 'Bokio Företagskonto kontoutdrag (PDF)',
  fileExtensions: ['.pdf'],

  detect(content: string): boolean {
    return content.startsWith(BOKIO_STATEMENT_MARKER)
  },

  parse(content: string): BankFileParseResult {
    const lines = content.split('\n')
    const issues: BankFileParseIssue[] = []
    const transactions: ParsedBankTransaction[] = []
    const accountLine = lines.find((l) => l.startsWith('Kontonummer;')) ?? ''
    const [clearing, number] = (accountLine.split(';')[1] ?? '').split('-')
    const headerIdx = lines.findIndex((l) => l.startsWith('Transaktionsdatum;'))
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const line = lines[i]
      if (!line.trim()) continue
      // Dates first, amounts last; what is between is the description, semicolons and all. A line
      // short of a cell has no amounts to take from its end.
      const cells = line.split(';')
      const booked = cells[1]
      const [amountStr, balanceStr] = cells.length >= 5 ? cells.slice(-2) : []
      const text = cells.slice(2, -2).join(';')
      const amount = Number(amountStr)
      const balance = Number(balanceStr)
      // An amount or a saldo the PDF reader could not read (marked "?…" by pdf-statement.ts) makes
      // the row unread: imported without it, the row or its balance would be wrong.
      const balanceUnread = (balanceStr ?? '').trim() !== '' && !Number.isFinite(balance)
      // A blank amount is no amount (Number('') is 0): an explicit "0" still reads.
      const amountUnread = (amountStr ?? '').trim() === '' || !Number.isFinite(amount)
      // A date that is not on the calendar (2026-02-31) is as unread as a missing one.
      if (!isSaneDateString(booked ?? '') || amountUnread || balanceUnread) {
        issues.push({ row: i + 1, message: 'Raden kunde inte läsas', severity: 'warning' })
        continue
      }
      transactions.push({
        date: booked,
        description: (text ?? '').trim() || 'Bokio Företagskonto',
        amount,
        currency: 'SEK',
        // A blank saldo is no saldo (Number('') is 0), never an invented zero balance.
        balance: (balanceStr ?? '').trim() !== '' && Number.isFinite(balance) ? balance : null,
        reference: null,
        counterparty: null,
        raw_line: line,
      })
    }
    const dates = transactions.map((t) => t.date).sort()
    return {
      format: 'bokio',
      format_name: 'Bokio Företagskonto',
      transactions,
      account: number ? accountIdentity({ clearing: clearing ?? null, account_number: number }) : null,
      date_from: dates[0] || null,
      date_to: dates[dates.length - 1] || null,
      issues,
      stats: {
        total_rows: Math.max(lines.length - headerIdx - 1, 0),
        parsed_rows: transactions.length,
        skipped_rows: issues.length,
        total_income: roundOre(transactions.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0)),
        total_expenses: roundOre(transactions.filter((t) => t.amount < 0).reduce((s, t) => s + t.amount, 0)),
      },
    }
  },
}

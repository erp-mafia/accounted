/**
 * pg-real test for 20261226130500_result_closing_with_class_9: a verifikat on
 * the closing day that closes class 9 (internredovisning) with the result
 * accounts is a resultatavslut to result_closing_entry_ids, and to
 * year_end_chain_entry_ids that reads it. The body before it is run beside it:
 * no other verifikat is read differently.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { insertPostedJournalEntry, seedCompany } from './fixtures'
import { getPool } from './setup'

const PREVIOUS = join(process.cwd(), 'supabase/migrations/20261223101500_result_closing_entries_read_the_closing_day.sql')

type Line = [account: string, debit: number, credit: number]
let books: Awaited<ReturnType<typeof seedCompany>>
let client: PoolClient

const post = (lines: Line[], entryDate = '2026-12-31') => insertPostedJournalEntry({
  ...books, entryDate, sourceType: 'import',
  lines: lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount })),
})
const named = async (body: string): Promise<string[]> =>
  (await client.query(`SELECT public.${body}($1, $2) AS ids`, [books.companyId, books.fiscalPeriodId])).rows[0].ids
const closings = async () => ({ before: await named('result_closing_entry_ids_previous'), now: await named('result_closing_entry_ids') })

beforeEach(async () => {
  books = await seedCompany()
  client = await getPool().connect()
  await client.query('BEGIN')
  const sql = readFileSync(PREVIOUS, 'utf8')
  await client.query(sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.result_closing_entry_ids('), sql.lastIndexOf('$$;') + 3)
    .replace('FUNCTION public.result_closing_entry_ids(', 'FUNCTION public.result_closing_entry_ids_previous('))
})
afterEach(async () => {
  await client.query('ROLLBACK').catch(() => {})
  client.release()
})

describe('a verifikat on the closing day', () => {
  it.each<[string, Line[], { before: boolean; now: boolean }]>([
    ['closes class 9 with the result accounts',
      [['3001', 4000, 0], ['4010', 0, 750], ['9010', 0, 950], ['9091', 700, 0], ['2099', 0, 3000]], { before: false, now: true }],
    ['closes the result accounts alone',
      [['3001', 4000, 0], ['4010', 0, 750], ['2099', 0, 3250]], { before: true, now: true }],
    ['clears 2999 OBS-konto with the result accounts',
      [['3001', 4000, 0], ['4010', 0, 750], ['2999', 0, 250], ['2099', 0, 3000]], { before: false, now: false }],
    ['moves class 9 alone to årets resultat', [['9010', 0, 250], ['2099', 250, 0]], { before: false, now: false }],
    ['books class 9 against a result account', [['9010', 250, 0], ['4010', 0, 250]], { before: false, now: false }],
    ['pays something in the same verifikat',
      [['3001', 4000, 0], ['9010', 0, 250], ['1930', 0, 50], ['2099', 0, 3700]], { before: false, now: false }],
  ])('that %s', async (_what, lines, expected) => {
    const id = await post(lines)
    expect(await closings()).toEqual({ before: expected.before ? [id] : [], now: expected.now ? [id] : [] })
  })
})

it('is left out of the operational resultaträkning once every result account it closes is at zero', async () => {
  await post([['1930', 4000, 0], ['3001', 0, 4000]], '2026-02-10')
  await post([['9010', 250, 0], ['3001', 0, 250]], '2026-07-01')
  const closing = await post([['3001', 4250, 0], ['9010', 0, 250], ['2099', 0, 4000]])
  expect(await named('year_end_chain_entry_ids')).toEqual([closing])
})

it('is not a closing on another day', async () => {
  await post([['3001', 4000, 0], ['9010', 0, 250], ['2099', 0, 3750]], '2026-12-30')
  expect(await named('result_closing_entry_ids')).toEqual([])
})

import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { getChipState } from '@/lib/transactions/bank-sync-chip-state'
import {
  companyBankState,
  readBankStateRows,
  offersStatementFile,
  SIGNING_FOR_MS,
  unfinishedBank,
  unfinishedBankHref,
  type BankStateRow,
  type UnfinishedBankState,
} from '../company-bank-state'
import { STALE_ATTEMPT_MS } from '@/lib/bank-feed/cron'

const NOW = Date.parse('2026-12-20T12:00:00Z')
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
const row = (extra: Partial<BankStateRow>): BankStateRow => ({
  id: 'conn-1', status: 'pending', aggregator: 'open_payments', bank_name: 'SEB', created_at: ago(5), ...extra,
})
const state = (...rows: BankStateRow[]) => companyBankState(rows, NOW)

const WORKED = row({ id: 'worked', status: 'revoked', created_at: ago(9000), initial_sync_completed_at: ago(8990), last_synced_at: ago(600) })
const REFUSED = row({ id: 'refused', status: 'revoked', attempt_state: 'failed', attempt_failure_code: 'PSU_ACCOUNT_MISSING', created_at: ago(300) })
const WAITING = row({ id: 'waiting', status: 'pending_selection', consent_expires: '2027-03-01T00:00:00Z', created_at: ago(2000) })

describe('companyBankState', () => {
  it('says nothing for a company that never started', () => {
    expect(state()).toEqual({ kind: 'none' })
  })

  it('an active connection wins over everything else', () => {
    expect(state(REFUSED, WAITING, row({ id: 'live', status: 'active' }), row({ status: 'expired' }))).toEqual({ kind: 'active' })
  })

  it.each(['expired', 'error'])('a connection that is %s asks to be renewed, before any newer attempt', (status) => {
    expect(state(REFUSED, WAITING, row({ status, bank_name: 'Nordea', created_at: ago(9000) }))).toEqual({ kind: 'attention', bankName: 'Nordea' })
  })

  it('a connection that waits for its accounts names itself, also after a newer refusal', () => {
    expect(state(REFUSED, WAITING)).toEqual({ kind: 'choose_accounts', bankName: 'SEB', connection: { id: 'waiting', aggregator: 'open_payments' } })
  })

  it('does not ask for the accounts of a consent that has run out', () => {
    expect(state({ ...WAITING, consent_expires: ago(60) })).toEqual({ kind: 'none' })
  })

  it('reads an unsigned attempt as under way for an hour, and then as left', () => {
    const attempt = (minutes: number) => row({ authorization_id: 'signing-1', attempt_state: 'pending', attempt_started_at: ago(minutes), created_at: ago(5000) })
    expect(state(attempt(59))).toEqual({ kind: 'signing', bankName: 'SEB', connection: { id: 'conn-1', aggregator: 'open_payments' } })
    expect(state(attempt(60))).toEqual({ kind: 'abandoned', bankName: 'SEB' })
  })

  it('reads an attempt the bank never started a signing for as left at once', () => {
    expect(state(row({ attempt_state: 'pending', attempt_started_at: ago(1) }))).toEqual({ kind: 'abandoned', bankName: 'SEB' })
  })

  it('carries no id but the connection row\'s own', () => {
    expect(JSON.stringify(state(row({ authorization_id: 'signing-1', attempt_started_at: ago(1) })))).not.toContain('signing-1')
  })

  it.each([
    { attempt_state: 'partially_authorised' },
    { attempt_state: 'failed', attempt_co_signing: 'true' },
  ])('waits for a second signatory however long it takes (%o)', (attempt) => {
    expect(state(row({ ...attempt, created_at: ago(9000) }))).toMatchObject({ kind: 'signing' })
  })

  it('names the reason of a refusal, with the dialog closed or still open', () => {
    const refused = { kind: 'refused', bankName: 'SEB', failureCode: 'PSU_ACCOUNT_MISSING' }
    expect(state(REFUSED)).toEqual(refused)
    expect(state({ ...REFUSED, status: 'pending' })).toEqual(refused)
  })

  it('reads a dialog closed at the BankID or at the accounts as left', () => {
    expect(state(row({ status: 'revoked', attempt_state: 'pending' }))).toEqual({ kind: 'abandoned', bankName: 'SEB' })
    expect(state(row({ status: 'revoked' }))).toEqual({ kind: 'abandoned', bankName: 'SEB' })
  })

  it('never calls a working connection that was removed, or taken over, abandoned', () => {
    expect(state(WORKED)).toEqual({ kind: 'none' })
    expect(state(row({ status: 'revoked', superseded_by: 'conn-2' }))).toEqual({ kind: 'none' })
  })

  it('forgets a refusal once a later connection worked, and names one that came after it', () => {
    expect(state({ ...REFUSED, created_at: ago(10000) }, WORKED)).toEqual({ kind: 'none' })
    expect(state(WORKED, REFUSED)).toMatchObject({ kind: 'refused' })
  })

  it('says nothing about an Enable Banking attempt, which keeps no word of how it ended', () => {
    const enableBanking = { aggregator: 'enable_banking' }
    expect(state(row({ ...enableBanking, status: 'revoked' }))).toEqual({ kind: 'none' })
    expect(state(row({ ...enableBanking, status: 'pending' }))).toEqual({ kind: 'none' })
    expect(state({ ...WAITING, ...enableBanking })).toMatchObject({ kind: 'choose_accounts' })
  })

  it('agrees with the transactions page on renewals and account choices', () => {
    const chip = (...rows: BankStateRow[]) => getChipState(rows as Parameters<typeof getChipState>[0], { now: NOW }).kind
    expect(chip(WAITING)).toBe('selection')
    expect(chip({ ...WAITING, consent_expires: ago(60) })).not.toBe('selection')
    expect(chip(WAITING, row({ status: 'error' }))).toBe('attention')
  })

  it('reads an attempt as under way for as long as the sweep leaves it', () => {
    expect(SIGNING_FOR_MS).toBe(STALE_ATTEMPT_MS)
  })

  it('reads the company\'s own rows by named columns, without the consent or its record', () => {
    const eq = vi.fn()
    const select = vi.fn((_columns: string) => ({ eq }))
    const from = vi.fn(() => ({ select }))
    void readBankStateRows({ from } as unknown as SupabaseClient, 'company-1')
    expect(from).toHaveBeenCalledWith('bank_connections')
    expect(eq.mock.calls).toEqual([['company_id', 'company-1']])
    expect(select.mock.calls[0][0]).not.toMatch(/\*|session_id|consent_attempt(,|$)/)
  })
})

describe('where a state leads', () => {
  const CONNECT = '/import?mode=psd2'
  const open = (aggregator: string) => ({ bankName: null, connection: { id: 'c 1', aggregator } })
  const cases: { state: UnfinishedBankState; href: string; file: boolean }[] = [
    { state: { kind: 'choose_accounts', ...open('open_payments') }, href: '/settings/banking?bank_connect=c%201', file: false },
    { state: { kind: 'choose_accounts', ...open('enable_banking') }, href: '/settings/banking?select_accounts=c%201', file: false },
    { state: { kind: 'signing', ...open('open_payments') }, href: '/settings/banking?bank_connect=c%201', file: false },
    { state: { kind: 'attention', bankName: null }, href: '/settings/banking', file: false },
    { state: { kind: 'refused', bankName: null, failureCode: null }, href: CONNECT, file: true },
    { state: { kind: 'abandoned', bankName: null }, href: CONNECT, file: true },
  ]
  it.each(cases)('$state.kind goes to $href', ({ state: unfinished, href, file }) => {
    expect(unfinishedBankHref(unfinished, CONNECT)).toBe(href)
    expect(offersStatementFile(unfinished)).toBe(file)
  })

  it('has nothing to say for a live bank, one never started, or a read that failed', () => {
    expect(unfinishedBank({ kind: 'active' })).toBeNull()
    expect(unfinishedBank({ kind: 'none' })).toBeNull()
    expect(unfinishedBank(null)).toBeNull()
    expect(unfinishedBank({ kind: 'abandoned', bankName: null })).not.toBeNull()
  })
})

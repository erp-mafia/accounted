/**
 * The årsredovisning an agent took to ready to file (./arsredovisning-flow.ts):
 * the board signed the locked version with BankID through the real ceremony,
 * the årsstämma and its decision are recorded and booked on the day, and the
 * status read names the filing as the next step.
 */
import { describe, expect, it } from 'vitest'
import { roundOre } from '@/lib/money'
import { loadSimCompany } from './company'
import type { Answer } from './doors'

const { state, plan, key, supabase, doors } = loadSimCompany()
const meeting = plan.events.find((event) => event.type === 'annual_meeting')

describe.runIf(meeting)('the årsredovisning to ready to file', () => {
  // Read inside the tests: vitest runs this body to collect it even when no meeting was built.
  const year = () => meeting!.year
  const status = () => doors.call('gnubok_get_arsredovisning_status', { fiscal_period_id: state.fiscalPeriods[year()] })

  it('is signed by the board with BankID and waits for the filing', async () => {
    const current = await status()
    expect(current.version.status).toBe('signed')
    expect(current.signers.length).toBeGreaterThan(0)
    for (const slot of current.signers as Answer[]) expect(slot).toMatchObject({ status: 'signed', signing_method: 'bankid' })
    expect(current.agm).toMatchObject({ date: meeting!.date, disposition_outcome: 'proposal_approved', recorded: true })
    expect(current.next).toMatchObject({ step: 'filing', action: 'file' })
  })

  it('kept who signed with BankID, by the name in their BankID', async () => {
    const current = await status()
    const request = await doors.call('gnubok_get_signing_request', { signing_request_id: current.signing_request.signing_request_id })
    expect(request.state).toBe('completed')
    expect(request.annual_report_version_id).toBe(current.version.annual_report_version_id)
    for (const signer of request.signers as Answer[]) {
      expect(signer.status).toBe('signed')
      expect(signer.bankid_name).toBe(signer.name)
    }
  })

  it("books the stämma's decision on the day: the year's result to balanserat resultat", async () => {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, journal_entry_lines(account_number, debit_amount, credit_amount)')
      .eq('company_id', state.companyId)
      .eq('entry_date', meeting!.date)
    if (error) throw error
    const decisions = (data as Array<{ journal_entry_lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> }>).filter(
      (entry) => entry.journal_entry_lines.some((line) => line.account_number === '2098'),
    )
    expect(decisions).toHaveLength(1)
    const net = (account: string) =>
      roundOre(decisions[0].journal_entry_lines.filter((line) => line.account_number === account).reduce((sum, line) => sum + Number(line.debit_amount) - Number(line.credit_amount), 0))
    expect(net('2098')).toBe(key.years[year()].result)
    expect(net('2091')).toBe(-key.years[year()].result)
  })
})

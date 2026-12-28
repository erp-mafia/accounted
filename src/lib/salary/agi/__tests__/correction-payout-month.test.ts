import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { monthCorrectedPayIsFiledIn } from '../correction-payout-month'

const RUN = { id: 'correction', corrects_run_id: 'original' }
const CORRECTED = { data: { payment_date: '2026-03-25', period_year: 2026, period_month: 3 } }
const IU = `<agd:IU><gem:BetalningsmottagarId faltkod="215">199001012385</gem:BetalningsmottagarId><gem:Specifikationsnummer faltkod="570">1</gem:Specifikationsnummer></agd:IU>`
const row = (over: Record<string, unknown> = {}) => ({
  data: { salary_run_id: 'original', salary_run_ids: null, status: 'submitted', xml_content: IU, individuppgifter: [], ...over },
})
const MARCH = { ok: true, period: { periodYear: 2026, periodMonth: 3 } }
const FREE = { ok: true, period: null }

function ask(answers: Array<Record<string, unknown>>, paymentDate = '2026-04-02') {
  const { supabase, enqueueMany } = createQueuedMockSupabase()
  enqueueMany(answers as never)
  return monthCorrectedPayIsFiledIn(supabase as never, 'company-1', RUN, paymentDate)
}

describe('monthCorrectedPayIsFiledIn', () => {
  it.each([
    ['filed by the corrected run', [CORRECTED, row()]],
    ['awaiting signature', [CORRECTED, row({ status: 'pending_signature' })]],
    ['a rättelse this correction generated of what is on file', [CORRECTED, row({
      salary_run_id: 'correction', status: 'generated', individuppgifter: [{ specificationNumber: 1, onFile: true }],
    })]],
    ['summed over several runs, held by another of them', [CORRECTED, row({ salary_run_id: 'other', salary_run_ids: ['other', 'original'] })]],
    ['held by an earlier run of the chain', [CORRECTED, row({ salary_run_id: 'first' }), { data: { status: 'corrected' } }]],
  ])('names the month: %s', async (_, answers) => {
    expect(await ask(answers)).toEqual(MARCH)
  })

  it.each([
    ['the date stays in the month', [CORRECTED], '2026-03-27'],
    ['the month has no declaration', [CORRECTED, { data: null }], undefined],
    ['the declaration was never sent', [CORRECTED, row({ status: 'generated' })], undefined],
    ['the declaration holds nobody', [CORRECTED, row({ xml_content: '<agd:HU/>' })], undefined],
    ['the declaration is another live run\'s', [CORRECTED, row({ salary_run_id: 'other' }), { data: { status: 'booked' } }], undefined],
  ])('lets the date through: %s', async (_, answers, paymentDate) => {
    expect(await ask(answers, paymentDate)).toEqual(FREE)
  })

  it.each([
    ['the corrected run', [{ data: null, error: { message: 'timeout' } }]],
    ['the declaration', [CORRECTED, { data: null, error: { message: 'timeout' } }]],
    ['the run holding it', [CORRECTED, row({ salary_run_id: 'first' }), { data: null, error: { message: 'timeout' } }]],
  ])('does not guess when a read fails: %s', async (_, answers) => {
    expect(await ask(answers)).toEqual({ ok: false, message: 'timeout' })
  })
})

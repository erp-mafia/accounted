import { describe, expect, it, vi, afterEach } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { guardStore } from '@/lib/company/tab-guard'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { attachInPlanOrder, attachSummary, refusedAttachOutcome } from '../UnderlagImportWizard'

// The active company is one per user, shared by every tab. After a switch in
// another tab every attach left is refused at the door with
// ACTIVE_COMPANY_CHANGED (withRouteContext), or by the tab guard before the
// request leaves the tab. Nothing is wrong with those files.

const silentLog = { warn: () => {}, error: () => {}, info: () => {} }

/** What withRouteContext answers a write from a tab that shows another company than the active one. */
async function refusedByTheDoor(): Promise<{ status: number; body: unknown }> {
  const response = errorResponseFromCode('ACTIVE_COMPANY_CHANGED', silentLog as never, { requestId: 'req-1' })
  return { status: response.status, body: await response.json() }
}

/** What the tab guard answers itself once it knows of the switch. */
const refusedByTheTabGuard = {
  error: {
    code: 'ACTIVE_COMPANY_CHANGED',
    message: 'Aktivt företag har bytts i en annan flik.',
    message_en: 'The active company was switched in another tab.',
  },
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('underlag import: the active company switched in another tab', () => {
  afterEach(() => {
    guardStore.verifyActiveCompany = null
  })

  it('reads the refusal at the door as a company switch and asks the tab guard to check', async () => {
    const verify = vi.fn()
    guardStore.verifyActiveCompany = verify
    const { status, body } = await refusedByTheDoor()

    expect(refusedAttachOutcome('A12_kvitto.pdf', status, body)).toEqual({
      file_name: 'A12_kvitto.pdf',
      ok: false,
      companyChanged: true,
    })
    expect(refusedAttachOutcome('A13_kvitto.pdf', 409, refusedByTheTabGuard)).toMatchObject({ companyChanged: true })
    expect(verify).toHaveBeenCalledTimes(2)
  })

  it('keeps any other refusal a failure of the file, with its message', () => {
    const verify = vi.fn()
    guardStore.verifyActiveCompany = verify

    expect(
      refusedAttachOutcome('A14_kvitto.pdf', 409, {
        error: { code: 'UNDERLAG_ALREADY_ELSEWHERE', message: 'Filen är redan underlag på verifikat A3.' },
      }),
    ).toEqual({ file_name: 'A14_kvitto.pdf', ok: false, message: 'Filen är redan underlag på verifikat A3.', elsewhere: true })
    expect(refusedAttachOutcome('A15_kvitto.pdf', 500, null)).toMatchObject({ ok: false, elsewhere: false })
    expect(refusedAttachOutcome('A15_kvitto.pdf', 500, null).companyChanged).toBeUndefined()
    expect(verify).not.toHaveBeenCalled()
  })

  it('stops at the first refused file: the files in flight finish, the rest are never sent', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ file_name: `A${i + 1}_kvitto.pdf` }))
    const pending = new Map<string, (outcome: { ok: boolean; companyChanged?: boolean }) => void>()
    const sent: string[] = []
    let switched = false
    const attach = (row: { file_name: string }) =>
      new Promise<{ file_name: string; ok: boolean; companyChanged?: boolean }>((resolve) => {
        sent.push(row.file_name)
        // Once the company is switched, the door refuses every file sent.
        if (switched) resolve({ file_name: row.file_name, ok: false, companyChanged: true })
        else pending.set(row.file_name, (outcome) => resolve({ file_name: row.file_name, ...outcome }))
      })

    const run = attachInPlanOrder(rows, attach)
    await flush()
    // Four files go out together (the pool), and the third answers first: the switch.
    expect(sent).toEqual(['A1_kvitto.pdf', 'A2_kvitto.pdf', 'A3_kvitto.pdf', 'A4_kvitto.pdf'])
    switched = true
    pending.get('A3_kvitto.pdf')!({ ok: false, companyChanged: true })
    await flush()
    pending.get('A1_kvitto.pdf')!({ ok: true })
    pending.get('A2_kvitto.pdf')!({ ok: true })
    // Past the door already: the route answers the database's refusal the same way.
    pending.get('A4_kvitto.pdf')!({ ok: false, companyChanged: true })
    const outcomes = await run

    expect(sent).toHaveLength(4)
    expect(outcomes.map((o) => [o.file_name, o.ok, o.companyChanged ?? false])).toEqual([
      ['A1_kvitto.pdf', true, false],
      ['A2_kvitto.pdf', true, false],
      ['A3_kvitto.pdf', false, true],
      ['A4_kvitto.pdf', false, true],
      ['A5_kvitto.pdf', false, true],
      ['A6_kvitto.pdf', false, true],
      ['A7_kvitto.pdf', false, true],
      ['A8_kvitto.pdf', false, true],
    ])
    expect(attachSummary(outcomes)).toEqual({ linked: 2, elsewhere: 0, companyChanged: 6, failed: 0 })
  })

  it('sends every file when nothing stops the run', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({ file_name: `A${i + 1}_kvitto.pdf` }))
    const attach = vi.fn(async (row: { file_name: string }) => ({ file_name: row.file_name, ok: true }))

    const outcomes = await attachInPlanOrder(rows, attach)

    expect(attach).toHaveBeenCalledTimes(6)
    expect(attachSummary(outcomes)).toEqual({ linked: 6, elsewhere: 0, companyChanged: 0, failed: 0 })
  })

  it('says it in both locales', () => {
    expect(sv.import.underlag_done_company_changed).toContain('{count, plural,')
    expect(en.import.underlag_done_company_changed).toContain('{count, plural,')
  })
})

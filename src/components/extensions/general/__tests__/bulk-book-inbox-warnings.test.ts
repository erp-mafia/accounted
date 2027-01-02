/**
 * What the bookings of Inkorg's "Bokför valda" left to look at (a duplicate
 * check that could not be made) is said in the batch's one toast, whichever
 * send answered it. The dialog dropped it, so the person only read how many
 * were booked. File-level, as the other booking dialogs' tests: the answer is
 * tested at the door (invoice-inbox/__tests__/bulk-book-route.test.ts), the
 * toast in pending-operations/__tests__/approved-toast.test.ts.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = fs.readFileSync(path.resolve(__dirname, '../BulkBookInboxDialog.tsx'), 'utf8')
const between = (from: string, to: string) => SRC.slice(SRC.indexOf(from), SRC.indexOf(to))

describe('BulkBookInboxDialog: what the bookings left to look at', () => {
  it('reads the warnings of each send', () => {
    expect(between('const send = async', 'const finish = async')).toMatch(/warnings: .*json\.warnings/)
  })

  it('says them in the one toast of the batch', () => {
    const finish = between('const finish = async', 'const submit = async')
    expect(finish.match(/toast\(/g)).toHaveLength(1)
    expect(finish).toMatch(/outcomeToast\([\s\S]*warnings,\s*errorLocale/)
  })

  it('keeps the first send\'s when the held ones are sent again, also when that send fails', () => {
    const answered = between('const answerFiledVat = async', 'const skippedNote')
    expect(answered).toContain('warnings: oncePerText([...first.warnings, ...second.warnings])')
    expect(answered).toMatch(/outcomeToast\([\s\S]*first\.warnings,\s*errorLocale/)
  })
})

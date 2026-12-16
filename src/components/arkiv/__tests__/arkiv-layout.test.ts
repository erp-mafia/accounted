/**
 * Arkiv on a phone: the agreements table scrolls in place instead of the page,
 * an opened folder keeps its title column (its fixed columns took 590px, which
 * left the auto title column at zero on a phone and narrow with the assistant
 * docked), and a field value without spaces (an e-mail, a URL) wraps.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

describe('Arkiv layout at narrow widths', () => {
  it('the agreements table has its own horizontal scroller', () => {
    expect(read('src/components/arkiv/ArkivAgreements.tsx')).toMatch(/<div className="-mx-2 overflow-x-auto">\s*<table className="w-full border-collapse text-\[13px\]">/)
  })

  it('an opened folder\'s table has a minimum width that leaves room for the title', () => {
    expect(read('src/components/arkiv/ArkivFolders.tsx')).toContain('<table className="w-full min-w-[46rem] border-collapse text-[13px]">')
  })

  // At 1440px the title cut at 366px while the counterparty and amount
  // columns stood empty at a fixed 330px: the title now takes what the other
  // columns leave, and only a filled column narrows it.
  it('an opened folder\'s title takes the width the other columns leave', () => {
    const folders = read('src/components/arkiv/ArkivFolders.tsx')
    expect(folders).not.toContain('table-fixed')
    expect(folders).not.toContain('<colgroup>')
    expect(folders).toContain('<td className={`${TD_CLASS} w-full max-w-0`} title={fileMeta(row)}>')
  })

  it('a field value breaks long words', () => {
    expect(read('src/components/arkiv/DefList.tsx')).toContain("cn('min-w-0 break-words tabular-nums'")
  })
})

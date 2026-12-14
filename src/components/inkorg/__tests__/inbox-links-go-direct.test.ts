import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { INKORG_HREF, LEGACY_INBOX_HREF, inboxHref } from '@/lib/inkorg/flag'

/**
 * A link to the inbox leads to the page the company's inbox is (inboxHref),
 * the address the menu's Inkommande row leads to. A link hard-coded to the
 * workspace's address still arrived for a company on the new page, but
 * through a redirect: one more request and a blank moment on every click.
 * The repo does not render components in tests, so the source is pinned.
 */
const SRC = path.resolve(__dirname, '../../..')
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8')

/** Every non-test .ts/.tsx file under a folder of src. */
function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(path.join(SRC, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') out.push(...sourceFiles(rel))
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(rel)
    }
  }
  return out
}

describe('links to the inbox go straight to the company inbox', () => {
  it('reads the address from the rollout the layout hands the company context', () => {
    expect(inboxHref(true)).toBe(INKORG_HREF)
    expect(inboxHref(false)).toBe(LEGACY_INBOX_HREF)
    const context = read('contexts/CompanyContext.tsx')
    expect(context).toContain('return inboxHref(useContext(CompanyContext)?.inkorgV2 === true)')
    // The same value the menu is gated on, so the links and the menu cannot disagree.
    expect(read('app/(dashboard)/layout.tsx')).toContain('inkorgV2: navGate.inkorgV2Enabled,')
  })

  it('names the workspace address only in the menu tree, which hides that row for the new page', () => {
    const named = [...sourceFiles('components'), ...sourceFiles('contexts'), ...sourceFiles('app')]
      .filter((file) => read(file).includes(`'${LEGACY_INBOX_HREF}'`))
      .map((file) => file.split(path.sep).join('/'))
      .sort()
    expect(named).toEqual([
      // Its return to the inbox after registering an inbox document still names the workspace.
      'app/(dashboard)/supplier-invoices/page.tsx',
      'components/dashboard/DashboardNav.tsx',
      'components/dashboard/nav-v2.ts',
      'components/dashboard/nav-v3.ts',
    ])
  })

  it('leads the Hem checklist, Kopplingar and the supplier invoice form to the company inbox', () => {
    for (const file of [
      'components/onboarding/NewUserChecklist.tsx',
      'components/settings/sections/ConnectionsSettingsContent.tsx',
      'components/supplier-invoices/NewSupplierInvoiceForm.tsx',
    ]) {
      expect(read(file), file).toContain('const inboxPageHref = useInboxHref()')
    }
  })
})

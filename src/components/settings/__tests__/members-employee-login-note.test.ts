import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The members page points to the employee's own login, for a company whose
 * menu shows the employees page. The flag is optional in the company context, so a
 * layout that stopped handing it over would take the line away without a
 * word. The repo does not render components in tests, so the source is pinned.
 */
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const count = (source: string, snippet: string) => source.split(snippet).length - 1

describe("the employee's own login on the members page", () => {
  const section = read('src/components/settings/CompanyMembersSection.tsx')

  it("is named where the menu shows the employees page, by the menu's own gate", () => {
    const layout = read('src/app/(dashboard)/layout.tsx')
    expect(layout).toContain("showsEmployees: passesNavGates({ href: '/salary/employees', module: 'payroll' }, {")
    expect(layout).toContain('hiddenNavHrefs: new Set(getBranding().hiddenNavHrefs),')
    expect(section).toContain('const { company, showsEmployees } = useCompany()')
    expect(section).toContain('const employeeLoginNote = showsEmployees && (')
  })

  it('stands at the role picker and where the paid plan stops an invite, and leads to the employees', () => {
    expect(count(section, '{employeeLoginNote}')).toBe(2)
    expect(section).toContain('<Link href="/salary/employees"')
  })
})

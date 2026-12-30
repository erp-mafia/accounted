/**
 * Hem's upload on a phone, as the source wires it. The phone has no area
 * sidebar, so the Att göra area's "Ladda upp underlag" is drawn in Hem's top
 * bar there: the shell's own upload (one queue, one hidden input), offered
 * after the sidebar's own gates, on Hem's list view only, and never from md
 * up, where the sidebar already has it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NAV_V3_AREAS } from '../nav-v3'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

describe('the upload the shell hands the page', () => {
  const nav = read('src/components/dashboard/DashboardNav.tsx')

  it('is the Att göra area create action, as the sidebar offers it', () => {
    const todo = NAV_V3_AREAS.find((area) => area.id === 'todo')
    expect(todo?.create?.every((create) => create.action === 'upload-inbox')).toBe(true)
    expect(nav).toContain("const todoArea = visibleAreas.find((area) => area.id === 'todo')")
    expect(nav).toContain("areaCreate(todoArea)?.action === 'upload-inbox' ? createFor(todoArea) : undefined")
  })

  it('is the shell upload itself: its click, its label while files go up, its progress', () => {
    expect(nav).toContain('{ label: todoUpload.label, pick: todoUpload.onClick, busy: inboxUpload.progress !== null }')
    expect(nav).toContain('onClick: inboxUpload.pick')
  })

  it('reaches the page through the context around it', () => {
    expect(nav).toMatch(
      /<ShellUploadContext value=\{shellUpload\}>\s*<NavSideHiddenContext value=\{sideMenu\.hidden\}>\{children\}<\/NavSideHiddenContext>\s*<\/ShellUploadContext>/,
    )
  })
})

describe('the button on Hem', () => {
  const page = read('src/app/(dashboard)/page.tsx')
  const button = read('src/components/dashboard/HemPhoneUpload.tsx')

  it('is in the top bar of the list view only', () => {
    expect(page).toContain("{vy === 'hem' && <HemPhoneUpload />}")
    expect(page).toContain("vy === 'gjort' ? undefined : (")
  })

  it('shows on a phone only, and nothing when the shell offers no upload', () => {
    expect(button).toContain('className="md:hidden"')
    expect(button).toContain('if (!upload) return null')
  })

  it('leaves the bar to the view primary from md up, without a gap beside the upload on a phone', () => {
    expect(page).toContain('<div id={HEM_ACTION_SLOT_ID} className="hidden items-center justify-end gap-2 md:flex" />')
    // The slot holds only the desktop primary; a phone-visible one there would now be hidden.
    const views = read('src/components/dashboard/att-gora-views.tsx')
    expect(views.match(/<TopBarAction>/g)).toHaveLength(1)
    expect(views).toContain('<Button size="toolbar" asChild className="hidden md:inline-flex">')
  })

  it('has its label in both languages', () => {
    for (const locale of ['sv', 'en']) {
      const messages = JSON.parse(read(`src/messages/${locale}.json`)) as { nav: Record<string, string> }
      expect(messages.nav.v3_upload_underlag).toBeTruthy()
    }
  })
})

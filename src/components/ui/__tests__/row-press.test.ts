/**
 * A list row is pressed through its own link (pressRowLink), never through a
 * link stretched over a `relative` <tr>: Safari ignores position: relative on
 * a table row, so the stretched ::after of every row covered the whole list
 * and a press anywhere opened the last row.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { pressRowLink } from '../row-press'

interface FakeElement {
  parent: FakeElement | null
  control: boolean
  rowLink: boolean
  click: ReturnType<typeof vi.fn>
  children: FakeElement[]
  contains(other: FakeElement): boolean
  closest(selector: string): FakeElement | null
  querySelector(selector: string): FakeElement | null
  ownerDocument: { getSelection(): { isCollapsed: boolean } | null }
}

let selectionCollapsed = true
const document = { getSelection: () => ({ isCollapsed: selectionCollapsed }) }

function element(parent: FakeElement | null, kind: { control?: boolean; rowLink?: boolean } = {}): FakeElement {
  const node: FakeElement = {
    parent,
    control: kind.control ?? false,
    rowLink: kind.rowLink ?? false,
    click: vi.fn(),
    children: [],
    contains(other) {
      for (let at: FakeElement | null = other; at; at = at.parent) if (at === node) return true
      return false
    },
    closest() {
      for (let at: FakeElement | null = node; at; at = at.parent) if (at.control) return at
      return null
    },
    querySelector() {
      const walk = (at: FakeElement): FakeElement | null => {
        for (const child of at.children) {
          if (child.rowLink) return child
          const found = walk(child)
          if (found) return found
        }
        return null
      }
      return walk(node)
    },
    ownerDocument: document,
  }
  parent?.children.push(node)
  return node
}

/** A row: a cell with its link (a control, the row link), a plain cell, and a cell with a button of its own. */
function row() {
  const tr = element(null)
  const nameCell = element(tr)
  const link = element(nameCell, { control: true, rowLink: true })
  const linkText = element(link)
  const dateCell = element(tr)
  const buttonCell = element(tr)
  const button = element(buttonCell, { control: true })
  return { tr, link, linkText, dateCell, button }
}

function press(tr: FakeElement, target: FakeElement, extra: Partial<ReactMouseEvent<HTMLElement>> = {}) {
  pressRowLink({
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    currentTarget: tr,
    target,
    ...extra,
  } as unknown as ReactMouseEvent<HTMLElement>)
}

describe('pressRowLink', () => {
  it('opens the row it was pressed on, through its own link', () => {
    selectionCollapsed = true
    const { tr, link, dateCell } = row()
    press(tr, dateCell)
    expect(link.click).toHaveBeenCalledTimes(1)
  })

  it('leaves a press on the link itself, or on another control in the row, to that control', () => {
    selectionCollapsed = true
    const { tr, link, linkText, button } = row()
    press(tr, linkText)
    press(tr, button)
    expect(link.click).not.toHaveBeenCalled()
  })

  it('ignores a press that comes from a dialog the row opened (a portal outside the row)', () => {
    selectionCollapsed = true
    const { tr, link } = row()
    const dialogText = element(element(null))
    press(tr, dialogText)
    expect(link.click).not.toHaveBeenCalled()
  })

  it('ignores a modified or non-primary press, one already handled, and a drag that selected text', () => {
    const { tr, link, dateCell } = row()
    selectionCollapsed = true
    press(tr, dateCell, { metaKey: true })
    press(tr, dateCell, { ctrlKey: true })
    press(tr, dateCell, { shiftKey: true })
    press(tr, dateCell, { button: 1 })
    press(tr, dateCell, { defaultPrevented: true })
    selectionCollapsed = false
    press(tr, dateCell)
    expect(link.click).not.toHaveBeenCalled()
  })
})

const SRC = join(__dirname, '../../..')

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : tsxFiles(path)
    return entry.name.endsWith('.tsx') ? [path] : []
  })
}

describe('list rows in the app', () => {
  it('never stretch a link over a relative <tr>', () => {
    const offenders: string[] = []
    for (const file of tsxFiles(SRC)) {
      const source = readFileSync(file, 'utf8')
      for (const open of source.matchAll(/<tr\b[^>]*\brelative\b[^>]*>/g)) {
        const end = source.indexOf('</tr>', open.index)
        const body = source.slice(open.index, end === -1 ? undefined : end)
        if (/\b(after|before):absolute\b/.test(body)) {
          offenders.push(`${relative(SRC, file)}:${source.slice(0, open.index).split('\n').length}`)
        }
      }
    }
    expect(offenders, 'use onClick={pressRowLink} on the row and data-row-link on its link (row-press.ts)').toEqual([])
  })
})

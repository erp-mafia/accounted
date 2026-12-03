import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { toleratePageTranslation } from '../page-translation'

/**
 * A stand-in for the DOM's Node with the browser's own rule for the two
 * methods: the node they name must be a child of the parent, or they throw
 * NotFoundError. A fresh class per test, since the guard patches its
 * prototype for good.
 */
function makeNodeClass() {
  class FakeNode {
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    constructor(readonly name: string) {}

    removeChild(child: FakeNode): FakeNode {
      const at = this.childNodes.indexOf(child)
      if (at < 0) throw new DOMException('The node to be removed is not a child of this node.', 'NotFoundError')
      this.childNodes.splice(at, 1)
      child.parentNode = null
      return child
    }

    insertBefore(node: FakeNode, child: FakeNode | null): FakeNode {
      if (child && child.parentNode !== this) {
        throw new DOMException('The node before which the new node is to be inserted is not a child of this node.', 'NotFoundError')
      }
      if (node.parentNode) node.parentNode.removeChild(node)
      const at = child ? this.childNodes.indexOf(child) : this.childNodes.length
      this.childNodes.splice(at, 0, node)
      node.parentNode = this
      return node
    }

    /** What Chrome's page translation does to a text node: <font> in its place. */
    translate(text: FakeNode): FakeNode {
      const font = new FakeNode('font')
      this.childNodes[this.childNodes.indexOf(text)] = font
      font.parentNode = this
      text.parentNode = null
      return font
    }

    /** A translator that keeps the node but moves it into a wrapper of its own. */
    wrap(node: FakeNode): FakeNode {
      const wrapper = new FakeNode('wrapper')
      this.childNodes[this.childNodes.indexOf(node)] = wrapper
      wrapper.parentNode = this
      wrapper.childNodes.push(node)
      node.parentNode = wrapper
      return wrapper
    }

    get names(): string[] {
      return this.childNodes.map((c) => c.name)
    }
  }
  return FakeNode
}

/** A <p> holding [text, b] as React rendered it. */
function paragraph(FakeNode: ReturnType<typeof makeNodeClass>) {
  const p = new FakeNode('p')
  const text = new FakeNode('text')
  const b = new FakeNode('b')
  p.insertBefore(text, null)
  p.insertBefore(b, null)
  return { p, text, b }
}

describe('toleratePageTranslation', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
  })

  it('the stand-in throws as the browser does before the guard', () => {
    const FakeNode = makeNodeClass()
    const { p, text } = paragraph(FakeNode)
    p.translate(text)
    expect(() => p.removeChild(text)).toThrow('not a child of this node')
    expect(() => p.insertBefore(new FakeNode('span'), text)).toThrow('not a child of this node')
  })

  it('removing a text node the translation replaced does nothing and keeps the translation', () => {
    const FakeNode = makeNodeClass()
    toleratePageTranslation(FakeNode as unknown as typeof Node)
    const { p, text } = paragraph(FakeNode)
    p.translate(text)
    expect(p.removeChild(text)).toBe(text)
    expect(p.names).toEqual(['font', 'b'])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('inserting before a text node the translation replaced adds the node at the end of the same parent', () => {
    const FakeNode = makeNodeClass()
    toleratePageTranslation(FakeNode as unknown as typeof Node)
    const { p, text } = paragraph(FakeNode)
    p.translate(text)
    const span = new FakeNode('span')
    expect(p.insertBefore(span, text)).toBe(span)
    expect(p.names).toEqual(['font', 'b', 'span'])
    expect(span.parentNode).toBe(p)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('inserting before a node moved into a wrapper inserts before the wrapper', () => {
    const FakeNode = makeNodeClass()
    toleratePageTranslation(FakeNode as unknown as typeof Node)
    const { p, b } = paragraph(FakeNode)
    p.wrap(b)
    p.insertBefore(new FakeNode('span'), b)
    expect(p.names).toEqual(['text', 'span', 'wrapper'])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('a node React inserts after a mismatch is a real child, so the next insert before it works as usual', () => {
    const FakeNode = makeNodeClass()
    toleratePageTranslation(FakeNode as unknown as typeof Node)
    const { p, text } = paragraph(FakeNode)
    p.translate(text)
    const first = p.insertBefore(new FakeNode('first'), text)
    p.insertBefore(new FakeNode('second'), first)
    expect(p.names).toEqual(['font', 'b', 'second', 'first'])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('an untranslated page goes through the browser methods unchanged and logs nothing', () => {
    const FakeNode = makeNodeClass()
    toleratePageTranslation(FakeNode as unknown as typeof Node)
    const { p, text, b } = paragraph(FakeNode)
    p.insertBefore(new FakeNode('span'), b)
    p.insertBefore(new FakeNode('i'), null)
    expect(p.names).toEqual(['text', 'span', 'b', 'i'])
    expect(p.removeChild(text)).toBe(text)
    expect(text.parentNode).toBeNull()
    expect(p.names).toEqual(['span', 'b', 'i'])
    expect(warn).not.toHaveBeenCalled()
  })
})

// No component tests in this repo: pin the install by source, so a refactor
// of instrumentation-client.ts cannot silently drop it.
describe('page translation wiring', () => {
  it('every page installs the guard before hydration', () => {
    const src = readFileSync(path.resolve(__dirname, '../../../instrumentation-client.ts'), 'utf8')
    expect(src).toMatch(/toleratePageTranslation\(window\.Node\)/)
  })
})

/**
 * A page the browser translates keeps working.
 *
 * Page translation (Chrome's and Edge's built-in translation, Firefox's,
 * translation extensions) rewrites the text it translates: Chrome swaps each
 * text node for <font> elements that hold the translation. React still holds
 * the text node it rendered. When it later removes that node, or inserts a
 * node before it, the browser throws NotFoundError ("The node to be removed
 * is not a child of this node"), the nearest error boundary takes over, and
 * the person reads "Något gick fel" instead of the page (React issue 11538).
 * Button keeps its spinner mounted to avoid one such case; every other
 * component that adds or removes a node next to text has the same exposure.
 *
 * The app stays translatable on purpose: translate="no" on the root layout
 * would stop the people who need a translation from reading it at all. So
 * the two DOM methods React calls with a node it rendered tolerate a node
 * that is no longer where React left it, as the React team suggested in that
 * issue, and warn instead of throwing:
 *
 *   removeChild  of a node this parent no longer holds does nothing: the
 *                translation already took it out.
 *   insertBefore a node this parent no longer holds inserts before the child
 *                of this parent that now holds it (a translation wrapper), or
 *                at the end when it has left this parent altogether. The
 *                issue's version skips the insert, so the new content, and
 *                everything React later inserts before it, never shows.
 *
 * Every other call reaches the browser's own method unchanged.
 * instrumentation-client.ts installs it once, before hydration.
 */
export function toleratePageTranslation(NodeClass: typeof Node): void {
  const proto = NodeClass.prototype
  const removeChild = proto.removeChild
  const insertBefore = proto.insertBefore

  proto.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (child && child.parentNode !== this) {
      warn('removeChild skipped: the node is no longer in this parent (translated page?)')
      return child
    }
    return removeChild.call(this, child) as T
  }

  proto.insertBefore = function <T extends Node>(this: Node, node: T, child: Node | null): T {
    let anchor = child
    while (anchor && anchor.parentNode !== this) anchor = anchor.parentNode
    if (anchor !== child) warn('insertBefore moved: the reference node is no longer in this parent (translated page?)')
    return insertBefore.call(this, node, anchor) as T
  }
}

function warn(message: string): void {
  // console, not createLogger(): browser code installed before anything else
  // is wired, for a developer looking at the devtools console.
  // eslint-disable-next-line no-console
  console.warn(message)
}

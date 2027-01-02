import ts from 'typescript'

/**
 * A file download opened in a new tab.
 *
 * A route that answers with a file to save makes the browser close the tab it
 * was opened in. Where the browser asks for a place to save each file, the
 * question belongs to that tab and goes with it, and the file is lost.
 *
 * Flagged: window.open() or a target="_blank" link on a route of the app that
 * always answers with a file to save. A route that can also show the file
 * (Content-Disposition: inline) is left alone: a tab is right for that.
 */

const CODE = /^src\/.*\.tsx?$/
const NOT_SHIPPED = /\.test\.tsx?$|(?:^|\/)(?:__tests__|__mocks__)\//
const ROUTE = /^src\/app(\/api\/.*)\/route\.ts$/

export default {
  rule: 'download-in-new-tab',
  says: 'A file to save is fetched in the page that asked for it, never through a new tab.',
  why: 'Reports, registers and accounting files opened a tab that closed itself, and in a browser that asks where to save, the download went with it.',
  fix: 'Use downloadFile() from src/lib/browser/download-file.ts.',
  wants: (file) => CODE.test(file) && !NOT_SHIPPED.test(file),
  load(file, text, ast) {
    const route = ROUTE.exec(file)
    if (route) {
      const saves = /attachment|\b(?:file|download)Response\s*\(/.test(text) && !/\binline\b/.test(text)
      return saves ? { route: route[1].split('/') } : { route: route[1].split('/'), shows: true }
    }
    if (!/window\.open|_blank/.test(text) || !text.includes('/api/')) return null
    const opens = openedRoutes(ast())
    return opens.length ? { opens } : null
  },
  find,
}

/** The app routes a file opens in a new tab, '*' for each part only known at run time. */
function openedRoutes(source) {
  const named = new Map()
  const spell = (node) => {
    if (!node) return null
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) return named.get(node.text) ?? null
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return spell(node.expression)
    if (ts.isConditionalExpression(node)) return spell(node.whenTrue) ?? spell(node.whenFalse)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return `${spell(node.left) ?? '*'}${spell(node.right) ?? '*'}`
    if (!ts.isTemplateExpression(node)) return null
    return node.head.text + node.templateSpans.map((span) => {
      const inner = spell(span.expression)
      return (inner?.startsWith('/api/') ? inner : '*') + span.literal.text
    }).join('')
  }
  const name = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const url = spell(node.initializer)
      if (url?.startsWith('/api/')) named.set(node.name.text, url)
    }
    ts.forEachChild(node, name)
  }
  name(source)

  const found = []
  const keep = (node, at) => {
    const url = spell(node)
    if (url?.startsWith('/api/')) found.push({ url: url.replace(/[?#].*$/, ''), line: source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1 })
  }
  const visit = (node) => {
    if (ts.isCallExpression(node) && /^(?:window\.)?open$/.test(node.expression.getText(source))) keep(node.arguments[0], node)
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const value = (attribute) => {
        const one = node.attributes.properties.find((property) => ts.isJsxAttribute(property) && property.name.getText(source) === attribute)
        return one?.initializer && ts.isJsxExpression(one.initializer) ? one.initializer.expression : one?.initializer
      }
      if (spell(value('target')) === '_blank') keep(value('href'), node)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function find(files) {
  const routes = [...files.values()].filter((known) => known.route)
  const found = []
  for (const [file, { opens }] of files) {
    for (const { url, line } of opens ?? []) {
      const parts = url.split('/')
      const literal = ({ route }) => route.filter((part, at) => part === parts[at]).length
      const [answers] = routes.filter(({ route }) => route.length === parts.length && route.every((part, at) => fits(part, parts[at]))).sort((a, b) => literal(b) - literal(a))
      if (answers && !answers.shows) found.push({ file, what: url, line })
    }
  }
  return found
}

/** Whether a folder of the route tree ([id] is any) answers a part of an address ('*' is any). */
function fits(folder, part) {
  if (folder === part || folder.startsWith('[')) return true
  return part.includes('*') && new RegExp(`^${part.split('*').map((text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(folder)
}

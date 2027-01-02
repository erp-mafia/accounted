import ts from 'typescript'

/**
 * A module loaded by a name only the running app knows.
 *
 * The bundler packs what it can read in the source. An import() of a
 * variable, or one told to be left alone (webpackIgnore, turbopackIgnore),
 * resolves on a machine with all of node_modules and fails in the deployed
 * function, which holds only what was packed: every test passes and the
 * feature is dead in production.
 *
 * A template that starts with a literal folder is packed as that folder and
 * is fine: import(`../messages/${locale}.json`).
 */

const CODE = /^src\/.*\.tsx?$/
const NOT_SHIPPED = /\.test\.tsx?$|(?:^|\/)(?:__tests__|__mocks__)\//

export default {
  rule: 'computed-import',
  says: 'import() in src/ names its module in the source, where the bundler reads it.',
  why: 'The PDF reader was loaded by a name built at run time, so the deployed function did not hold it and the text of no PDF was read in production.',
  fix: "Write the module's name in the import(): import('the-package'). A package that must stay outside the bundle goes in serverExternalPackages in next.config.ts.",
  wants: (file) => CODE.test(file) && !NOT_SHIPPED.test(file),
  load(file, text, ast) {
    if (!/\bimport\s*\(/.test(text)) return null
    const source = ast()
    const found = []
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0]) {
        const [name] = node.arguments
        const told = /(?:webpack|turbopack)Ignore\s*:\s*true/.test(source.text.slice(node.expression.end, name.end))
        const folder = ts.isTemplateExpression(name) && /^(?:\.{1,2}|@)\/.*\/|^\.{1,2}\/$/.test(name.head.text)
        if (told || !(ts.isStringLiteralLike(name) || folder)) {
          found.push({ what: `import(${name.getText(source).replace(/\s+/g, ' ')})`, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return found.length ? found : null
  },
  find: (files) => [...files].flatMap(([file, found]) => found.map((one) => ({ file, ...one }))),
}

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

/**
 * A person who uses the app in English reads a refusal in English on the
 * pages for expenses and supplier invoices.
 *
 * getErrorMessage() and getResponseErrorMessage() answer in Swedish unless the
 * caller passes the language the person reads (`locale`), so a call without it
 * showed the registry's Swedish sentence under an English title. This repo
 * runs Vitest in the node environment and never renders these pages, so the
 * source is read: every call in the folders, in a file added later too.
 */
const SRC = path.resolve(__dirname, '../../..')
const FOLDERS = ['app/(dashboard)/expenses', 'app/(dashboard)/supplier-invoices', 'components/expenses', 'components/supplier-invoices']
/** Dialogs with a home elsewhere that these pages open, and the Inkorg's "Bokför direkt". */
const SHARED_DIALOGS = [
  'components/extensions/general/BookDirectlyDialog.tsx',
  'components/extensions/general/RegisterExpenseDialog.tsx',
  'components/invoices/LinkVoucherPicker.tsx',
]

const filesIn = (folder: string) =>
  fs
    .readdirSync(path.join(SRC, folder), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
    .map((file) => path.join(folder, file))

function passesLocale(call: ts.CallExpression, reader: string): boolean {
  if (reader === 'getResponseErrorMessage') return call.arguments.length > 2
  const options = call.arguments[1]
  return !!options && ts.isObjectLiteralExpression(options) && options.properties.some((property) => property.name?.getText() === 'locale')
}

/** `file:line` of each call that does not say which language the person reads, and how many calls there are. */
function readErrors(file: string): { calls: number; withoutLocale: string[] } {
  const text = fs.readFileSync(path.join(SRC, file), 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const read = { calls: 0, withoutLocale: [] as string[] }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^get(Response)?ErrorMessage$/.test(node.expression.text)) {
      read.calls += 1
      if (!passesLocale(node, node.expression.text)) read.withoutLocale.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return read
}

describe('error texts on the pages for expenses and supplier invoices', () => {
  it.each([...FOLDERS, ...SHARED_DIALOGS])('%s: every error is read in the language of the person', (place) => {
    const read = (place.endsWith('.tsx') ? [place] : filesIn(place)).map(readErrors)
    // A renamed folder or reader must not leave this test with nothing to read.
    expect(read.reduce((sum, { calls }) => sum + calls, 0)).toBeGreaterThan(0)
    expect(read.flatMap(({ withoutLocale }) => withoutLocale)).toEqual([])
  })
})

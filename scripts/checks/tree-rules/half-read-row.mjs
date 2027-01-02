import ts from 'typescript'
import { resolveImport } from './unwired-export.mjs'

/**
 * A row read in part and passed on as the whole.
 *
 *   const { data } = await supabase.from('customers').select('id, name')
 *   vatRules(data as Customer)
 *
 * The cast tells the compiler that every column is there, so nothing says
 * that vatRules() reads the country and gets undefined. Which columns a shared
 * rule needs changes with the rule; the hand-picked list stays as it was.
 *
 * Flagged: `as T` on the data of a query whose column list lacks a required
 * property of T. `what` is the table and the type, so a file that reads the
 * same table for the same type twice is one finding.
 *
 * Not flagged: a list with a sum or count of the database (`amount.sum()`) or
 * a quoted column name, which come back under names this does not work out.
 */

const CODE = /^src\/.*\.tsx?$/
const NOT_SHIPPED = /\.test\.tsx?$|(?:^|\/)(?:__tests__|__mocks__)\//
const UNREADABLE = /"|\b(?:sum|count|avg|min|max)\(\)/

export default {
  rule: 'half-read-row',
  says: 'A row is cast to a type only when the query asked for every column the type requires.',
  why: 'Two routes made invoices without reading the country of the customer: the cast hid it, and customers in Sweden got 0 % VAT.',
  fix: "Cast to what was read (Pick<Customer, 'id' | 'name'>) and let the compiler say who needs more, or read the columns.",
  wants: (file) => CODE.test(file) && !NOT_SHIPPED.test(file),
  load(file, text, ast) {
    const queries = text.includes('.select(') && /\bas\b/.test(text)
    if (!queries && !/\b(?:interface|type)\s+\w/.test(text)) return null
    const source = ast()
    const known = { types: declaredTypes(source), imports: {}, casts: queries ? castRows(source) : [] }
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue
      const names = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause
      if (!names?.elements || !node.moduleSpecifier) continue
      for (const one of names.elements) known.imports[one.name.text] = { from: node.moduleSpecifier.text, name: (one.propertyName ?? one.name).text }
    }
    return known
  },
  find,
}

const required = (members) =>
  members.filter((member) => ts.isPropertySignature(member) && !member.questionToken && member.name && !ts.isComputedPropertyName(member.name)).map((member) => member.name.text)

/** The object types a file declares: { name: { requires, extends } }. */
function declaredTypes(source) {
  const types = {}
  for (const node of source.statements) {
    if (ts.isInterfaceDeclaration(node)) {
      const parents = (node.heritageClauses ?? []).flatMap((clause) => clause.types.map((type) => type.getText(source)))
      types[node.name.text] = { requires: required(node.members), extends: parents }
    } else if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
      types[node.name.text] = { requires: required(node.type.members), extends: [] }
    }
  }
  return types
}

/** The names a PostgREST column list gives back: `a, b:c, d(e, f), ...i(j), g->>h` is a, b, d, j and h. */
export function columnsOf(list) {
  const parts = ['']
  let depth = 0
  for (const letter of list.replace(/\s+/g, ' ')) {
    if (letter === '(') depth += 1
    if (letter === ')') depth -= 1
    if (letter === ',' && depth === 0) parts.push('')
    else parts[parts.length - 1] += letter
  }
  return parts.flatMap((whole) => {
    const spread = /^\s*\.\.\.[^(]*\((.*)\)\s*$/s.exec(whole)
    if (spread) return columnsOf(spread[1])
    const part = whole.replace(/\(.*$/s, '').trim()
    if (part === '') return []
    if (/^[^:]+:(?!:)/.test(part)) return part.split(':')[0].trim()
    const path = part.split(/::|!/)[0].split(/->>?/).map((key) => key.trim())
    return path.findLast((key) => !/^\d+$/.test(key)) ?? path[0]
  })
}

/** Every `data as T` of a file whose query and column list can be read: { table, columns, type, requires, line }. */
function castRows(source) {
  const texts = new Map()
  const values = []
  const rows = []
  const casts = []
  const scopeOf = (node) => {
    let at = node
    while (at && !ts.isBlock(at) && !ts.isSourceFile(at) && !ts.isCaseClause(at)) at = at.parent
    return at
  }
  /** The entry of `list` a name means where `node` stands: the last one of the nearest block that has it. */
  const nearest = (list, name, node) => {
    for (let scope = scopeOf(node); scope; scope = scope.parent && scopeOf(scope.parent)) {
      const entry = list.findLast((one) => one.name === name && one.scope === scope)
      if (entry) return entry
    }
    return null
  }
  const spell = (node) => {
    if (!node) return null
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) return texts.get(node.text) ?? null
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) return spell(node.expression)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const [left, right] = [spell(node.left), spell(node.right)]
      return left === null || right === null ? null : left + right
    }
    if (!ts.isTemplateExpression(node)) return null
    let text = node.head.text
    for (const span of node.templateSpans) {
      const inner = spell(span.expression)
      if (inner === null) return null
      text += inner + span.literal.text
    }
    return text
  }
  const name = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const text = spell(node.initializer)
      if (text !== null) texts.set(node.name.text, text)
      values.push({ name: node.name.text, value: node.initializer, scope: scopeOf(node) })
    } else if (ts.isFunctionDeclaration(node) && node.name) values.push({ name: node.name.text, value: node, scope: scopeOf(node.parent) })
    ts.forEachChild(node, name)
  }
  name(source)

  /** What a function gives back, when it is one expression. */
  const returned = (node) => {
    if (!node || !(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) || !node.body) return null
    if (!ts.isBlock(node.body)) return node.body
    return node.body.statements.find((one) => ts.isReturnStatement(one))?.expression ?? null
  }
  /** The table and columns of a query chain, also one kept in a variable or made by a function of the file. */
  const query = (start) => {
    let node = start
    let select = null
    let from = null
    for (let step = 0; node && step < 60; step += 1) {
      if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) node = node.expression
      else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        if (node.expression.name.text === 'select') select ??= node
        if (node.expression.name.text === 'from') from ??= node
        node = node.expression.expression
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) node = returned(nearest(values, node.expression.text, node)?.value)
      else if (ts.isIdentifier(node) && !from) node = nearest(values, node.text, node)?.value
      else break
    }
    const table = spell(from?.arguments[0])
    const list = select?.arguments.length ? spell(select.arguments[0]) : '*'
    return select && table && list !== null && !UNREADABLE.test(list) ? { table, columns: columnsOf(list) } : null
  }

  /** `x`, below the wrappers that change nothing: (x ?? []) as unknown. */
  const bare = (node) => {
    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return bare(node.expression)
    if (ts.isAsExpression(node) && /^(?:unknown|any)$/.test(node.type.getText(source))) return bare(node.expression)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return bare(node.left)
    return node
  }
  const rowType = (node) => {
    if (ts.isParenthesizedTypeNode(node)) return rowType(node.type)
    if (ts.isArrayTypeNode(node)) return rowType(node.elementType)
    if (ts.isTypeReferenceNode(node) && node.typeName.getText(source) === 'Array' && node.typeArguments) return rowType(node.typeArguments[0])
    if (ts.isUnionTypeNode(node)) return rowType(node.types.find((type) => !/^(?:null|undefined)$/.test(type.getText(source))) ?? node.types[0])
    return node
  }
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const read = query(node.initializer)
      if (read && ts.isObjectBindingPattern(node.name)) {
        for (const one of node.name.elements) {
          if ((one.propertyName ?? one.name).getText(source) === 'data' && ts.isIdentifier(one.name)) rows.push({ name: one.name.text, read, scope: scopeOf(node) })
        }
      } else if (read && ts.isIdentifier(node.name)) rows.push({ name: `${node.name.text}.data`, read, scope: scopeOf(node) })
    }
    if (ts.isAsExpression(node) && !/^(?:unknown|any|const)$/.test(node.type.getText(source))) {
      const value = bare(node.expression)
      const text = value.getText(source)
      let read = nearest(rows, text, node)?.read ?? null
      if (!read && ts.isPropertyAccessExpression(value) && value.name.text === 'data') read = query(value.expression)
      if (read && !read.columns.includes('*')) {
        const type = rowType(node.type)
        casts.push({
          ...read,
          type: ts.isTypeLiteralNode(type) ? '{…}' : type.getText(source).replace(/\s+/g, ' '),
          requires: ts.isTypeLiteralNode(type) ? required(type.members) : null,
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return casts
}

function find(files) {
  /** The required properties of a named type, through its parents, imports and re-exports. */
  const requires = (file, type, steps = 0) => {
    const at = files.get(file)
    if (!at || steps > 6) return null
    const declared = Object.hasOwn(at.types, type) ? at.types[type] : null
    if (declared) return [...declared.requires, ...declared.extends.flatMap((parent) => requires(file, parent, steps + 1) ?? [])]
    const imported = Object.hasOwn(at.imports, type) ? at.imports[type] : null
    const other = imported && resolveImport(file, imported.from, files)
    return other ? requires(other, imported.name, steps + 1) : null
  }
  const found = new Map()
  for (const [file, { casts }] of files) {
    for (const cast of casts) {
      const missing = (cast.requires ?? requires(file, cast.type) ?? []).filter((column) => !cast.columns.includes(column))
      if (missing.length === 0) continue
      const what = `${cast.table} as ${cast.type}`
      found.set(`${file} ${what}`, { file, what, line: cast.line, note: `the query does not read ${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ` and ${missing.length - 6} more` : ''}` })
    }
  }
  return [...found.values()]
}

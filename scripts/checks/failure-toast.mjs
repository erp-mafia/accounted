#!/usr/bin/env node
/**
 * Guard: a failed action said in a toast.
 *
 * The design rules (design.md convention 17) say where a failure goes: a
 * failed action says so where the action is (the dialog footer, the row), a
 * list that could not load says so in place of its rows, and toasts are for
 * undoable successes. A failure toast slides in at the corner, away from the
 * button that was pressed, and fades while the person is still reading it;
 * the dialog behind it looks as if nothing happened.
 *
 * Flagged: `variant: 'destructive'` (or with double quotes) inside the
 * arguments of a `toast(...)` call, in a .ts/.tsx file under src, tests and
 * generated files excluded. The same property elsewhere is not a toast and
 * is not flagged: a confirm dialog's red action (`confirm({ ..., variant:
 * 'destructive' })`), a badge's tone, a destructive button (the JSX prop).
 *
 * Per-file count ratchet, same rules as swedish-ui-literal: a file's count
 * may only go down, a new file may not introduce one.
 *
 * LOST_FAILURE_HOME is left out: it says in a toast only what the page did not
 * get to show, for the hooks the hint names.
 */
import fs from 'node:fs'
import path from 'node:path'

export const FAILURE_TOAST_HINT = [
  'Say the failure where the action is, not in a toast (design.md convention 17):',
  'in a dialog, hold the reason with useDialogFailure and render it in the footer with DialogFailure',
  '(components/ui/dialog.tsx), cleared when the primary is pressed again; in a drawer,',
  "CreateDrawer's `error`; on a page, in the row or section that was acted on, with",
  'useRowFailure and RowFailure (components/ui/row-failure.tsx). The hooks say the reason in a toast',
  'when its place has left the page.',
]

const IGNORE_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage', '__tests__', '__fixtures__', '_generated'])
const GENERATED_HEADER = /AUTO-GENERATED|@generated|DO NOT EDIT/
const PATTERN = /\bvariant:\s*['"]destructive['"]/g
const TOAST_CALL = /\btoast\s*(?:\?\.)?\(/g
/** Relative to the scanned root (src). */
const LOST_FAILURE_HOME = 'components/ui/lost-failure.ts'

/** The [start, end) spans of every `toast(...)` call's arguments, strings skipped when matching parentheses. */
function toastCallSpans(src) {
  const spans = []
  for (const m of src.matchAll(TOAST_CALL)) {
    let k = m.index + m[0].length
    let depth = 1
    while (depth > 0 && k < src.length) {
      const c = src[k]
      if (c === "'" || c === '"' || c === '`') {
        k++
        while (k < src.length && src[k] !== c) k += src[k] === '\\' ? 2 : 1
      } else if (c === '(') depth++
      else if (c === ')') depth--
      k++
    }
    spans.push([m.index, k])
  }
  return spans
}

function* walk(dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) yield full
  }
}

/** The failure toasts in one file's source: one finding per `variant: 'destructive'` inside a toast call, with its line. */
export function findFailureToastsInSource(src) {
  const spans = toastCallSpans(src)
  const findings = []
  for (const m of src.matchAll(PATTERN)) {
    if (!spans.some(([start, end]) => m.index >= start && m.index < end)) continue
    findings.push({ line: src.slice(0, m.index).split('\n').length })
  }
  return findings
}

/** Every failure toast under `root`, as { file, line } with `file` relative to `root`. */
export function findFailureToasts(root) {
  const findings = []
  for (const full of walk(root)) {
    const src = fs.readFileSync(full, 'utf8')
    if (!src.includes('destructive')) continue
    if (GENERATED_HEADER.test(src.slice(0, 600))) continue
    const file = path.relative(root, full).split(path.sep).join('/')
    if (file === LOST_FAILURE_HOME) continue
    for (const f of findFailureToastsInSource(src)) findings.push({ file, ...f })
  }
  return findings
}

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
 * Flagged: an object property `variant: 'destructive'` (or with double
 * quotes) in a .ts/.tsx file under src, tests and generated files excluded.
 * In this codebase that object form is the destructive toast and nothing
 * else (a destructive button is the JSX prop `variant="destructive"`, which
 * is not flagged).
 *
 * Per-file count ratchet, same rules as swedish-ui-literal: a file's count
 * may only go down, a new file may not introduce one.
 */
import fs from 'node:fs'
import path from 'node:path'

export const FAILURE_TOAST_HINT = [
  'Say the failure where the action is, not in a toast (design.md convention 17):',
  'in a dialog, keep the reason in state and render it in the footer with DialogFailure',
  '(components/ui/dialog.tsx), cleared when the primary is pressed again; in a drawer,',
  "CreateDrawer's `error`; on a page, in the row or section that was acted on.",
]

const IGNORE_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage', '__tests__', '__fixtures__', '_generated'])
const GENERATED_HEADER = /AUTO-GENERATED|@generated|DO NOT EDIT/
const PATTERN = /\bvariant:\s*['"]destructive['"]/g

function* walk(dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) yield full
  }
}

/** The failure toasts in one file's source: one finding per `variant: 'destructive'`, with its line. */
export function findFailureToastsInSource(src) {
  const findings = []
  for (const m of src.matchAll(PATTERN)) {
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
    for (const f of findFailureToastsInSource(src)) findings.push({ file, ...f })
  }
  return findings
}

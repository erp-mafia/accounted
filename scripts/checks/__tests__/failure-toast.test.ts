/**
 * Proof that the failure-toast guard counts each destructive toast with its
 * line, leaves a destructive button (the JSX prop) alone, and skips tests and
 * generated files. Fixtures live in an OS temp directory the test deletes.
 */
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findFailureToasts, findFailureToastsInSource } from '../failure-toast.mjs'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-toast-'))
  tempDirs.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return root
}

const TOASTS = [
  "toast({ title: t('save_failed'), variant: 'destructive' })",
  'toast({',
  "  title: t('match_failed'),",
  '  variant: "destructive",',
  '})',
].join('\n')

describe('failure-toast guard', () => {
  it('counts each destructive toast with its line, in either quote style', () => {
    expect(findFailureToastsInSource(TOASTS)).toEqual([{ line: 1 }, { line: 4 }])
  })

  it('leaves a destructive button, a confirm and a badge alone, and an ordinary toast', () => {
    const src = [
      '<Button variant="destructive" onClick={remove}>{t(\'delete\')}</Button>',
      "toast({ title: t('saved') })",
      "await confirm({ title: t('remove_title'), variant: 'destructive' }, remove)",
      "const badge = { label: t('status_error'), variant: 'destructive' }",
    ].join('\n')
    expect(findFailureToastsInSource(src)).toEqual([])
  })

  it('reads a toast call to its closing parenthesis, past parentheses inside strings', () => {
    const src = ["toast({ title: t('failed') + ' (x)', description: `a ) b`,", "  variant: 'destructive' })"].join('\n')
    expect(findFailureToastsInSource(src)).toEqual([{ line: 2 }])
  })

  it('scans source files and skips tests and generated files', () => {
    const root = fixture({
      'components/SaveDialog.tsx': TOASTS,
      'components/__tests__/save-dialog.test.ts': TOASTS,
      'lib/save.test.ts': TOASTS,
      'lib/_generated/registry.ts': TOASTS,
      'lib/generated.ts': `// AUTO-GENERATED\n${TOASTS}`,
    })
    expect(findFailureToasts(root)).toEqual([
      { file: 'components/SaveDialog.tsx', line: 1 },
      { file: 'components/SaveDialog.tsx', line: 4 },
    ])
  })

  it('leaves out the one file that says a reason the page did not get to show', () => {
    const root = fixture({ 'components/ui/lost-failure.ts': TOASTS, 'components/invoices/lost-failure.ts': TOASTS.split('\n')[0] })
    expect(findFailureToasts(root)).toEqual([{ file: 'components/invoices/lost-failure.ts', line: 1 }])
  })
})

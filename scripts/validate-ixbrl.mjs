#!/usr/bin/env node
/**
 * Validate a generated iXBRL årsredovisning against the official taxonomy
 * package using Arelle (https://arelle.org): layer 2 of the validation
 * stack (layer 1 = pre-flight rules engine, layer 3 = Bolagsverket
 * `kontrollera`).
 *
 * Usage:
 *   npm run validate:ixbrl -- path/to/arsredovisning.xhtml [--package <zip>] [--no-calc]
 *
 * The taxonomy package follows the document's schemaRef: a K3 document
 * (se/fr/gaap/k3/...) validates against taxonomi-paket-2026-08-31.zip, the
 * package the K3 registry is generated from; anything else against the
 * 2024-09-12 package the K2 registry comes from. --package overrides.
 *
 * Arelle discovery order:
 *   1. `arelleCmdLine` on PATH (pip install arelle-release)
 *   2. `python -m arelle.CntlrCmdLine`
 *   3. docker image `arelleproject/arelle` (mounts the file + taxonomy package)
 *
 * Arelle has nothing to say about a file it does not read as Inline XBRL (a
 * plain web page, an `ix` namespace misspelled by one character), and an empty
 * log is a pass. --requireInlineXbrl makes Arelle say so itself, as an ERROR
 * (arelle:unsupportedDocumentType). It needs Arelle 2.47.0: an older one
 * refuses the option and the run fails.
 *
 * Some files get past that option and are still checked in part or not at all,
 * again with nothing in the log. They are refused before Arelle runs
 * (REFUSED_BEFORE_ARELLE):
 *
 * - ZIP-ARCHIVE: a zip archive's end record anywhere in the file. Arelle opens
 *   such a file as the archive, finds no document in it and checks nothing.
 * - NOT-PLAIN-XHTML: a file that does not open with an html root after at most
 *   an XML declaration, comments, processing instructions and a doctype without
 *   an internal subset. Arelle reads a root named rss or testcase as an RSS feed
 *   or a test case, which the option lets through, and checks nothing. And the
 *   declarations of an internal subset can give an element attributes the file
 *   does not show, a target among them, also through an entity. That the html
 *   is XHTML's, Arelle checks itself (ix11.3.3.1:rootElement).
 * - ENCODING-NOT-UTF8: an encoding other than UTF-8 named in the first 120
 *   bytes. Arelle looks there for `encoding="..."`, also outside the XML
 *   declaration, and decodes the whole file with what it finds (UTF-7, say), so
 *   it would read markup these patterns do not see. Bolagsverket takes UTF-8
 *   only (felkod 5008, Teknisk guide, Appendix A 6.2).
 * - INLINE-TARGET: a target attribute on a fact, a tuple or ix:references.
 *   Arelle checks the facts of the default target only, so a fact with a target
 *   goes unchecked.
 *
 * The patterns read the file one byte to one character (latin1), so that the
 * zip record and the markup are read alike, and as Arelle reads the markup of
 * a file it decodes as UTF-8. They refuse no UTF-8 document that Arelle checks
 * in full, has no internal subset and names no other encoding in its first 120
 * bytes: XML allows no 0x05 or 0x06 byte, the root of an Inline XBRL document
 * is html, and none of its facts has a target (a comment that quotes one is
 * refused as well). A UTF-16 document is refused: the application sends UTF-8
 * only.
 *
 * Arelle is asked for inconsistent duplicate facts (--validateDuplicateFacts
 * inconsistent): a concept tagged more than once for the same context must
 * state values that correspond, as the flerårsöversikt in tkr and the
 * resultaträkning in kronor must (TA §2.7.3).
 *
 * Arelle also checks the sums of the taxonomy's calculation linkbase (--calc
 * c11r, Calculations 1.1 rounding to nearest): a total must equal its rows.
 * The K3 entry point carries no calculation linkbase, so K3 sums go unchecked.
 * The XBRL 2.1 mode (c10) skips the sums that take in a fact tagged twice, as
 * nettoomsättning and resultat efter finansiella poster are, and truncation
 * (c11t) contradicts tkr figures rounded to the nearest thousand.
 *
 * --no-calc leaves the sums out, for an ekonomisk förening's document. The
 * product files that form on paper (ixbrl: false in
 * src/lib/company/forms/se-ekonomisk-forening.ts, and AR-DIGITAL-ENTITY in
 * src/lib/bokslut/arsredovisning/eligibility.ts), and the document, built on
 * the aktiebolag entry point, tags no rows under its bundet eget kapital.
 *
 * Arelle itself exits 0 whatever it finds, so the log is read: any message on
 * an error level (ERROR, CRITICAL, and the two Arelle ranks just below ERROR:
 * ERROR-SEMANTIC and ASSERTION-NOT-SATISFIED), any inconsistent duplicate facts
 * (which Arelle logs as a warning) and any INCONSISTENCY message (a sum that
 * does not add up) fail the run (exit 1); other warnings are printed and pass.
 * A file refused before Arelle runs exits 1 too, with or without Arelle.
 * Exits 0 with a notice when Arelle isn't available (CI machines without
 * Python shouldn't hard-fail), 2 on usage errors.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TAXONOMY_DIR = resolve(ROOT, 'docs/reference/bokslut/taxonomi')
const K2_PACKAGE = resolve(TAXONOMY_DIR, 'taxonomi-paket-2024-09-12_rev20250312.zip')
const K3_PACKAGE = resolve(TAXONOMY_DIR, 'taxonomi-paket-2026-08-31.zip')

const args = process.argv.slice(2)
const packageFlag = args.indexOf('--package')
const packageArg = packageFlag === -1 ? null : args[packageFlag + 1]
const noCalc = args.includes('--no-calc')
const fileArg = args.find(
  (arg, index) => !arg.startsWith('--') && (packageFlag === -1 || index !== packageFlag + 1),
)
if (!fileArg || (packageFlag !== -1 && !packageArg)) {
  console.error('Usage: npm run validate:ixbrl -- <file.xhtml> [--package <taxonomy-package.zip>] [--no-calc]')
  process.exit(2)
}
const file = resolve(process.cwd(), fileArg)
if (!existsSync(file)) {
  console.error(`File not found: ${file}`)
  process.exit(2)
}
const isK3 = /xbrl\.taxonomier\.se\/se\/fr\/gaap\/k3\//.test(readFileSync(file, 'utf8'))
const TAXONOMY_PACKAGE = packageArg ? resolve(process.cwd(), packageArg) : isK3 ? K3_PACKAGE : K2_PACKAGE
if (!existsSync(TAXONOMY_PACKAGE)) {
  console.error(`Taxonomy package missing: ${TAXONOMY_PACKAGE}`)
  process.exit(2)
}

/**
 * What is refused before Arelle runs (see the top of this file): its code, the
 * pattern that finds it in the file read as latin1, and what is wrong. One line
 * each, as tests/test_script_parity.py in services/arelle-validator reads them.
 */
const REFUSED_BEFORE_ARELLE = [
  ['ZIP-ARCHIVE', /PK\x05\x06/, 'The file holds a zip archive end record: Arelle would read the archive and check no document in it.'],
  ['NOT-PLAIN-XHTML', /^(?!(?:\xEF\xBB\xBF)?(?:[ \t\r\n]|<\?(?:[^?]|\?(?!>))*\?>|<!--(?:[^-]|-(?!->))*-->|<!DOCTYPE(?:[^"'<>[]|"[^"]*"|'[^']*')*>)*<(?:[^ \t\r\n<>/:="'!?]+:)?html[ \t\r\n/>])/, 'The file does not open as plain XHTML (an html root after at most an XML declaration, comments, processing instructions and a doctype without an internal subset): Arelle would not check it in full.'],
  ['ENCODING-NOT-UTF8', /^[\s\S]{0,119}?encoding=['"](?![Uu][Tt][Ff]-?8['"])/, 'The file names an encoding other than UTF-8 near its start: Arelle may decode it with that encoding, and Bolagsverket takes UTF-8 only.'],
  ['INLINE-TARGET', /<(?:[^ \t\r\n<>/:="'!?]+:)?(?:fraction|nonFraction|nonNumeric|references|tuple)(?=[ \t\r\n])(?:[^<>"']|"[^<"]*"|'[^<']*')*[ \t\r\n]target[ \t\r\n]*=/, 'An Inline XBRL element has a target attribute: Arelle checks only the facts without one.'],
]

const LOG_FORMAT = '[%(levelname)s] [%(messageCode)s] %(message)s'
const arelleArgs = (filePath, packagePath) => [
  '--file',
  filePath,
  '--packages',
  packagePath,
  '--validate',
  '--requireInlineXbrl',
  '--validateDuplicateFacts',
  'inconsistent',
  ...(noCalc ? [] : ['--calc', 'c11r']),
  '--logLevel',
  'warning',
  '--logFormat',
  LOG_FORMAT,
]

/**
 * Run Arelle, echo its log, and turn messages on an error level, inconsistent
 * duplicate facts and INCONSISTENCY messages into exit 1.
 */
function runArelle(cmd, argv, label) {
  const sums = noCalc ? ', sums not checked' : ''
  console.log(`Validating ${basename(file)} against ${basename(TAXONOMY_PACKAGE)} with ${label}${sums} …`)
  const run = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
  if (output.trim()) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`)
  const lines = output.split('\n')
  const errors = lines.filter((line) => /^\[(ERROR|CRITICAL|ERROR-SEMANTIC|ASSERTION-NOT-SATISFIED)\]/.test(line)).length
  // Logged as a warning: `[WARNING] [arelle:duplicateFacts] Duplicate fact set ...`.
  const duplicates = lines.filter((line) => /^\[[A-Z-]+\] \[arelle:duplicateFacts\]/.test(line)).length
  // Their own level: `[INCONSISTENCY] [calc11e:inconsistentCalculationUsingRounding] ...`.
  const inconsistencies = lines.filter((line) => /^\[INCONSISTENCY\]/.test(line)).length
  if ((run.status ?? 1) !== 0) return 1
  if (errors > 0 || duplicates > 0 || inconsistencies > 0) {
    console.error(
      `Arelle reported ${errors} error(s), ${duplicates} set(s) of inconsistent duplicate facts and ${inconsistencies} inconsistency(ies).`,
    )
    return 1
  }
  console.log('Arelle: no errors.')
  return 0
}

function available(cmd, probeArgs) {
  const probe = spawnSync(cmd, probeArgs, { encoding: 'utf8', shell: false })
  return !probe.error && probe.status === 0
}

// Before Arelle is looked for: a refusal needs no Arelle.
const markup = readFileSync(file, 'latin1')
const refused = REFUSED_BEFORE_ARELLE.filter(([, pattern]) => pattern.test(markup))
if (refused.length > 0) {
  for (const [code, , message] of refused) console.log(`[ERROR] [${code}] ${message}`)
  console.error(`Refused before Arelle ran: ${refused.map(([code]) => code).join(', ')}.`)
  process.exit(1)
}

let status = null
if (available('arelleCmdLine', ['--version'])) {
  status = runArelle('arelleCmdLine', arelleArgs(file, TAXONOMY_PACKAGE), 'arelleCmdLine')
} else if (available('python', ['-c', 'import arelle'])) {
  status = runArelle('python', ['-m', 'arelle.CntlrCmdLine', ...arelleArgs(file, TAXONOMY_PACKAGE)], 'python -m arelle.CntlrCmdLine')
} else if (available('docker', ['--version'])) {
  status = runArelle(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${dirname(file)}:/data`,
      '-v',
      `${dirname(TAXONOMY_PACKAGE)}:/taxonomy`,
      'arelleproject/arelle',
      // The image's entrypoint execs the command it is given, so Arelle is
      // started the way the image's docs start it.
      'python',
      'arelleCmdLine.py',
      ...arelleArgs(`/data/${basename(file)}`, `/taxonomy/${basename(TAXONOMY_PACKAGE)}`),
    ],
    'docker image arelleproject/arelle',
  )
}

if (status === null) {
  console.log(
    'Arelle is not installed: skipping schema validation.\n' +
      'Install with: pip install arelle-release  (or use the arelleproject/arelle docker image).',
  )
  process.exit(0)
}

process.exit(status)

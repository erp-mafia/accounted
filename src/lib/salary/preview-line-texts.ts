/**
 * The line texts a salary run's verifikat preview shows (RunJournalPreview).
 * Pure: no React, so the unit suite reads it.
 */

interface PreviewLine {
  line_description: string
}

/**
 * A salary verifikat's lines all start with the run's description ("Lön
 * 2026-11: Personalskatt"), which the verifikat's heading already says: the
 * preview shows the part after it, and hides one that only repeats the
 * verifikat's own subtitle ("Arbetsgivaravgifter" under "Lön 2026-11:
 * Arbetsgivaravgifter") or the account name.
 */
export function previewLineTexts<L extends PreviewLine>(entry: { description: string; lines: readonly L[] }): {
  lines: L[]
  redundant: string[]
} {
  const separator = entry.description.indexOf(': ')
  const runDescription = separator >= 0 ? entry.description.slice(0, separator) : entry.description
  const subtitle = separator >= 0 ? entry.description.slice(separator + 2) : null
  const prefix = `${runDescription}: `
  return {
    lines: entry.lines.map((line) =>
      line.line_description?.startsWith(prefix) ? { ...line, line_description: line.line_description.slice(prefix.length) } : line,
    ),
    redundant: [runDescription, ...(subtitle ? [subtitle] : [])],
  }
}

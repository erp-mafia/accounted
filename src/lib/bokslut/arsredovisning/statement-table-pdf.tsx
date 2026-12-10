import { Text, View, StyleSheet } from '@react-pdf/renderer'
import { printsNoteColumn } from './note-references'
import { formatPdfKronor } from './pdf-format'
import type { ArsredovisningData, StatementRow } from './types'

/**
 * The resultaträkning and balansräkning as PDF tables: the post-level rows
 * of statement-rows.ts with a jämförelseår column, and the Not column with
 * the numbers of the notes on a line (note-references.ts) when the report's
 * rows carry any. One component for the K2 and the K3 template, so the two
 * cannot lay the statements out differently.
 */
const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    fontFamily: 'Helvetica-Bold',
    fontSize: 9,
    borderBottomWidth: 0.5,
    borderBottomColor: '#888',
    paddingBottom: 4,
    marginBottom: 4,
  },
  row: {
    flexDirection: 'row',
    paddingVertical: 2,
  },
  totalRow: {
    flexDirection: 'row',
    paddingVertical: 3,
    borderTopWidth: 0.5,
    borderTopColor: '#888',
    fontFamily: 'Helvetica-Bold',
  },
  label: {
    flex: 1,
  },
  // The Not column, between the post and its amounts.
  note: {
    width: 36,
    textAlign: 'center',
  },
  amount: {
    width: 100,
    textAlign: 'right',
  },
})

/**
 * Whether the statements print the Not column: one answer for every table of
 * the report, so the columns line up from the resultaträkning to the last
 * table of the balansräkning.
 */
export function statementsNoteColumn(data: Pick<ArsredovisningData, 'resultatrakning' | 'balansrakning'>): boolean {
  return printsNoteColumn([
    ...data.resultatrakning,
    ...data.balansrakning.assets,
    ...data.balansrakning.equity_liabilities,
  ])
}

/** The head row of a statement table: Post, Not when the statements have the column, and the two years. */
export function StatementTableHead({
  current,
  previous,
  noteColumn,
}: {
  current: string
  previous: string
  noteColumn: boolean
}) {
  return (
    <View style={styles.header}>
      <Text style={styles.label}>Post</Text>
      {noteColumn && <Text style={styles.note}>Not</Text>}
      <Text style={styles.amount}>{current}</Text>
      <Text style={styles.amount}>{previous}</Text>
    </View>
  )
}

/**
 * Renders ÅRL post-level statement rows with a jämförelseår column.
 * Headings carry no amounts; totals get the bordered bold style. The
 * previous-year column stays empty for the company's first fiscal year.
 */
export function StatementTable({
  rows,
  hasPrevious,
  noteColumn,
}: {
  rows: StatementRow[]
  hasPrevious: boolean
  /** Print the Not column (statementsNoteColumn). */
  noteColumn: boolean
}) {
  return (
    <>
      {rows.map((line, i) => {
        const indentPad = (line.indent ?? 0) * 12
        if (line.is_heading) {
          return (
            <View key={i} style={styles.row}>
              <Text
                style={{
                  flex: 1,
                  fontFamily: 'Helvetica-Bold',
                  paddingLeft: indentPad,
                  marginTop: 6,
                }}
              >
                {line.label}
              </Text>
            </View>
          )
        }
        // ASCII hyphen for negatives: Helvetica/WinAnsi has no U+2212 glyph.
        return (
          <View key={i} style={line.is_total ? styles.totalRow : styles.row}>
            <Text style={{ flex: 1, paddingLeft: indentPad }}>{line.label}</Text>
            {noteColumn && <Text style={styles.note}>{line.notes?.join(', ') ?? ''}</Text>}
            <Text style={styles.amount}>{formatPdfKronor(line.current ?? 0)}</Text>
            <Text style={styles.amount}>{hasPrevious ? formatPdfKronor(line.previous ?? 0) : ''}</Text>
          </View>
        )
      })}
    </>
  )
}

import { Text, View, StyleSheet } from '@react-pdf/renderer'
import { roundThousands } from '@/lib/bokslut/ixbrl/thousand-kronor'
import { flerarsoversiktTable } from './flerarsoversikt-table'
import { formatPdfKronor, formatPdfPercent } from './pdf-format'
import type { FlerarsoversiktRow } from './types'

/**
 * The flerårsöversikt as a PDF table (flerarsoversiktTable): one row per key
 * figure, one column per year, the newest year first. One component for the
 * K2 and the K3 template, so the two print it alike. Amounts in whole kronor,
 * or in thousands of kronor when the year asks for it, rounded as the iXBRL
 * document tags them (roundThousands) so the two state the same figures;
 * soliditet in percent with one decimal; "-" for a year without the figure.
 * The heading with the unit is the template's.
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
  label: {
    flex: 1,
    paddingRight: 8,
  },
  // Four years and the longest heading (resultat efter finansiella poster)
  // fit on one line each within the A4 page's 495pt between the margins.
  year: {
    width: 76,
    textAlign: 'right',
  },
})

export function FlerarsoversiktPdfTable({ rows, tkr }: { rows: readonly FlerarsoversiktRow[]; tkr: boolean }) {
  const table = flerarsoversiktTable(rows)
  const cell = (value: number | null, percent: boolean): string => {
    if (value === null) return '-'
    if (percent) return formatPdfPercent(value)
    return formatPdfKronor(tkr ? roundThousands(value) : value)
  }
  return (
    <View wrap={false}>
      <View style={styles.header}>
        <Text style={styles.label}> </Text>
        {table.years.map((year, index) => (
          <Text key={index} style={styles.year}>
            {year}
          </Text>
        ))}
      </View>
      {table.rows.map((row) => (
        <View key={row.figure} style={styles.row}>
          <Text style={styles.label}>{row.label}</Text>
          {row.values.map((value, index) => (
            <Text key={index} style={styles.year}>
              {cell(value, row.percent)}
            </Text>
          ))}
        </View>
      ))}
    </View>
  )
}

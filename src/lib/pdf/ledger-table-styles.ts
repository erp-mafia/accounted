import { StyleSheet } from '@react-pdf/renderer'

/**
 * The table of the ledger-style PDFs in built-in Helvetica (the
 * lönesammanställning, the bank list, the verifikation): a section with its
 * title, a head row, rows striped every other line and a bold sum row. Each
 * template spreads these into its own StyleSheet and adds its columns.
 */
export const ledgerTableStyles = StyleSheet.create({
  section: {
    marginBottom: 16,
  },
  sectionTitle: {
    fontSize: 10,
    fontFamily: 'Helvetica-Bold',
    marginBottom: 6,
    paddingBottom: 3,
    borderBottomWidth: 1,
    borderBottomColor: '#e0e0e0',
  },
  headerRow: {
    flexDirection: 'row',
    paddingVertical: 4,
    borderBottomWidth: 1,
    borderBottomColor: '#ccc',
  },
  row: {
    flexDirection: 'row',
    paddingVertical: 2.5,
  },
  rowAlt: {
    flexDirection: 'row',
    paddingVertical: 2.5,
    backgroundColor: '#f8f8f8',
  },
  totalRow: {
    flexDirection: 'row',
    paddingVertical: 4,
    borderTopWidth: 1.5,
    borderTopColor: '#1a1a1a',
    fontFamily: 'Helvetica-Bold',
  },
  headerText: {
    fontSize: 7.5,
    fontFamily: 'Helvetica-Bold',
    color: '#666',
  },
})

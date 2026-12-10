/**
 * The column-header and body-row styles the tables of the årsredovisning
 * PDFs share (the statements and the flerårsöversikt), so they print alike
 * and cannot drift apart.
 */
export const PDF_TABLE_HEADER = {
  flexDirection: 'row',
  fontFamily: 'Helvetica-Bold',
  fontSize: 9,
  borderBottomWidth: 0.5,
  borderBottomColor: '#888',
  paddingBottom: 4,
  marginBottom: 4,
} as const

export const PDF_TABLE_ROW = {
  flexDirection: 'row',
  paddingVertical: 2,
} as const
